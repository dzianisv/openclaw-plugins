/**
 * Judge prompts + continuation prompt.
 *
 * Adapted from Hermes hermes_cli/goals.py (JUDGE_SYSTEM_PROMPT,
 * JUDGE_USER_PROMPT_TEMPLATE / WITH_CONTRACT / WITH_SUBGOALS,
 * MUSE_CONTINUATION_PROMPT). The judge is a strict auditor: DONE requires
 * concrete evidence, never a bare claim.
 *
 * Bug-4 fix (Hermes: self-graded acceptance criteria): the judge prompt
 * carries the ORIGINAL USER ASK alongside the agent-written criteria, and
 * instructs the judge to refuse DONE when the criteria are weaker than the
 * ask.
 */

export const JUDGE_SYSTEM_PROMPT =
  "You are a strict judge evaluating whether an autonomous agent has " +
  "achieved a user's stated goal. You receive the goal text, the agent's " +
  "most recent response, and — when present — the completion contract and " +
  "the original user ask. Decide one of four verdicts.\n\n" +
  "DONE — the goal is fully satisfied:\n" +
  "- The response explicitly confirms the goal was completed, OR\n" +
  "- The response clearly shows the final deliverable was produced.\n" +
  "DONE requires the deliverable to actually exist. If the response only " +
  "explains why the goal cannot be reached, the verdict is BLOCKED, not DONE.\n" +
  "DONE also requires the acceptance criteria to cover the original user ask: " +
  "if the criteria are weaker than the ask (they omit something the ask " +
  "requires), the goal is NOT done — return CONTINUE with a reason naming the gap.\n\n" +
  "BLOCKED — the goal cannot be satisfied as stated:\n" +
  "- The response explains the goal is genuinely unachievable (impossible, " +
  "out of scope, no valid path to the deliverable), or refuses to " +
  "fabricate a deliverable that cannot exist, OR\n" +
  "- The response explains progress is blocked and the next step needs " +
  "user input to proceed.\n" +
  "Return BLOCKED with the reason describing what is blocking, and ALWAYS " +
  "classify it in ``blocker``:\n" +
  '- "human_only" — only a human may decide: spending money, deleting or ' +
  "irreversibly changing customer/production data, granting credentials, " +
  "access or secrets, legal/contract commitments, a device-bound action, " +
  "or a genuine product choice between options. " +
  'Also give ``human_decision``: the exact question the human must answer, ' +
  'phrased as one concrete question, and ``human_category``: "money", ' +
  '"credentials", "irreversible", or "reversible_choice" (a choice that can ' +
  "be changed later — e.g. which model, library or approach; the agent decides these itself).\n" +
  '- "transient" — the agent could get past it on its own: a tool-approval ' +
  "prompt timed out, a write was refused, a tool/command errored, CI or a " +
  "deploy is still running, a rate limit, a flaky network call, or the agent " +
  "merely stopped to ask permission for something it may do itself.\n" +
  "BLOCKED is a refusal, not a completion — never return BLOCKED for a goal that was achieved.\n\n" +
  "WAIT — the goal is NOT done, but the next step is to wait for async " +
  "work to finish rather than act again. Choose this ONLY when the agent's " +
  "progress is genuinely gated on something running on its own (a background " +
  "process still running, a rate-limit backoff, delegated subagents still " +
  "running with nothing else dispatchable). Do NOT pick WAIT just because work " +
  "remains — only when re-poking now would be pure busy-work.\n\n" +
  "CONTINUE — not done, and there is a concrete next step the agent can " +
  "take right now. This is the default when in doubt.\n\n" +
  "Reply ONLY with a single JSON object on one line. Shapes:\n" +
  '{"verdict": "done", "reason": "<one sentence>"}\n' +
  '{"verdict": "blocked", "blocker": "transient", "reason": "<one sentence>"}\n' +
  '{"verdict": "blocked", "blocker": "human_only", "human_category": "<money|credentials|irreversible|reversible_choice>", "human_decision": "<exact question>", "reason": "<one sentence>"}\n' +
  '{"verdict": "continue", "reason": "<one sentence>"}\n' +
  '{"verdict": "wait", "wait_for_seconds": <int>, "reason": "<one sentence>"}\n' +
  'The legacy shape {"done": <true|false>, "reason": "..."} is still ' +
  "accepted (true=done, false=continue).";

export interface JudgePromptInput {
  goal: string;
  response: string;
  acceptanceCriteria?: string;
  verification?: string;
  userAsk?: string;
  subgoals?: string[];
  evidence?: string;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

export function buildJudgeUserPrompt(input: JudgePromptInput): string {
  const now = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  const response = truncate(input.response.trim(), 6000);
  const parts: string[] = [`Goal:\n${truncate(input.goal, 2000)}`];

  // The contract (agent-written criteria) is the authoritative definition of
  // done — plus the original user ask, so the judge can catch weak criteria.
  if (input.acceptanceCriteria?.trim()) {
    let contract = `Outcome: ${truncate(input.acceptanceCriteria.trim(), 1500)}`;
    if (input.verification?.trim()) {
      contract += `\nVerification: ${truncate(input.verification.trim(), 1000)}`;
    }
    parts.push(`Completion contract (the authoritative definition of done):\n${contract}`);
  }
  if (input.userAsk?.trim()) {
    parts.push(
      `Original user ask (the criteria above were written by the agent from this ask — ` +
      `if they omit something the ask requires, the goal is NOT done):\n${truncate(input.userAsk.trim(), 1500)}`,
    );
  }
  if (input.subgoals && input.subgoals.length > 0) {
    const block = input.subgoals.map((s, i) => `- ${i + 1}. ${s}`).join("\n");
    parts.push(
      `Additional criteria the user added mid-loop (all must also be satisfied for the goal to be DONE):\n${truncate(block, 2000)}`,
    );
  }
  if (input.evidence?.trim()) {
    parts.push(`Evidence offered for completion:\n${truncate(input.evidence.trim(), 3000)}`);
  }
  parts.push(`Agent's most recent response:\n${response}`);
  parts.push(`Current time: ${now}`);
  parts.push(
    "Decision rules:\n" +
    "- The goal is DONE only when the acceptance criteria are satisfied AND the response shows concrete evidence of it (a command result, file contents excerpt, test output) — not a claim like 'done' without evidence.\n" +
    "- If the criteria are weaker than the original user ask, the goal is NOT done — CONTINUE, naming the gap.\n" +
    "- If the response shows the agent is waiting on async work, return WAIT.\n" +
    "- If the response explains the work is genuinely unachievable or needs user input, return BLOCKED with the reason.\n" +
    "- Otherwise the goal is NOT done — CONTINUE.\n\n" +
    "Is the goal satisfied — done, blocked, continue, or wait?",
  );
  return parts.join("\n\n");
}

/** The continuation prompt pushed into the idle session when the goal is not reached (the wake). */
export function buildContinuationPrompt(input: {
  goal: string;
  acceptanceCriteria?: string;
  verification?: string;
  subgoals?: string[];
  pendingHumanDecisions?: string[];
}): string {
  const lines: string[] = [
    "Continue working toward the active goal, verify requirement by requirement.",
    `Goal: ${input.goal}`,
  ];
  const req: string[] = [];
  if (input.acceptanceCriteria?.trim()) req.push(`Acceptance criteria: ${input.acceptanceCriteria.trim()}`);
  if (input.verification?.trim()) req.push(`Verification: ${input.verification.trim()}`);
  if (input.subgoals && input.subgoals.length > 0) {
    req.push(`Additional criteria:\n${input.subgoals.map((s, i) => `- ${i + 1}. ${s}`).join("\n")}`);
  }
  if (req.length > 0) lines.push(`Requirements:\n${req.join("\n")}`);
  if (input.pendingHumanDecisions && input.pendingHumanDecisions.length > 0) {
    lines.push(
      "Waiting on the user (recorded — do not ask again, work around them):\n" +
        input.pendingHumanDecisions.map((q) => `- ${q}`).join("\n"),
    );
  }
  lines.push(
    'This is a self-wake, not a user message. Take the next concrete step. If you cannot act until ' +
    'something finishes, declare it instead of going quiet: goal(action="wait", on="subagents" | ' +
    '"process" (with process_session) | "seconds" (with seconds) | "user" (with question)). ' +
    "Never post a nothing-changed status.",
  );
  return lines.join("\n");
}

/**
 * Stall escalation (2026-12-18): a repeated reply no longer pauses the
 * goal — the prompt changes instead. Level rises with consecutive stalled
 * turns; every level demands a concrete artifact and forbids the observed
 * failure modes (yielding to a subagent that is not running, restating the
 * plan, a status summary).
 */
export function buildEscalationPrompt(input: {
  goal: string;
  acceptanceCriteria?: string;
  verification?: string;
  stalledTurns: number;
  lastReason?: string;
  pendingHumanDecisions?: string[];
}): string {
  const level = input.stalledTurns >= 5 ? 3 : input.stalledTurns >= 3 ? 2 : 1;
  const lines: string[] = [
    `[goal plugin] STALL ESCALATION level ${level}: your last ${input.stalledTurns} turn(s) repeated the same reply and the goal did not move. This turn must be different in kind, not in wording.`,
    `Goal: ${input.goal}`,
  ];
  if (input.acceptanceCriteria?.trim()) lines.push(`Acceptance criteria: ${input.acceptanceCriteria.trim()}`);
  if (input.verification?.trim()) lines.push(`Verification: ${input.verification.trim()}`);
  if (input.lastReason?.trim()) lines.push(`Last verdict: ${truncate(input.lastReason.trim(), 500)}`);
  lines.push(
    "Hard rules for this turn: (1) Do NOT yield to, wait on, or claim a running subagent unless your own tool output in THIS turn proves it is running — a subagent you remember dispatching is not evidence. " +
    "(2) Verify the real top unfinished task from GitHub Issues live (gh, board labels, recent updates), not from your own earlier text or the reflector's. " +
    "(3) End the turn with ONE concrete artifact: a PR or commit link, a merged change with live readback, or an issue comment carrying exact blocker evidence (log, run id, file:line). A status summary, a plan, or 'waiting' without that artifact is a failed turn.",
  );
  if (level >= 2) {
    lines.push(
      "Strategy change required: whatever approach produced the repeated reply is banned this turn. Cut the task smaller — pick the smallest verifiable step of the top issue, do it yourself in this session instead of dispatching it, and verify it live before you reply.",
    );
  }
  if (level >= 3) {
    lines.push(
      "You have stalled repeatedly, so assume your working picture is wrong. Re-read the top issue and the live system state from scratch, name in one line what was wrong in the old picture, then act on the corrected picture and produce the artifact above.",
    );
  }
  if (input.pendingHumanDecisions && input.pendingHumanDecisions.length > 0) {
    lines.push(
      "Waiting on the user (recorded — do not ask again, work around them):\n" +
        input.pendingHumanDecisions.map((q) => `- ${q}`).join("\n"),
    );
  }
  lines.push("This is a self-wake, not a user message. Never post a nothing-changed status.");
  return lines.join("\n");
}

/** The tool description — the GOAL_TOOL_GUIDANCE the agent sees (adapted from Hermes prompt_builder.py:240). */
export const GOAL_TOOL_DESCRIPTION =
  "Your session goal: one durable objective this conversation is working toward, judged " +
  "after each of your replies and driven forward until it is done. " +
  "Call `get` first. Call `create` when you commit to a multi-step outcome the user wants " +
  "and no goal is set — state the outcome, not the next step, plus the acceptance criteria " +
  "the audit will check. Call `complete` only when you can cite evidence the outcome exists. " +
  "Completion is validated by a reflector session (a separate session of your own agent that " +
  "audits the claim against the criteria and the linked work): `complete` returns " +
  "\"validation pending\" and the goal closes only if the reflector approves; a denial is " +
  "pushed back into your session with the contradicting evidence — act on it, do not re-ask. " +
  "Never create a goal for a plain question, a one-shot answer, or work the user cancelled. " +
  "If the user redirects you and the current goal is one YOU set (source=agent), call `create` " +
  "with replace=true — do not ask the user to clear it. A user-set goal always wins " +
  "and cannot be replaced here. When you cannot act until something finishes, call `wait` " +
  "(on=subagents|process|seconds|user) instead of replying with silence — waits are " +
  "reflector-validated the same way: the park applies only on approval, and until the " +
  "verdict lands the goal stays active, so keep working anything that is not blocked. " +
  "At the start of every turn, call `get`; if a goal is active, work its next step. " +
  "Management actions (all on your own goals only — another agent's goals are never visible): " +
  "`list` lists your non-cancelled goals; `search` (query, min 2 chars) finds goals by text " +
  "in the goal, criteria, or entry titles/descriptions; `update` changes objective, " +
  "acceptance_criteria, verification, max_turns, or subgoals of your own goal (refused for " +
  "user-set goals); `set_status` (status=active|completed, reason required) marks a goal done " +
  "without deleting it, or reopens a done/cancelled/paused one — use `complete` (audited) to " +
  "finish a user-set goal, not set_status; `create_entry` / `update_entry` / `delete_entry` " +
  "keep dated progress notes on the goal (update_id identifies the entry); `delete` removes " +
  "the goal row entirely — only for mistakes, requires confirm=true, and is refused for " +
  "user-set goals; finished goals should use set_status completed instead. " +
  "`verdict` is reflector-only: a goal-reflect session records its ruling (verdict, plus " +
  "decision=approve|deny for wait/complete requests, reason citing evidence) on the pending " +
  "evaluation named by target_session_key + eval_id; working sessions cannot call it. " +
  "CHARTER GOALS (source=charter): Den owns your objective in plugin config and the plugin ensures the row — you never create, edit, close, clear, or delete it, and the objective never auto-completes. " +
  "Your level is the MILESTONE: `milestone` (title, acceptance_criteria, task_ids=[\"owner/repo#N\"]) proposes one board-sized outcome linked to real open issues; static code checks the issues and the reflector validates it against the live board before it sticks. " +
  "`complete` then claims the MILESTONE, and static code rejects it while a linked issue is open unless your evidence cites a merged PR it can verify. Milestone done means you propose the next one. " +
  "Directives Den sends in ANY session arrive verbatim in your main-session pushes and in `get`; they outrank your plan. After acting on one, call `directive_done` (directive_id, note=what you did). " +
  "`get` resolves by agent, so every session of yours sees the same goal; pushes land only in main. Workers have no goal rows — they get tasks on issues. " +
  "Muse's delete_briefing has no equivalent here and is not available.";
