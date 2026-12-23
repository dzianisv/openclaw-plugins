/**
 * goal registry — one goal row per AGENT (unique agent_id, 2026-12-18 TDD),
 * in SQLite. The session key on the row is only the canonical main session
 * pushes land in; every session of the agent resolves the same row.
 *
 * Keyed to the session KEY (e.g. `agent:product-lead-agentpod:main`), NOT a
 * rotating session id. The session key survives compaction/rotation, which
 * fixes Hermes bug 1 (the goal died at context compression because the
 * registry keyed on a rotating session_id).
 *
 * The live goal state lives ONLY here. Never in a file (no GOAL_STATE.md),
 * never in AGENTS.md. The agent reads it via goal(action="get").
 *
 * DB file: <openclaw state dir>/goal.db — a separate file from the
 * gateway's own openclaw.sqlite, so the plugin never contends with the
 * gateway's writes.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type GoalStatus = "active" | "waiting" | "done" | "cancelled" | "paused";
export type GoalSource = "user" | "agent" | "charter";

/** Charter for one staff agent (plugin config, owned by Den — TDD 2026-12-18 §1).
 * The plugin compiles this into the agent's goal row deterministically; no LLM
 * anywhere in that path, and the agent cannot edit these fields. */
export interface Charter {
  agentId: string;
  objective: string;
  acceptanceCriteria: string;
  verification: string;
  /** owner/repo whose live board the reflector snapshot reads. */
  repo: string;
  /** Canonical execution session pushes land in. Default agent:<id>:main. */
  sessionKey: string;
  dailyBudget?: number;
}

/** One board-sized outcome under the charter objective (TDD §4). The agent
 * proposes it from the live board; static code checks the linked issues exist,
 * the reflector validates before it sticks (status proposed -> active). */
export interface Milestone {
  title: string;
  criteria: string;
  linkedTaskIds: string[];
  status: "proposed" | "active";
  proposedAt: number;
  validatedAt?: number;
}

/** A verbatim message from Den, captured in any session (TDD §3). */
export interface Directive {
  id: string;
  agentId: string;
  sessionKey: string;
  senderId: string;
  channel: string;
  text: string;
  createdAt: number;
  processedAt: number;
  processedNote: string;
  includedPushes: number;
}

export const ENTRIES_CAP = 50;

/**
 * A dated progress note on a goal, mirroring Muse's user_goal entries
 * (create_entry / update_entry / delete_entry). Stored as JSON in the row,
 * like linkedTaskIds / subgoals. `effective_at` is a Unix-ms timestamp;
 * `id` is a random UUID assigned at creation.
 */
export interface GoalEntry {
  id: string;
  title: string;
  current_state: string;
  description: string;
  effective_at: number;
}

/**
 * A state-change request the agent made (wait / complete) that has NOT
 * been applied. Since the reflector rework (2026-11-19), an agent's
 * goal(wait|complete) no longer flips the goal's status: the request is
 * recorded here and only the plugin applies it, after the reflector
 * session's verdict (or the one-shot judge fallback) approves it.
 */
export interface PendingRequest {
  kind: "wait" | "complete";
  /** wait: subagents | process | seconds | user. */
  on?: string;
  seconds?: number;
  processSession?: string;
  /** wait reason / question, or the completion evidence for complete. */
  reason: string;
  requestedAt: number;
}

/** A reflector verdict on a pending evaluation, as written by the verdict action. */
export interface ReflectorVerdict {
  verdict: string;
  reason: string;
  /** For wait/complete requests: the explicit gate decision. */
  decision?: "approve" | "deny";
  blocker?: string;
  humanCategory?: string;
  humanDecision?: string;
  waitForSeconds?: number;
  at: number;
}

/**
 * An evaluation dispatched to the agent's reflector session
 * (`agent:<agentId>:goal-reflect`). The plugin records it when it sends
 * the evaluation; the reflector writes `verdict` via the goal tool's
 * verdict action; the plugin applies it when the reflector's turn ends
 * (or when the verdict timeout fallback fires).
 */
export interface PendingEval {
  evalId: string;
  kind: "turn-end" | "wait" | "complete" | "milestone";
  /** 0 while the eval is only queued on the row (the recording instance
   * could not schedule it); set when scheduleSessionTurn accepts it. */
  dispatchedAt: number;
  /** When the eval was first recorded (queue-timeout clock). */
  queuedAt?: number;
  /** The turn response being graded (turn-end evals; truncated). */
  response: string;
  verdict?: ReflectorVerdict;
  /** Set when the reflector's turn ended with no verdict recorded: the
   * eval stays open until this timestamp so a late verdict call (the
   * reflector was still thinking, or its model timed out and switched
   * mid-eval — observed 2026-12-14) is accepted instead of rejected
   * with "no evaluation is in flight". The sweeper finalizes the eval
   * as a no-charge transport failure after this time. */
  awaitingLateUntil?: number;
}

export interface GoalRow {
  sessionKey: string;
  agentId: string;
  goal: string;
  acceptanceCriteria: string;
  verification: string;
  /** The original user ask, recorded so the judge can check the criteria against it (Hermes bug 4 fix). */
  userAsk: string;
  status: GoalStatus;
  source: GoalSource;
  linkedTaskIds: string[];
  subgoals: string[];
  gates: string[];
  entries: GoalEntry[];
  maxTurns: number;
  turnsUsed: number;
  createdAt: number;
  updatedAt: number;
  lastVerdict: string;
  lastReason: string;
  lastResponseSnippet: string;
  consecutiveStalled: number;
  consecutiveTransportFailures: number;
  consecutiveParseFailures: number;
  judgeOutageAlerted: boolean;
  waitingOn: string;
  waitingReason: string;
  waitingUntil: number;
  pendingHumanDecisions: string[];
  /** Unapplied wait/complete request awaiting a reflector verdict (null = none). */
  pendingRequest: PendingRequest | null;
  /** Evaluation dispatched to the reflector session (null = none in flight). */
  pendingEval: PendingEval | null;
  /** The last reflector denial (kind + reason), quoted back by nudges. */
  lastDenial: string;
  /** Durable scheduled wake (2026-12-18): the plugin itself decided at a
   * turn-end that this session must be pushed again at this time (backoff,
   * expired wait, quota reset, push retry). Persisted so a gateway restart
   * cannot lose it; the in-plugin sweeper fires it. 0 = none. */
  nextWakeAt: number;
  wakePrompt: string;
  wakeReason: string;
  /** Last successful plugin push; enforces the minimum push interval. */
  lastPushAt: number;
  /** "human" only when an operator paused the goal (goal-admin pause).
   * The plugin never sets it, and only a human pause stays paused. */
  pausedBy: string;
  revision: number;
  /** Charter repo (owner/repo); "" for non-charter goals. */
  repo: string;
  milestone: Milestone | null;
  /** Daily plugin-caused request budget (TDD §6): UTC day, pushes +
   * reflector/judge calls the plugin caused, limit (0 = config default). */
  budgetDay: string;
  budgetUsed: number;
  budgetLimit: number;
  /** Daily-quota park (2026-12-22): set when a daily-quota 429 is
   * observed; while it is in the future, NO plugin push, reflector eval
   * or judge call fires for this goal — the only wake is the reset.
   * 0 = not parked. */
  quotaBlockedUntil: number;
  /** Hash of the charter repo's board snapshot at the last sweeper poll
   * (2026-12-23 event wakes): a change in the open-issue set / titles /
   * labels is a real event and arms an immediate wake. "" = never polled. */
  boardHash: string;
  /** Row revision for revision-checked saves (bumped on every save). */
  rowRevision: number;
  /** Signature of linked-work states at the last grading (artifact delta). */
  lastLinkedSig: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS goals (
  session_key TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  verification TEXT NOT NULL DEFAULT '',
  user_ask TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  source TEXT NOT NULL DEFAULT 'agent',
  linked_task_ids TEXT NOT NULL DEFAULT '[]',
  subgoals TEXT NOT NULL DEFAULT '[]',
  gates TEXT NOT NULL DEFAULT '[]',
  entries TEXT NOT NULL DEFAULT '[]',
  max_turns INTEGER NOT NULL DEFAULT 20,
  turns_used INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  last_verdict TEXT NOT NULL DEFAULT '',
  last_reason TEXT NOT NULL DEFAULT '',
  last_response_snippet TEXT NOT NULL DEFAULT '',
  consecutive_stalled INTEGER NOT NULL DEFAULT 0,
  consecutive_transport_failures INTEGER NOT NULL DEFAULT 0,
  consecutive_parse_failures INTEGER NOT NULL DEFAULT 0,
  judge_outage_alerted INTEGER NOT NULL DEFAULT 0,
  waiting_on TEXT NOT NULL DEFAULT '',
  waiting_reason TEXT NOT NULL DEFAULT '',
  waiting_until INTEGER NOT NULL DEFAULT 0,
  pending_human_decisions TEXT NOT NULL DEFAULT '[]',
  pending_request TEXT NOT NULL DEFAULT '',
  pending_eval TEXT NOT NULL DEFAULT '',
  last_denial TEXT NOT NULL DEFAULT '',
  next_wake_at INTEGER NOT NULL DEFAULT 0,
  wake_prompt TEXT NOT NULL DEFAULT '',
  wake_reason TEXT NOT NULL DEFAULT '',
  last_push_at INTEGER NOT NULL DEFAULT 0,
  paused_by TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  repo TEXT NOT NULL DEFAULT '',
  milestone TEXT NOT NULL DEFAULT '',
  budget_day TEXT NOT NULL DEFAULT '',
  budget_used INTEGER NOT NULL DEFAULT 0,
  budget_limit INTEGER NOT NULL DEFAULT 0,
  quota_blocked_until INTEGER NOT NULL DEFAULT 0,
  row_revision INTEGER NOT NULL DEFAULT 1,
  last_linked_sig TEXT NOT NULL DEFAULT '',
  board_hash TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS directives (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL DEFAULT '',
  sender_id TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  processed_at INTEGER NOT NULL DEFAULT 0,
  processed_note TEXT NOT NULL DEFAULT '',
  included_pushes INTEGER NOT NULL DEFAULT 0,
  UNIQUE(agent_id, dedup_key)
);
CREATE TABLE IF NOT EXISTS goal_entries_archive (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  agent_id TEXT NOT NULL DEFAULT '',
  entry_json TEXT NOT NULL,
  archived_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS archived_goals (
  session_key TEXT NOT NULL,
  agent_id TEXT NOT NULL DEFAULT '',
  row_json TEXT NOT NULL,
  archived_at INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);
`;

function parseJsonArray(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonEntries(raw: string): GoalEntry[] {
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v
      .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
      .map((x) => ({
        id: String(x.id ?? ""),
        title: String(x.title ?? ""),
        current_state: String(x.current_state ?? ""),
        description: String(x.description ?? ""),
        effective_at: Number(x.effective_at ?? 0),
      }))
      .filter((e) => e.id !== "");
  } catch {
    return [];
  }
}

function parseJsonObject<T>(raw: string): T | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null ? (v as T) : null;
  } catch {
    return null;
  }
}

function rowFromDb(r: Record<string, unknown>): GoalRow {
  const g: GoalRow = {
    sessionKey: String(r.session_key ?? ""),
    agentId: String(r.agent_id ?? ""),
    goal: String(r.goal ?? ""),
    acceptanceCriteria: String(r.acceptance_criteria ?? ""),
    verification: String(r.verification ?? ""),
    userAsk: String(r.user_ask ?? ""),
    status: (String(r.status ?? "active") as GoalStatus) || "active",
    source: (String(r.source ?? "agent") as GoalSource) || "agent",
    linkedTaskIds: parseJsonArray(String(r.linked_task_ids ?? "[]")),
    subgoals: parseJsonArray(String(r.subgoals ?? "[]")),
    gates: parseJsonArray(String(r.gates ?? "[]")),
    entries: parseJsonEntries(String(r.entries ?? "[]")),
    maxTurns: Number(r.max_turns ?? 20),
    turnsUsed: Number(r.turns_used ?? 0),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
    lastVerdict: String(r.last_verdict ?? ""),
    lastReason: String(r.last_reason ?? ""),
    lastResponseSnippet: String(r.last_response_snippet ?? ""),
    consecutiveStalled: Number(r.consecutive_stalled ?? 0),
    consecutiveTransportFailures: Number(r.consecutive_transport_failures ?? 0),
    consecutiveParseFailures: Number(r.consecutive_parse_failures ?? 0),
    judgeOutageAlerted: Number(r.judge_outage_alerted ?? 0) === 1,
    waitingOn: String(r.waiting_on ?? ""),
    waitingReason: String(r.waiting_reason ?? ""),
    waitingUntil: Number(r.waiting_until ?? 0),
    pendingHumanDecisions: parseJsonArray(String(r.pending_human_decisions ?? "[]")),
    pendingRequest: parseJsonObject<PendingRequest>(String(r.pending_request ?? "")),
    pendingEval: parseJsonObject<PendingEval>(String(r.pending_eval ?? "")),
    lastDenial: String(r.last_denial ?? ""),
    nextWakeAt: Number(r.next_wake_at ?? 0),
    wakePrompt: String(r.wake_prompt ?? ""),
    wakeReason: String(r.wake_reason ?? ""),
    lastPushAt: Number(r.last_push_at ?? 0),
    pausedBy: String(r.paused_by ?? ""),
    revision: Number(r.revision ?? 1),
    repo: String(r.repo ?? ""),
    milestone: parseJsonObject<Milestone>(String(r.milestone ?? "")),
    budgetDay: String(r.budget_day ?? ""),
    budgetUsed: Number(r.budget_used ?? 0),
    budgetLimit: Number(r.budget_limit ?? 0),
    quotaBlockedUntil: Number(r.quota_blocked_until ?? 0),
    rowRevision: Number(r.row_revision ?? 1),
    lastLinkedSig: String(r.last_linked_sig ?? ""),
    boardHash: String(r.board_hash ?? ""),
  };
  rememberRow(g);
  return g;
}

// Revision-checked saves (TDD gap 12): remember the row as loaded, keyed by
// session+rowRevision, so a save from a stale copy (an async gap let another
// path write first) can merge only the fields its caller actually changed
// onto the fresh row instead of upserting the whole stale row over a pause
// or a pending eval. Spread copies keep rowRevision, so they find their base.
const rowSnapshots = new Map<string, string>();
function rememberRow(g: GoalRow): void {
  rowSnapshots.set(`${g.sessionKey}@${g.rowRevision}`, JSON.stringify(g));
  if (rowSnapshots.size > 400) {
    const oldest = rowSnapshots.keys().next().value;
    if (oldest) rowSnapshots.delete(oldest);
  }
}

export function openRegistry(dbPath: string): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  // Migration: DBs created before the entries column existed (pre-0.2.0)
  // get it added; CREATE TABLE IF NOT EXISTS does not alter old tables.
  const cols = db.prepare("PRAGMA table_info(goals)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "entries")) {
    db.exec("ALTER TABLE goals ADD COLUMN entries TEXT NOT NULL DEFAULT '[]'");
  }
  // Migration: reflector rework columns (2026-11-19) — pending wait/complete
  // requests, in-flight reflector evaluations, last denial.
  for (const col of ["pending_request", "pending_eval", "last_denial"]) {
    if (!cols.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE goals ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
    }
  }
  // Migration: durable wakes + human-only pause (2026-12-18).
  for (const [col, ddl] of [
    ["next_wake_at", "INTEGER NOT NULL DEFAULT 0"],
    ["wake_prompt", "TEXT NOT NULL DEFAULT ''"],
    ["wake_reason", "TEXT NOT NULL DEFAULT ''"],
    ["last_push_at", "INTEGER NOT NULL DEFAULT 0"],
    ["paused_by", "TEXT NOT NULL DEFAULT ''"],
  ]) {
    if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE goals ADD COLUMN ${col} ${ddl}`);
  }
  // Migration: charter end state (2026-12-18 TDD) — repo, milestone,
  // daily budget, row revision, artifact signature.
  for (const [col, ddl] of [
    ["repo", "TEXT NOT NULL DEFAULT ''"],
    ["milestone", "TEXT NOT NULL DEFAULT ''"],
    ["budget_day", "TEXT NOT NULL DEFAULT ''"],
    ["budget_used", "INTEGER NOT NULL DEFAULT 0"],
    ["budget_limit", "INTEGER NOT NULL DEFAULT 0"],
    ["row_revision", "INTEGER NOT NULL DEFAULT 1"],
    ["last_linked_sig", "TEXT NOT NULL DEFAULT ''"],
  ]) {
    if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE goals ADD COLUMN ${col} ${ddl}`);
  }
  // Migration: daily-quota park (2026-12-22 hard gates).
  if (!cols.some((c) => c.name === "quota_blocked_until")) {
    db.exec("ALTER TABLE goals ADD COLUMN quota_blocked_until INTEGER NOT NULL DEFAULT 0");
  }
  // Migration: board-event wakes (2026-12-23) — last polled board hash.
  if (!cols.some((c) => c.name === "board_hash")) {
    db.exec("ALTER TABLE goals ADD COLUMN board_hash TEXT NOT NULL DEFAULT ''");
  }
  // Agent is the identity (TDD §2). Archive any duplicate rows for one agent
  // (keep the canonical :main row, else the freshest) before the unique
  // index, so the migration can never fail on live data.
  const dups = db.prepare(
    "SELECT agent_id FROM goals WHERE agent_id <> '' GROUP BY agent_id HAVING COUNT(*) > 1",
  ).all() as { agent_id: string }[];
  for (const { agent_id } of dups) {
    const rows = db.prepare("SELECT * FROM goals WHERE agent_id = ?").all(agent_id) as Record<string, unknown>[];
    rows.sort((a, b) =>
      (String(b.session_key).endsWith(":main") ? 1 : 0) - (String(a.session_key).endsWith(":main") ? 1 : 0) ||
      Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0));
    for (const extra of rows.slice(1)) {
      db.prepare("INSERT INTO archived_goals (session_key, agent_id, row_json, archived_at, reason) VALUES (?, ?, ?, ?, ?)")
        .run(String(extra.session_key), agent_id, JSON.stringify(extra), Date.now(), "duplicate agent row archived by agent-keyed migration (2026-12-18)");
      db.prepare("DELETE FROM goals WHERE session_key = ?").run(String(extra.session_key));
    }
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS goals_agent_unique ON goals(agent_id) WHERE agent_id <> ''");
  return db;
}

export function getGoalByAgent(db: DatabaseSync, agentId: string): GoalRow | null {
  if (!agentId) return null;
  const row = db.prepare("SELECT * FROM goals WHERE agent_id = ?").get(agentId) as
    | Record<string, unknown> | undefined;
  return row ? rowFromDb(row) : null;
}

/** Resolve a goal from any session of the agent: agent first, session second. */
export function resolveGoal(db: DatabaseSync, sessionKey: string, agentId: string): GoalRow | null {
  return getGoalByAgent(db, agentId) ?? getGoal(db, sessionKey);
}

export function getGoal(db: DatabaseSync, sessionKey: string): GoalRow | null {
  const row = db.prepare("SELECT * FROM goals WHERE session_key = ?").get(sessionKey) as
    | Record<string, unknown>
    | undefined;
  return row ? rowFromDb(row) : null;
}

export function saveGoal(db: DatabaseSync, g: GoalRow): void {
  const now = Date.now();
  // Revision check: if the DB row moved since this copy was loaded, merge
  // only the caller's changed fields onto the fresh row.
  const curRaw = db.prepare("SELECT * FROM goals WHERE session_key = ?").get(g.sessionKey) as
    | Record<string, unknown> | undefined;
  if (curRaw) {
    const cur = rowFromDb(curRaw);
    if (cur.rowRevision !== g.rowRevision) {
      const base = rowSnapshots.get(`${g.sessionKey}@${g.rowRevision}`);
      if (base) {
        const baseObj = JSON.parse(base) as Record<string, unknown>;
        const merged = { ...cur } as unknown as Record<string, unknown>;
        for (const k of Object.keys(g) as (keyof GoalRow)[]) {
          if (k === "rowRevision" || k === "updatedAt") continue;
          if (JSON.stringify(g[k]) !== JSON.stringify(baseObj[k])) merged[k] = g[k];
        }
        Object.assign(g, merged);
      }
      // No base snapshot (fresh object): caller built the row deliberately;
      // fall through to the full write, but still bump from the live revision.
    }
    g.rowRevision = cur.rowRevision + 1;
  }
  g.updatedAt = now;
  // Entries cap (TDD gap 10): keep the newest ENTRIES_CAP on the row, move
  // the rest to goal_entries_archive — history is archived, never deleted.
  if (g.entries.length > ENTRIES_CAP) {
    const excess = g.entries.slice(0, g.entries.length - ENTRIES_CAP);
    const ins = db.prepare(
      "INSERT OR IGNORE INTO goal_entries_archive (id, session_key, agent_id, entry_json, archived_at) VALUES (?, ?, ?, ?, ?)");
    for (const e of excess) ins.run(e.id, g.sessionKey, g.agentId, JSON.stringify(e), now);
    g.entries = g.entries.slice(-ENTRIES_CAP);
  }
  db.prepare(
    `INSERT INTO goals (
      session_key, agent_id, goal, acceptance_criteria, verification, user_ask,
      status, source, linked_task_ids, subgoals, gates, entries, max_turns, turns_used,
      created_at, updated_at, last_verdict, last_reason, last_response_snippet,
      consecutive_stalled, consecutive_transport_failures, consecutive_parse_failures,
      judge_outage_alerted, waiting_on, waiting_reason, waiting_until,
      pending_human_decisions, pending_request, pending_eval, last_denial,
      next_wake_at, wake_prompt, wake_reason, last_push_at, paused_by, revision,
      repo, milestone, budget_day, budget_used, budget_limit, quota_blocked_until, row_revision, last_linked_sig, board_hash
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(session_key) DO UPDATE SET
      agent_id=excluded.agent_id, goal=excluded.goal,
      acceptance_criteria=excluded.acceptance_criteria, verification=excluded.verification,
      user_ask=excluded.user_ask, status=excluded.status, source=excluded.source,
      linked_task_ids=excluded.linked_task_ids, subgoals=excluded.subgoals,
      gates=excluded.gates, entries=excluded.entries, max_turns=excluded.max_turns, turns_used=excluded.turns_used,
      created_at=excluded.created_at, updated_at=excluded.updated_at,
      last_verdict=excluded.last_verdict, last_reason=excluded.last_reason,
      last_response_snippet=excluded.last_response_snippet,
      consecutive_stalled=excluded.consecutive_stalled,
      consecutive_transport_failures=excluded.consecutive_transport_failures,
      consecutive_parse_failures=excluded.consecutive_parse_failures,
      judge_outage_alerted=excluded.judge_outage_alerted,
      waiting_on=excluded.waiting_on, waiting_reason=excluded.waiting_reason,
      waiting_until=excluded.waiting_until,
      pending_human_decisions=excluded.pending_human_decisions,
      pending_request=excluded.pending_request, pending_eval=excluded.pending_eval,
      last_denial=excluded.last_denial,
      next_wake_at=excluded.next_wake_at, wake_prompt=excluded.wake_prompt,
      wake_reason=excluded.wake_reason, last_push_at=excluded.last_push_at,
      paused_by=excluded.paused_by, revision=excluded.revision,
      repo=excluded.repo, milestone=excluded.milestone, budget_day=excluded.budget_day,
      budget_used=excluded.budget_used, budget_limit=excluded.budget_limit,
      quota_blocked_until=excluded.quota_blocked_until,
      row_revision=excluded.row_revision, last_linked_sig=excluded.last_linked_sig,
      board_hash=excluded.board_hash`,
  ).run(
    g.sessionKey, g.agentId, g.goal, g.acceptanceCriteria, g.verification, g.userAsk,
    g.status, g.source, JSON.stringify(g.linkedTaskIds), JSON.stringify(g.subgoals),
    JSON.stringify(g.gates), JSON.stringify(g.entries), g.maxTurns, g.turnsUsed, g.createdAt, g.updatedAt,
    g.lastVerdict, g.lastReason, g.lastResponseSnippet, g.consecutiveStalled,
    g.consecutiveTransportFailures, g.consecutiveParseFailures,
    g.judgeOutageAlerted ? 1 : 0, g.waitingOn, g.waitingReason, g.waitingUntil,
    JSON.stringify(g.pendingHumanDecisions),
    g.pendingRequest ? JSON.stringify(g.pendingRequest) : "",
    g.pendingEval ? JSON.stringify(g.pendingEval) : "",
    g.lastDenial, g.nextWakeAt, g.wakePrompt, g.wakeReason, g.lastPushAt, g.pausedBy, g.revision,
    g.repo, g.milestone ? JSON.stringify(g.milestone) : "", g.budgetDay, g.budgetUsed,
    g.budgetLimit, g.quotaBlockedUntil, g.rowRevision, g.lastLinkedSig, g.boardHash,
  );
  rememberRow(g);
}

export function deleteGoal(db: DatabaseSync, sessionKey: string): void {
  db.prepare("DELETE FROM goals WHERE session_key = ?").run(sessionKey);
}

export function listGoals(db: DatabaseSync): GoalRow[] {
  const rows = db.prepare("SELECT * FROM goals ORDER BY session_key").all() as Record<string, unknown>[];
  return rows.map(rowFromDb);
}

/**
 * Goals visible to one agent: only rows whose agent_id matches the caller.
 * list/search NEVER expose another agent's goals — the registry is shared
 * across agents on one gateway, and goal text can contain user asks.
 */
export function listGoalsForAgent(db: DatabaseSync, agentId: string): GoalRow[] {
  const rows = db.prepare("SELECT * FROM goals WHERE agent_id = ? ORDER BY session_key").all(agentId) as Record<string, unknown>[];
  return rows.map(rowFromDb);
}

/** Human-readable status line (mirrors Hermes GoalManager.status_line). */
export function statusLine(g: GoalRow): string {
  const src = g.source === "charter" ? "charter" : g.source === "user" ? "user-set" : "self-set";
  const base = `goal: ${g.goal} [${g.status}, ${src}, turn ${g.turnsUsed}/${g.maxTurns}]`;
  const verdict = g.lastVerdict ? ` last verdict: ${g.lastVerdict} — ${g.lastReason}` : "";
  const waiting = g.status === "waiting" && g.waitingReason ? ` waiting: ${g.waitingReason}` : "";
  return `${base}${verdict}${waiting}`;
}

export function newGoalRow(sessionKey: string, agentId: string): GoalRow {
  const now = Date.now();
  return {
    sessionKey, agentId, goal: "", acceptanceCriteria: "", verification: "", userAsk: "",
    status: "active", source: "agent", linkedTaskIds: [], subgoals: [], gates: [],
    entries: [],
    maxTurns: 20, turnsUsed: 0, createdAt: now, updatedAt: now,
    lastVerdict: "", lastReason: "", lastResponseSnippet: "",
    consecutiveStalled: 0, consecutiveTransportFailures: 0, consecutiveParseFailures: 0,
    judgeOutageAlerted: false, waitingOn: "", waitingReason: "", waitingUntil: 0,
    pendingHumanDecisions: [], pendingRequest: null, pendingEval: null, lastDenial: "",
    nextWakeAt: 0, wakePrompt: "", wakeReason: "", lastPushAt: 0, pausedBy: "", revision: 1,
    repo: "", milestone: null, budgetDay: "", budgetUsed: 0, budgetLimit: 0,
    quotaBlockedUntil: 0,
    rowRevision: 1, lastLinkedSig: "", boardHash: "",
  };
}

// ---- directives inbox (TDD §3) ----

function directiveFromDb(r: Record<string, unknown>): Directive {
  return {
    id: String(r.id), agentId: String(r.agent_id), sessionKey: String(r.session_key ?? ""),
    senderId: String(r.sender_id ?? ""), channel: String(r.channel ?? ""),
    text: String(r.text ?? ""), createdAt: Number(r.created_at ?? 0),
    processedAt: Number(r.processed_at ?? 0), processedNote: String(r.processed_note ?? ""),
    includedPushes: Number(r.included_pushes ?? 0),
  };
}

/** Insert a directive; returns it, or null when it was already captured
 * (same agent + dedup key — the gateway registers this plugin more than once). */
export function insertDirective(db: DatabaseSync, d: Directive & { dedupKey: string }): Directive | null {
  const r = db.prepare(
    `INSERT OR IGNORE INTO directives (id, agent_id, session_key, sender_id, channel, text, dedup_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(d.id, d.agentId, d.sessionKey, d.senderId, d.channel, d.text, d.dedupKey, d.createdAt);
  return Number(r.changes ?? 0) > 0 ? d : null;
}

export function unprocessedDirectives(db: DatabaseSync, agentId: string): Directive[] {
  const rows = db.prepare(
    "SELECT * FROM directives WHERE agent_id = ? AND processed_at = 0 ORDER BY created_at",
  ).all(agentId) as Record<string, unknown>[];
  return rows.map(directiveFromDb);
}

export function markDirectiveProcessed(db: DatabaseSync, agentId: string, id: string, note: string): boolean {
  const r = db.prepare(
    "UPDATE directives SET processed_at = ?, processed_note = ? WHERE id = ? AND agent_id = ? AND processed_at = 0",
  ).run(Date.now(), note, id, agentId);
  return Number(r.changes ?? 0) > 0;
}

export function countDirectivePush(db: DatabaseSync, ids: string[]): void {
  const up = db.prepare("UPDATE directives SET included_pushes = included_pushes + 1 WHERE id = ?");
  for (const id of ids) up.run(id);
}
