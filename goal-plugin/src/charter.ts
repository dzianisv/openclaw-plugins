/**
 * Charters, directives-in-pushes, and the daily budget (TDD 2026-12-18).
 *
 * Coverage is a static invariant, not a model call: on startup and in the
 * 20-second sweeper the plugin ensures every charter in config has exactly
 * one active goal row. Monica never got a goal because the agent itself had
 * to call `goal create`; an LLM inferring one from her transcript would
 * have canonized a watchdog-cron repair. Den already wrote the objectives
 * down, so this file compiles config into rows and nothing here calls a
 * model.
 */
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  getGoalByAgent, saveGoal, deleteGoal, newGoalRow, unprocessedDirectives,
  type Charter, type GoalRow,
} from "./registry.js";

type LogFn = (message: string) => void;

export function parseCharters(raw: unknown): Charter[] {
  if (!Array.isArray(raw)) return [];
  const out: Charter[] = [];
  for (const c of raw as Record<string, unknown>[]) {
    if (!c || typeof c !== "object") continue;
    const agentId = typeof c.agentId === "string" ? c.agentId.trim() : "";
    const objective = typeof c.objective === "string" ? c.objective.trim() : "";
    if (!agentId || !objective) continue;
    out.push({
      agentId,
      objective,
      acceptanceCriteria: typeof c.acceptanceCriteria === "string" ? c.acceptanceCriteria.trim() : "",
      verification: typeof c.verification === "string" ? c.verification.trim() : "",
      repo: typeof c.repo === "string" ? c.repo.trim() : "",
      sessionKey: typeof c.sessionKey === "string" && c.sessionKey.trim() ? c.sessionKey.trim() : `agent:${agentId}:main`,
      dailyBudget: typeof c.dailyBudget === "number" && c.dailyBudget > 0 ? Math.floor(c.dailyBudget) : undefined,
    });
  }
  return out;
}

function entry(g: GoalRow, title: string, description: string): void {
  g.entries = [...g.entries, { id: randomUUID(), title, current_state: "", description, effective_at: Date.now() }];
}

/**
 * Ensure one row per charter. Returns the rows it created/recreated so the
 * caller can log; every created row carries a durable wake, so coverage
 * never depends on the agent ending a turn (Monica's main session had not
 * run in two days when this was designed).
 */
export function ensureCharters(db: DatabaseSync, charters: Charter[], log: LogFn): GoalRow[] {
  const touched: GoalRow[] = [];
  for (const ch of charters) {
    let g = getGoalByAgent(db, ch.agentId);
    if (!g) {
      g = newGoalRow(ch.sessionKey, ch.agentId);
      g.source = "charter";
      g.goal = ch.objective;
      g.acceptanceCriteria = ch.acceptanceCriteria;
      g.verification = ch.verification;
      g.repo = ch.repo;
      g.maxTurns = 100;
      if (ch.dailyBudget) g.budgetLimit = ch.dailyBudget;
      // Durable wake, 90s out: long enough that the row+wake are observable
      // as a purely static act (acceptance 1), short enough to be a wake.
      g.nextWakeAt = Date.now() + 90_000;
      g.wakeReason = "charter goal created — first push";
      g.wakePrompt = "";
      entry(g, "charter goal created",
        `Created deterministically from plugin config (no model call). Repo ${ch.repo || "-"}. Den owns the objective; the agent proposes milestones from the live board.`);
      saveGoal(db, g);
      log(`charter: CREATED goal for ${ch.agentId} in ${ch.sessionKey} (source=charter, wake in 90s): ${ch.objective.slice(0, 140)}`);
      touched.push(g);
      continue;
    }
    let dirty = false;
    if (g.sessionKey !== ch.sessionKey) {
      // Rekey to the canonical main session without losing history.
      const old = g.sessionKey;
      deleteGoal(db, old);
      g.sessionKey = ch.sessionKey;
      entry(g, "charter rekey", `Goal rekeyed ${old} -> ${ch.sessionKey}; the agent is the identity, main is only where pushes land.`);
      log(`charter: rekeyed ${ch.agentId} ${old} -> ${ch.sessionKey}`);
      dirty = true;
    }
    if (g.source !== "charter") {
      // Adoption (Tony's 2026-11-22 agent row): charter text replaces the
      // objective, stale criteria/user_ask/linked ids and the recycled
      // verdict picture are dropped, history stays (entries capped and
      // archived on save, never deleted).
      log(`charter: ADOPTING existing ${g.source} row for ${ch.agentId} — charter objective replaces it, stale criteria/user_ask/linked work dropped, ${g.entries.length} entries kept (capped+archived)`);
      g.source = "charter";
      g.userAsk = "";
      g.linkedTaskIds = [];
      g.subgoals = [];
      g.gates = [];
      g.lastVerdict = "";
      g.lastReason = "";
      g.lastDenial = "";
      g.lastResponseSnippet = "";
      g.pendingHumanDecisions = [];
      g.consecutiveStalled = 0;
      if (g.status === "done" || g.status === "cancelled") g.status = "active";
      if (g.maxTurns < 100) g.maxTurns = 100;
      if (!g.nextWakeAt && g.status === "active" && !g.pendingEval) {
        g.nextWakeAt = Date.now() + 90_000;
        g.wakeReason = "charter adoption — push with corrected objective";
        g.wakePrompt = "";
      }
      entry(g, "charter adoption (2026-12-18 TDD)",
        "Objective replaced by the charter text Den owns. Stale criteria, user_ask, linked ids and the recycled verdict picture dropped; older entries archived to goal_entries_archive. Next step: propose a milestone from the live board.");
      dirty = true;
    }
    if (g.status === "done" || g.status === "cancelled") {
      // A charter objective never auto-completes and never stays deleted.
      log(`charter: LOUD — ${ch.agentId}'s charter goal was ${g.status}; recreating it active. The objective is Den's to change, in config, not the loop's to close.`);
      g.status = "active";
      g.waitingOn = ""; g.waitingReason = ""; g.waitingUntil = 0;
      g.pendingRequest = null; g.pendingEval = null;
      g.milestone = null; g.linkedTaskIds = [];
      g.nextWakeAt = Date.now() + 90_000;
      g.wakeReason = "charter goal recreated after done/cancelled";
      g.wakePrompt = "";
      entry(g, "charter goal recreated", "The row was done/cancelled; charter goals never stay closed, so the sweeper recreated it active with a wake.");
      dirty = true;
    }
    // Den editing config IS how the objective changes; drift syncs here.
    const drift: string[] = [];
    if (g.goal !== ch.objective) { g.goal = ch.objective; drift.push("objective"); }
    if (g.acceptanceCriteria !== ch.acceptanceCriteria) { g.acceptanceCriteria = ch.acceptanceCriteria; drift.push("criteria"); }
    if (g.verification !== ch.verification) { g.verification = ch.verification; drift.push("verification"); }
    if (g.repo !== ch.repo) { g.repo = ch.repo; drift.push("repo"); }
    if (ch.dailyBudget && g.budgetLimit !== ch.dailyBudget) { g.budgetLimit = ch.dailyBudget; drift.push("dailyBudget"); }
    if (drift.length > 0) {
      log(`charter: synced ${drift.join(", ")} from config for ${ch.agentId}`);
      g.revision += 1;
      dirty = true;
    }
    if (dirty) { saveGoal(db, g); touched.push(g); }
  }
  return touched;
}

// ---- self-contained push context: milestone + Den's directives ----
// Push prompts carry this block fresh on every push (pushOrSchedule strips
// any older copy), so a 793-message session can reset safely and a Slack
// redirect reaches main in Den's actual words, not a summary of them.

const CTX_START = "[goal plugin context — milestone + directives]";
const CTX_END = "[/goal plugin context]";

export function stripPushContext(prompt: string): string {
  const i = prompt.indexOf(CTX_START);
  if (i < 0) return prompt;
  const j = prompt.indexOf(CTX_END, i);
  return (prompt.slice(0, i) + (j >= 0 ? prompt.slice(j + CTX_END.length) : "")).trim();
}

export function pushContext(db: DatabaseSync, g: GoalRow): { block: string; directiveIds: string[] } {
  const lines: string[] = [CTX_START];
  if (g.source === "charter") {
    if (g.milestone?.status === "active") {
      lines.push(
        `CURRENT MILESTONE (grade yourself against this, not the whole objective): ${g.milestone.title}`,
        `Milestone criteria: ${g.milestone.criteria}`,
        `Milestone linked work: ${g.milestone.linkedTaskIds.join(", ") || "none"}`,
        'When the milestone is provably done (every linked issue closed, or a merged PR you cite), call goal(action="complete", evidence="...") — static code checks the linked issues first, so an open linked issue means the claim is refused without a reflector call.',
      );
    } else if (g.milestone?.status === "proposed") {
      lines.push(
        `MILESTONE PROPOSED, reflector validation pending: ${g.milestone.title} (${g.milestone.linkedTaskIds.join(", ")}). Work it while you wait; do not propose another one.`,
      );
    } else {
      lines.push(
        "NO MILESTONE SET — this is your first job this turn. Read the live board" +
        (g.repo ? ` (gh issue list -R ${g.repo} --state open, board labels, recent updates)` : "") +
        ", pick the highest unblocked outcome that maps to the objective, and propose ONE board-sized milestone: " +
        'goal(action="milestone", title="...", acceptance_criteria="...", task_ids=["owner/repo#N", ...]). ' +
        "Static code checks the issues exist and are open; the reflector validates it against live issue states before it sticks. " +
        "The objective itself never auto-completes — milestones are how it moves. Then start the work in the same turn.",
      );
    }
  }
  const dirs = unprocessedDirectives(db, g.agentId);
  if (dirs.length > 0) {
    const stale = dirs.filter((d) => d.includedPushes >= 1);
    lines.push(
      stale.length > 0
        ? `ESCALATION — ${stale.length} directive(s) from Den already rode a previous push and are STILL unprocessed. Directives outrank your current plan: work them first this turn, or state exactly why one cannot be done.`
        : "DIRECTIVES FROM DEN (verbatim, captured in whatever session he sent them — they outrank your current plan):",
    );
    for (const d of dirs) {
      lines.push(
        `- [directive ${d.id}] ${new Date(d.createdAt).toISOString()} via ${d.channel || "chat"} (${d.sessionKey})${d.includedPushes ? ` — already in ${d.includedPushes} push(es)` : ""}:\n  "${d.text}"`,
      );
    }
    lines.push(
      'After you act on a directive, mark it: goal(action="directive_done", directive_id="...", note="what you did"). ' +
      "If a directive contradicts the charter objective, work the directive and flag the conflict in the note — Den edits the charter when he wants the objective itself changed. Never mark one processed without acting on it.",
    );
  }
  lines.push(CTX_END);
  return { block: lines.length > 2 ? lines.join("\n") : "", directiveIds: dirs.map((d) => d.id) };
}

// ---- per-agent daily request budget (TDD §6) ----

export function budgetDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10); // UTC: the free quota resets 00:00 UTC
}

/** Count one plugin-caused request (a push, a reflector dispatch, a judge
 * call). Caller saves, except when it passes db for an immediate save. */
export function chargeBudget(g: GoalRow, db?: DatabaseSync): void {
  const today = budgetDay();
  if (g.budgetDay !== today) { g.budgetDay = today; g.budgetUsed = 0; }
  g.budgetUsed += 1;
  if (db) saveGoal(db, g);
}

export function budgetState(g: GoalRow, defaultLimit: number): { used: number; limit: number; atBudget: boolean } {
  const limit = g.budgetLimit > 0 ? g.budgetLimit : defaultLimit;
  const used = g.budgetDay === budgetDay() ? g.budgetUsed : 0;
  return { used, limit, atBudget: limit > 0 && used >= limit };
}

/** Next UTC day roll (00:01 UTC): the budget counter resets with the day,
 * so a hard budget stop wakes just past it. */
export function nextBudgetReset(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 1);
}

/** Next daily free-quota reset (00:05 UTC, matching quotaWakeAt). */
export function nextQuotaReset(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 5);
}
