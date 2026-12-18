# Goal plugin TDD — end state

Status: design, 2026-12-18. No code in this pass. Supersedes the
turn-end transcript-inference proposal of the same day; the gap list below
killed it.

## Problem in one paragraph

Two staff agents run products on dev-1. Tony has a goal row; Monica never
got one, because the agent itself had to call `goal create` and she didn't.
The obvious fix — an LLM reads the transcript at turn-end and infers a goal —
reads the wrong source. Monica's main-session tail on 2026-12-18 is a
watchdog-cron repair request, exec-completion notices, and `NO_REPLY`.
Tony's reflector has repeated an invented task ("missing Slack alerts
token, #6210"; #6210 is actually post-deploy step 26) for at least 8
consecutive verdicts. Inference from that text doesn't find the goal. It
canonizes whatever the loop was saying, with enforcement behind it.

The objectives aren't missing. Tony's is written in his workspace charter,
dated and attributed to Den. Monica's lives in her charter plus a Notion
GOAL page. So the mechanism isn't inference. It's compilation from the
source of truth, and the LLM's job shrinks to picking the current milestone
off the live board.

## Goals / non-goals

Goals: every staff agent always has exactly one active goal, guaranteed
deterministically; Den owns the objective; the plugin pushes the agent
until live evidence says the milestone is done; directives Den gives in
any session reach the goal; quota spend is bounded and accounted.

Non-goals: goals for worker or subagent sessions (they get tasks); goals
for personal agents (Alfred, financial-advisor — cron jobs already drive
them); inferring objectives from transcripts; a general multi-goal system.
Coverage means two agents today. The design stays honest about that number.

## End-state architecture

### 1. Charter in, goal out — no LLM

Each staff agent has a charter in plugin config: agent id, objective,
acceptance criteria, verification, repo, canonical execution session
(`agent:<id>:main`). Tony's charter text comes from his `AGENTS.md` GOAL
section (Den, 2026-11-14); Monica's needs Den's one-line objective (see
Decisions). On startup and in the existing 20-second sweeper, the plugin
ensures a goal row exists for every charter. Missing row: create it,
`source='charter'`, active, with a durable wake. Deleted or cancelled
charter goal: recreate it and log loudly. Coverage is a static invariant,
not a model call, so quota and transcript quality can't break it.

The agent can't edit charter fields. `goal update` on objective/criteria,
`set_status completed`, and `delete` all refuse for charter goals, the
same way they already refuse for `source='user'`. Changing Monica's
objective is Den editing one config block — which is the correct answer to
"who should be able to change it."

### 2. Goal keyed by agent, executed in main

`goals.agent_id` becomes the identity, with a unique constraint. The
session key stops being the primary key; the canonical main session is
just where pushes land. `goal get` resolves by agent, so Tony in a Slack
thread sees the same goal as Tony in main. Today he doesn't: 354 Slack
sessions against 1 main session in the audit log, and every Slack turn
hits `if (!goal) return;`.

Pushes still go only to main. Slack threads stay conversations; they don't
each become loops.

### 3. Directives inbox — Den's words, any session

The `agent_end` hook already fires for Slack sessions; today it returns
early. In the end state, a turn in any session of a staff agent that
contains a genuine message from Den appends that message verbatim to a
`directives` table (agent, session, text, timestamp, processed flag).
No classification call. The next goal push into main includes every
unprocessed directive, and the agent marks each one processed through the
goal tool with a note on what it did. Unprocessed directives older than
one push cycle escalate the prompt.

This is how a Slack redirect ("drop X, do Y") reaches the goal: as Den's
actual words in the next push, not as an LLM's summary of them. If a
directive contradicts the charter objective, the agent works the directive
and flags the conflict in its processed note; Den edits the charter when
he wants the objective itself changed.

### 4. Two levels: objective and milestone

Tony's objective ($10K MRR) won't complete soon, and grading every turn
against it produces the noise already in his 211 entries — the same
"continue" with recycled reasons. So the row carries a current milestone:
one board-sized outcome, linked to real GitHub issues, with its own
criteria. The agent proposes the milestone from the live board (highest
unblocked item mapped to the objective); the reflector validates it
against live issue states before it sticks. Milestone done: the next push
asks for the next milestone. The objective itself never auto-completes.

### 5. Reflector grades evidence, not prose

The reflector is the same free model as the worker, so its independence
has to come from its inputs. Before each evaluation the plugin statically
fetches the linked issues/PRs ( `nudge.ts` `checkLinkedWork` already does
this) plus board counts for the charter repo, and puts that snapshot in
the prompt ahead of the agent's text. Rules the static code enforces
around the verdict:

- A `done` verdict for a milestone is rejected unless every linked issue
  is closed or the verdict cites a merged PR the plugin can verify.
- A verdict reason that names an issue number gets checked against that
  issue's real title/state; a mismatch (the #6210 case) downgrades the
  verdict to a stall escalation that tells the agent its picture is wrong.
- Turns with no tool calls and no artifact delta don't get a reflector
  call at all. Static code treats them as stalls with backoff.

### 6. Wakes, quota, accounting

Today's reactive rework (`48eec24`) stays: durable wakes, stall
escalation, 10-minute push floor, quota 429 wakes at reset, no supervisor
cron, only human pause stays paused. Added: a per-agent daily request
budget in the goal row, incremented for every push and reflector call the
plugin causes. At budget, pushes stretch to hourly instead of stopping,
and the sweeper logs it. The shared 1,000/day cap stops being a surprise
the loop discovers by dying.

### 7. Workers get tasks

Gilfoyle, reviewer, architects, and subagents have no goal rows and the
plugin never creates any. Their coverage problem is dispatch — Tony's
milestone work names them on issues, and Gilfoyle's heartbeat pickup
(already in his charter, currently disabled as a cron) is the mechanism.
Enabling that heartbeat is an ops decision, not plugin code.

```mermaid
flowchart TD
  CFG["Charter in config<br/>Den owns objective"] --> ENS["Startup + sweeper<br/>ensure goal row, static"]
  ENS --> DB["goal.db · one row per agent<br/>objective + milestone + directives"]
  SL["Slack / DM turn<br/>Den message"] --> IN["Directives inbox<br/>verbatim, no LLM"]
  IN --> DB
  DB --> PUSH["Push to main session<br/>milestone + unprocessed directives"]
  PUSH --> AG["Tony / Monica works"]
  AG --> END["agent_end · static gates"]
  END -->|"artifact delta"| GH["Fetch live board state<br/>issues, PRs, CI"]
  GH --> REF["Reflector verdict<br/>evidence first, prose second"]
  REF --> AP["applyTurnVerdict, static<br/>verify done, check issue refs"]
  END -->|"no delta / 429"| WK["Durable wake + backoff"]
  AP --> WK
  WK --> PUSH
```

## Gap list, with evidence

Severity: H = breaks the purpose, M = degrades it, L = hygiene. "Proposed"
is the transcript-inference design.

| # | Gap | Evidence | Sev | Proposed | End state |
|---|---|---|---|---|---|
| 1 | Transcript isn't the objective | Monica main tail: watchdog repair, exec notices, NO_REPLY (agent sqlite, 2026-12-18) | H | Makes worse: goal-ifies a watchdog | Charter compilation, no transcript read |
| 2 | Hallucination gets enforced | 8+ verdicts cite "Slack token #6210"; #6210 is post-deploy step 26 (GitHub, live) | H | Makes worse: inference canonizes loop text | Issue-ref check; mismatch = stall escalation |
| 3 | Goal keyed to session, work isn't | Tony: 354 Slack sessions, 98 subagent, 1 main (audit_events); Slack turns hit `if (!goal) return;` index.ts:972 | H | Ignores (main only) | Agent-keyed row, directives inbox |
| 4 | Monica's live session is a cron trigger | Last main activity 2026-12-16; current activity `cron:73db8a20:trigger` (watchdog) | H | Ignores: main turn-end may never fire | Sweeper creates row + wake regardless of turns |
| 5 | Objective never completes, verdicts are noise | 211 entries, recycled continue reasons; turns 24/100 with auto-extend | H | Ignores | Milestone level; objective never auto-completes |
| 6 | Agent can escape its own goal | `set_status completed` needs only a reason (goal.ts:637); `update` rewrites objective+criteria freely for non-user goals (goal.ts:596) | H | Partially (delete/complete gated, update/set_status missed) | Charter fields immutable to agent |
| 7 | Reflector isn't independent | Same Lightning free model; prompt is goal + agent's last 4,000 chars (reflector.ts:69) | H | Ignores | Live board snapshot first; static done-check |
| 8 | Stale row content | user_ask from 2026-11-22; criteria cite Notion gates (retired) and "gh unauthenticated" (false since 2026-12-11); linked ids #6883/#6978 | M | Ignores | Charter is source; milestone links refresh per milestone |
| 9 | Schema: session_key PK, no agent uniqueness | goal.db schema; one-per-agent is a code check in create only (goal.ts:355), 13 duplicates purged 2026-12-11 | M | Makes worse: second writer | agent_id unique; one writer path |
| 10 | Entries JSON grows forever | 211 entries in one column, full-row upsert every save | L | Ignores | Cap/rotate entries; verdicts to a table |
| 11 | subgoals/gates columns unused | Both `[]` on the only row | L | Ignores | Milestone fields replace them |
| 12 | Full-row upsert races | Known trap in ledger; stale save overwrites pause/pending | M | Makes worse: inference adds a writer | Revision-checked update |
| 13 | Compaction/reset | Session key stable, so row survives; but 793-message main session (~379k tokens) overflows small models and degrades turns | M | Ignores | Push prompts self-contained (milestone + directives + board snapshot), session can reset safely |
| 14 | Heartbeat vs user turn | Tony heartbeat cron 30m lands in main; plugin can't tell heartbeat, push, and user turns apart in agent_end | M | Hand-waves "genuine user message" | Directives captured by sender id, not text heuristics; grading gated on artifact delta |
| 15 | Quota discovered by dying | Dec 17: quota burned in ~30m; no accounting anywhere | M | Counts only inference calls | Per-agent daily budget, stretch not stop |
| 16 | Coverage count is two | 11 configured agents; 2 product leads, rest workers/personal/dormant | H | Overbuilds for imaginary fleet | Charters for two; workers get tasks |
| 17 | "None" verdict + cooldown | 6h cooldown after LLM says no goal; a staff agent with no goal is a defect, not a verdict | M | Built in | No none path exists |
| 18 | Goal drift on redirect | Den redirects in Slack; main-session goal never hears it | H | Ignores | Directives inbox, verbatim |
| 19 | Reflector session itself fails | goal-reflect node status failed 2026-12-18; late/no verdict history in ledger | M | Ignores | Static stall path needs no verdict; verdict timeout already falls back |

## Alternatives rejected

- **Transcript inference (the previous proposal).** Gaps 1, 2, 4, 16, 17.
  It spends a model call to guess what Den already wrote down, from the
  least reliable text on the host.
- **Prompt nagging.** Today's failure with louder wording; still needs the
  agent to cooperate.
- **Human-set goals only, no plugin guarantee.** Works until a row is
  deleted, a session resets oddly, or a third lead appears. The ensure
  step is ~50 lines; skipping it saves nothing.
- **Config-seeded goal, nothing else.** The earlier rejection ("never
  adapts") was wrong about the objective and right about the work.
  Objectives shouldn't adapt without Den. Milestones and directives are
  where adaptation lives.

## Build shape

`registry.ts`: agent-keyed goals, directives table, milestone fields,
revision-checked save (~150 lines). `index.ts`: charter ensure in
startup/sweeper, directive capture in agent_end, artifact-delta gate
(~150). `goal.ts`: charter immutability, milestone propose/validate,
directive processed, budget (~150). `reflector.ts`/`nudge.ts`: board
snapshot in prompt, issue-ref check (~80). Config: two charters. Roughly
500 lines with tests in the existing style. Migration: Tony's row rekeys
to his agent id, objective replaced by charter text, stale criteria and
user_ask dropped, entries archived.

## Acceptance criteria (live, not load logs)

1. Delete Monica's goal row, restart nothing: within one sweeper cycle the
   row exists again from charter, and a wake is scheduled. No model call
   involved — proven with quota dead.
2. After quota reset, Monica's main session gets a pushed turn naming her
   objective; she proposes a milestone linked to real open issues; the
   reflector validates it against live issue states.
3. Den sends Tony a directive in Slack. Tony's next main push contains it
   verbatim, and the directive ends processed with a note.
4. A milestone `done` claim with linked issues still open is rejected by
   static code, without a reflector call deciding it.
5. `goal update` / `set_status completed` / `delete` on a charter goal all
   refuse, verified in a real session.
6. One full day: plugin-caused requests per agent are counted in the row
   and stay under budget; the loop never discovers the cap by dying.

## Decisions that are Den's

1. Monica's objective, one line. Her charter lists operating goals and a
   Notion GOAL page, but nothing as sharp as Tony's "$10K MRR," and launch
   itself is your call. Candidate: "VibeBrowser launch-ready — every
   launch gate green with live evidence, launch decision packaged for
   Den." The plugin shouldn't invent this sentence; that's the whole point.
2. Gilfoyle's heartbeat cron is disabled. Enabling it spends quota on a
   worker pickup loop. Worth it once Tony is actually dispatching, probably
   not before.
