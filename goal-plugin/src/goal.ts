/**
 * The goal tool handler + the turn-end evaluation.
 *
 * Tool actions (mirroring Hermes tools/goal_tool.py GOAL_SCHEMA, plus a
 * `resume` action — an OpenClaw addition, since Hermes resumes via the
 * /goal command which OpenClaw has no equivalent of — plus the Muse
 * management actions list / search / update / set_status / create_entry /
 * update_entry / delete_entry / delete):
 *   get, create, link, complete, wait, resume, clear,
 *   list, search, update, set_status, create_entry, update_entry, delete_entry, delete
 *
 * Scoping: every action works on the CALLING session's goal, EXCEPT
 * list/search, which list goals visible to the caller — goals for sessions
 * of the same agent id. Another agent's goals are never exposed. The one
 * deliberate exception is `verdict`: a reflector session
 * (agent:<id>:goal-reflect) records its ruling on the pending evaluation
 * of a goal owned by the SAME agent — it writes the verdict only, never
 * the status; the plugin applies verdicts and owns status transitions.
 *
 * Reflector gate (2026-11-19): with cfg.reflectorEnabled, `wait` and
 * `complete` do not change the goal's status. They record a
 * PendingRequest on the row and return "validation pending"; the plugin
 * dispatches the request to the agent's reflector session and applies it
 * only on an approving verdict. The operator route (setUserGoal /
 * goal-admin) is unaffected and still writes directly.
 *
 * User-set goals (source=user) can only be changed by the user/operator
 * (setUserGoal / goal-admin). The agent's update / set_status / delete on
 * a user-set goal are refused — the same overwrite protection as create.
 * Muse's delete_briefing has no OpenClaw equivalent and is not mirrored.
 *
 * Turn-end evaluation (the reactive wake, Den's design): when the agent
 * ends a turn, the Judge evaluates the goal. Unlike Hermes (where agent
 * goals are NEVER judged per turn — bug 2), this judges EVERY goal at
 * every turn-end, agent goals included. If not reached, PUSH a
 * continuation prompt into the idle session. The push IS the wake.
 *
 * Order (mirrors Hermes evaluate_after_turn, with the agent-goal fix):
 *   judge -> re-gate on the fresh registry row (W16: a pause written
 *   while the judge ran is authoritative — no push, no turn charged) ->
 *   wait/blocked/done -> parse-failure limit -> stall check ->
 *   turn budget -> push.
 */
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  getGoal, resolveGoal, saveGoal, deleteGoal, listGoalsForAgent, newGoalRow, statusLine,
  unprocessedDirectives, markDirectiveProcessed, countDirectivePush,
  type GoalRow, type GoalEntry, type PendingRequest, type Charter,
} from "./registry.js";
import { checkLinkedWork, verifyMergedPr, checkIssueRefs } from "./nudge.js";
import { pushContext, stripPushContext, chargeBudget, budgetState, nextBudgetReset } from "./charter.js";
import { judgeGoal, isDailyQuotaError, type JudgeOptions } from "./judge.js";
import { pushContinuation, type PushOptions } from "./push.js";
import { buildContinuationPrompt, buildEscalationPrompt } from "./prompts.js";
import { isReflectorSession } from "./reflector.js";

export const MIN_OBJECTIVE_CHARS = 12;
export const MAX_OBJECTIVE_CHARS = 600;

export interface GoalConfig {
  judgeModel: string;
  /**
   * Models tried in order after judgeModel when the judge call fails on
   * transport (429, timeout, CLI error). Empty means "the built-in
   * default judge model" (see judgeOptsFor in index.ts) — a bad config
   * override can never strand a verdict.
   */
  judgeFallbackModels: string[];
  judgeTimeoutMs: number;
  maxStalledTurns: number;
  maxJudgeOutages: number;
  maxParseFailures: number;
  defaultMaxTurns: number;
  cliPath: string;
  pushTimeoutSeconds: number;
  nudgeEnabled: boolean;
  nudgeIntervalMinutes: number;
  nudgeInitialDelaySeconds: number;
  /**
   * Reflector mode (2026-11-19): turn-end grading and wait/complete
   * validation run in the agent's standing reflector session instead of
   * the one-shot judge, and an agent's wait/complete is recorded as a
   * pending request — the status flips only when the plugin applies an
   * approving verdict. When false, the legacy synchronous paths run
   * (one-shot judge; wait/complete apply immediately).
   */
  reflectorEnabled: boolean;
  /** Push route: "api" = api.session.workflow.scheduleSessionTurn; "cli" = openclaw agent subprocess. */
  pushRoute: "api" | "cli";
  /** Seconds a reflector evaluation may run before the one-shot judge fallback resolves it. */
  verdictTimeoutSeconds: number;
  /** Minimum seconds between plugin pushes into one session. The decision
   * to continue is still made instantly at turn-end; a push that would land
   * sooner becomes a durable scheduled wake instead. This is what stops a
   * fast yield/reflector cycle from burning a daily free quota in minutes
   * (2026-12-17: ~1 cycle/min, 1,000 req/day gone in ~30 min). */
  minPushIntervalSeconds: number;
  /** An active goal with no turn, no pending eval and no scheduled wake for
   * this long is idle (gateway restart, killed turn, lost event) and gets
   * pushed by the in-plugin sweeper. */
  idleWakeMinutes: number;
  /** SAFETY WAKE (2026-12-23, event-driven rework): the ONLY periodic
   * push left. An active goal that carries no wake gets one armed this
   * far out, so a lost event (missed board change, dropped directive)
   * can never stall a goal forever. It is a backstop, not a poll:
   * directives, board changes, verdicts and wait expiries all wake the
   * goal sooner, on the event. */
  safetyWakeMinutes: number;
  /** How often the sweeper polls each charter repo's board snapshot
   * (gh only, no model call) to detect a board-change event. */
  boardPollMinutes: number;
  dryRun: boolean;
  /** Staff-agent charters (TDD 2026-12-18). Empty = legacy mode: agents
   * declare their own goals. Non-empty = exactly these agents have goals,
   * compiled from config; workers and personal agents get no rows. */
  charters: Charter[];
  /** Den's sender ids per channel (Slack U…, Telegram numeric). Directives
   * are identified by sender id, never by text heuristics. */
  ownerSenderIds: string[];
  /** Plugin-caused requests per agent per UTC day. HARD STOP (2026-12-22):
   * at the limit no push fires for any reason until the UTC day rolls. */
  dailyRequestBudget: number;
}

export const DEFAULT_CONFIG: GoalConfig = {
  judgeModel: "openrouter/z-ai/glm-5.3:free",
  // No explicit fallbacks by default: judgeOptsFor substitutes the
  // built-in default judge model (glm-5.3 free) as the fallback, so a
  // configured judgeModel that 429s still degrades to a known-good model.
  // Nemotron was removed by owner order 2026-12-15; do not re-add.
  judgeFallbackModels: [],
  // The Judge is a model call on a loaded VM (~60-70s). The agent_end hook
  // is fire-and-forget, so the Judge may run longer than the ~30s hook
  // budget — the budget bounds the await, not the background work.
  judgeTimeoutMs: 120_000,
  maxStalledTurns: 5,
  maxJudgeOutages: 3,
  maxParseFailures: 3,
  defaultMaxTurns: 20,
  cliPath: "openclaw",
  pushTimeoutSeconds: 300,
  nudgeEnabled: true,
  nudgeIntervalMinutes: 30,
  nudgeInitialDelaySeconds: 120,
  reflectorEnabled: true,
  pushRoute: "api",
  verdictTimeoutSeconds: 900,
  // Cadence (2026-12-21, Den: "lets improve cadence"): the shared free
  // OpenRouter quota is 1,000 req/day for every agent on the account and
  // a lead turn costs ~15 requests. At the old 600s push floor the two
  // charter loops + heartbeats burned it by midday two days running.
  // 2h push floor + 12/day/agent budget as a HARD stop in pushOrSchedule
  // (the Dec 21 4h at-budget stretch let Monica reach 15/12 on Dec 22)
  // projects to ~700 req/day, reserving ~30% for Den's own conversations.
  minPushIntervalSeconds: 7200,
  idleWakeMinutes: 240,
  safetyWakeMinutes: 720,
  boardPollMinutes: 5,
  dryRun: false,
  charters: [],
  ownerSenderIds: [],
  dailyRequestBudget: 12,
};

export type ToolResult = { ok: boolean; error?: string; [k: string]: unknown };

function ok(payload: Record<string, unknown>): ToolResult {
  return { ok: true, ...payload };
}
function fail(error: string, extra: Record<string, unknown> = {}): ToolResult {
  return { ok: false, error, ...extra };
}

export function goalView(g: GoalRow | null): Record<string, unknown> {
  if (!g) return { goal: null };
  const view: Record<string, unknown> = {
    goal: g.goal,
    status: g.status,
    source: g.source,
    turns_used: g.turnsUsed,
    max_turns: g.maxTurns,
    last_verdict: g.lastVerdict,
    last_reason: g.lastReason,
  };
  if (g.acceptanceCriteria) view.acceptance_criteria = g.acceptanceCriteria;
  if (g.verification) view.verification = g.verification;
  if (g.linkedTaskIds.length > 0) view.linked_task_ids = g.linkedTaskIds;
  if (g.subgoals.length > 0) view.subgoals = g.subgoals;
  if (g.entries.length > 0) view.entries = g.entries;
  if (g.pendingHumanDecisions.length > 0) view.pending_human_decisions = g.pendingHumanDecisions;
  if (g.pendingRequest) {
    view.pending_validation = {
      kind: g.pendingRequest.kind,
      reason: g.pendingRequest.reason,
      requested_at: g.pendingRequest.requestedAt,
    };
  }
  if (g.repo) view.repo = g.repo;
  view.milestone = g.milestone;
  view.daily_budget = { day: g.budgetDay, used: g.budgetUsed, limit: g.budgetLimit || null };
  view.session_key = g.sessionKey;
  if (g.lastDenial) view.last_denial = g.lastDenial;
  if (g.waitingReason) view.waiting = g.waitingReason;
  view.status_line = statusLine(g);
  return view;
}

/** The compact view list/search return per goal (no full row, no entries). */
export function goalListView(g: GoalRow): Record<string, unknown> {
  return {
    session_key: g.sessionKey,
    goal: g.goal,
    status: g.status,
    source: g.source,
    turns_used: g.turnsUsed,
    last_verdict: g.lastVerdict,
    status_line: statusLine(g),
  };
}

export interface GoalActionParams {
  action: string;
  objective?: string;
  evidence?: string;
  acceptance_criteria?: string;
  verification?: string;
  user_ask?: string;
  replace?: boolean;
  task_ids?: string[];
  max_turns?: number;
  on?: string;
  process_session?: string;
  seconds?: number;
  question?: string;
  reason?: string;
  // Muse-mirroring management actions:
  query?: string;
  status?: string;
  confirm?: boolean;
  update_id?: string;
  title?: string;
  current_state?: string;
  description?: string;
  effective_at?: number;
  subgoals?: string[];
  // Reflector verdict action (reflector sessions only):
  target_session_key?: string;
  eval_id?: string;
  verdict?: string;
  decision?: string;
  blocker?: string;
  human_category?: string;
  human_decision?: string;
  wait_for_seconds?: number;
  // Charter end state:
  directive_id?: string;
  note?: string;
}

function clearWakeFields(g: GoalRow): void { g.nextWakeAt = 0; g.wakePrompt = ""; g.wakeReason = ""; }

function isCronSession(sessionKey: string): boolean {
  // Real session keys look like "agent:<id>:cron:<jobId>:run:<runId>" -- the
  // legacy "cron_" prefix never matches them, which let cron runs register
  // duplicate goals (diagnosis B2, 2026-11-26 fix).
  return sessionKey.startsWith("cron_") || sessionKey.includes(":cron:");
}

/**
 * Set a goal directly (the user side — Den sets the goal). A user-set goal
 * always wins and cannot be replaced by the agent's create. Used by the
 * operator (via a CLI or agentTurn) to set Tony's / Monica's goal.
 */
export function setUserGoal(
  db: DatabaseSync,
  sessionKey: string,
  agentId: string,
  objective: string,
  acceptanceCriteria: string,
  verification: string,
  userAsk: string,
): GoalRow {
  const existing = getGoal(db, sessionKey);
  const g = existing ?? newGoalRow(sessionKey, agentId);
  g.agentId = agentId;
  g.goal = objective.trim();
  g.acceptanceCriteria = (acceptanceCriteria || "").trim();
  g.verification = (verification || "").trim();
  g.userAsk = (userAsk || objective).trim();
  g.status = "active";
  g.source = "user";
  g.turnsUsed = 0;
  g.consecutiveStalled = 0;
  g.consecutiveTransportFailures = 0;
  g.consecutiveParseFailures = 0;
  g.judgeOutageAlerted = false;
  g.waitingOn = "";
  g.waitingReason = "";
  g.waitingUntil = 0;
  g.pendingHumanDecisions = [];
  g.pausedBy = "";
  clearWakeFields(g);
  g.revision += 1;
  saveGoal(db, g);
  return g;
}

/**
 * Apply a wait request to the goal row (the legacy wait mutations, shared
 * by the direct path and by the plugin when a reflector verdict approves
 * a pending request). Caller saves.
 */
export function applyWaitRequest(g: GoalRow, req: PendingRequest): void {
  g.status = "waiting";
  g.waitingOn = req.on || "";
  if (req.on === "seconds") {
    const secs = req.seconds && req.seconds > 0 ? req.seconds : 600;
    g.waitingUntil = Date.now() + secs * 1000;
    g.waitingReason = req.reason || `waiting ${secs}s`;
  } else if (req.on === "process") {
    g.waitingReason = req.reason || `waiting on process ${req.processSession || ""}`;
  } else if (req.on === "user") {
    g.waitingReason = req.reason;
    g.pendingHumanDecisions = [...new Set([...g.pendingHumanDecisions, req.reason])];
  } else {
    g.waitingReason = req.reason || "waiting on delegated subagents";
  }
  // Every wait carries its own wake (2026-12-18): a parked goal must never
  // depend on an external cron to be looked at again. Worker-end events and
  // linked-work checks can still resume it sooner.
  const now = Date.now();
  g.nextWakeAt =
    req.on === "seconds" ? g.waitingUntil
    : req.on === "user" ? now + 6 * 3600_000
    : now + 30 * 60_000;
  g.wakeReason = `wait on ${req.on || "subagents"} re-check`;
  g.wakePrompt = "";
}

/** Charter and user-set goals are both Den's: the agent cannot edit, close,
 * clear, or delete either one (TDD gap 6). */
export function isProtected(g: GoalRow): boolean {
  return g.source === "user" || g.source === "charter";
}
function protectedRefusal(g: GoalRow, what: string): string {
  return g.source === "charter"
    ? `this is your charter goal — Den owns the objective in plugin config, so ${what} is refused here. Work the milestone, propose the next one, or flag a conflict in a directive note; Den edits the charter when he wants the objective itself changed`
    : `the current goal was set by the user; ${what} is refused — the user changes it`;
}

/**
 * Static done gate (TDD §5 / acceptance 4): a milestone (or legacy goal)
 * with linked work cannot be done while a linked issue is open or
 * unverifiable, unless the claim cites a merged PR static code verifies.
 * No reflector call decides this.
 */
export async function staticDoneGate(
  g: GoalRow, claimText: string,
): Promise<{ ok: boolean; reason: string }> {
  const linked = g.milestone?.linkedTaskIds?.length ? g.milestone.linkedTaskIds : g.linkedTaskIds;
  if (linked.length === 0) {
    return g.source === "charter"
      ? { ok: false, reason: "no milestone with linked issues — a charter objective never auto-completes, and a milestone without linked work has nothing static code can verify" }
      : { ok: true, reason: "no linked work to check" };
  }
  const states = await checkLinkedWork(linked, 30_000);
  const bad = states.filter((i) => i.state !== "closed");
  if (bad.length === 0) return { ok: true, reason: `every linked issue is closed (${linked.join(", ")})` };
  const pr = await verifyMergedPr(claimText, g.repo);
  if (pr) return { ok: true, reason: `linked work not all closed, but the cited PR verifies merged: ${pr}` };
  return {
    ok: false,
    reason: `static code rejects done: linked work is not closed — ${bad.map((i) => `${i.id} (${i.state.toUpperCase()}${i.detail ? `, "${i.detail}"` : ""})`).join("; ")} — and no merged PR in the claim verifies via gh`,
  };
}

/** Append an audit entry to a goal row. Caller saves. */
export function addGoalEntry(g: GoalRow, title: string, description: string): void {
  g.entries = [
    ...g.entries,
    { id: randomUUID(), title, current_state: "", description, effective_at: Date.now() },
  ];
}

export async function handleGoalAction(
  db: DatabaseSync,
  sessionKey: string,
  agentId: string,
  params: GoalActionParams,
  cfg: GoalConfig,
  runJudge: (input: {
    goal: string; response: string; acceptanceCriteria?: string; verification?: string;
    userAsk?: string; subgoals?: string[]; evidence?: string;
  }) => Promise<{
    verdict: string; reason: string; parseFailed: boolean; transportFailed: boolean;
  }>,
): Promise<ToolResult> {
  const action = (params.action || "").trim();

  if (action === "get") {
    // Agent-keyed (TDD §2): Tony in a Slack thread sees the same goal as
    // Tony in main. Pushes still go only to the canonical main session.
    const g = resolveGoal(db, sessionKey, agentId);
    const view = goalView(g);
    if (g) {
      const dirs = unprocessedDirectives(db, g.agentId);
      if (dirs.length > 0) view.unprocessed_directives = dirs.map((d) => ({
        directive_id: d.id, text: d.text, at: new Date(d.createdAt).toISOString(),
        channel: d.channel, session: d.sessionKey, included_pushes: d.includedPushes,
      }));
    }
    return ok(view);
  }

  if (action === "milestone") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return fail("no goal — milestones sit under a charter objective");
    if (isReflectorSession(sessionKey)) return fail("reflector sessions validate milestones; they do not propose them");
    const title = (params.title || params.objective || "").trim();
    const criteria = (params.acceptance_criteria || "").trim();
    const ids = Array.isArray(params.task_ids) ? params.task_ids.filter((t) => typeof t === "string" && t.trim()) : [];
    if (title.length < MIN_OBJECTIVE_CHARS) return fail("milestone needs a title: one board-sized outcome");
    if (!criteria) return fail("milestone needs acceptance_criteria — the observable end state, with live proof");
    if (ids.length === 0) return fail('milestone needs task_ids linked to real GitHub issues (["owner/repo#N", ...]) — a milestone static code cannot check does not stick');
    if (g.milestone?.status === "proposed") return fail(`a milestone is already proposed and awaiting reflector validation: ${g.milestone.title}`, goalView(g));
    if (g.milestone?.status === "active" && !params.replace) return fail(`milestone already active: ${g.milestone.title}. Finish it (complete, with the linked issues closed), or pass replace=true only when live evidence says it is the wrong milestone`, goalView(g));
    // Static validation first: the issues must exist, and at least one must
    // be open (an all-closed milestone is a victory lap, not work).
    const states = await checkLinkedWork(ids, 30_000);
    const unknown = states.filter((i) => i.state === "unknown");
    if (unknown.length > 0) return fail(`milestone refused by static code: linked work unverifiable — ${unknown.map((i) => `${i.id} (${i.detail})`).join("; ")}. Read the live board and link real issues`);
    if (states.every((i) => i.state === "closed")) return fail("milestone refused by static code: every linked issue is already closed. Pick the highest unblocked OPEN outcome");
    g.milestone = { title, criteria, linkedTaskIds: ids, status: "proposed", proposedAt: Date.now() };
    g.linkedTaskIds = ids;
    g.lastLinkedSig = "";
    addGoalEntry(g, "milestone proposed", `${title} — ${criteria} [${ids.join(", ")}]`);
    saveGoal(db, g);
    return ok({
      milestone_proposed: true,
      note: "static code verified the linked issues exist; the reflector now validates the milestone against live issue states. Work it in this same turn — do not wait idle for the verdict",
      linked: states.map((i) => `${i.id} ${i.state.toUpperCase()} — ${i.detail}`),
      ...goalView(g),
    });
  }

  if (action === "directive_done") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return fail("no goal for this agent");
    const id = (params.directive_id || "").trim();
    const note = (params.note || params.reason || "").trim();
    if (!id) return fail("directive_done needs directive_id (from the push or goal get)");
    if (!note) return fail("directive_done needs a note on what you actually did — never mark one processed without acting on it");
    if (!markDirectiveProcessed(db, g.agentId, id, note)) return fail(`no unprocessed directive ${JSON.stringify(id)} for this agent (already processed, or a wrong id)`);
    addGoalEntry(g, "directive processed", `${id}: ${note}`);
    saveGoal(db, g);
    return ok({ directive_processed: true, directive_id: id, ...goalView(g) });
  }

  if (action === "create") {
    if (isCronSession(sessionKey)) {
      return fail("cron runs are one-shot and have no goal loop; do the work in this turn instead of setting a goal");
    }
    if (isReflectorSession(sessionKey)) {
      return fail("reflector sessions do not own goals; they grade other sessions' goals and record verdicts with action=verdict");
    }
    if (cfg.charters.length > 0) {
      // Charter mode (TDD §1/§7): staff agents get their row from config,
      // workers and personal agents get no rows at all. Nobody creates.
      return cfg.charters.some((c) => c.agentId === agentId)
        ? fail("your goal comes from your charter in plugin config — the plugin ensures the row deterministically, so create is not yours to call. Call get, then propose a milestone from the live board")
        : fail("this agent has no charter, so it has no goal row — workers get tasks on GitHub issues, and personal agents are driven by their cron jobs");
    }
    const objective = (params.objective || "").trim();
    if (objective.length < MIN_OBJECTIVE_CHARS || objective.length > MAX_OBJECTIVE_CHARS) {
      return fail(`objective must be ${MIN_OBJECTIVE_CHARS}–${MAX_OBJECTIVE_CHARS} chars`);
    }
    const existing = resolveGoal(db, sessionKey, agentId);
    if (existing && isProtected(existing) && !params.replace) {
      return fail("the current goal was set by the user; it cannot be replaced by the agent — the user clears it", goalView(existing));
    }
    if (existing && isProtected(existing) && params.replace) {
      return fail("the current goal was set by the user; it cannot be replaced by the agent — the user clears it", goalView(existing));
    }
    if (existing && existing.status === "waiting" && existing.source === "agent" && !params.replace) {
      return fail("this session's goal is parked and still holds the slot; resume it or replace it with replace=true", goalView(existing));
    }
    if (existing && existing.status === "active" && !params.replace) {
      return fail("a goal is already set for this session; finish it with complete, or pass replace=true if it is your own goal and the user redirected you", goalView(existing));
    }
    if (!existing) {
      // One live goal per agent (diagnosis B2, 2026-11-26 fix): goals are
      // scoped per session key, so a fresh Slack thread / cron run / heartbeat
      // session that finds no goal in its own scope used to register a
      // duplicate of the canonical goal. Refuse and point at the existing
      // goal session instead.
      const live = listGoalsForAgent(db, agentId).find(
        (sib) => sib.status !== "done" && sib.status !== "cancelled",
      );
      if (live) {
        return fail(
          "this agent already has a goal in session " + live.sessionKey +
            " (status " + live.status + "); goals are one-per-agent -- work that goal, or have the operator clear it before setting a new one",
          goalView(live),
        );
      }
    }
    const g = existing ?? newGoalRow(sessionKey, agentId);
    g.agentId = agentId;
    g.goal = objective;
    g.acceptanceCriteria = (params.acceptance_criteria || "").trim();
    g.verification = (params.verification || "").trim();
    // Record the user ask alongside the agent-written criteria (bug-4 fix):
    // the judge checks the criteria against the ask. The agent passes the
    // ask it is working from; when absent, the objective stands in for it.
    g.userAsk = (params.user_ask || objective).trim();
    g.status = "active";
    g.source = "agent";
    g.turnsUsed = 0;
    g.consecutiveStalled = 0;
    g.consecutiveTransportFailures = 0;
    g.consecutiveParseFailures = 0;
    g.judgeOutageAlerted = false;
    g.waitingOn = "";
    g.waitingReason = "";
    g.waitingUntil = 0;
    g.pendingHumanDecisions = [];
    if (params.max_turns && Number.isInteger(params.max_turns) && params.max_turns > 0) {
      g.maxTurns = params.max_turns;
    } else if (!existing) {
      g.maxTurns = cfg.defaultMaxTurns;
    }
    g.revision += 1;
    if (Array.isArray(params.task_ids) && params.task_ids.length > 0) {
      g.linkedTaskIds = [...new Set([...g.linkedTaskIds, ...params.task_ids.filter((t) => typeof t === "string")])];
    }
    saveGoal(db, g);
    return ok({ created: true, ...goalView(g) });
  }

  if (action === "link") {
    const ids = Array.isArray(params.task_ids) ? params.task_ids.filter((t) => typeof t === "string") : [];
    if (ids.length === 0) return fail("link needs task_ids");
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return fail("no goal to link cards to");
    g.linkedTaskIds = [...new Set([...g.linkedTaskIds, ...ids])];
    saveGoal(db, g);
    return ok({ linked: true, ...goalView(g) });
  }

  if (action === "complete") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return fail("no goal to complete");
    const evidence = (params.evidence || "").trim();
    if (evidence.length < MIN_OBJECTIVE_CHARS) return fail("complete needs evidence that the outcome exists");
    if (g.source === "charter" && g.milestone?.status !== "active") {
      return fail(g.milestone
        ? "your milestone is still proposed (reflector validation pending) — complete applies to the active milestone, and the charter objective itself never auto-completes"
        : "no active milestone to complete. The charter objective never auto-completes: propose a milestone from the live board first", goalView(g));
    }
    // Static gate BEFORE any reflector call (acceptance 4).
    const gate = await staticDoneGate(g, evidence);
    if (!gate.ok) {
      addGoalEntry(g, "done claim rejected by static code", gate.reason);
      g.lastDenial = `complete claim rejected by static code: ${gate.reason}`;
      saveGoal(db, g);
      return fail(gate.reason + ". The goal stays active; close the linked work for real, or cite the merged PR", goalView(g));
    }
    if (cfg.reflectorEnabled) {
      // Reflector gate (2026-11-19): a completion claim no longer closes
      // the goal on the spot. The request is recorded; the plugin sends
      // it to the reflector session, and the status flips only if the
      // reflector's verdict approves it. A denial is pushed back into
      // this session with the contradicting evidence.
      if (g.pendingRequest) {
        return fail(`a ${g.pendingRequest.kind} request is already awaiting validation — wait for the reflector's verdict`, goalView(g));
      }
      g.pendingRequest = { kind: "complete", reason: evidence, requestedAt: Date.now() };
      saveGoal(db, g);
      return ok({
        validation_pending: true,
        note: "completion recorded for reflector validation — the goal stays active until the reflector approves it; a denial will be pushed back into this session",
        ...goalView(g),
      });
    }
    const decision = await runJudge({
      goal: g.goal,
      response: evidence,
      acceptanceCriteria: g.acceptanceCriteria,
      verification: g.verification,
      userAsk: g.userAsk,
      subgoals: g.subgoals,
      evidence,
    });
    if (decision.transportFailed) {
      return fail(`completion unverified: judge unavailable (${decision.reason}); the goal stays open — retry complete later`, { verdict: "unverified", reason: decision.reason });
    }
    if (decision.verdict !== "done") {
      return fail(`completion audit refused: ${decision.verdict} — ${decision.reason}`, { verdict: decision.verdict, reason: decision.reason });
    }
    g.status = "done";
    g.lastVerdict = "done";
    g.lastReason = decision.reason;
    saveGoal(db, g);
    return ok({ completed: true, reason: decision.reason });
  }

  if (action === "wait") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g || g.status !== "active") return fail("no active goal to wait on");
    const on = (params.on || "").trim().toLowerCase();
    const reason = (params.reason || "").trim();
    const req: PendingRequest = { kind: "wait", on, reason, requestedAt: Date.now() };
    if (on === "subagents") {
      req.reason = reason || "waiting on delegated subagents";
    } else if (on === "process") {
      if (!(params.process_session || "").trim()) return fail("wait on=process needs process_session");
      req.processSession = (params.process_session || "").trim();
      req.reason = reason || `waiting on process ${req.processSession}`;
    } else if (on === "seconds") {
      const secs = Number(params.seconds || 0);
      if (!Number.isFinite(secs) || secs <= 0) return fail("wait on=seconds needs seconds > 0");
      req.seconds = secs;
      req.reason = reason || `waiting ${secs}s`;
    } else if (on === "user") {
      const q = (params.question || reason || "").trim();
      if (!q) return fail("wait on=user needs a question");
      req.reason = q;
    } else {
      return fail("wait needs on=subagents|process|seconds|user");
    }
    if (cfg.reflectorEnabled) {
      // Reflector gate (2026-11-19): the agent cannot park its own goal.
      // The request is recorded; the plugin applies it only if the
      // reflector session's verdict approves it. Until then the goal
      // stays ACTIVE and keeps being driven.
      if (g.pendingRequest) {
        return fail(`a ${g.pendingRequest.kind} request is already awaiting validation — wait for the reflector's verdict`, goalView(g));
      }
      g.pendingRequest = req;
      saveGoal(db, g);
      return ok({
        validation_pending: true,
        on,
        note: "wait recorded for reflector validation — the goal stays active until the reflector approves the park; a denial will be pushed back into this session",
        ...goalView(g),
      });
    }
    applyWaitRequest(g, req);
    saveGoal(db, g);
    return ok({ ...goalView(g), waiting: true, on });
  }

  if (action === "verdict") {
    // Reflector-only: record the reflector session's ruling on the
    // pending evaluation of ANOTHER session's goal (same agent). This
    // writes the verdict onto the target goal's row; it never flips the
    // target's status — the plugin applies verdicts when the reflector's
    // turn ends, and it is the only writer of status transitions here.
    if (!isReflectorSession(sessionKey)) {
      return fail("verdict is a reflector-only action — working sessions cannot grade goals");
    }
    const targetKey = (params.target_session_key || "").trim();
    const evalId = (params.eval_id || "").trim();
    if (!targetKey || !evalId) return fail("verdict needs target_session_key and eval_id");
    const verdictRaw = (params.verdict || "").trim().toLowerCase();
    if (verdictRaw !== "done" && verdictRaw !== "continue" && verdictRaw !== "blocked" && verdictRaw !== "wait") {
      return fail("verdict needs verdict=done|continue|blocked|wait");
    }
    const reason = (params.reason || "").trim();
    if (!reason) return fail("verdict needs a reason citing the evidence");
    const target = getGoal(db, targetKey);
    if (!target) return fail(`no goal at ${targetKey}`);
    if (target.agentId !== agentId) return fail("a reflector grades only its own agent's goals");
    if (!target.pendingEval) return fail("no evaluation is in flight for that goal");
    if (target.pendingEval.evalId !== evalId) {
      return fail(`eval_id mismatch: the in-flight evaluation is ${target.pendingEval.evalId}`);
    }
    if (target.pendingEval.verdict) return fail("a verdict is already recorded for this evaluation");
    const decisionRaw = (params.decision || "").trim().toLowerCase();
    target.pendingEval = {
      ...target.pendingEval,
      verdict: {
        verdict: verdictRaw,
        reason,
        decision: decisionRaw === "approve" ? "approve" : decisionRaw === "deny" ? "deny" : undefined,
        blocker: (params.blocker || "").trim() || undefined,
        humanCategory: (params.human_category || "").trim() || undefined,
        humanDecision: (params.human_decision || "").trim() || undefined,
        waitForSeconds: typeof params.wait_for_seconds === "number" && params.wait_for_seconds > 0 ? params.wait_for_seconds : undefined,
        at: Date.now(),
      },
    };
    saveGoal(db, target);
    return ok({ recorded: true, target_session_key: targetKey, eval_id: evalId, verdict: verdictRaw });
  }

  if (action === "resume") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return fail("no goal to resume");
    if (g.status !== "waiting" && g.status !== "paused") {
      return fail(`goal is ${g.status}, not waiting/paused — nothing to resume`, goalView(g));
    }
    if (g.pausedBy === "human") {
      return fail("a human paused this goal; only a human resumes it (goal-admin resume)", goalView(g));
    }
    g.status = "active";
    g.waitingOn = "";
    g.waitingReason = "";
    g.waitingUntil = 0;
    g.consecutiveStalled = 0;
    saveGoal(db, g);
    return ok({ resumed: true, ...goalView(g) });
  }

  if (action === "clear") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return ok({ cleared: false, goal: null });
    if (isProtected(g)) return fail(protectedRefusal(g, "clearing it"), goalView(g));
    g.status = "cancelled";
    saveGoal(db, g);
    return ok({ cleared: true });
  }

  if (action === "list") {
    // Scoping rule: only this agent's goals — never another agent's.
    // Cancelled goals are not listed (they are done with, not active work).
    const goals = listGoalsForAgent(db, agentId).filter((g) => g.status !== "cancelled");
    return ok({ goals: goals.map(goalListView) });
  }

  if (action === "search") {
    const query = (params.query || "").trim();
    if (query.length < 2) return fail("search needs query of at least 2 characters");
    const q = query.toLowerCase();
    const goals = listGoalsForAgent(db, agentId).filter((g) => g.status !== "cancelled");
    const matches = goals.filter((g) => {
      const hay = [
        g.goal,
        g.acceptanceCriteria,
        ...g.entries.flatMap((e) => [e.title, e.description]),
      ].join("\n").toLowerCase();
      return hay.includes(q);
    });
    return ok({ query, goals: matches.map(goalListView) });
  }

  if (action === "update") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return fail("no goal to update");
    // Same overwrite protection as create: a user-set goal can only be
    // changed by the user/operator via setUserGoal.
    if (isProtected(g)) return fail(protectedRefusal(g, "editing objective/criteria"), goalView(g));
    const hasObjective = typeof params.objective === "string" && params.objective.trim().length > 0;
    const hasCriteria = typeof params.acceptance_criteria === "string";
    const hasVerification = typeof params.verification === "string";
    const hasMaxTurns = typeof params.max_turns === "number";
    const hasSubgoals = Array.isArray(params.subgoals);
    if (!hasObjective && !hasCriteria && !hasVerification && !hasMaxTurns && !hasSubgoals) {
      return fail("update needs at least one of objective/acceptance_criteria/verification/max_turns/subgoals");
    }
    if (hasObjective) {
      const objective = (params.objective as string).trim();
      if (objective.length < MIN_OBJECTIVE_CHARS || objective.length > MAX_OBJECTIVE_CHARS) {
        return fail(`objective must be ${MIN_OBJECTIVE_CHARS}–${MAX_OBJECTIVE_CHARS} chars`);
      }
      g.goal = objective;
    }
    if (hasCriteria) g.acceptanceCriteria = (params.acceptance_criteria as string).trim();
    if (hasVerification) g.verification = (params.verification as string).trim();
    if (hasMaxTurns && Number.isInteger(params.max_turns) && (params.max_turns as number) > 0) {
      g.maxTurns = params.max_turns as number;
    }
    if (hasSubgoals) {
      g.subgoals = (params.subgoals as unknown[]).filter((t): t is string => typeof t === "string");
    }
    g.revision += 1;
    saveGoal(db, g);
    return ok({ updated: true, ...goalView(g) });
  }

  if (action === "set_status") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return fail("no goal to change status on");
    const status = (params.status || "").trim().toLowerCase();
    if (status !== "active" && status !== "completed") {
      return fail("set_status needs status=active|completed");
    }
    const reason = (params.reason || "").trim();
    if (!reason) return fail("set_status needs a non-empty reason");
    // Same protection as create: a user-set goal's status can only be
    // changed by the user. Exception: the user already cleared it (status
    // cancelled) — the goal is released, so the agent may reopen it.
    // To finish a user-set goal, use `complete` (audited), not set_status.
    if (g.source === "charter") return fail(protectedRefusal(g, "set_status"), goalView(g));
    if (g.source === "user" && g.status !== "cancelled") {
      return fail("the current goal was set by the user; its status can only be changed by the user — use complete (audited) to finish it", goalView(g));
    }
    if (status === "completed") {
      // Completed keeps the row + history (do NOT delete).
      g.status = "done";
    } else {
      // Reopens a done / cancelled / paused goal.
      g.status = "active";
      g.waitingOn = "";
      g.waitingReason = "";
      g.waitingUntil = 0;
      g.consecutiveStalled = 0;
    }
    g.lastReason = reason;
    g.revision += 1;
    saveGoal(db, g);
    return ok({ status: g.status, ...goalView(g) });
  }

  if (action === "create_entry") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return fail("no goal to add an entry to");
    const title = (params.title || "").trim();
    if (!title) return fail("create_entry needs title");
    const entry: GoalEntry = {
      id: randomUUID(),
      title,
      current_state: (params.current_state || "").trim(),
      description: (params.description || "").trim(),
      effective_at: typeof params.effective_at === "number" && params.effective_at > 0
        ? params.effective_at
        : Date.now(),
    };
    g.entries = [...g.entries, entry];
    saveGoal(db, g);
    return ok({ entry_id: entry.id, entry, ...goalView(g) });
  }

  if (action === "update_entry") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return fail("no goal to update an entry on");
    const id = (params.update_id || "").trim();
    if (!id) return fail("update_entry needs update_id");
    const entry = g.entries.find((e) => e.id === id);
    if (!entry) return fail(`no entry ${JSON.stringify(id)} on this goal`);
    const hasChange =
      typeof params.title === "string" ||
      typeof params.current_state === "string" ||
      typeof params.description === "string" ||
      typeof params.effective_at === "number";
    if (!hasChange) {
      return fail("update_entry needs at least one of title/current_state/description/effective_at");
    }
    if (typeof params.title === "string") entry.title = params.title.trim();
    if (typeof params.current_state === "string") entry.current_state = params.current_state.trim();
    if (typeof params.description === "string") entry.description = params.description.trim();
    if (typeof params.effective_at === "number" && params.effective_at > 0) {
      entry.effective_at = params.effective_at;
    }
    saveGoal(db, g);
    return ok({ updated: true, entry, ...goalView(g) });
  }

  if (action === "delete_entry") {
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return fail("no goal to delete an entry from");
    const id = (params.update_id || "").trim();
    if (!id) return fail("delete_entry needs update_id");
    const before = g.entries.length;
    g.entries = g.entries.filter((e) => e.id !== id);
    if (g.entries.length === before) return fail(`no entry ${JSON.stringify(id)} on this goal`);
    saveGoal(db, g);
    return ok({ deleted: true, entry_id: id, ...goalView(g) });
  }

  if (action === "delete") {
    // Deleting removes the row entirely — only for mistakes / an explicit
    // user request. Finished goals should use set_status completed (or
    // complete) instead, which keeps the row + history.
    if (params.confirm !== true) {
      return fail("delete removes the goal permanently — pass confirm=true to confirm; finished goals should use set_status completed instead");
    }
    const g = resolveGoal(db, sessionKey, agentId);
    if (!g) return ok({ deleted: false, goal: null });
    // Same protection as create: the agent never deletes a user-set goal.
    if (isProtected(g)) return fail(protectedRefusal(g, "deleting it"), goalView(g));
    deleteGoal(db, g.sessionKey);
    return ok({ deleted: true });
  }

  return fail(`unknown action ${JSON.stringify(action)}`);
}

/** Word-set Jaccard similarity (0..1). Hermes uses difflib SequenceMatcher; this is the close, dependency-free equivalent. */
export function responseSimilarity(a: string, b: string): number {
  const words = (s: string) =>
    new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0));
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  return inter / (wa.size + wb.size - inter);
}

export function normalizeSnippet(response: string): string {
  return response.split(/\s+/).join(" ").trim().slice(0, 2000);
}

export interface TurnEndDecision {
  action: "skipped" | "done" | "paused" | "waiting" | "pushed" | "wake_scheduled" | "push_failed" | "continued_no_push";
  reason: string;
  verdict?: string;
}

/** The verdict shape the turn-end application consumes (JudgeResult is a superset). */
export interface TurnJudgeResult {
  verdict: string;
  reason: string;
  parseFailed: boolean;
  transportFailed: boolean;
  blocker?: string;
  humanCategory?: string;
  humanDecision?: string;
  waitForSeconds?: number;
}

/**
 * The turn-end evaluation. Called from the agent_end hook. Runs the Judge
 * on the goal (ALL goals, agent goals included — the Hermes bug-2 fix),
 * then decides: done / blocked-pause / wait-park / stall-pause /
 * budget-pause / judge-outage-pause / push the continuation prompt.
 */
export async function evaluateTurnEnd(
  db: DatabaseSync,
  sessionKey: string,
  agentId: string,
  lastResponse: string,
  cfg: GoalConfig,
  judgeOpts: JudgeOptions,
  pushOpts: PushOptions,
  judgeFn: (input: {
    goal: string; response: string; acceptanceCriteria?: string; verification?: string;
    userAsk?: string; subgoals?: string[]; evidence?: string;
  }) => Promise<TurnJudgeResult> = (input) => judgeGoal(input, judgeOpts),
): Promise<TurnEndDecision> {
  if (isCronSession(sessionKey)) return { action: "skipped", reason: "cron session" };
  let g = getGoal(db, sessionKey);
  if (!g) return { action: "skipped", reason: "no goal for this session" };
  if (g.status === "done" || g.status === "cancelled") return { action: "skipped", reason: `goal ${g.status}` };
  if (g.status === "paused") {
    if (g.pausedBy === "human") return { action: "skipped", reason: "goal paused by a human" };
    // Legacy plugin pause (pre-2026-12-18 stall/budget/outage pause): the
    // plugin no longer pauses goals, so nothing human is being respected
    // here. Resume and grade this turn.
    g.status = "active";
    saveGoal(db, g);
  }
  if (g.status === "waiting") {
    // A seconds-wait whose timer elapsed resumes on the next turn-end.
    if (g.waitingOn === "seconds" && g.waitingUntil > 0 && Date.now() >= g.waitingUntil) {
      g.status = "active";
      g.waitingOn = "";
      g.waitingReason = "";
      g.waitingUntil = 0;
      saveGoal(db, g);
    } else {
      return { action: "skipped", reason: `goal waiting (${g.waitingOn})` };
    }
  }
  const response = (lastResponse || "").trim();
  if (!response) return { action: "skipped", reason: "empty response (nothing to evaluate)" };

  // Hard gates before the judge call (2026-12-22): grading costs a model
  // request, so a quota-parked or at-budget goal is not graded at all —
  // pushOrSchedule converts the continuation into the reset/day-roll wake.
  if (g.quotaBlockedUntil > Date.now() || budgetState(g, cfg.dailyRequestBudget).atBudget) {
    return pushOrSchedule(db, g, agentId, continuationFor(g), cfg, pushOpts, {
      reason: "turn-end grading skipped — hard quota/budget gate",
    });
  }

  // Judge (separate model call). ALL goals, agent goals included.
  chargeBudget(g, db);
  const judge = await judgeFn(
    {
      goal: g.goal,
      response,
      acceptanceCriteria: g.acceptanceCriteria,
      verification: g.verification,
      userAsk: g.userAsk,
      subgoals: g.subgoals,
    },
  );

  // W16 re-gate: the judge call takes ~60s, and the goal may have changed
  // while it ran — another evaluation may have paused or parked it, or
  // the agent may have updated it. Re-read the registry and continue
  // only if this goal is still active at this revision. A pause written
  // mid-judge is authoritative: return without writing the stale copy
  // back (saveGoal is a full-row upsert — a stale save would write
  // `active` over the pause), without charging a turn, and without
  // pushing. Everything below this point is synchronous until the push,
  // so no second re-gate is needed before it.
  const fresh = getGoal(db, sessionKey);
  if (!fresh || fresh.status !== "active" || fresh.revision !== g.revision) {
    return {
      action: "skipped",
      reason: `goal ${fresh?.status ?? "deleted"} while judging — no push, no turn charged`,
      verdict: judge.verdict,
    };
  }
  g = fresh;
  return applyTurnVerdict(db, g, agentId, response, judge, cfg, pushOpts);
}

/**
 * Durable wakes + backoff (2026-12-18, Den's order: "the plugin must react
 * instantly; if a session stopped, the plugin checks why, and if the goal
 * is not reached the session must not stay stopped").
 *
 * The decision is always made at the event (turn-end, worker-end, verdict).
 * When pushing right now would be wrong — the session was just pushed, the
 * agent is stalling, the model quota is dead until its daily reset, a wait
 * has not expired, a push just failed — the decision is stored ON THE ROW
 * as nextWakeAt + wakePrompt, and the in-plugin sweeper fires it when due.
 * Nothing here needs an external supervisor cron, and a gateway restart
 * cannot lose a scheduled wake.
 *
 * The plugin never pauses a goal. Stall, budget, judge outage and parse
 * failures used to pause (the 2026-12-17 stall-pause sat dead until a human
 * resumed it); now they escalate the prompt and back off the timing. The
 * only pause that stays paused is one a human asked for
 * (pausedBy="human", goal-admin pause).
 */
export const BACKOFF_MINUTES = [120, 240, 480, 480, 480];

export function backoffMs(level: number): number {
  const i = Math.min(Math.max(level - 1, 0), BACKOFF_MINUTES.length - 1);
  return BACKOFF_MINUTES[i] * 60_000;
}

/** Daily free-quota 429 (OpenRouter resets 00:00 UTC) vs a transient 429. */
export function quotaWakeAt(text: string, level: number): number | null {
  const t = text || "";
  if (/free-models-per-day|per-day|daily.*(quota|limit)|quota.*(exhaust|exceeded)/i.test(t)) {
    const d = new Date();
    const reset = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 5);
    return reset;
  }
  if (/\b429\b|rate.?limit|too many requests|AI service needs a short break/i.test(t)) {
    return Date.now() + Math.max(30 * 60_000, backoffMs(level));
  }
  return null;
}

export function scheduleWake(g: GoalRow, at: number, reason: string, prompt = ""): void {
  g.nextWakeAt = at;
  g.wakeReason = reason;
  g.wakePrompt = prompt;
}

export function clearWake(g: GoalRow): void {
  g.nextWakeAt = 0;
  g.wakeReason = "";
  g.wakePrompt = "";
}

export function continuationFor(g: GoalRow): string {
  return buildContinuationPrompt({
    goal: g.goal,
    acceptanceCriteria: g.acceptanceCriteria,
    verification: g.verification,
    subgoals: g.subgoals,
    pendingHumanDecisions: g.pendingHumanDecisions,
  });
}

export function escalationFor(g: GoalRow): string {
  return buildEscalationPrompt({
    goal: g.goal,
    acceptanceCriteria: g.acceptanceCriteria,
    verification: g.verification,
    stalledTurns: Math.max(g.consecutiveStalled, 1),
    lastReason: g.lastReason,
    pendingHumanDecisions: g.pendingHumanDecisions,
  });
}

/**
 * Push now, or store a durable wake. Every plugin push goes through here,
 * so the minimum push interval and the push-failure retry apply uniformly
 * (continuations, nudges, denials, due wakes). A failed push is never a
 * dead end: it reschedules itself with backoff.
 */
export async function pushOrSchedule(
  db: DatabaseSync,
  g: GoalRow,
  agentId: string,
  prompt: string,
  cfg: GoalConfig,
  pushOpts: PushOptions,
  opts: { reason: string; notBefore?: number; failureLevel?: number },
): Promise<TurnEndDecision> {
  const now = Date.now();
  // Every push is self-contained (TDD gap 13): strip any older context
  // block, attach the current milestone + Den's unprocessed directives
  // verbatim. A wake stored hours ago therefore never carries stale
  // directives, and the session can reset without losing the goal.
  const ctx = pushContext(db, g);
  prompt = ctx.block ? `${stripPushContext(prompt)}\n\n${ctx.block}` : stripPushContext(prompt);
  // HARD quota gate (2026-12-22): a daily-quota 429 parks the goal until
  // the 00:00 UTC reset (quotaBlockedUntil, set where the error is
  // observed). While parked, no push fires for ANY reason — stall, idle,
  // blocked re-check, wake, retry — and nothing is charged. The stored
  // wake is the reset itself.
  if (g.quotaBlockedUntil > now) {
    const at = Math.max(g.quotaBlockedUntil, opts.notBefore ?? 0);
    scheduleWake(g, at, `${opts.reason} [quota-blocked: daily free quota exhausted, parked until the 00:00 UTC reset]`, prompt);
    saveGoal(db, g);
    return {
      action: "wake_scheduled",
      reason: `${opts.reason} — quota-blocked, no push until reset wake in ${Math.round((at - now) / 60_000)}m`,
    };
  }
  // HARD budget gate (2026-12-22): budget_limit is a stop, not a stretch.
  // The Dec 21 cadence made at-budget pushes continue at 4h pacing;
  // Monica still reached 15 pushes against a limit of 12 on Dec 22.
  // Config-level pacing failed twice, so this is code: at budget, the
  // only thing scheduled is a wake just past the UTC day roll. Den's
  // directives still queue in the inbox (capture is not a push) and ride
  // the first post-roll push.
  const budget = budgetState(g, cfg.dailyRequestBudget);
  if (budget.atBudget) {
    const at = Math.max(nextBudgetReset(now), opts.notBefore ?? 0);
    scheduleWake(g, at, `${opts.reason} [daily budget ${budget.used}/${budget.limit} reached — hard stop until day roll]`, prompt);
    saveGoal(db, g);
    return {
      action: "wake_scheduled",
      reason: `${opts.reason} — daily budget ${budget.used}/${budget.limit} reached, hard stop: wake at day roll in ${Math.round((at - now) / 60_000)}m`,
    };
  }
  const minIntervalMs = cfg.minPushIntervalSeconds * 1000;
  const earliest = Math.max(
    opts.notBefore ?? 0,
    g.lastPushAt ? g.lastPushAt + minIntervalMs : 0,
  );
  if (earliest > now + 5_000) {
    scheduleWake(g, earliest, opts.reason, prompt);
    saveGoal(db, g);
    return {
      action: "wake_scheduled",
      reason: `${opts.reason} — wake scheduled in ${Math.round((earliest - now) / 60_000)}m (backoff/min push interval)`,
    };
  }
  clearWake(g);
  chargeBudget(g);
  saveGoal(db, g);
  if (cfg.dryRun) return { action: "pushed", reason: `DRY RUN — would push (${opts.reason})` };
  countDirectivePush(db, ctx.directiveIds);
  const pushed = await pushContinuation(agentId, g.sessionKey, prompt, pushOpts);
  // Re-read: the push can take a while and another path may have updated
  // the row (pending eval, wait request). Never write a stale row back.
  const fresh = getGoal(db, g.sessionKey) ?? g;
  if (pushed.ok) {
    fresh.lastPushAt = Date.now();
    saveGoal(db, fresh);
    return { action: "pushed", reason: opts.reason };
  }
  const retryAt = Date.now() + backoffMs(opts.failureLevel ?? 1);
  if (fresh.status !== "done" && fresh.status !== "cancelled" && fresh.pausedBy !== "human") {
    scheduleWake(fresh, retryAt, `push retry after failure: ${opts.reason}`, prompt);
    saveGoal(db, fresh);
  }
  return {
    action: "push_failed",
    reason: `push failed (${pushed.detail}) — retry wake scheduled in ${Math.round((retryAt - Date.now()) / 60_000)}m`,
  };
}

/**
 * Apply a turn-end verdict to the goal row (the post-judge half of
 * evaluateTurnEnd, extracted so the reflector path applies verdicts
 * through exactly the same code). `g` must be the fresh registry row;
 * the caller owns gating (status / revision / pending-eval checks).
 *
 * Every outcome except DONE leaves the session with either a pushed turn
 * or a durable wake. There is no path here that stops a goal and walks
 * away.
 */
export async function applyTurnVerdict(
  db: DatabaseSync,
  g: GoalRow,
  agentId: string,
  response: string,
  judge: TurnJudgeResult,
  cfg: GoalConfig,
  pushOpts: PushOptions,
): Promise<TurnEndDecision> {
  if (judge.transportFailed) {
    // The judge being unreachable says nothing about the goal. It used to
    // pause after N outages; a quota outage then needed a human (or a
    // crutch cron) to resume. Now: no turn charged, and a wake at the
    // quota reset when the failure names a daily cap, else exponential
    // backoff. The woken turn re-grades itself at its own turn-end.
    g.consecutiveTransportFailures += 1;
    g.turnsUsed = Math.max(0, g.turnsUsed - 1);
    g.lastVerdict = "judge_unavailable";
    g.lastReason = judge.reason;
    const wakeAt = quotaWakeAt(judge.reason, g.consecutiveTransportFailures)
      ?? Date.now() + backoffMs(g.consecutiveTransportFailures);
    // A daily-quota judge failure parks the goal in code (2026-12-22):
    // pushOrSchedule's hard quota gate reads this field, so no later
    // path (stall, idle, blocked re-check, sweeper) can push or grade
    // until the reset.
    if (isDailyQuotaError(judge.reason)) {
      g.quotaBlockedUntil = Math.max(g.quotaBlockedUntil, wakeAt);
    }
    return {
      ...(await pushOrSchedule(db, g, agentId,
        `${continuationFor(g)}\n\n[goal plugin] The previous turn could not be graded (judge unavailable ${g.consecutiveTransportFailures}x). Do the work; this turn will be graded at its end.`,
        cfg, pushOpts, { reason: `judge unavailable (${g.consecutiveTransportFailures}x): ${judge.reason}`, notBefore: wakeAt, failureLevel: g.consecutiveTransportFailures })),
      verdict: "judge_unavailable",
    };
  }
  g.consecutiveTransportFailures = 0;
  g.lastVerdict = judge.verdict;
  g.lastReason = judge.reason;
  g.consecutiveParseFailures = judge.parseFailed ? g.consecutiveParseFailures + 1 : 0;

  // Issue-ref check (TDD §5, the #6210 case): a verdict reason that names
  // an issue gets checked against the real title/state. A mismatch means
  // the loop's picture is wrong, so the verdict does not stand — it becomes
  // a stall escalation carrying the real facts. Bare refs with no
  // description are judged on state only.
  if (g.repo || /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+/.test(judge.reason)) {
    const refs = await checkIssueRefs(judge.reason, g.repo);
    if (refs.mismatches.length > 0) {
      g.consecutiveStalled += 1;
      g.lastVerdict = "continue";
      g.lastReason = `verdict downgraded by static issue-ref check: ${refs.mismatches.join("; ")}`;
      addGoalEntry(g, "verdict downgraded (issue-ref mismatch)", `${g.lastReason}. Original verdict: ${judge.verdict} — ${judge.reason}`);
      return {
        ...(await pushOrSchedule(db, g, agentId,
          `${escalationFor(g)}\n\n[goal plugin] YOUR PICTURE IS WRONG — static code checked the issues the last verdict named against GitHub:\n` +
          refs.mismatches.map((m) => `- MISMATCH: ${m}`).join("\n") +
          (refs.facts.length ? `\nReal state:\n${refs.facts.map((f) => `- ${f}`).join("\n")}` : "") +
          "\nDo not repeat the wrong claim. Re-read those issues live, name in one line what was wrong, then act on the corrected picture.",
          cfg, pushOpts, { reason: `issue-ref mismatch stall escalation: ${refs.mismatches[0]}`, failureLevel: Math.max(g.consecutiveStalled, 1) })),
        verdict: "continue",
      };
    }
  }

  if (judge.verdict === "done") {
    // Static code decides done, not the model (TDD §5): every linked issue
    // closed, or a merged PR in the reason/response that gh verifies.
    const gate = await staticDoneGate(g, `${judge.reason}\n${response}`);
    if (!gate.ok) {
      g.consecutiveStalled += 1;
      g.lastVerdict = "continue";
      g.lastReason = gate.reason;
      addGoalEntry(g, "done verdict rejected by static code", `${gate.reason}. Reflector said: ${judge.reason}`);
      return {
        ...(await pushOrSchedule(db, g, agentId,
          `${escalationFor(g)}\n\n[goal plugin] A done verdict was REJECTED by static code: ${gate.reason}. Linked work that is open is not done, whatever the prose says. Close it for real, with live proof.`,
          cfg, pushOpts, { reason: `done rejected by static code: ${gate.reason}`, failureLevel: Math.max(g.consecutiveStalled, 1) })),
        verdict: "continue",
      };
    }
    if (g.source === "charter") {
      // Milestone done; the objective never auto-completes. The next push
      // asks for the next milestone (pushContext does that automatically).
      const doneTitle = g.milestone?.title ?? "milestone";
      addGoalEntry(g, "milestone done", `${doneTitle} — ${gate.reason}. Verdict: ${judge.reason}`);
      g.milestone = null;
      g.linkedTaskIds = [];
      g.lastLinkedSig = "";
      g.consecutiveStalled = 0;
      g.turnsUsed += 1;
      return {
        ...(await pushOrSchedule(db, g, agentId,
          `[goal plugin] Milestone done, verified by static code: "${doneTitle}" — ${gate.reason}.\nThe charter objective does not complete with it: ${g.goal}\nPropose the NEXT milestone from the live board in this turn, then start it.`,
          cfg, pushOpts, { reason: `milestone done (${doneTitle}) — next milestone` })),
        verdict: "done",
      };
    }
    g.status = "done";
    clearWake(g);
    saveGoal(db, g);
    return { action: "done", reason: judge.reason, verdict: "done" };
  }

  if (judge.verdict === "wait") {
    const secs = judge.waitForSeconds && judge.waitForSeconds > 0 ? judge.waitForSeconds : 600;
    g.status = "waiting";
    g.waitingOn = "seconds";
    g.waitingUntil = Date.now() + secs * 1000;
    g.waitingReason = judge.reason || `waiting ${secs}s`;
    // The wake IS the resume: the sweeper flips it active and pushes at
    // expiry, even if the session never ends another turn.
    scheduleWake(g, g.waitingUntil, `timed wait expired (${secs}s)`);
    saveGoal(db, g);
    return { action: "waiting", reason: g.lastReason, verdict: "wait" };
  }

  if (judge.verdict === "blocked") {
    const blocker = judge.blocker || "unknown";
    if (blocker !== "transient" && !(blocker === "human_only" && judge.humanCategory === "reversible_choice")) {
      // Human-only or unknown: stays ACTIVE (2026-12-10), and since
      // 2026-12-18 it also carries a wake. "No push" used to mean the
      // hourly supervisor was the only thing that ever looked again.
      if (judge.humanDecision) {
        g.pendingHumanDecisions = [...new Set([...g.pendingHumanDecisions, judge.humanDecision])];
      }
      g.consecutiveStalled = 0;
      return {
        ...(await pushOrSchedule(db, g, agentId,
          `${continuationFor(g)}\n\n[goal plugin] Last verdict: blocked — ${judge.reason}\nRe-check that blocker with live evidence first. If it still holds, do not stop: pick the next unblocked item toward the goal and produce a concrete artifact for it (PR/commit link or an issue comment with exact evidence).`,
          cfg, pushOpts, { reason: `blocked re-check: ${judge.reason}`, notBefore: Date.now() + 240 * 60_000 })),
        verdict: "blocked",
      };
    }
    if (judge.humanDecision) {
      g.pendingHumanDecisions = [...new Set([...g.pendingHumanDecisions, judge.humanDecision])];
    }
    // Transient / reversible choice: fall through to the push.
  }

  if (g.consecutiveParseFailures >= cfg.maxParseFailures) {
    return {
      ...(await pushOrSchedule(db, g, agentId, continuationFor(g), cfg, pushOpts, {
        reason: `judge output unparseable ${g.consecutiveParseFailures}x — continuing unaudited this once, next turn re-grades`,
        notBefore: Date.now() + backoffMs(g.consecutiveParseFailures),
      })),
      verdict: judge.verdict,
    };
  }

  // Stall: repeated replies change the prompt and the timing, never the
  // status. Escalation starts at the second repeat; from maxStalledTurns
  // the wake backs off (10m → 20m → 40m → 60m → 120m) so a stuck agent
  // cannot burn the shared daily quota.
  const snippet = normalizeSnippet(response);
  const same = Boolean(g.lastResponseSnippet) && responseSimilarity(g.lastResponseSnippet, snippet) >= 0.85;
  g.consecutiveStalled = same ? g.consecutiveStalled + 1 : 0;
  g.lastResponseSnippet = snippet;

  // Turn budget: a budget is a pacing device, not a stop order. Den's
  // rule is that an unreached goal keeps the session working, so the
  // budget extends itself, the extension is recorded, and the prompt
  // demands a corrected picture before more turns are spent.
  let budgetNote = "";
  if (g.turnsUsed >= g.maxTurns) {
    const old = g.maxTurns;
    g.maxTurns += Math.max(cfg.defaultMaxTurns, 20);
    addGoalEntry(g, "turn budget auto-extended",
      `Budget ${old} reached with the goal unreached; extended to ${g.maxTurns} by the plugin (2026-12-18: an unreached goal does not stay stopped).`);
    budgetNote = `\n\n[goal plugin] You used the whole turn budget (${old}) without reaching the goal. Before spending more turns, re-read the live state from GitHub Issues and the running system, name what your old picture got wrong, then act.`;
  }

  g.turnsUsed += 1;
  const stalled = g.consecutiveStalled;
  const prompt = (stalled >= 2 || budgetNote ? escalationFor(g) : continuationFor(g)) + budgetNote;
  const notBefore = stalled >= cfg.maxStalledTurns
    ? Date.now() + backoffMs(stalled - cfg.maxStalledTurns + 1)
    : budgetNote ? Date.now() + 10 * 60_000 : 0;
  return {
    ...(await pushOrSchedule(db, g, agentId, prompt, cfg, pushOpts, {
      reason: stalled >= 2 ? `stall escalation (${stalled} repeated turns): ${judge.reason}` : judge.reason,
      notBefore,
      failureLevel: Math.max(stalled, 1),
    })),
    verdict: judge.verdict,
  };
}
