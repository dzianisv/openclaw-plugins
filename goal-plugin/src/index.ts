/**
 * goal — the goal plugin for OpenClaw.
 *
 * A tool + a per-session registry + a Judge. The agent declares its own
 * session goal (goal tool, create) — that declaration IS the inference.
 * The registry stores it per session, keyed to the session KEY (stable,
 * survives compaction). The Judge runs at EVERY turn-end (agent goals
 * included — the Hermes bug-2 fix): if the goal is not reached, the plugin
 * PUSHES a continuation prompt into the idle session via agentTurn. The
 * push IS the wake. No timer, no hourly poll. Reactive, event-driven.
 *
 * Pieces:
 *   - `goal` tool (factory form, so each call is bound to the calling
 *     session's sessionKey/agentId).
 *   - `agent_end` hook: turn-end Judge + push / pause / done.
 *
 * Grading (2026-11-19 rework): a standing reflector session per agent
 * (`agent:<agentId>:goal-reflect`) grades turn-ends and validates
 * wait/complete requests — the agent cannot park or close its own goal;
 * its requests are recorded as pending and the status flips only when
 * the plugin applies the reflector's approving verdict. Pushes and
 * reflector dispatch run in-process via
 * `api.session.workflow.scheduleSessionTurn` (gateway Cron owns the
 * turns). The one-shot Judge (`openclaw capability model run` via CLI)
 * remains as the verdict-timeout fallback and for reflector-off mode;
 * the CLI agentTurn push remains behind pushRoute="cli".
 *
 * Handlers never throw: a plugin error must never break an agent run.
 */
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  getGoal, getGoalByAgent, listGoals, listGoalsForAgent, openRegistry, saveGoal,
  insertDirective, unprocessedDirectives,
  type GoalRow, type ReflectorVerdict,
} from "./registry.js";
import { parseCharters, ensureCharters, chargeBudget, budgetState, nextQuotaReset } from "./charter.js";
import { createHash } from "node:crypto";
import {
  evaluateTurnEnd, applyTurnVerdict, applyWaitRequest, addGoalEntry,
  pushOrSchedule, scheduleWake, clearWake, continuationFor, escalationFor, staticDoneGate,
  quotaWakeAt, backoffMs,
  setUserGoal, DEFAULT_CONFIG, type GoalConfig, type TurnJudgeResult,
} from "./goal.js";
import { PerSessionQueue } from "./turn-end-queue.js";
import {
  allLinkedTerminal,
  buildNudgePrompt,
  checkLinkedWork,
  detectBlockerClaim, fetchBoardSnapshot, boardSnapshotBlock,
  type LinkedItemState,
} from "./nudge.js";
import { judgeGoal, isDailyQuotaError, type JudgeOptions } from "./judge.js";
import { toolCallHasSideEffect, claimsCompletion } from "./effects.js";
import { type PushOptions, type ScheduleTurnFn } from "./push.js";
import {
  reflectorSessionKey, isReflectorSession, buildReflectorPrompt, parseReflectorVerdict,
} from "./reflector.js";

interface PluginConfig {
  judgeModel?: string;
  judgeFallbackModels?: string[];
  judgeTimeoutMs?: number;
  maxStalledTurns?: number;
  maxJudgeOutages?: number;
  maxParseFailures?: number;
  defaultMaxTurns?: number;
  enabledAgents?: string[];
  cliPath?: string;
  pushTimeoutSeconds?: number;
  nudgeEnabled?: boolean;
  nudgeIntervalMinutes?: number;
  nudgeInitialDelaySeconds?: number;
  reflectorEnabled?: boolean;
  pushRoute?: string;
  verdictTimeoutSeconds?: number;
  minPushIntervalSeconds?: number;
  idleWakeMinutes?: number;
  safetyWakeMinutes?: number;
  boardPollMinutes?: number;
  dbPath?: string;
  dryRun?: boolean;
  charters?: unknown;
  ownerSenderIds?: string[];
  dailyRequestBudget?: number;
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

/** Extract the last assistant text from a run's messages (agent_end event). */
function extractLastAssistantText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Record<string, unknown> | null;
    if (!m || typeof m !== "object") continue;
    const role = m.role ?? m.type;
    if (role !== "assistant") continue;
    const content = m.content;
    if (typeof content === "string" && content.trim()) return content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content) {
        if (typeof block === "string") parts.push(block);
        else if (block && typeof block === "object") {
          const b = block as Record<string, unknown>;
          if (typeof b.text === "string") parts.push(b.text);
          else if (typeof b.content === "string") parts.push(b.content);
        }
      }
      const text = parts.join("\n").trim();
      if (text) return text;
    }
  }
  return "";
}

/** Last genuine user text in a run's messages (directive fallback only —
 * the primary capture is message_received, which carries the verbatim
 * content and sender id before any turn decoration). Internal/system
 * provenance messages are skipped. */
function extractLastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Record<string, unknown> | null;
    if (!m || typeof m !== "object") continue;
    const msg = (m.role ? m : (m.message as Record<string, unknown> | undefined)) ?? m;
    if (msg.role !== "user") continue;
    const prov = msg.provenance as { kind?: string } | undefined;
    if (prov?.kind && prov.kind !== "external_user" && prov.kind !== "user") continue;
    const content = msg.content;
    if (typeof content === "string" && content.trim()) return content.trim();
    if (Array.isArray(content)) {
      const text = content.map((b) => typeof b === "string" ? b : (b as { text?: string })?.text ?? "").join("\n").trim();
      if (text) return text;
    }
  }
  return "";
}

function resolveStateDir(): string {
  const env = process.env.OPENCLAW_STATE_DIR?.trim();
  if (env) return env;
  return join(homedir(), ".openclaw", "state");
}

export default definePluginEntry({
  id: "goal",
  name: "Goal",
  description:
    "Per-session goal ownership: the agent declares its goal, a judge audits it at every turn-end, and an unreached goal pushes a continuation prompt into the idle session.",
  register(api) {
    const log: LogFn = (message) => {
      const logger = (api as unknown as { logger?: { info?: (msg: string) => void } }).logger;
      if (logger?.info) {
        try { logger.info(`[goal] ${message}`); } catch { console.log(`[goal] ${message}`); }
      } else {
        console.log(`[goal] ${message}`);
      }
    };

    const rawConfig = (api as unknown as { pluginConfig?: unknown }).pluginConfig ?? {};
    const pc = rawConfig as PluginConfig;
    const cfg: GoalConfig = {
      judgeModel: typeof pc.judgeModel === "string" && pc.judgeModel.trim() ? pc.judgeModel.trim() : DEFAULT_CONFIG.judgeModel,
      judgeFallbackModels: Array.isArray(pc.judgeFallbackModels)
        ? pc.judgeFallbackModels.filter((m): m is string => typeof m === "string" && !!m.trim()).map((m) => m.trim())
        : DEFAULT_CONFIG.judgeFallbackModels,
      judgeTimeoutMs: typeof pc.judgeTimeoutMs === "number" && pc.judgeTimeoutMs > 0 ? pc.judgeTimeoutMs : DEFAULT_CONFIG.judgeTimeoutMs,
      maxStalledTurns: typeof pc.maxStalledTurns === "number" && pc.maxStalledTurns > 0 ? pc.maxStalledTurns : DEFAULT_CONFIG.maxStalledTurns,
      maxJudgeOutages: typeof pc.maxJudgeOutages === "number" && pc.maxJudgeOutages > 0 ? pc.maxJudgeOutages : DEFAULT_CONFIG.maxJudgeOutages,
      maxParseFailures: typeof pc.maxParseFailures === "number" && pc.maxParseFailures > 0 ? pc.maxParseFailures : DEFAULT_CONFIG.maxParseFailures,
      defaultMaxTurns: typeof pc.defaultMaxTurns === "number" && pc.defaultMaxTurns > 0 ? pc.defaultMaxTurns : DEFAULT_CONFIG.defaultMaxTurns,
      cliPath: typeof pc.cliPath === "string" && pc.cliPath.trim() ? pc.cliPath.trim() : DEFAULT_CONFIG.cliPath,
      pushTimeoutSeconds: typeof pc.pushTimeoutSeconds === "number" && pc.pushTimeoutSeconds > 0 ? pc.pushTimeoutSeconds : DEFAULT_CONFIG.pushTimeoutSeconds,
      dryRun: pc.dryRun === true,
      nudgeEnabled: pc.nudgeEnabled !== false,
      nudgeIntervalMinutes: typeof pc.nudgeIntervalMinutes === "number" && pc.nudgeIntervalMinutes > 0 ? pc.nudgeIntervalMinutes : DEFAULT_CONFIG.nudgeIntervalMinutes,
      nudgeInitialDelaySeconds: typeof pc.nudgeInitialDelaySeconds === "number" && pc.nudgeInitialDelaySeconds >= 0 ? pc.nudgeInitialDelaySeconds : DEFAULT_CONFIG.nudgeInitialDelaySeconds,
      reflectorEnabled: pc.reflectorEnabled !== false,
      pushRoute: pc.pushRoute === "cli" ? "cli" : "api",
      verdictTimeoutSeconds: typeof pc.verdictTimeoutSeconds === "number" && pc.verdictTimeoutSeconds > 0 ? pc.verdictTimeoutSeconds : DEFAULT_CONFIG.verdictTimeoutSeconds,
      minPushIntervalSeconds: typeof pc.minPushIntervalSeconds === "number" && pc.minPushIntervalSeconds >= 0 ? pc.minPushIntervalSeconds : DEFAULT_CONFIG.minPushIntervalSeconds,
      idleWakeMinutes: typeof pc.idleWakeMinutes === "number" && pc.idleWakeMinutes > 0 ? pc.idleWakeMinutes : DEFAULT_CONFIG.idleWakeMinutes,
      safetyWakeMinutes: typeof pc.safetyWakeMinutes === "number" && pc.safetyWakeMinutes > 0 ? pc.safetyWakeMinutes : DEFAULT_CONFIG.safetyWakeMinutes,
      boardPollMinutes: typeof pc.boardPollMinutes === "number" && pc.boardPollMinutes > 0 ? pc.boardPollMinutes : DEFAULT_CONFIG.boardPollMinutes,
      charters: parseCharters(pc.charters),
      ownerSenderIds: Array.isArray(pc.ownerSenderIds)
        ? pc.ownerSenderIds.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim())
        : [],
      dailyRequestBudget: typeof pc.dailyRequestBudget === "number" && pc.dailyRequestBudget > 0 ? pc.dailyRequestBudget : DEFAULT_CONFIG.dailyRequestBudget,
    };
    const enabledAgents = new Set(
      (Array.isArray(pc.enabledAgents) ? pc.enabledAgents : []).filter((a): a is string => typeof a === "string" && !!a.trim()),
    );
    const dbPath =
      typeof pc.dbPath === "string" && pc.dbPath.trim()
        ? pc.dbPath.trim()
        : join(resolveStateDir(), "goal.db");

    let db: DatabaseSync | null = null;
    const getDb = (): DatabaseSync => {
      if (!db) db = openRegistry(dbPath);
      return db;
    };

    log(`started (judgeModel=${cfg.judgeModel}, judgeFallbacks=[${cfg.judgeFallbackModels.length > 0 ? cfg.judgeFallbackModels.join(",") : DEFAULT_CONFIG.judgeModel}], db=${dbPath}, dryRun=${cfg.dryRun}, enabledAgents=${enabledAgents.size ? [...enabledAgents].join(",") : "all"})`);

    // API probe + wiring (2026-11-19): the in-process rework (API pushes +
    // the reflector session) depends on api.session.workflow.scheduleSessionTurn
    // being reachable from THIS plugin's registration api object. Feature-
    // detect and log it at every start; the rest of the rework keys off
    // this result. If it is ever NOT reachable, pushes fall back to the
    // CLI route and the reflector is disabled (both logged, never silent).
    const workflowApi = (api as unknown as {
      session?: {
        workflow?: {
          scheduleSessionTurn?: (params: Record<string, unknown>) => Promise<unknown>;
          enqueueNextTurnInjection?: unknown;
          steerActiveRun?: unknown;
        };
      };
    }).session?.workflow;
    const scheduleSessionTurnRaw = workflowApi?.scheduleSessionTurn;
    const workflowReachable = typeof scheduleSessionTurnRaw === "function";
    log(
      `workflow api probe: session.workflow=${workflowApi ? "present" : "ABSENT"}, ` +
      `scheduleSessionTurn=${workflowReachable ? "REACHABLE" : "NOT REACHABLE"}, ` +
      `enqueueNextTurnInjection=${typeof workflowApi?.enqueueNextTurnInjection === "function" ? "function" : "missing"}, ` +
      `steerActiveRun=${typeof workflowApi?.steerActiveRun === "function" ? "function" : "missing"}`,
    );
    const scheduleTurn: ScheduleTurnFn | undefined = workflowReachable
      ? async ({ agentId, sessionKey, message }) => {
          // Retry on a null handle: core silently refuses the call when
          // this registration's lifecycle authority is momentarily not the
          // committing generation (the gateway registers this plugin
          // several times; authority flips between them during startup
          // and registry rebuilds). Observed 2026-11-19: first attempt
          // returned no handle, a retry ~5s later succeeded.
          let lastDetail = "scheduleSessionTurn returned no job handle";
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              const handle = await scheduleSessionTurnRaw!.call(workflowApi, {
                sessionKey,
                message,
                agentId: agentId || undefined,
                delayMs: 0,
                tag: "goal-plugin",
                deliveryMode: "announce", // core 2026.11.2: "none" breaks cron turns in channel-bound sessions (plugin delivery capability is no longer active); announce is the supervisor-proven mode
                name: "goal-plugin",
              });
              if (handle) return { ok: true, detail: "turn scheduled via api.session.workflow" };
            } catch (err) {
              lastDetail = `scheduleSessionTurn threw: ${err instanceof Error ? err.message : String(err)}`;
            }
            if (attempt < 3) await new Promise((r) => setTimeout(r, 5_000));
          }
          return { ok: false, detail: lastDetail };
        }
      : undefined;
    // Effective modes: the configured route/mode, degraded only when the
    // API is missing (logged above and again here — never silent).
    const pushRoute: "api" | "cli" = cfg.pushRoute === "api" && workflowReachable ? "api" : "cli";
    if (cfg.pushRoute === "api" && !workflowReachable) {
      log("workflow api unavailable: pushes fall back to the CLI route");
    }
    const reflectorActive = cfg.reflectorEnabled && workflowReachable;
    if (cfg.reflectorEnabled && !workflowReachable) {
      log("workflow api unavailable: reflector disabled — one-shot judge path remains in effect");
    }
    log(`routes: push=${pushRoute}, reflector=${reflectorActive ? "on" : "off"}, verdictTimeout=${cfg.verdictTimeoutSeconds}s`);
    // Charter coverage is a static invariant (TDD §1): ensure on startup
    // here, and again in every sweeper cycle. No model call either time, so
    // quota and transcript quality cannot break it.
    if (cfg.charters.length > 0) {
      try {
        ensureCharters(getDb(), cfg.charters, log);
        log(`charter: ${cfg.charters.length} charter(s) ensured at startup (${cfg.charters.map((c) => c.agentId).join(", ")}); workers/personal agents get no rows`);
      } catch (err) {
        log(`charter: startup ensure failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const makePushOpts = (): PushOptions => ({
      cliPath: cfg.cliPath,
      timeoutSeconds: cfg.pushTimeoutSeconds,
      route: pushRoute,
      scheduleTurn,
    });

    // NOTE: the `goal` tool is NOT registered here. A tool registered at
    // runtime with api.registerTool inside a definePluginEntry is never
    // exposed to agents — the runtime only builds agents' tool lists from
    // tools declared via defineToolPlugin (the metadata attached to the
    // entry). The `goal` tool lives in the sibling `goal-tool` plugin
    // (defineToolPlugin). This plugin only runs the turn-end hook.

    // ---- periodic driver + worker-end resume ----
    // The turn-end judge only fires when the goal's own session ends a
    // turn. A goal parked in waiting/subagents — or an idle session —
    // never produces that event, so the loop stalls silently (the
    // 2026-11-18 freeze: a goal sat waiting/subagents for a day while
    // its workers finished). This driver is the plugin-level push:
    // every nudgeIntervalMinutes it scans ALL goals in the registry
    // (any agent, any session) and pushes each non-complete goal's
    // owning session with the current state. If a goal is parked on
    // subagents and every linked item is terminal, the driver first
    // resumes it (same state transition as the plugin's resume action),
    // then pushes. Only a human pause (pausedBy="human") is left alone;
    // a legacy plugin pause is resumed, because the plugin no longer
    // pauses goals at all (2026-12-18). There is no external supervisor
    // cron: this scan, the 20s sweeper and the turn-end hook are the
    // whole loop, and every stop path leaves a durable wake on the row.
    const driverPushOpts: PushOptions = makePushOpts();
    // This gateway registers the plugin more than once in the same
    // process, so the driver's guards live on globalThis — shared across
    // registrations. Without this, each registration would run its own
    // scan and push the same goal once per registration.
    const driverLocks = ((globalThis as unknown as {
      __goalDriverLocks?: { inFlight: Set<string>; scanning: boolean };
    }).__goalDriverLocks ??= { inFlight: new Set<string>(), scanning: false });
    const nudgeInFlight = driverLocks.inFlight;

    const resumeGoal = (goal: GoalRow, reason = "Resumed by the goal driver: the waited-on linked work is terminal."): GoalRow => {
      const resumed: GoalRow = {
        ...goal,
        status: "active",
        waitingOn: "",
        waitingReason: "",
        waitingUntil: 0,
        lastReason: reason,
        updatedAt: Date.now(),
      };
      saveGoal(getDb(), resumed);
      return resumed;
    };

    const nudgeGoal = async (goal: GoalRow, mode: "periodic" | "worker-ended"): Promise<void> => {
      if (nudgeInFlight.has(goal.sessionKey)) return;
      // A reflector evaluation is in flight for this goal — its verdict
      // (or the timeout fallback) drives the next step; a nudge now would
      // double-push the session.
      if (goal.pendingEval) return;
      nudgeInFlight.add(goal.sessionKey);
      try {
        const linked = await checkLinkedWork(
          goal.milestone?.linkedTaskIds?.length ? goal.milestone.linkedTaskIds : goal.linkedTaskIds, 30_000);
        const parkedOnSubagents = goal.status === "waiting" && goal.waitingOn === "subagents";
        const terminal = allLinkedTerminal(linked);
        // A timed (seconds) wait is a promise the agent made to itself.
        // Unexpired: respect it — do not push into the wait. Expired: the
        // wait is over; resume mechanically here, because the turn-end
        // path only clears an expired wait when the session ends a turn,
        // and a session jammed by long runs may not end one for hours
        // (2026-11-19 audit: goal sat waiting/seconds 2h15m past expiry).
        const waitingSeconds = goal.status === "waiting" && goal.waitingOn === "seconds";
        const waitExpired = waitingSeconds && goal.waitingUntil > 0 && Date.now() >= goal.waitingUntil;
        if (waitingSeconds && !waitExpired) return;
        if (mode === "worker-ended" && !terminal && !waitExpired) return;
        let current = goal;
        let resumed = false;
        if (parkedOnSubagents && terminal) {
          current = resumeGoal(goal);
          resumed = true;
        } else if (waitExpired) {
          current = resumeGoal(goal, "Resumed by the goal driver: the timed (seconds) wait expired.");
          resumed = true;
        }
        if (cfg.dryRun) {
          log(`driver: [dry-run] would nudge ${goal.sessionKey} (mode=${mode}, status=${current.status}, resumed=${resumed})`);
          return;
        }
        const prompt = buildNudgePrompt(current, linked, {
          wake: resumed ? "resumed" : mode === "worker-ended" ? "linked-work-terminal" : "periodic",
          rejectedClaim: detectBlockerClaim(current.lastResponseSnippet) || undefined,
        });
        const result = await pushOrSchedule(getDb(), current, current.agentId, prompt, cfg, driverPushOpts,
          { reason: `driver nudge (${mode})` });
        log(`driver: ${result.action} ${goal.sessionKey} (mode=${mode}, status=${current.status}, turns=${current.turnsUsed}/${current.maxTurns}): ${result.reason}`);
      } catch (err) {
        log(`driver: nudge error for ${goal.sessionKey}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        nudgeInFlight.delete(goal.sessionKey);
      }
    };

    const isIdle = (goal: GoalRow): boolean =>
      Date.now() - Math.max(goal.updatedAt || 0, goal.lastPushAt || 0) > cfg.idleWakeMinutes * 60_000;

    const scanAllGoals = async (trigger: string): Promise<void> => {
      if (driverLocks.scanning) return;
      driverLocks.scanning = true;
      try {
        const goals = listGoals(getDb());
        for (const goal of goals) {
          if (goal.status === "done" || goal.status === "cancelled") continue;
          if (enabledAgents.size > 0 && !enabledAgents.has(goal.agentId)) continue;
          if (goal.sessionKey.startsWith("cron_") || isReflectorSession(goal.sessionKey)) continue;
          if (goal.status === "paused") {
            if (goal.pausedBy === "human") {
              log(`driver: skipping human-paused goal in ${goal.sessionKey} (${trigger})`);
              continue;
            }
            // Legacy plugin pause (stall/budget/judge outage, pre-2026-12-18).
            // The plugin never pauses now, so resuming is the whole fix.
            goal.status = "active";
            goal.consecutiveTransportFailures = 0;
            saveGoal(getDb(), goal);
            log(`driver: resumed legacy plugin pause for ${goal.sessionKey}: ${(goal.lastReason || "").slice(0, 160)}`);
          }
          if (goal.pendingEval) continue; // the eval (or its timeout) drives next
          // A future wake owns this goal; a due wake is the sweeper's job.
          if (goal.nextWakeAt > Date.now()) continue;
          // Event-driven rework (2026-12-23): the periodic driver scan no
          // longer pushes ACTIVE goals at all. Turn-end reactions, the
          // sweeper's event wakes (directive, board change) and the 12h
          // safety wake own them; a 10-minute polling nudge on top was
          // the quota burn this rework removes. The driver still resumes
          // waiting goals whose linked work went terminal, and the
          // initial (post-restart) scan still pushes stopped goals.
          if (goal.status === "active" && trigger === "periodic") continue;
          if (goal.status === "active" && trigger !== "initial" && !isIdle(goal)) {
            // Mid-turn or just pushed. The turn-end hook reacts the moment
            // the turn ends; scanning must not queue a second turn.
            continue;
          }
          // initial = gateway just (re)started: in-flight turns died with
          // it, so an active goal with no pending eval and no future wake
          // is stopped by definition and gets pushed now (the minimum
          // push interval still applies inside pushOrSchedule).
          await nudgeGoal(goal, "periodic");
        }
      } catch {
        // The driver must never break the gateway.
      } finally {
        driverLocks.scanning = false;
      }
    };

    // Called from the turn-end hook: a run just ended in
    // `workerSessionKey`. If that run belongs to an agent whose goal is
    // parked on subagents, give the driver a chance to resume + push the
    // goal's own main session (it acts only when the linked work is
    // terminal).
    const maybeResumeOnWorkerEnd = async (workerSessionKey: string, workerAgentId: string): Promise<void> => {
      try {
        if (!cfg.nudgeEnabled || !workerAgentId) return;
        const siblings = listGoals(getDb()).filter(
          (g) =>
            g.agentId === workerAgentId &&
            g.sessionKey !== workerSessionKey &&
            g.status === "waiting" &&
            g.waitingOn === "subagents",
        );
        for (const goal of siblings) {
          await nudgeGoal(goal, "worker-ended");
        }
      } catch {
        // Observation must never break a run.
      }
    };

    if (cfg.nudgeEnabled) {
      const intervalMs = Math.max(1, cfg.nudgeIntervalMinutes) * 60_000;
      const initialDelayMs = Math.max(0, cfg.nudgeInitialDelaySeconds) * 1000;
      const driverTimer = setInterval(() => {
        void scanAllGoals("periodic");
      }, intervalMs);
      (driverTimer as unknown as { unref?: () => void }).unref?.();
      const initialTimer = setTimeout(() => {
        void scanAllGoals("initial");
      }, initialDelayMs);
      (initialTimer as unknown as { unref?: () => void }).unref?.();
      log(`driver: nudge enabled (every ${cfg.nudgeIntervalMinutes} min, first scan in ${cfg.nudgeInitialDelaySeconds}s)`);
    }

    // ---- reflector: dispatch evaluations, apply verdicts, fall back ----
    // The reflector is a standing session per agent
    // (agent:<agentId>:goal-reflect). The plugin sends it evaluations via
    // scheduleSessionTurn; the reflector rules with the goal tool's
    // verdict action; the plugin applies the verdict when the reflector's
    // turn ends. Status transitions happen ONLY in applyReflectorOutcome
    // (and the legacy paths when the reflector is off) — never in the
    // working agent's own tool call. State shared across this process's
    // plugin registrations lives on globalThis, like the driver locks.
    const reflectorState = ((globalThis as unknown as {
      __goalReflectorState?: { seeded: Set<string>; dispatching: Set<string>; sweeping: boolean; sweeperStarted: boolean; lastEvalSig: Map<string, string> };
    }).__goalReflectorState ??= { seeded: new Set<string>(), dispatching: new Set<string>(), sweeping: false, sweeperStarted: false, lastEvalSig: new Map<string, string>() });
    // Board-poll throttle (2026-12-23 event wakes): last snapshot check
    // per agent, in memory — a restart costs at most one early re-check.
    const boardPollState = ((globalThis as unknown as {
      __goalBoardPollState?: { lastCheck: Map<string, number> };
    }).__goalBoardPollState ??= { lastCheck: new Map<string, number>() });

    const judgeOptsFor = (agentId: string): JudgeOptions => ({
      agentId,
      judgeModel: cfg.judgeModel,
      // A configured judge model that 429s must never strand a verdict:
      // with no explicit fallback list, the built-in default judge model
      // (Super-VL free) is always second in line. judgeGoal de-duplicates.
      fallbackModels: cfg.judgeFallbackModels.length > 0 ? cfg.judgeFallbackModels : [DEFAULT_CONFIG.judgeModel],
      cliPath: cfg.cliPath,
      timeoutMs: cfg.judgeTimeoutMs,
    });

    /**
     * No-change gate for turn-end evaluations (2026-12-11: the "nothing
     * dispatchable" noise). The reflector judged the goal on every turn-end
     * and appended a near-identical "blocked — Not done — nothing
     * dispatchable" verdict each time, even when nothing had changed since
     * the last evaluation; the loop then repeated that verdict to the owner
     * hourly. A turn-end evaluation whose inputs are identical to the last
     * dispatched one is skipped entirely — no reflector turn, no judge call,
     * no verdict, no entry. Wait/complete requests are NEVER gated: an
     * explicit agent request is always judged. The signature lives only in
     * memory (a gateway restart costs at most one redundant evaluation).
     * The response is normalized (URLs, dates, times and long digit runs
     * such as run ids stripped) so templated no-change tick summaries match;
     * wording that actually differs still changes the signature.
     */
    const normalizeEvalText = (s: string): string =>
      s
        .toLowerCase()
        .replace(/https?:\/\/\S+/g, " ")
        .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
        .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, " ")
        .replace(/\b\d{6,}\b/g, " ")
        .replace(/[^a-z0-9]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    const evalSig = (goal: GoalRow, linked: LinkedItemState[], text: string): string =>
      JSON.stringify({
        status: goal.status,
        turns: goal.turnsUsed,
        waitingOn: goal.waitingOn,
        waitingUntil: goal.waitingUntil,
        waitingReason: goal.waitingReason,
        pendingHuman: goal.pendingHumanDecisions,
        lastVerdict: goal.lastVerdict,
        lastReason: goal.lastReason,
        linked: linked.map((s) => `${s.id}:${s.state}:${s.detail ?? ""}`),
        text: normalizeEvalText(text),
      });

    /** Send an evaluation of `goal` into the agent's reflector session. */
    const dispatchEval = async (
      goal: GoalRow,
      kind: "turn-end" | "wait" | "complete" | "milestone",
      payload: { response?: string; claim?: string },
    ): Promise<"dispatched" | "queued" | "duplicate" | "unavailable"> => {
      if (!reflectorActive || !scheduleTurn) return "unavailable";
      // Hard gates (2026-12-22): a reflector eval is a model call. While
      // the goal is quota-parked or at its daily budget, dispatch nothing
      // — the caller leaves the work pending and the reset/day-roll wake
      // retries it. Returning "queued" without recording a pendingEval
      // keeps the sweeper from spinning on a row it cannot dispatch.
      if (goal.quotaBlockedUntil > Date.now()) return "queued";
      if (budgetState(goal, cfg.dailyRequestBudget).atBudget) return "queued";
      if (reflectorState.dispatching.has(goal.sessionKey)) return "queued";
      reflectorState.dispatching.add(goal.sessionKey);
      try {
        const linked = await checkLinkedWork(
          goal.milestone?.linkedTaskIds?.length ? goal.milestone.linkedTaskIds : goal.linkedTaskIds, 30_000);
        // Live board snapshot, fetched statically: the reflector's
        // independence comes from its inputs (TDD §5).
        const board = goal.repo ? await fetchBoardSnapshot(goal.repo) : null;
        // No-change gate (turn-end only): identical inputs to the last
        // dispatched evaluation mean the verdict would be identical.
        // Skipping here sets no pendingEval, so the sweeper has nothing to
        // re-dispatch and the one-shot fallback never runs.
        let sig: string | null = null;
        if (kind === "turn-end") {
          sig = evalSig(goal, linked, payload.response ?? "");
          if (reflectorState.lastEvalSig.get(goal.sessionKey) === sig) {
            log(`reflector: duplicate turn-end eval for ${goal.sessionKey} (inputs unchanged since last eval) — caller escalates instead of stopping`);
            return "duplicate";
          }
        }
        const evalId = randomUUID();
        const seeded = !reflectorState.seeded.has(goal.agentId);
        const prompt = buildReflectorPrompt({
          evalId,
          targetSessionKey: goal.sessionKey,
          goal,
          kind,
          claim: payload.claim,
          response: payload.response,
          linkedStates: linked,
          boardBlock: boardSnapshotBlock(board),
          seeded,
        });
        const withEval: GoalRow = {
          ...goal,
          pendingEval: {
            evalId,
            kind,
            dispatchedAt: 0,
            queuedAt: Date.now(),
            response: (payload.response ?? payload.claim ?? "").slice(0, 4000),
          },
        };
        saveGoal(getDb(), withEval);
        const r = await scheduleTurn({
          agentId: goal.agentId,
          sessionKey: reflectorSessionKey(goal.agentId),
          message: prompt,
        });
        if (!r.ok) {
          // Keep the eval QUEUED on the row: this instance may be unable
          // to commit workflow side effects (core ties scheduleSessionTurn
          // to the committing registry generation, and the gateway
          // registers this plugin several times), while the pending
          // sweeper in the committing instance re-dispatches from the
          // row. Dropping the eval here silently downgraded turn-end
          // grading to the one-shot judge (observed 2026-11-19).
          // A daily-quota failure parks the goal in code (2026-12-22):
          // every later push/eval/judge path checks quotaBlockedUntil.
          if (isDailyQuotaError(r.detail)) {
            withEval.quotaBlockedUntil = Math.max(withEval.quotaBlockedUntil, nextQuotaReset());
            saveGoal(getDb(), withEval);
            log(`reflector: ${goal.sessionKey} quota-parked until ${new Date(withEval.quotaBlockedUntil).toISOString()} (dispatch hit the daily quota)`);
          }
          log(`reflector: dispatch queued for ${goal.sessionKey} (kind=${kind}): ${r.detail}`);
          return "queued";
        }
        const curOk = getGoal(getDb(), goal.sessionKey);
        if (curOk?.pendingEval?.evalId === evalId) {
          curOk.pendingEval = { ...curOk.pendingEval, dispatchedAt: Date.now() };
          curOk.lastLinkedSig = linked.map((i) => `${i.id}:${i.state}`).join(",");
          chargeBudget(curOk);
          saveGoal(getDb(), curOk);
        }
        reflectorState.seeded.add(goal.agentId);
        // Record the signature only on a successful dispatch: if the
        // schedule failed, the eval stays queued for the sweeper and must
        // be retried, not gated as a duplicate.
        if (sig !== null) reflectorState.lastEvalSig.set(goal.sessionKey, sig);
        log(`reflector: dispatched ${kind} eval ${evalId} for ${goal.sessionKey} -> ${reflectorSessionKey(goal.agentId)}`);
        return "dispatched";
      } catch (err) {
        log(`reflector: dispatch error for ${goal.sessionKey}: ${err instanceof Error ? err.message : String(err)}`);
        return "queued";
      } finally {
        reflectorState.dispatching.delete(goal.sessionKey);
      }
    };

    /**
     * Apply a reflector outcome to a goal with a pending evaluation. This
     * is the ONLY place reflector verdicts change goal status: turn-end
     * verdicts go through applyTurnVerdict (the same code the one-shot
     * judge path uses); wait/complete requests flip only on approval,
     * and a denial is recorded on the row and pushed back into the
     * agent's own session. A null verdict (the reflector ended without
     * ruling) is treated as continue / deny — never done, never parked.
     */
    const applyReflectorOutcome = async (goalIn: GoalRow, verdict: ReflectorVerdict | null): Promise<void> => {
      const db = getDb();
      const goal = getGoal(db, goalIn.sessionKey);
      if (!goal?.pendingEval) return;
      const pending = goal.pendingEval;
      const kind = pending.kind;
      if (kind === "milestone" && !verdict && !pending.awaitingLateUntil) {
        goal.pendingEval = { ...pending, awaitingLateUntil: Date.now() + 10 * 60_000 };
        saveGoal(db, goal);
        log(`reflector: no milestone verdict yet for ${goal.sessionKey} — holding eval open 10m for a late verdict`);
        return;
      }
      if (kind === "milestone") {
        goal.pendingEval = null;
        if (goal.milestone?.status !== "proposed") { saveGoal(db, goal); return; }
        if (!verdict) {
          // Reflector never ruled: static code already verified the issues
          // exist and are open, so the milestone sticks rather than leaving
          // the agent milestone-less. Recorded as such, never silent.
          goal.milestone = { ...goal.milestone, status: "active", validatedAt: Date.now() };
          addGoalEntry(goal, "milestone active (static fallback)", "The reflector returned no verdict within the grace window; static issue checks had passed, so the milestone activated without it.");
          saveGoal(db, goal);
          log(`reflector: milestone for ${goal.sessionKey} activated by static fallback (no verdict)`);
          return;
        }
        addGoalEntry(goal, "reflector verdict (milestone)", `${verdict.decision ?? verdict.verdict} — ${verdict.reason}`);
        if (verdict.decision === "deny") {
          const title = goal.milestone.title;
          goal.milestone = null; goal.linkedTaskIds = [];
          goal.lastDenial = `milestone "${title}" denied by the reflector: ${verdict.reason}`;
          saveGoal(db, goal);
          log(`reflector: milestone DENIED for ${goal.sessionKey}: ${verdict.reason}`);
          if (!cfg.dryRun) {
            const r = await pushOrSchedule(db, goal, goal.agentId,
              `[goal plugin] Your proposed milestone was DENIED against the live board. ${verdict.reason}\nPropose the corrected milestone in this turn, linked to the real open issues, then start it.`,
              cfg, makePushOpts(), { reason: "milestone denial" });
            log(`reflector: milestone denial ${r.action} for ${goal.sessionKey}`);
          }
          return;
        }
        goal.milestone = { ...goal.milestone, status: "active", validatedAt: Date.now() };
        saveGoal(db, goal);
        log(`reflector: milestone APPROVED for ${goal.sessionKey}: ${goal.milestone.title}`);
        return;
      }
      if (kind !== "turn-end" && !goal.pendingRequest) {
        // The request was already resolved by another path; just close
        // out the evaluation record.
        goal.pendingEval = null;
        saveGoal(db, goal);
        return;
      }
      if (!verdict && !pending.awaitingLateUntil) {
        // The reflector's turn ended with no verdict recorded. Do NOT
        // synthesize a continue yet: on 2026-12-14 the reflector was
        // still thinking (model timeout + switch mid-eval), its verdict
        // call then hit "no evaluation is in flight", and the synthetic
        // continues charged turns until the goal paused at 20/20. Keep
        // the eval open for a late verdict; the sweeper finalizes it
        // as a no-charge transport failure when the grace expires.
        goal.pendingEval = { ...pending, awaitingLateUntil: Date.now() + 10 * 60_000 };
        saveGoal(db, goal);
        log(`reflector: no verdict yet for ${goal.sessionKey} (${kind} eval ${pending.evalId}) — holding eval open 10m for a late verdict`);
        return;
      }
      const synthetic = !verdict;
      const v: ReflectorVerdict = verdict ?? {
        verdict: "continue",
        reason: "reflector returned no verdict — treated as continue (never done, never parked)",
        at: Date.now(),
      };
      addGoalEntry(goal, `reflector verdict (${kind})`, `${v.verdict}${v.decision ? ` / ${v.decision}` : ""} — ${v.reason}`);
      if (kind === "turn-end") {
        goal.pendingEval = null;
        saveGoal(db, goal);
        if (goal.status !== "active") {
          log(`reflector: turn-end verdict for ${goal.sessionKey} not applied — goal is ${goal.status}`);
          if (goal.status === "waiting" && !goal.nextWakeAt) {
            scheduleWake(goal, goal.waitingUntil && goal.waitingOn === "seconds" ? goal.waitingUntil : Date.now() + 30 * 60_000,
              "wait re-check (verdict arrived while parked)");
            saveGoal(db, goal);
          }
          return;
        }
        const judge: TurnJudgeResult = {
          verdict: v.verdict,
          reason: v.reason,
          parseFailed: false,
          // A synthetic no-verdict continue is a transport failure of
          // the grading path, not agent progress: it must not charge a
          // turn or pause the goal at the turn cap (2026-12-14 burn).
          transportFailed: synthetic,
          blocker: v.blocker,
          humanCategory: v.humanCategory,
          humanDecision: v.humanDecision,
          waitForSeconds: v.waitForSeconds,
        };
        const decision = await applyTurnVerdict(db, goal, goal.agentId, pending.response, judge, cfg, makePushOpts());
        log(`reflector: turn-end verdict applied for ${goal.sessionKey}: ${decision.action} (verdict=${v.verdict}): ${decision.reason}`);
        return;
      }
      // wait / complete requests.
      const req = goal.pendingRequest!;
      goal.pendingEval = null;
      goal.pendingRequest = null;
      const approved =
        kind === "complete"
          ? v.decision === "approve" || (v.decision === undefined && v.verdict === "done")
          : v.decision === "approve" || (v.decision === undefined && v.verdict === "wait");
      if (approved) {
        if (kind === "complete") {
          // Static code has the last word even over an approval: linked
          // work may have reopened while the reflector was thinking.
          const gate = await staticDoneGate(goal, `${v.reason}\n${req.reason}`);
          if (!gate.ok) {
            goal.lastDenial = `complete approved by the reflector but rejected by static code: ${gate.reason}`;
            saveGoal(db, goal);
            log(`reflector: completion approval OVERTURNED by static code for ${goal.sessionKey}: ${gate.reason}`);
            if (!cfg.dryRun) await pushOrSchedule(db, goal, goal.agentId,
              `[goal plugin] Static code rejected the completion: ${gate.reason}. The goal stays active.`,
              cfg, makePushOpts(), { reason: "static done gate" });
            return;
          }
          if (goal.source === "charter") {
            const doneTitle = goal.milestone?.title ?? "milestone";
            addGoalEntry(goal, "milestone done", `${doneTitle} — ${gate.reason}. Reflector: ${v.reason}`);
            goal.milestone = null; goal.linkedTaskIds = []; goal.lastLinkedSig = "";
            goal.lastVerdict = "done"; goal.lastReason = v.reason; goal.consecutiveStalled = 0;
            saveGoal(db, goal);
            log(`reflector: milestone completion APPROVED for ${goal.sessionKey} (${doneTitle}); objective stays open`);
            if (!cfg.dryRun) {
              const r = await pushOrSchedule(db, goal, goal.agentId,
                `[goal plugin] Milestone done: "${doneTitle}" — ${gate.reason}.\nThe charter objective does not complete with it: ${goal.goal}\nPropose the NEXT milestone from the live board in this turn, then start it.`,
                cfg, makePushOpts(), { reason: "milestone done — next milestone" });
              log(`reflector: next-milestone ${r.action} for ${goal.sessionKey}`);
            }
            return;
          }
          goal.status = "done";
          goal.lastVerdict = "done";
          goal.lastReason = v.reason;
          saveGoal(db, goal);
          log(`reflector: completion APPROVED for ${goal.sessionKey}: ${v.reason}`);
        } else {
          applyWaitRequest(goal, req);
          goal.lastVerdict = "wait";
          goal.lastReason = v.reason;
          saveGoal(db, goal);
          log(`reflector: wait APPROVED for ${goal.sessionKey} (on=${req.on}): ${v.reason}`);
        }
        return;
      }
      // Denied: the goal stays active; the denial is recorded on the row
      // (nudges quote it) and pushed back into the agent's own session.
      goal.lastDenial = `${kind} request denied by the reflector: ${v.reason}`;
      if (kind === "complete") {
        goal.lastVerdict = v.verdict;
        goal.lastReason = v.reason;
      }
      saveGoal(db, goal);
      log(`reflector: ${kind} request DENIED for ${goal.sessionKey}: ${v.reason}`);
      if (!cfg.dryRun) {
        const text =
          `[goal plugin] Your ${kind} request was DENIED by the reflector. ${v.reason}\n` +
          `The goal stays active. Act on the evidence above in this turn — do not re-ask the same ${kind} claim.`;
        const r = await pushOrSchedule(db, goal, goal.agentId, text, cfg, makePushOpts(),
          { reason: `${kind} denial` });
        log(`reflector: denial ${r.action} for ${goal.sessionKey}: ${r.reason}`);
      }
    };

    /** Resolve a pending wait/complete request with the one-shot judge (reflector off / timed out). */
    const resolveRequestWithJudge = async (goalIn: GoalRow): Promise<void> => {
      const db = getDb();
      let goal = getGoal(db, goalIn.sessionKey);
      if (!goal?.pendingRequest || goal.pendingEval) return;
      // Defer to the reflector while the request is fresh: dispatch can
      // fail in a plugin instance whose registry generation cannot commit
      // workflow side effects, while another instance's sweeper dispatches
      // successfully seconds later. An immediate fallback races that
      // dispatch — and once overwrote a live reflector eval (2026-11-19).
      // The sweeper re-enters here after the grace window.
      if (reflectorActive && Date.now() - (goal.pendingRequest.requestedAt || 0) < 90_000) return;
      // Hard gates (2026-12-22): the one-shot judge is a model call too.
      // Quota-parked or at-budget: leave the request pending; the
      // reset/day-roll wake retries it.
      if (goal.quotaBlockedUntil > Date.now()) return;
      if (budgetState(goal, cfg.dailyRequestBudget).atBudget) return;
      const req = goal.pendingRequest;
      // Mechanical evidence gate (static evidence first, then the judge):
      // a wait/complete request can never be approved while linked work is
      // not terminal. The one-shot judge receives no live evidence, so
      // without this gate it approves parks against open issues on claim
      // text alone (observed 2026-11-19: wait approved while
      // VibeTechnologies/AgentPod#6225 was still open).
      const completeGate = req.kind === "complete" ? await staticDoneGate(goal, req.reason) : null;
      if (req.kind === "complete" && completeGate && !completeGate.ok) {
        const synthetic: ReflectorVerdict = { verdict: "continue", reason: completeGate.reason, decision: "deny", at: Date.now() };
        goal.pendingEval = { evalId: `fallback-${Date.now()}`, kind: req.kind, dispatchedAt: Date.now(), response: req.reason, verdict: synthetic };
        saveGoal(getDb(), goal);
        await applyReflectorOutcome(goal, synthetic);
        return;
      }
      if (req.kind !== "complete" && goal.linkedTaskIds.length > 0) {
        const linked = await checkLinkedWork(goal.linkedTaskIds, 30_000);
        if (!allLinkedTerminal(linked)) {
          const openItems = linked
            .filter((i) => i.state !== "closed")
            .map((i) => `${i.id} (${i.state})`)
            .join(", ");
          const synthetic: ReflectorVerdict = {
            verdict: "continue",
            reason: `validation fallback (mechanical evidence): linked work is not terminal - ${openItems}. A ${req.kind} request cannot be approved while linked work is open.`,
            decision: "deny",
            at: Date.now(),
          };
          goal.pendingEval = {
            evalId: `fallback-${Date.now()}`,
            kind: req.kind,
            dispatchedAt: Date.now(),
            response: req.reason,
            verdict: synthetic,
          };
          saveGoal(db, goal);
          await applyReflectorOutcome(goal, synthetic);
          return;
        }
      }
      chargeBudget(goal, getDb());
      const judge = await judgeGoal(
        {
          goal: goal.goal,
          response: req.reason,
          acceptanceCriteria: goal.acceptanceCriteria,
          verification: goal.verification,
          userAsk: goal.userAsk,
          subgoals: goal.subgoals,
          evidence: req.kind === "complete" ? req.reason : undefined,
        },
        judgeOptsFor(goal.agentId),
      );
      // Race guard: while the judge ran, a reflector evaluation may have
      // been dispatched or the request may already be resolved. Never
      // overwrite a live reflector eval with the fallback verdict.
      const fresh = getGoal(db, goalIn.sessionKey);
      if (!fresh?.pendingRequest || (fresh.pendingEval && !String(fresh.pendingEval.evalId).startsWith("fallback-"))) return;
      goal = fresh;
      const synthetic: ReflectorVerdict = {
        verdict: judge.verdict,
        reason: `one-shot judge fallback: ${judge.reason}`,

        decision:
          req.kind === "complete"
            ? judge.verdict === "done"
              ? "approve"
              : "deny"
            : judge.verdict === "wait"
              ? "approve"
              : "deny",
        blocker: judge.blocker,
        humanCategory: judge.humanCategory,
        humanDecision: judge.humanDecision,
        waitForSeconds: judge.waitForSeconds,
        at: Date.now(),
      };
      if (judge.transportFailed) {
        // The fallback itself is unreachable: deny the state change (the
        // goal stays active and driven) rather than stranding the request.
        synthetic.decision = "deny";
        synthetic.reason = `validation fallback unavailable (judge transport failed: ${judge.reason}) — request denied, goal stays active`;
      }
      goal.pendingEval = {
        evalId: `fallback-${Date.now()}`,
        kind: req.kind,
        dispatchedAt: Date.now(),
        response: req.reason,
        verdict: synthetic,
      };
      saveGoal(db, goal);
      await applyReflectorOutcome(goal, synthetic);
    };

    /** Resolve a timed-out turn-end evaluation with the synchronous judge path. */
    const resolveTurnEndWithJudge = async (goalIn: GoalRow): Promise<void> => {
      const db = getDb();
      const goal = getGoal(db, goalIn.sessionKey);
      if (!goal?.pendingEval || goal.pendingEval.kind !== "turn-end") return;
      const response = goal.pendingEval.response;
      goal.pendingEval = null;
      saveGoal(db, goal);
      const decision = await evaluateTurnEnd(db, goal.sessionKey, goal.agentId, response, cfg, judgeOptsFor(goal.agentId), makePushOpts());
      log(`reflector: turn-end fallback applied for ${goal.sessionKey}: ${decision.action} (${decision.reason})`);
    };

    /**
     * The pending sweeper: verdicts recorded but never applied (a missed
     * reflector agent_end), evaluations past the verdict timeout (one-shot
     * judge fallback), and requests that never got dispatched (a turn that
     * ended before the hook ran, a gateway restart mid-flight).
     */
    const sweepPendings = async (): Promise<void> => {
      if (reflectorState.sweeping) return;
      reflectorState.sweeping = true;
      try {
        // Coverage first, every cycle: a deleted charter row exists again
        // within 20s, with a wake, and no model call involved.
        if (cfg.charters.length > 0) ensureCharters(getDb(), cfg.charters, log);
        const goals = listGoals(getDb());
        for (const goal of goals) {
          if (isReflectorSession(goal.sessionKey) || goal.sessionKey.startsWith("cron_")) continue;
          if (enabledAgents.size > 0 && !enabledAgents.has(goal.agentId)) continue;
          if (goal.pendingEval?.verdict) {
            await applyReflectorOutcome(goal, goal.pendingEval.verdict);
            continue;
          }
          if (goal.pendingEval?.awaitingLateUntil) {
            // Reflector ended with no verdict; eval held open for a
            // late verdict call. Finalize (no-charge) at grace expiry.
            if (Date.now() > goal.pendingEval.awaitingLateUntil) {
              await applyReflectorOutcome(goal, null);
            }
            continue;
          }
          if (goal.pendingEval && !goal.pendingEval.verdict && goal.pendingEval.dispatchedAt === 0) {
            // Queued by an instance that could not schedule it: dispatch
            // from here. If this instance cannot either, the eval stays
            // queued and the timeout below (from queuedAt) still bounds it.
            const pe = goal.pendingEval;
            const claim = getGoal(getDb(), goal.sessionKey)?.pendingRequest?.reason ?? pe.response;
            await dispatchEval(goal, pe.kind, pe.kind === "turn-end" ? { response: pe.response } : { claim });
            continue;
          }
          if (goal.pendingEval) {
            const ageMs = Date.now() - (goal.pendingEval.dispatchedAt || goal.pendingEval.queuedAt || Date.now());
            if (ageMs > cfg.verdictTimeoutSeconds * 1000) {
              log(`reflector: eval for ${goal.sessionKey} timed out after ${Math.round(ageMs / 1000)}s — one-shot judge fallback`);
              if (goal.pendingEval.kind === "milestone") {
                await applyReflectorOutcome(goal, null);
              } else if (goal.pendingEval.kind === "turn-end") {
                await resolveTurnEndWithJudge(goal);
              } else {
                const cur = getGoal(getDb(), goal.sessionKey);
                if (cur?.pendingEval) {
                  cur.pendingEval = null;
                  saveGoal(getDb(), cur);
                }
                await resolveRequestWithJudge(goal);
              }
            }
            continue;
          }
          if (goal.milestone?.status === "proposed" && goal.status === "active") {
            const m = goal.milestone;
            const d = reflectorActive
              ? await dispatchEval(goal, "milestone", { claim: `Milestone: ${m.title}\nCriteria: ${m.criteria}\nLinked: ${m.linkedTaskIds.join(", ")}` })
              : "unavailable";
            if (d === "unavailable") {
              goal.milestone = { ...m, status: "active", validatedAt: Date.now() };
              addGoalEntry(goal, "milestone active (static fallback)", "Reflector unavailable; static issue checks had passed at proposal.");
              saveGoal(getDb(), goal);
              log(`sweeper: milestone activated by static fallback for ${goal.sessionKey}`);
            }
            continue;
          }
          if (goal.pendingRequest && goal.status === "active") {
            const d = reflectorActive
              ? await dispatchEval(goal, goal.pendingRequest.kind, { claim: goal.pendingRequest.reason })
              : "unavailable";
            if (d === "unavailable") await resolveRequestWithJudge(goal);
            continue;
          }
          if (goal.status === "done" || goal.status === "cancelled" || goal.pausedBy === "human") continue;
          if (goal.status === "paused") {
            goal.status = "active"; goal.consecutiveTransportFailures = 0; saveGoal(getDb(), goal);
            log(`sweeper: resumed legacy plugin pause for ${goal.sessionKey}`);
          }
          // Board-event poll (2026-12-23): the sweeper checks the charter
          // repo's board snapshot on its own tick — gh only, no model
          // call, throttled per agent and behind fetchBoardSnapshot's own
          // 5-minute cache. A hash change (issue opened/closed/retitled/
          // relabelled) is a real event: arm a due wake below and the
          // normal due-wake path pushes it (budget/quota/min-interval
          // gates inside pushOrSchedule still apply). First sighting
          // only records the hash. While quota-parked or at budget the
          // hash is recorded silently — the reset/day-roll wake carries
          // the fresh board in its prompt context anyway.
          if (goal.repo && (goal.status === "active" || goal.status === "waiting")) {
            const lastCheck = boardPollState.lastCheck.get(goal.agentId) ?? 0;
            if (Date.now() - lastCheck >= cfg.boardPollMinutes * 60_000) {
              boardPollState.lastCheck.set(goal.agentId, Date.now());
              const snap = await fetchBoardSnapshot(goal.repo);
              if (snap && !snap.error && snap.hash) {
                const changed = !!goal.boardHash && snap.hash !== goal.boardHash;
                if (snap.hash !== goal.boardHash) {
                  goal.boardHash = snap.hash;
                  saveGoal(getDb(), goal);
                }
                if (changed && goal.status === "active" && goal.quotaBlockedUntil <= Date.now()
                  && !budgetState(goal, cfg.dailyRequestBudget).atBudget) {
                  goal.nextWakeAt = Date.now();
                  if (!goal.wakePrompt) goal.wakeReason = `board change event on ${goal.repo} — live board moved since the last check`;
                  saveGoal(getDb(), goal);
                  log(`event: board changed for ${goal.agentId} (${goal.repo}, open=${snap.openIssues}) — wake armed for ${goal.sessionKey}`);
                } else if (changed) {
                  log(`event: board changed for ${goal.agentId} (${goal.repo}) — recorded, no wake (status=${goal.status}, quota/budget gate)`);
                }
              }
            }
          }
          // Due wake: the decision was made at the event that stopped the
          // session; this only executes it. Waits resume here too — the
          // wake is the resume, no external cron involved.
          if (goal.nextWakeAt && goal.nextWakeAt <= Date.now()) {
            const prompt = goal.wakePrompt;
            const reason = goal.wakeReason || "scheduled wake";
            if (!prompt) {
              clearWake(goal); saveGoal(getDb(), goal);
              await nudgeGoal(goal, "periodic"); // fresh state + linked work
            } else {
              if (goal.status === "waiting") {
                goal.status = "active"; goal.waitingOn = ""; goal.waitingReason = ""; goal.waitingUntil = 0;
              }
              const r = await pushOrSchedule(getDb(), goal, goal.agentId, prompt, cfg, makePushOpts(), { reason });
              log(`sweeper: wake ${r.action} for ${goal.sessionKey}: ${r.reason}`);
            }
            continue;
          }
          // SAFETY WAKE (2026-12-23): an active goal with no eval, no
          // request and no wake gets NO polling push anymore — polling
          // was the quota burn. It gets a wake armed safetyWakeMinutes
          // out, labelled as the backstop it is. Events (directive,
          // board change, verdict, wait expiry, quota reset) replace it
          // with a sooner wake; if none ever comes, this one fires and
          // the cycle re-arms. A missed event can no longer stall a
          // goal forever, and silence costs zero model calls.
          if (goal.status === "active" && !goal.nextWakeAt) {
            const at = Date.now() + cfg.safetyWakeMinutes * 60_000;
            scheduleWake(goal, at,
              `safety wake — backstop only: no event (directive, board change, verdict, wait expiry) for ${Math.round(cfg.safetyWakeMinutes / 60)}h; not a poll`);
            saveGoal(getDb(), goal);
            log(`sweeper: safety wake armed for ${goal.sessionKey} at ${new Date(at).toISOString()} (backstop, no polling push)`);
          }
          // A waiting goal that somehow carries no wake gets a re-check
          // wake armed the same way (waits normally carry their own).
          if (goal.status === "waiting" && !goal.nextWakeAt) {
            const at = goal.waitingUntil > Date.now() ? goal.waitingUntil : Date.now() + 240 * 60_000;
            scheduleWake(goal, at, `wait on ${goal.waitingOn || "subagents"} re-check — safety arm (wait carried no wake)`);
            saveGoal(getDb(), goal);
            log(`sweeper: wait re-check safety wake armed for ${goal.sessionKey} at ${new Date(at).toISOString()}`);
          }
        }
      } catch {
        // The sweeper must never break the gateway.
      } finally {
        reflectorState.sweeping = false;
      }
    };

    if (!reflectorState.sweeperStarted) {
      reflectorState.sweeperStarted = true;
      const sweeperTimer = setInterval(() => {
        void sweepPendings();
      }, 20_000);
      (sweeperTimer as unknown as { unref?: () => void }).unref?.();
    }

    /** A reflector session ended a turn: apply the verdicts it recorded for its agent's goals. */
    const handleReflectorEnd = async (reflectorKey: string, agentId: string, event: unknown): Promise<void> => {
      const goals = listGoalsForAgent(getDb(), agentId).filter(
        (g) =>
          g.pendingEval &&
          g.pendingEval.dispatchedAt > 0 &&
          // An eval in late-verdict grace stays open: this reflector
          // turn ending without a verdict must not finalize it early.
          !(g.pendingEval.awaitingLateUntil && !g.pendingEval.verdict) &&
          reflectorSessionKey(g.agentId) === reflectorKey,
      );
      if (goals.length === 0) return;
      const lastText = extractLastAssistantText(readField(event, "messages"));
      for (const goal of goals) {
        const verdict = goal.pendingEval?.verdict ?? parseReflectorVerdict(lastText);
        await applyReflectorOutcome(goal, verdict);
      }
    };


    // ---- directives inbox + tool-call accounting (TDD §3/§5) ----
    // Den's words are captured at receipt, by sender id: message_received
    // carries the verbatim content and the channel sender before any turn
    // decoration, and it fires even when the turn itself dies on quota.
    // agent_end keeps a guarded fallback (owner sender, no directive for
    // that session in the last 10 minutes) in case a channel does not emit
    // the receipt hook. Tool calls are counted per run from after_tool_call,
    // with llm_input marking the run as seen — agent_end itself exposes no
    // tool calls (its event is runId/messages/success/error only), so this
    // is the honest signal, and an unseen run is "unknown", never zero.
    const runState = ((globalThis as unknown as {
      __goalRunState?: { seen: Map<string, number>; tools: Map<string, { total: number; effects: number }> };
    }).__goalRunState ??= { seen: new Map<string, number>(), tools: new Map<string, { total: number; effects: number }>() });
    const pruneRuns = () => {
      if (runState.seen.size <= 500) return;
      const cutoff = Date.now() - 6 * 3600_000;
      for (const [k, v] of runState.seen) if (v < cutoff) { runState.seen.delete(k); runState.tools.delete(k); }
    };
    const charterAgentFor = (sessionKey: string): string => {
      const m = sessionKey.match(/^agent:([^:]+):/);
      const id = m?.[1] ?? "";
      return cfg.charters.some((c) => c.agentId === id) ? id : "";
    };
    const captureDirective = (args: {
      agentId: string; sessionKey: string; senderId: string; channel: string;
      text: string; messageId: string; at: number; via: string;
    }): boolean => {
      const text = args.text.trim();
      if (!args.agentId || !text || !cfg.ownerSenderIds.includes(args.senderId)) return false;
      const dedupKey = args.messageId
        ? `msg:${args.messageId}`
        : `hash:${createHash("sha256").update(`${args.sessionKey}|${args.at || ""}|${text}`).digest("hex").slice(0, 24)}`;
      const saved = insertDirective(getDb(), {
        id: `d-${randomUUID().slice(0, 8)}`, agentId: args.agentId, sessionKey: args.sessionKey,
        senderId: args.senderId, channel: args.channel, text,
        createdAt: args.at || Date.now(), processedAt: 0, processedNote: "", includedPushes: 0, dedupKey,
      });
      if (saved) log(`directive: captured Den's message for ${args.agentId} from ${args.sessionKey} via ${args.via} (${saved.id}, ${text.length} chars) — it rides the next main push verbatim`);
      if (saved) {
        // Event wake (2026-12-23): a directive IS an event — Den should
        // not wait for a backoff or the safety wake to expire. Arm a
        // wake 30s out (the sweeper fires it; pushOrSchedule's budget /
        // quota / min-interval gates still apply at fire time, and the
        // directive rides that push verbatim via pushContext). An
        // existing sooner wake or stored wake prompt is left untouched;
        // only the time moves earlier.
        try {
          const g = getGoalByAgent(getDb(), args.agentId);
          if (g && (g.status === "active" || g.status === "waiting") && g.pausedBy !== "human" && !g.pendingEval) {
            const at = Date.now() + 30_000;
            if (!g.nextWakeAt || g.nextWakeAt > at) {
              g.nextWakeAt = at;
              if (!g.wakePrompt) g.wakeReason = "directive from Den — event wake";
              saveGoal(getDb(), g);
              log(`directive: event wake armed for ${args.agentId} at ${new Date(at).toISOString()} (${saved.id})`);
            }
          }
        } catch { /* wake-arming must never break capture */ }
      }
      return !!saved;
    };
    if (cfg.charters.length > 0 && cfg.ownerSenderIds.length > 0) {
      api.on("message_received", (event, ctx) => {
        try {
          const sessionKey = String(readField(ctx, "sessionKey") ?? readField(event, "sessionKey") ?? "");
          const agentId = charterAgentFor(sessionKey);
          if (!agentId) return;
          captureDirective({
            agentId, sessionKey,
            senderId: String(readField(event, "senderId") ?? readField(ctx, "senderId") ?? ""),
            channel: String(readField(ctx, "channelId") ?? ""),
            text: String(readField(event, "content") ?? ""),
            messageId: String(readField(event, "messageId") ?? readField(ctx, "messageId") ?? ""),
            at: Number(readField(event, "timestamp") ?? 0),
            via: "message_received",
          });
        } catch { /* capture must never break delivery */ }
      });
    }
    api.on("llm_input", (event) => {
      const runId = String(readField(event, "runId") ?? "");
      if (runId) { runState.seen.set(runId, Date.now()); pruneRuns(); }
    });
    api.on("after_tool_call", (event, ctx) => {
      const runId = String(readField(event, "runId") ?? readField(ctx, "runId") ?? "");
      if (runId) {
        runState.seen.set(runId, Date.now());
        // Static-first judging (2026-12-23): count total calls and
        // side-effecting calls separately (effects.ts classification —
        // toolName + params are both on the event in core 2026.11.2).
        // The turn-end hook grades only runs that changed something.
        const rec = runState.tools.get(runId) ?? { total: 0, effects: 0 };
        rec.total += 1;
        const toolName = String(readField(event, "toolName") ?? readField(ctx, "toolName") ?? "");
        if (toolCallHasSideEffect(toolName, readField(event, "params"))) rec.effects += 1;
        runState.tools.set(runId, rec);
      }
    });

    // ---- turn-end: Judge the goal, push if not reached (the reactive wake) ----
    // W16: evaluations are serialized per session. agent_end can fire
    // several times a minute for one session, and each evaluation runs a
    // ~60s judge call; without this they overlap and a pause written by
    // one does not stop the others from pushing (and charging turns).
    // Different sessions still evaluate in parallel.
    const seenRuns = new Set<string>();
    const turnEndQueue = new PerSessionQueue();
    api.on("agent_end", (event, ctx) => {
      const sessionKey =
        (readField(ctx, "sessionKey") as string | undefined) ??
        (readField(event, "sessionKey") as string | undefined) ??
        "";
      // Heartbeat invisibility (2026-12-22, hard gate): heartbeat turns
      // are invisible to the goal plugin — no stall increment, no wake
      // reschedule, no reflector eval, no entry. Tony's heartbeat runs in
      // his main session, so session key alone cannot separate it; core
      // marks the turn instead. Detection mirrors core's own signals
      // (verified in the 2026.11.2 dist): the hook ctx carries
      // trigger="heartbeat" (buildAgentHookContext passes params.trigger
      // through; core itself branches on trigger === "heartbeat"), a
      // dedicated heartbeat session key ends ":heartbeat"
      // (isHeartbeatSessionKey), and the internal wake transcript prompt
      // is exactly "[OpenClaw heartbeat poll]"
      // (INTERNAL_WAKE_TRANSCRIPT_PROMPTS.heartbeat). On Dec 22, 36
      // no-tool heartbeat turns at a reverted 30m cadence raised Tony's
      // stall counter 57→98 and pushed his goal wake +480m each time —
      // config cadence alone could not protect the goal from this.
      const trigger = readField(ctx, "trigger") ?? readField(event, "trigger");
      if (
        trigger === "heartbeat" ||
        sessionKey.endsWith(":heartbeat") ||
        extractLastUserText(readField(event, "messages")).includes("[OpenClaw heartbeat poll]")
      ) {
        log(`turn-end: heartbeat turn ignored for ${sessionKey || "(no session)"} — goal state untouched`);
        return;
      }
      // Synchronous dedup + session-key read: two identical runIds firing
      // back-to-back must not both enter the queue.
      const runId = readField(ctx, "runId") ?? readField(event, "runId");
      const runKey = typeof runId === "string" && runId ? runId : "";
      if (runKey) {
        if (seenRuns.has(runKey)) return;
        seenRuns.add(runKey);
        if (seenRuns.size > 500) {
          const oldest = seenRuns.values().next().value;
          if (oldest) seenRuns.delete(oldest);
        }
      }
      if (!sessionKey || sessionKey.startsWith("cron_")) return;
      // Fire-and-forget: the hook budget bounds the await, not the work.
      // The queue runs the evaluation in the background, one at a time
      // per session.
      turnEndQueue.run(sessionKey, async () => {
        try {
          const agentId =
            (readField(ctx, "agentId") as string | undefined) ??
            (readField(event, "agentId") as string | undefined) ??
            "";
          if (enabledAgents.size > 0 && agentId && !enabledAgents.has(agentId)) return;
          // Reflector sessions are graded by nobody: their turn-end is
          // where the verdicts they recorded get applied to the goals
          // they evaluated. They never own goals themselves.
          if (isReflectorSession(sessionKey)) {
            const reflectorAgent = agentId || sessionKey.split(":")[1] || "";
            if (reflectorAgent) await handleReflectorEnd(sessionKey, reflectorAgent, event);
            return;
          }
          // Re-read here (not at hook-fire time): an earlier queued
          // evaluation may have paused or parked the goal meanwhile.
          // Worker-end wake first: if this run was a worker/subagent
          // of an agent whose goal is parked on subagents and the
          // linked work just went terminal, the driver resumes the
          // goal and pushes its own main session.
          await maybeResumeOnWorkerEnd(sessionKey, agentId);
          // Agent-keyed (TDD §2): any session resolves the agent's one row,
          // but only the canonical main session is graded and pushed. Slack
          // threads stay conversations; what they contribute is Den's
          // directives, captured at receipt above.
          const goal = getGoalByAgent(getDb(), agentId) ?? getGoal(getDb(), sessionKey);
          if (!goal) return;
          if (goal.sessionKey !== sessionKey) {
            const senderId = String(readField(ctx, "senderId") ?? "");
            if (senderId && cfg.ownerSenderIds.includes(senderId) && goal.source === "charter") {
              const recent = unprocessedDirectives(getDb(), goal.agentId)
                .some((d) => d.sessionKey === sessionKey && Date.now() - d.createdAt < 10 * 60_000);
              if (!recent) {
                captureDirective({
                  agentId: goal.agentId, sessionKey, senderId,
                  channel: String(readField(ctx, "channel") ?? readField(ctx, "channelId") ?? ""),
                  text: extractLastUserText(readField(event, "messages")),
                  messageId: "", at: Date.now(), via: "agent_end fallback",
                });
              }
            }
            return;
          }
          // An evaluation is already in flight for this goal — the
          // reflector's verdict (or the timeout fallback) resolves it;
          // never dispatch a second one over it.
          if (goal.pendingEval) return;
          // A wait/complete request recorded during this turn takes
          // precedence over grading the turn: send it to the reflector
          // (or resolve it with the one-shot judge when the reflector
          // is off). The status flips only on an approving verdict.
          if (goal.pendingRequest && goal.status === "active") {
            const d = reflectorActive
              ? await dispatchEval(goal, goal.pendingRequest.kind, { claim: goal.pendingRequest.reason })
              : "unavailable";
            if (d === "unavailable") await resolveRequestWithJudge(goal);
            return;
          }
          if (goal.status === "done" || goal.status === "cancelled" || goal.pausedBy === "human") return;
          if (goal.status === "paused") { goal.status = "active"; saveGoal(getDb(), goal); }
          if (goal.status === "waiting") {
            // A turn ended while parked: make sure the park carries a wake.
            if (!goal.nextWakeAt) {
              scheduleWake(goal,
                goal.waitingOn === "seconds" && goal.waitingUntil ? goal.waitingUntil : Date.now() + 30 * 60_000,
                `wait on ${goal.waitingOn || "subagents"} re-check`);
              saveGoal(getDb(), goal);
            }
            return;
          }
          const lastResponse = extractLastAssistantText(readField(event, "messages"));
          const errText = [readField(event, "error"), readField(event, "errorMessage"), readField(ctx, "error")]
            .map((v) => (typeof v === "string" ? v : v ? JSON.stringify(v).slice(0, 500) : "")).join(" ");
          const quotaAt = quotaWakeAt(`${errText} ${lastResponse.slice(0, 500)}`, goal.consecutiveTransportFailures + 1);
          // A daily-quota death parks the goal in code (2026-12-22):
          // pushOrSchedule's hard quota gate reads quotaBlockedUntil, so
          // no stall/idle/blocked/sweeper path can push or grade again
          // until the reset — previously each path rediscovered the dead
          // quota by burning more turns against it.
          if (quotaAt && isDailyQuotaError(`${errText} ${lastResponse.slice(0, 500)}`)) {
            goal.quotaBlockedUntil = Math.max(goal.quotaBlockedUntil, quotaAt);
          }
          if (!lastResponse.trim() || quotaAt) {
            // The turn died (quota 429, transport, empty reply) instead of
            // finishing. Grading an error message is waste; the goal is
            // unreached, so schedule the retry — at the daily quota reset
            // when the error names one, else with backoff. Before
            // 2026-12-18 this path just returned and the session stayed dead.
            goal.consecutiveTransportFailures += 1;
            const r = await pushOrSchedule(getDb(), goal, agentId || goal.agentId, continuationFor(goal), cfg, makePushOpts(), {
              reason: quotaAt ? `turn died on quota/rate limit (${goal.consecutiveTransportFailures}x)` : `turn ended empty (${goal.consecutiveTransportFailures}x)`,
              notBefore: quotaAt ?? Date.now() + backoffMs(goal.consecutiveTransportFailures),
              failureLevel: goal.consecutiveTransportFailures,
            });
            log(`turn-end: dead turn for ${sessionKey}: ${r.action}: ${r.reason}`);
            return;
          }
          // Static-first judging (2026-12-23, extends the TDD §5
          // artifact-delta gate): the reflector grades a turn ONLY when
          // the turn changed something —
          //   * a tool call with side effects (effects.ts classification
          //     over after_tool_call's toolName+params), or
          //   * the linked-work signature moved during the turn, or
          //   * the response claims completion (always judged).
          // A seen run with none of those is decided statically: stall
          // handling exactly as the old no-tool gate did it, zero judge
          // calls. Read-only turns (reads, searches, gh views) used to
          // earn a full reflector session each; on the shared free
          // quota that was pure burn. An UNSEEN run (llm_input never
          // marked it) is unknown, never zero — it is still graded.
          const runSeen = !!runKey && runState.seen.has(runKey);
          const rec = runKey ? runState.tools.get(runKey) : undefined;
          const totalCalls = rec?.total ?? 0;
          const effectCalls = rec?.effects ?? 0;
          const linkedIds = goal.milestone?.linkedTaskIds?.length ? goal.milestone.linkedTaskIds : goal.linkedTaskIds;
          const sig = linkedIds.length
            ? (await checkLinkedWork(linkedIds, 30_000)).map((i) => `${i.id}:${i.state}`).join(",")
            : "";
          const linkedChanged = !!linkedIds.length && sig !== goal.lastLinkedSig;
          if (linkedChanged) {
            goal.lastLinkedSig = sig;
            saveGoal(getDb(), goal);
          }
          const changed = effectCalls > 0 || linkedChanged || claimsCompletion(lastResponse);
          if (runSeen && !changed) {
            goal.consecutiveStalled += 1;
            goal.lastReason = totalCalls === 0
              ? `turn with no tool calls and no artifact delta (${goal.consecutiveStalled} stalled) — reflector skipped by static code`
              : `turn with ${totalCalls} read-only tool call(s), no side effects and no artifact delta (${goal.consecutiveStalled} stalled) — reflector skipped by static code`;
            const r = await pushOrSchedule(getDb(), goal, agentId || goal.agentId,
              `${escalationFor(goal)}\n\n[goal plugin] Your last turn changed nothing — ${totalCalls === 0 ? "zero tool calls" : `${totalCalls} tool call(s), all read-only`} and the linked work did not move — so static code counted it as a stall without spending a reflector call. Prose is not progress: use tools this turn and end with an artifact.`,
              cfg, makePushOpts(), {
                reason: goal.lastReason,
                notBefore: goal.consecutiveStalled >= cfg.maxStalledTurns
                  ? Date.now() + backoffMs(goal.consecutiveStalled - cfg.maxStalledTurns + 1) : 0,
                failureLevel: Math.max(goal.consecutiveStalled, 1),
              });
            log(`turn-end: static no-change decision for ${sessionKey} (calls=${totalCalls}, effects=${effectCalls}, linkedChanged=false): ${r.action}: ${r.reason}`);
            return;
          }
          if (runSeen) {
            log(`turn-end: change detected for ${sessionKey} (calls=${totalCalls}, effects=${effectCalls}, linkedChanged=${linkedChanged}) — reflector grades this turn`);
          }
          if (reflectorActive) {
            const d = await dispatchEval(goal, "turn-end", { response: lastResponse });
            if (d === "duplicate") {
              // No-change gate: re-grading would repeat the verdict, but
              // stopping is not an option either. Identical inputs ARE a
              // stall, so escalate the prompt with backoff.
              goal.consecutiveStalled += 1;
              const r = await pushOrSchedule(getDb(), goal, agentId || goal.agentId, escalationFor(goal), cfg, makePushOpts(), {
                reason: `duplicate turn-end inputs (${goal.consecutiveStalled} stalled) — escalation`,
                notBefore: goal.consecutiveStalled >= cfg.maxStalledTurns
                  ? Date.now() + backoffMs(goal.consecutiveStalled - cfg.maxStalledTurns + 1) : 0,
              });
              log(`turn-end: duplicate inputs for ${sessionKey}: ${r.action}: ${r.reason}`);
            }
            return;
          }
          const decision = await evaluateTurnEnd(
            getDb(), sessionKey, agentId || goal.agentId, lastResponse, cfg,
            judgeOptsFor(agentId || goal.agentId), makePushOpts(),
          );
          log(
            `session ${sessionKey} agent ${agentId || goal.agentId}: turn-end ${decision.action} ` +
            `(verdict=${decision.verdict ?? "-"}): ${decision.reason}`,
          );
        } catch {
          // Observation must never break a run.
        }
      });
    });
  },
});

// Re-exported for the operator admin script (scripts/goal-admin.mjs).
export { setUserGoal, getGoal, saveGoal };
