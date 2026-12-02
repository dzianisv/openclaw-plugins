/**
 * Model guard — pure logic for the model bootstrap trap.
 *
 * The trap (observed live 2026-11-30 → 2026-12-02): the configured
 * primary, compaction, and judge models were the SAME model
 * (hy4-flash-free). The provider then dropped that model from the plan
 * ("Model hy4-flash-free isn't included in OpenCode Go"), so every turn,
 * every auto-compaction, and every judge call died on the same rejection.
 * No turn could run, so no agent could edit the config to fix it — the
 * repair needed a working turn, and there was none. Hourly supervisor
 * ticks died in auto-compaction for days.
 *
 * Two mechanisms let it recur, and this module supplies the pure logic
 * for both fixes:
 *
 * 1. Turn resolution had no memory of hard model failures. A model that
 *    the provider rejects on plan inclusion, auth, or quota will keep
 *    failing until the config or the plan changes, yet every new turn
 *    resolved to it again. Fix: a per-model circuit breaker. A hard
 *    failure (plan-inclusion / auth / quota) opens the breaker
 *    immediately; `before_model_resolve` then overrides the run to the
 *    first healthy model in the chain (configured fallbacks, then the
 *    guard fallbacks). A working turn can then repair the config
 *    permanently. Transient failures (timeout, overload) open the
 *    breaker only after repeated consecutive failures, and every
 *    breaker half-opens after its cooldown so a recovered model is
 *    probed again instead of banned forever.
 *
 * 2. Compaction had exactly one model and no fallback. When the
 *    compaction model is the dead model, `sessions.compact` fails the
 *    same way the turns fail, so the session can never shrink and every
 *    later turn re-dies in compaction. There is no per-call compaction
 *    model override in the gateway API, so the fix rotates the
 *    configured compaction model (`agents.defaults.compaction.model`)
 *    to the next healthy chain entry and retries. This module decides
 *    the rotation; index.ts performs it through the CLI.
 *
 * Pure logic only (no I/O, no OpenClaw imports) so it is unit-testable
 * without a gateway, like decision.ts.
 */

export type ModelFailureClass =
  | "plan-inclusion"
  | "auth"
  | "quota"
  | "transient"
  | "unknown";

/** Bare model name (no provider prefix), lower-cased — the comparison key. */
export function modelKey(id: string): string {
  const slash = id.lastIndexOf("/");
  return (slash >= 0 ? id.slice(slash + 1) : id).trim().toLowerCase();
}

/**
 * Classify a model failure from whatever text is available: an
 * errorCategory, an error message, or CLI stderr. Order matters: a
 * plan-inclusion rejection often also mentions the plan's models page,
 * and a 429 body may mention billing — plan first, then auth, then
 * quota, then transient.
 */
export function classifyModelFailure(text: string): ModelFailureClass {
  const t = text.toLowerCase();
  if (
    /isn'?t included|not included|not available on (your|the) plan|included in .*plan|plan inclusion|upgrade (your|the) plan/.test(
      t,
    )
  ) {
    return "plan-inclusion";
  }
  if (
    /\b401\b|\b403\b|unauthorized|unauthenticated|authentication|token (has )?expired|expired token|sign in|invalid (api )?(key|token|credentials)|credentials? (invalid|expired|missing)/.test(
      t,
    )
  ) {
    return "auth";
  }
  if (
    /\b429\b|usage limit|rate limit|quota|billing|credit balance|insufficient (credits|balance|funds)|limit reached/.test(
      t,
    )
  ) {
    return "quota";
  }
  if (
    /timeout|timed out|connection|overloaded|temporarily|\b502\b|\b503\b|upstream|terminated|aborted/.test(
      t,
    )
  ) {
    return "transient";
  }
  return "unknown";
}

/**
 * Hard failures keep failing until the config, the credential, or the
 * plan changes — retrying the same model is pointless. Transient and
 * unknown failures may clear on their own.
 */
export function isHardFailure(cls: ModelFailureClass): boolean {
  return cls === "plan-inclusion" || cls === "auth" || cls === "quota";
}

export interface CircuitBreakerOptions {
  /** Cooldown after a plan-inclusion or auth failure. Default 6h. */
  hardCooldownMs?: number;
  /** Cooldown after a quota failure (quotas reset). Default 1h. */
  quotaCooldownMs?: number;
  /** Cooldown after repeated transient failures. Default 15min. */
  transientCooldownMs?: number;
  /** Consecutive transient/unknown failures that open the breaker. Default 3. */
  transientThreshold?: number;
}

interface BreakerState {
  openedAt: number;
  until: number;
  consecutiveFailures: number;
  lastClass: ModelFailureClass;
}

/**
 * Per-model circuit breaker, keyed by bare model name. A hard failure
 * opens immediately; transient failures open after a consecutive run.
 * After the cooldown the breaker is half-open: the model may be probed,
 * and the next failure re-opens it while a success clears it.
 */
export class ModelCircuitBreaker {
  private readonly states = new Map<string, BreakerState>();
  private readonly hardCooldownMs: number;
  private readonly quotaCooldownMs: number;
  private readonly transientCooldownMs: number;
  private readonly transientThreshold: number;

  constructor(opts: CircuitBreakerOptions = {}) {
    this.hardCooldownMs = opts.hardCooldownMs ?? 6 * 3_600_000;
    this.quotaCooldownMs = opts.quotaCooldownMs ?? 3_600_000;
    this.transientCooldownMs = opts.transientCooldownMs ?? 15 * 60_000;
    this.transientThreshold = opts.transientThreshold ?? 3;
  }

  recordFailure(modelId: string, cls: ModelFailureClass, now: number): void {
    const key = modelKey(modelId);
    if (!key) return;
    const prev = this.states.get(key);
    const consecutive = (prev?.consecutiveFailures ?? 0) + 1;
    if (cls === "plan-inclusion" || cls === "auth") {
      this.states.set(key, {
        openedAt: now,
        until: now + this.hardCooldownMs,
        consecutiveFailures: consecutive,
        lastClass: cls,
      });
      return;
    }
    if (cls === "quota") {
      this.states.set(key, {
        openedAt: now,
        until: now + this.quotaCooldownMs,
        consecutiveFailures: consecutive,
        lastClass: cls,
      });
      return;
    }
    if (consecutive >= this.transientThreshold) {
      this.states.set(key, {
        openedAt: now,
        until: now + this.transientCooldownMs,
        consecutiveFailures: consecutive,
        lastClass: cls,
      });
      return;
    }
    this.states.set(key, {
      openedAt: prev?.openedAt ?? now,
      until: prev?.until ?? now,
      consecutiveFailures: consecutive,
      lastClass: cls,
    });
  }

  recordSuccess(modelId: string): void {
    this.states.delete(modelKey(modelId));
  }

  isOpen(modelId: string, now: number): boolean {
    const state = this.states.get(modelKey(modelId));
    return state !== undefined && now < state.until && state.consecutiveFailures > 0 &&
      (isHardFailure(state.lastClass) || state.consecutiveFailures >= this.transientThreshold);
  }

  /** Epoch ms when the breaker half-opens, or null when not open. */
  openUntil(modelId: string, now: number): number | null {
    return this.isOpen(modelId, now) ? (this.states.get(modelKey(modelId))?.until ?? null) : null;
  }

  lastFailureClass(modelId: string): ModelFailureClass | null {
    return this.states.get(modelKey(modelId))?.lastClass ?? null;
  }
}

/**
 * Ordered, de-duplicated model chain: primary, configured fallbacks,
 * then guard fallbacks. De-duplication is by bare name, first wins, so
 * a guard fallback that duplicates a configured model never appears
 * twice.
 */
export function buildModelChain(
  primary: string | null,
  fallbacks: string[],
  guardFallbacks: string[],
): string[] {
  const seen = new Set<string>();
  const chain: string[] = [];
  for (const candidate of [primary, ...fallbacks, ...guardFallbacks]) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const key = modelKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    chain.push(candidate.trim());
  }
  return chain;
}

export interface HealthyPick {
  /** Model to run this turn on. */
  model: string;
  /** Remaining healthy models after it, as the run's fallback chain. */
  fallbacks: string[];
  /** True when every chain model was open and this is a probe. */
  probe: boolean;
}

/**
 * First chain model whose breaker is closed, with the remaining closed
 * models as its fallbacks. When every model is open, probe the one
 * whose breaker expires soonest — a turn must try something, and the
 * soonest-expiring breaker is the likeliest recovery. Returns null only
 * for an empty chain.
 */
export function pickHealthyModel(
  chain: string[],
  breaker: ModelCircuitBreaker,
  now: number,
): HealthyPick | null {
  if (chain.length === 0) return null;
  const healthy = chain.filter((m) => !breaker.isOpen(m, now));
  if (healthy.length > 0) {
    return { model: healthy[0], fallbacks: healthy.slice(1), probe: false };
  }
  let soonest = chain[0];
  let soonestUntil = Number.POSITIVE_INFINITY;
  for (const m of chain) {
    const until = breaker.openUntil(m, now) ?? Number.POSITIVE_INFINITY;
    if (until < soonestUntil) {
      soonestUntil = until;
      soonest = m;
    }
  }
  return {
    model: soonest,
    fallbacks: chain.filter((m) => m !== soonest),
    probe: true,
  };
}

/**
 * Next compaction model: the first healthy chain entry that is not the
 * current compaction model. Null when no healthy alternative exists
 * (rotation cannot help; the caller keeps the current model).
 */
export function nextCompactionModel(
  chain: string[],
  currentCompactionModel: string | null,
  breaker: ModelCircuitBreaker,
  now: number,
): string | null {
  const currentKey = currentCompactionModel ? modelKey(currentCompactionModel) : null;
  for (const m of chain) {
    if (modelKey(m) === currentKey) continue;
    if (!breaker.isOpen(m, now)) return m;
  }
  return null;
}
