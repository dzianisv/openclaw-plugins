/**
 * failover-compact — an OpenClaw plugin that compacts a session automatically
 * after a run fails over to a fallback model.
 *
 * The problem it solves: when the primary model dies (usage limit, outage),
 * OpenClaw falls back to another model, but the session prompt stays huge
 * (in our case ~230k tokens). The fallback then chokes on that prompt too,
 * every run fails the same way, and nothing ever shrinks the prompt —
 * because native auto-compaction only fires on context-overflow errors or
 * after a *successful* turn, and neither ever happens while the primary is
 * dead. This plugin closes that loop: a failed run that used a fallback
 * triggers a compaction, so the next run starts small.
 *
 * Hooks used (all in the OpenClaw 2026.11.2 hook catalog):
 *   - `model_call_started` / `model_call_ended` — observe each model call's
 *     provider/model/outcome. The model arrives as a BARE name in the event
 *     (`deepseek-v4.1-flash`, `dots-studio/dots-3-note-preview:free`) with
 *     the provider in a separate field, while the config uses full
 *     `provider/model` ids — the plugin matches on the bare name.
 *   - `agent_end` — the decision point.
 *
 * `before_model_resolve` (v0.2.0 model guard): its event carries only
 * the prompt, no model, so the guard identifies the model being
 * resolved from the runtime config (readRuntimeModels) and overrides
 * the run only when that model's circuit breaker is open. See
 * model-guard.ts.
 *
 * Failure signal (learned live 2026-11-13): `agent_end.success` is NOT a
 * reliable failure signal. A run that only produced an error reply
 * ("The AI service is having trouble.") still reports success, because the
 * run completed by delivering that reply — and a fallback call can return
 * 200 with no usable content. The trigger is therefore what the plugin can
 * actually observe: a fallback model started or ended a call, a primary
 * call failed, any call failed, or the run reported failure. A fallback
 * running on an oversized session while the primary is dead is enough to
 * compact, whether that particular run produced a reply or not.
 *
 * Compaction itself is requested through the gateway method
 * `sessions.compact` via the local `openclaw` CLI (see gateway.ts), because
 * the public plugin SDK exposes no in-process compaction call.
 *
 * Timing (learned live 2026-11-13, 03:04 run): `sessions.compact` refuses
 * while the session has an active run, and the agent_end that reports the
 * primary failure fires mid-run, before the fallback leg finishes. So the
 * compact attempt retries on "active run" (up to 4 attempts, 30s apart)
 * instead of failing once — and the cooldown arms only on success, so a
 * failed attempt never blocks the next run from retrying. The CLI's gateway
 * timeout also defaults to 10s, far too short for a real compaction, so
 * gateway.ts passes `--timeout 600000` on the compact call.
 *
 * v0.1.4: the primary/fallback list is re-read from the runtime config on
 * every agent_end, not just at registration. A config edit hot-reloads the
 * plugin, but the re-registration reads a STALE runtime-config snapshot
 * (the model list lags the edit by ~2 min on a loaded host), so a fallback
 * swap used to need a forced `plugins reload` to take effect. Now the next
 * run's tracking uses the fresh list. The token-count read also retries
 * (3 attempts, 5s apart) after the 03:34 run's transient read failure.
 *
 * Safety:
 *   - Compaction only fires when a fallback model was observed (started or
 *     ended a call), a primary call failed, any call failed, or the run
 *     reported failure — and only when the session is over the token
 *     threshold, and at most once per session per cooldown window.
 *   - Handlers never throw: a plugin error must never break an agent run.
 *   - Compaction runs through the session's configured compaction model
 *     (`agents.defaults.compaction.model`). Point that at a working model —
 *     if it is the dead primary, the compaction 429s like everything else.
 *
 * v0.2.0 model guard (the bootstrap trap): when primary, compaction, and
 * judge are the same model and the provider rejects it (plan inclusion,
 * auth, quota), every turn and every compaction dies on the same
 * rejection and no turn can run to repair the config. The guard breaks
 * the trap two ways (see model-guard.ts): a per-model circuit breaker
 * fed by model_call_ended outcomes drives a before_model_resolve
 * override to the first healthy chain model (configured fallbacks, then
 * guard fallbacks), and a hard compaction failure rotates
 * agents.defaults.compaction.model to the next healthy chain entry
 * (verified by config readback) and retries. The guard never overrides
 * a healthy primary and never throws.
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { shouldCompact } from "./decision.js";
import {
  compactSession,
  getConfigString,
  getSessionInputTokens,
  setConfigString,
} from "./gateway.js";
import {
  ModelCircuitBreaker,
  buildModelChain,
  classifyModelFailure,
  isHardFailure,
  modelKey,
  nextCompactionModel,
  pickHealthyModel,
} from "./model-guard.js";

const DEFAULT_PRIMARY_MODEL = "opencode-go/deepseek-v4.1-flash";
/**
 * Guard fallback (v0.2.0 model guard): appended after the configured
 * chain so a turn always has one model that does not depend on the
 * primary provider's plan. Free OpenRouter tier, the same default the
 * goal plugin's judge chain uses.
 */
const DEFAULT_GUARD_FALLBACK_MODELS = ["openrouter/nvidia/nemotron-3.5-super-vl:free"];
const COMPACTION_MODEL_PATH = "agents.defaults.compaction.model";
const DEFAULT_TOKEN_THRESHOLD = 100_000;
const DEFAULT_COOLDOWN_MS = 3_600_000; // 1h
const DEFAULT_CLI_PATH = "openclaw";
const LIST_TIMEOUT_MS = 30_000;
const COMPACT_TIMEOUT_MS = 600_000; // compaction is itself a model call; give it 10 min

interface PluginConfig {
  primaryModel?: string;
  fallbackModels?: string[];
  tokenThreshold?: number;
  cooldownMs?: number;
  dryRun?: boolean;
  cliPath?: string;
  enabledAgents?: string[];
  /** v0.2.0: models appended after the configured chain for turn override + compaction rotation. */
  guardFallbackModels?: string[];
  /** v0.2.0: enable the circuit-breaker turn override + compaction rotation. Default true. */
  modelGuardEnabled?: boolean;
}

interface ModelRef {
  provider: string | null;
  model: string;
  /** Bare model name (no provider prefix), the comparison key. */
  bare: string;
}

interface RunModelUsage {
  sessionKey: string;
  agentId?: string;
  primaryFailed: boolean;
  primaryStarted: boolean;
  fallbackUsed: boolean;
  fallbackStarted: boolean;
  fallbackFailed: boolean;
  anyCallFailed: boolean;
  /** Bare model names, in start order. */
  started: string[];
  /** Ended calls, for the audit log line. Bounded to 8 entries. */
  ended: Array<{ model: string | null; failed: boolean }>;
}

type LogFn = (message: string) => void;

function readField(obj: unknown, ...names: string[]): unknown {
  if (typeof obj !== "object" || obj === null) return undefined;
  for (const name of names) {
    const value = (obj as Record<string, unknown>)[name];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function bareModelId(id: string): string {
  const slash = id.lastIndexOf("/");
  return (slash >= 0 ? id.slice(slash + 1) : id).trim();
}

function readModelRef(event: unknown, ctx: unknown): ModelRef | null {
  // model_call_started/ended carry `model` (bare name) + `provider` on the
  // event, and modelId/modelProviderId on the hook context.
  const modelRaw =
    readField(event, "model", "modelId") ?? readField(ctx, "modelId", "model");
  const providerRaw =
    readField(event, "provider") ?? readField(ctx, "modelProviderId", "provider");
  if (typeof modelRaw !== "string" || !modelRaw.trim()) return null;
  const model = modelRaw.trim();
  return {
    provider: typeof providerRaw === "string" && providerRaw.trim() ? providerRaw.trim() : null,
    model,
    bare: bareModelId(model),
  };
}

function readCallFailed(event: unknown): boolean {
  const success = readField(event, "success");
  if (success === false) return true;
  const outcome = readField(event, "outcome", "status");
  if (typeof outcome === "string") {
    const normalized = outcome.toLowerCase();
    if (normalized === "error" || normalized === "failed" || normalized === "failure") return true;
  }
  return readField(event, "error") !== undefined;
}

function readRunFailed(event: unknown): boolean {
  const success = readField(event, "success");
  if (success === false) return true;
  if (readField(event, "error") !== undefined) return true;
  const isError = readField(event, "isError");
  return isError === true;
}

/** Walk a config object defensively; returns undefined when the path is absent. */
function readConfigPath(config: unknown, path: string[]): unknown {
  let current: unknown = config;
  for (const segment of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

export default definePluginEntry({
  id: "failover-compact",
  name: "Failover Compact",
  description:
    "Compacts a session automatically after a run fails over to a fallback model.",
  register(api) {
    const log: LogFn = (message) => {
      const logger = (api as unknown as { logger?: { info?: (msg: string) => void } }).logger;
      if (logger?.info) {
        try {
          logger.info(`[failover-compact] ${message}`);
        } catch {
          console.log(`[failover-compact] ${message}`);
        }
      } else {
        console.log(`[failover-compact] ${message}`);
      }
    };

    const rawConfig = (api as unknown as { pluginConfig?: unknown }).pluginConfig ?? {};
    const cfg = rawConfig as PluginConfig;

    // Prefer the gateway's own primary/fallbacks when the runtime exposes them.
    // v0.1.4: the runtime config is re-read on EVERY agent_end, not just at
    // registration. Config edits hot-reload the plugin, but the re-registration
    // reads a STALE runtime-config snapshot (the model list lags the edit by
    // ~2 min on a loaded host), so a fallback swap only took effect after a
    // forced `plugins reload`. Re-reading per run closes that lag: the next
    // run's tracking uses the fresh list, no reload needed.
    const readRuntimeModels = (): {
      primary: string | null;
      fallbacks: string[];
      compactionModel: string | null;
    } => {
      try {
        const runtimeConfig = (api as unknown as {
          runtime?: { config?: { current?: () => unknown } };
        }).runtime?.config?.current?.();
        const configuredPrimary = readConfigPath(runtimeConfig, [
          "agents",
          "defaults",
          "model",
          "primary",
        ]);
        const configuredFallbacks = readConfigPath(runtimeConfig, [
          "agents",
          "defaults",
          "model",
          "fallbacks",
        ]);
        const configuredCompactionModel = readConfigPath(runtimeConfig, [
          "agents",
          "defaults",
          "compaction",
          "model",
        ]);
        return {
          primary:
            typeof configuredPrimary === "string" && configuredPrimary.trim()
              ? configuredPrimary.trim()
              : null,
          fallbacks: Array.isArray(configuredFallbacks)
            ? configuredFallbacks.filter(
                (m): m is string => typeof m === "string" && !!m.trim(),
              )
            : [],
          compactionModel:
            typeof configuredCompactionModel === "string" && configuredCompactionModel.trim()
              ? configuredCompactionModel.trim()
              : null,
        };
      } catch {
        // Runtime config is best-effort; plugin config and defaults still apply.
        return { primary: null, fallbacks: [], compactionModel: null };
      }
    };

    let primaryModel = cfg.primaryModel?.trim() || DEFAULT_PRIMARY_MODEL;
    let fallbackModels: string[] = Array.isArray(cfg.fallbackModels)
      ? cfg.fallbackModels.filter((m): m is string => typeof m === "string" && !!m.trim())
      : [];
    const runtimeModels = readRuntimeModels();
    if (runtimeModels.primary) primaryModel = runtimeModels.primary;
    if (runtimeModels.fallbacks.length > 0) fallbackModels = runtimeModels.fallbacks;

    const tokenThreshold =
      typeof cfg.tokenThreshold === "number" && cfg.tokenThreshold > 0
        ? cfg.tokenThreshold
        : DEFAULT_TOKEN_THRESHOLD;
    const cooldownMs =
      typeof cfg.cooldownMs === "number" && cfg.cooldownMs >= 0 ? cfg.cooldownMs : DEFAULT_COOLDOWN_MS;
    const dryRun = cfg.dryRun === true;
    const cliPath = cfg.cliPath?.trim() || DEFAULT_CLI_PATH;
    const enabledAgents = new Set(
      (cfg.enabledAgents ?? []).filter((a) => typeof a === "string" && !!a.trim()),
    );

    const runs = new Map<string, RunModelUsage>();
    const lastCompactAt = new Map<string, number>();
    const sizeCache = new Map<string, { tokens: number | null; at: number }>();

    // v0.2.0 model guard: per-model circuit breaker fed by
    // model_call_ended outcomes. A hard failure (plan-inclusion / auth /
    // quota) opens the breaker immediately; before_model_resolve then
    // overrides the run to the first healthy chain model, so a turn can
    // run — and repair the config — even when the configured primary is
    // provider-rejected. See model-guard.ts for the trap this breaks.
    const modelGuardEnabled = cfg.modelGuardEnabled !== false;
    const guardFallbackModels: string[] = Array.isArray(cfg.guardFallbackModels)
      ? cfg.guardFallbackModels.filter((m): m is string => typeof m === "string" && !!m.trim())
      : DEFAULT_GUARD_FALLBACK_MODELS;
    const breaker = new ModelCircuitBreaker();

    log(
      `started (primary=${primaryModel}, fallbacks=[${fallbackModels.join(", ")}], ` +
        `threshold=${tokenThreshold}, cooldownMs=${cooldownMs}, dryRun=${dryRun}, ` +
        `modelGuard=${modelGuardEnabled}, guardFallbacks=[${guardFallbackModels.join(", ")}])`,
    );

    const isFallbackModel = (ref: ModelRef | null): boolean => {
      if (ref === null) return false;
      if (ref.model === primaryModel) return false;
      return fallbackModels.some(
        (configured) =>
          bareModelId(configured) === ref.bare || configured === ref.model,
      );
    };
    const isPrimaryModel = (ref: ModelRef | null): boolean => {
      if (ref === null) return false;
      return ref.model === primaryModel || bareModelId(primaryModel) === ref.bare;
    };

    const getRunKey = (ctx: unknown, event: unknown): string | null => {
      const runId = readField(ctx, "runId") ?? readField(event, "runId");
      return typeof runId === "string" && runId ? runId : null;
    };
    const getSessionKey = (ctx: unknown, event: unknown): string | null => {
      const key = readField(ctx, "sessionKey") ?? readField(event, "sessionKey");
      return typeof key === "string" && key ? key : null;
    };
    const getAgentId = (ctx: unknown, event: unknown): string | null => {
      const id = readField(ctx, "agentId") ?? readField(event, "agentId");
      return typeof id === "string" && id ? id : null;
    };

    const getOrCreateUsage = (
      ctx: unknown,
      event: unknown,
    ): { runKey: string; usage: RunModelUsage } | null => {
      const runKey = getRunKey(ctx, event);
      const sessionKey = getSessionKey(ctx, event);
      if (!runKey || !sessionKey) return null;
      const agentId = getAgentId(ctx, event) ?? undefined;
      if (agentId && enabledAgents.size > 0 && !enabledAgents.has(agentId)) return null;
      let usage = runs.get(runKey);
      if (!usage) {
        usage = {
          sessionKey,
          agentId,
          primaryFailed: false,
          primaryStarted: false,
          fallbackUsed: false,
          fallbackStarted: false,
          fallbackFailed: false,
          anyCallFailed: false,
          started: [],
          ended: [],
        };
        runs.set(runKey, usage);
      }
      return { runKey, usage };
    };

    const trackModelCall = (
      ctx: unknown,
      event: unknown,
      phase: "started" | "ended",
      failed: boolean,
    ): void => {
      try {
        const found = getOrCreateUsage(ctx, event);
        if (!found) return;
        const { usage } = found;
        const ref = readModelRef(event, ctx);
        if (phase === "started") {
          if (ref) {
            usage.started.push(ref.bare);
            if (isPrimaryModel(ref)) usage.primaryStarted = true;
            if (isFallbackModel(ref)) usage.fallbackStarted = true;
          }
          return;
        }
        usage.ended.push({ model: ref ? ref.bare : null, failed });
        if (usage.ended.length > 8) usage.ended.shift();
        if (failed) usage.anyCallFailed = true;
        if (failed && isPrimaryModel(ref)) usage.primaryFailed = true;
        if (isFallbackModel(ref)) {
          usage.fallbackUsed = true;
          if (failed) usage.fallbackFailed = true;
        }
        // v0.2.0: feed the circuit breaker. The ended event carries an
        // errorCategory (and, on some builds, an error text); classify
        // from both. A completed call clears the model's breaker.
        if (modelGuardEnabled && ref) {
          if (failed) {
            const category = readField(event, "errorCategory");
            const errorText = readField(event, "error", "errorMessage", "message");
            const cls = classifyModelFailure(
              `${typeof category === "string" ? category : ""} ${
                typeof errorText === "string" ? errorText : ""
              }`,
            );
            breaker.recordFailure(ref.bare, cls, Date.now());
            if (isHardFailure(cls)) {
              log(
                `model guard: ${ref.bare} hard failure (${cls}); breaker open until ` +
                  `${breaker.openUntil(ref.bare, Date.now()) ?? "?"}`,
              );
            }
          } else {
            breaker.recordSuccess(ref.bare);
          }
        }
      } catch {
        // Observation must never break a run.
      }
    };

    // v0.2.0: when the configured primary's breaker is open, override
    // this run to the first healthy chain model. Returning undefined
    // leaves the operator's resolution untouched — the guard only acts
    // on observed hard failures, never on a healthy primary.
    api.on("before_model_resolve", (event, ctx) => {
      try {
        if (!modelGuardEnabled) return undefined;
        const agentId = getAgentId(ctx, event);
        if (agentId && enabledAgents.size > 0 && !enabledAgents.has(agentId)) return undefined;
        const fresh = readRuntimeModels();
        const primary = fresh.primary ?? primaryModel;
        const chain = buildModelChain(
          primary,
          fresh.fallbacks.length > 0 ? fresh.fallbacks : fallbackModels,
          guardFallbackModels,
        );
        const pick = pickHealthyModel(chain, breaker, Date.now());
        if (!pick) return undefined;
        if (modelKey(pick.model) === modelKey(primary) && !pick.probe) return undefined;
        log(
          `model guard: primary ${primary} breaker open (${breaker.lastFailureClass(primary) ?? "unknown"}); ` +
            `overriding run to ${pick.model}${pick.probe ? " (probe: all breakers open)" : ""}, ` +
            `fallbacks=[${pick.fallbacks.join(", ")}]`,
        );
        return { modelOverride: pick.model, fallbacksOverride: pick.fallbacks };
      } catch {
        // A guard error must never break model resolution.
        return undefined;
      }
    });

    api.on("model_call_started", (event, ctx) => {
      trackModelCall(ctx, event, "started", false);
    });

    api.on("model_call_ended", (event, ctx) => {
      trackModelCall(ctx, event, "ended", readCallFailed(event));
    });

    api.on("agent_end", (event, ctx) => {
      // Fire-and-forget: the 30s hook budget bounds the await, not the work.
      void (async () => {
        try {
          const runKey = getRunKey(ctx, event);
          const sessionKey = getSessionKey(ctx, event);
          if (!runKey || !sessionKey) return;
          const usage = runs.get(runKey);
          runs.delete(runKey);
          // Keep the map bounded on long-lived gateways.
          if (runs.size > 500) {
            const oldest = runs.keys().next().value;
            if (oldest) runs.delete(oldest);
          }
          const agentId = getAgentId(ctx, event) ?? usage?.agentId;
          if (agentId && enabledAgents.size > 0 && !enabledAgents.has(agentId)) return;
          if (!usage) return;

          // agent_end.success is true even when the run only produced an
          // error reply, so the trigger comes from the tracked model calls.
          const failoverObserved =
            (usage.primaryStarted || usage.primaryFailed) &&
            (usage.fallbackStarted || usage.fallbackUsed);
          const trigger =
            usage.fallbackStarted ||
            usage.fallbackUsed ||
            usage.primaryFailed ||
            usage.anyCallFailed ||
            readRunFailed(event);
          const triggerDetail = failoverObserved
            ? "failover observed: primary attempted, then a fallback ran"
            : usage.fallbackUsed || usage.fallbackStarted
              ? "a fallback model ran"
              : usage.primaryFailed
                ? "a primary model call failed"
                : usage.anyCallFailed
                  ? "a model call failed"
                  : "the run reported failure";
          // v0.1.4: re-read the runtime model list on every run so a fallback
          // swap applies without a forced plugin reload. The next run's
          // tracking uses this fresh list; this run's flags were tracked
          // against the list live at its start.
          const fresh = readRuntimeModels();
          if (fresh.primary) primaryModel = fresh.primary;
          if (fresh.fallbacks.length > 0) fallbackModels = fresh.fallbacks;
          const startedSummary = usage.started.join(",");
          const endedSummary = usage.ended
            .map((c) => `${c.model ?? "?"}:${c.failed ? "fail" : "ok"}`)
            .join(",");
          log(
            `session ${sessionKey} run ${runKey}: agent_end success=${String(readField(event, "success"))} ` +
              `primary=${primaryModel} fallbacks=[${fallbackModels.join(", ")}] ` +
              `primaryStarted=${usage.primaryStarted} primaryFailed=${usage.primaryFailed} ` +
              `fallbackStarted=${usage.fallbackStarted} fallbackUsed=${usage.fallbackUsed} ` +
              `fallbackFailed=${usage.fallbackFailed} started=[${startedSummary}] ended=[${endedSummary}]`,
          );
          const now = Date.now();
          const cached = sizeCache.get(sessionKey);
          let inputTokens: number | null;
          if (cached && now - cached.at < 60_000) {
            inputTokens = cached.tokens;
          } else {
            // v0.1.4: the token read failed transiently on the loaded host
            // (03:34 run: "session token count unknown; refusing to guess"),
            // so retry a few times before giving up.
            inputTokens = null;
            let lastError: unknown = null;
            for (let attempt = 1; attempt <= 3; attempt++) {
              try {
                inputTokens = await getSessionInputTokens(sessionKey, {
                  cliPath,
                  timeoutMs: LIST_TIMEOUT_MS,
                });
                sizeCache.set(sessionKey, { tokens: inputTokens, at: now });
                lastError = null;
                break;
              } catch (err) {
                lastError = err;
                log(
                  `session ${sessionKey}: token-count read attempt ${attempt}/3 failed (${err instanceof Error ? err.message : String(err)})`,
                );
                if (attempt < 3) {
                  await new Promise((resolve) => setTimeout(resolve, 5_000));
                }
              }
            }
            if (lastError !== null) {
              log(`session ${sessionKey}: could not read token count after 3 attempts; skipping`);
              return;
            }
          }

          const decision = shouldCompact({
            trigger,
            triggerDetail,
            inputTokens,
            tokenThreshold,
            lastCompactAt: lastCompactAt.get(sessionKey) ?? null,
            cooldownMs,
            now,
          });
          if (!decision.compact) {
            log(`session ${sessionKey}: no compaction (${decision.reason})`);
            return;
          }

          if (dryRun) {
            log(`session ${sessionKey}: DRY RUN — would compact (${decision.reason})`);
            return;
          }

          log(`session ${sessionKey}: compacting (${decision.reason})`);
          // sessions.compact refuses while the session still has an active
          // run (INVALID_REQUEST "Session ... has an active run; retry after
          // it finishes") — the agent_end that reports the primary failure
          // fires mid-run, before the fallback leg finishes (learned live
          // 2026-11-13, 03:04 run). Retry until the run ends instead of
          // failing once. The cooldown arms ONLY on success: a failed
          // attempt must not block the next run from retrying (v0.1.2 armed
          // it on failure, so the 03:34 run would have skipped compaction).
          // v0.2.0 compaction-model rotation: sessions.compact has no
          // per-call model override, so when the configured compaction
          // model is breaker-open (or a compaction just failed hard on
          // it), rotate agents.defaults.compaction.model to the next
          // healthy chain entry via the CLI, verify by readback, and
          // retry. Without this, a dead compaction model means the
          // session can never shrink and every turn re-dies in
          // compaction — the bootstrap trap.
          const rotateCompactionModel = async (reason: string): Promise<boolean> => {
            if (!modelGuardEnabled) return false;
            try {
              const runtime = readRuntimeModels();
              const current =
                runtime.compactionModel ??
                (await getConfigString(COMPACTION_MODEL_PATH, {
                  cliPath,
                  timeoutMs: LIST_TIMEOUT_MS,
                }));
              const chain = buildModelChain(
                runtime.primary ?? primaryModel,
                runtime.fallbacks.length > 0 ? runtime.fallbacks : fallbackModels,
                guardFallbackModels,
              );
              const next = nextCompactionModel(chain, current, breaker, Date.now());
              if (!next) {
                log(
                  `session ${sessionKey}: compaction rotation unavailable (${reason}); ` +
                    `no healthy alternative to ${current ?? "unknown"}`,
                );
                return false;
              }
              await setConfigString(COMPACTION_MODEL_PATH, next, {
                cliPath,
                timeoutMs: LIST_TIMEOUT_MS,
              });
              const readback = await getConfigString(COMPACTION_MODEL_PATH, {
                cliPath,
                timeoutMs: LIST_TIMEOUT_MS,
              });
              const ok = readback !== null && modelKey(readback) === modelKey(next);
              log(
                `session ${sessionKey}: compaction model rotated ${current ?? "unknown"} -> ${next} ` +
                  `(${reason}); readback ${ok ? "verified" : `MISMATCH (${readback ?? "null"})`}`,
              );
              return ok;
            } catch (err) {
              log(
                `session ${sessionKey}: compaction rotation failed (${err instanceof Error ? err.message : String(err)})`,
              );
              return false;
            }
          };

          if (modelGuardEnabled) {
            const runtime = readRuntimeModels();
            if (runtime.compactionModel && breaker.isOpen(runtime.compactionModel, Date.now())) {
              await rotateCompactionModel(
                `compaction model ${runtime.compactionModel} breaker open (${breaker.lastFailureClass(runtime.compactionModel) ?? "unknown"})`,
              );
            }
          }

          const maxAttempts = 4;
          let rotations = 0;
          let done = false;
          for (let attempt = 1; attempt <= maxAttempts && !done; attempt++) {
            try {
              const reply = await compactSession(sessionKey, {
                cliPath,
                timeoutMs: COMPACT_TIMEOUT_MS,
              });
              lastCompactAt.set(sessionKey, Date.now());
              log(`session ${sessionKey}: compaction finished: ${reply.slice(0, 500)}`);
              done = true;
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              const activeRun = message.includes("active run");
              if (activeRun && attempt < maxAttempts) {
                log(
                  `session ${sessionKey}: compaction blocked (active run), retry ${attempt}/${maxAttempts - 1} in 30s`,
                );
                await new Promise((resolve) => setTimeout(resolve, 30_000));
                continue;
              }
              // v0.2.0: a hard model failure on compaction rotates the
              // compaction model and retries, bounded by chain length.
              const cls = classifyModelFailure(message);
              if (modelGuardEnabled && isHardFailure(cls) && rotations < 4) {
                const runtime = readRuntimeModels();
                if (runtime.compactionModel) {
                  breaker.recordFailure(runtime.compactionModel, cls, Date.now());
                }
                rotations++;
                const rotated = await rotateCompactionModel(
                  `compaction failed hard (${cls})`,
                );
                if (rotated) {
                  attempt--; // rotation retry does not consume an active-run attempt
                  continue;
                }
              }
              log(`session ${sessionKey}: compaction failed (${message})`);
            }
          }
        } catch {
          // Observation must never break a run.
        }
      })();
    });
  },
});
