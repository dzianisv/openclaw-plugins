# goal — the OpenClaw goal plugin

Per-session goal ownership: the agent declares its goal, a judge audits it at every turn-end, and an unreached goal pushes a continuation prompt into the idle session. Reactive, event-driven — no timer, no hourly poll, and **no external supervisor cron**. An hourly `goal-supervisor` cron once covered this plugin's dead ends; it was removed on 2026-12-18 when the plugin learned to restart every stop path itself. Do not re-add one: if a goal stops, that's a plugin bug.

## How a stopped session restarts (2026-12-18)

The decision happens at the event — turn-end, worker-end, or a verdict. If pushing right now would be wrong, the decision is stored on the goal row as a durable wake (`next_wake_at` + prompt + reason) and the plugin's own 20-second sweeper fires it when it's due. A gateway restart can't lose a wake, and the first scan after startup pushes any active goal whose turn died with the old process.

The plugin never pauses a goal. Every outcome except DONE leaves either a pushed turn or a scheduled wake:

| Stop path | What the plugin does |
|---|---|
| Repeated replies (stall) | Escalation prompt from the second repeat — concrete artifact demanded, no yielding to a subagent that isn't proven running, strategy change at higher levels. From `maxStalledTurns` the wake backs off 10m → 20m → 40m → 60m → 120m. |
| Duplicate turn-end inputs | The no-change gate still skips re-grading, but identical inputs count as a stall and escalate instead of stopping. |
| Turn budget reached | Budget extends itself, the extension is recorded as a goal entry, and the prompt demands a corrected picture first. |
| Judge/reflector unavailable | No turn charged. A daily-quota 429 wakes at the 00:05 UTC reset; other failures back off exponentially. |
| Turn dies on quota 429 or ends empty | Not graded. Retry wake at the quota reset, or with backoff. |
| Blocked (human-only) | Stays active, wake in 60m to re-check the blocker with live evidence and work the next unblocked item. |
| Wait (seconds / subagents / process / user) | Every wait carries its own wake; the wake is the resume. Worker-end events can resume a subagent wait sooner. |
| Push failure | The push reschedules itself with backoff. |
| Gateway restart, killed turn, lost event | Startup scan pushes active goals with no pending eval. After that, wakes are event-driven (directive, board change, verdict, wait expiry); the only periodic push left is the safety wake — an active goal with no wake gets one armed `safetyWakeMinutes` (720) out, labelled as a backstop, so a lost event cannot stall a goal forever. There is no idle polling push. |

Pacing: `minPushIntervalSeconds` (600) is the floor between plugin pushes into one session. The decision is still instant — a push that would land sooner becomes a wake. Without it, a fast yield/reflector cycle burned the shared 1,000-request daily free quota in about 30 minutes on 2026-12-17.

The only pause that stays paused is one a human asked for: `node scripts/goal-admin.mjs pause <sessionKey> [reason]`, lifted by `goal-admin.mjs resume`. The agent's own `resume` action refuses a human pause.

## Status (2026-11-16, end of day)

Built, loaded, and mostly verified live. The Judge, registry, stall detector, judge-outage pause, and overwrite protection all work. **Two things are NOT yet verified live:** (1) the `goal` tool is not yet visible to the agent in a live turn — Tony got "Tool named `goal` is not available" (see "Tool registration" below; a fix is built and on disk, it loads on the next gateway restart); (2) the push (continuation prompt via agentTurn) was attempted twice and failed both times while the gateway was unresponsive — a successful push is not yet verified. **OpenClaw has built-in goal tools** (`get_goal`, `create_goal`, `update_goal` in `src/agents/tools/goal-tools.ts`) that the spec missed — they ARE visible to the agent. If the custom `goal` tool still does not appear after the restart, pivot the tool surface to the built-in tools and have the Judge read OpenClaw's session-goal store.

## What it is

- **`goal` tool** (the agent calls it): `get` / `create` / `link` / `complete` / `wait` / `resume` / `clear`, plus the Muse-mirroring management actions `list` / `search` / `update` / `set_status` / `create_entry` / `update_entry` / `delete_entry` / `delete` (see "Management actions" below). `create` takes the objective + the acceptance criteria the agent writes itself — that declaration IS the inference. `complete` runs the audit and refuses when the verdict is not DONE.
- **Registry**: SQLite `goal.db` in the OpenClaw state dir. One row per session, keyed to the session KEY (`agent:<id>:main`) — stable, survives compaction (fixes Hermes bug 1). The live goal state lives ONLY here, never in a file. Each row also carries `entries`: dated progress notes `{id, title, current_state, description, effective_at}` (mirrors Muse's `create_entry` / `update_entry` / `delete_entry`), stored as JSON in the row. DBs created before the `entries` column get it added on open (migration in `openRegistry`).
- **Judge**: a separate one-shot model call (`openclaw capability model run`) asking "is the goal DONE?". Runs at EVERY turn-end, agent goals included (fixes Hermes bug 2). Judge outages back off to a scheduled wake instead of pausing or running unaudited forever (fixes Hermes bug 3; see the restart table above). The judge checks the criteria against the ORIGINAL USER ASK (fixes Hermes bug 4).
- **Push**: when the turn ends and the goal is not reached, the plugin pushes a continuation prompt into the idle session via `openclaw agent --session-key ... --message ...` (agentTurn). The push IS the wake.

## Install

```sh
npm run build
openclaw plugins install --link /home/engineer/.openclaw/goal-plugin
openclaw plugins list   # goal should be loaded
```

No gateway restart needed (`plugins install --link` loads it live). Config lives in `plugins.entries.goal` in openclaw.json (see `openclaw.plugin.json` for the schema). The Judge model defaults to `openrouter/nvidia/nemotron-3.5-super-vl:free` (free OpenRouter tier). Judge fallback chain (0.2.2): if the configured judge model fails on transport (429, timeout, CLI error), the Judge tries each `judgeFallbackModels` entry in order; with no explicit list, the built-in default is the fallback — a single model's 429 can never strand a verdict (2026-11-19: beam-free 429'd and every verdict came back judge_unavailable).

**Reloading:** do NOT use `openclaw plugins reload goal` to load new code. The plugin's background work (Judge ~60s, push minutes) keeps it "busy", and the plugin host only waits 5s to drain — the reload fails with "Previous plugin cleanup failed" and can leave the plugin retired. Load new code with a **gateway restart** instead.

## Tool registration (the `goal` tool must be visible to the agent)

The tool is registered with `api.registerTool(factory, { name: "goal" })`. The factory MUST never return null for a missing sessionKey: the runtime may call the factory once globally (no session context) to extract static metadata, and a null there drops the tool entirely. The factory derives the session key from the agent id (`agent:<id>:main`) when the sessionKey is absent, and only returns null when the agent is not in the enabled-agents allowlist. If the sessionKey is empty at execute time, the tool fails cleanly instead of writing under an empty key.

## Operator: set Den's goal for an agent

```sh
node scripts/goal-admin.mjs set-user-goal agent:product-lead-agentpod:main product-lead-agentpod \
  "Make Mallow public release ready, first $10K MRR" \
  "Public release is live; first $10K MRR reached" \
  "Run: gh release + Play listing live; MRR: Stripe dashboard"
node scripts/goal-admin.mjs list
node scripts/goal-admin.mjs search "Mallow"
node scripts/goal-admin.mjs get agent:product-lead-agentpod:main
```

A user-set goal always wins and cannot be replaced by the agent's `create`.

## Management actions (Muse-mirroring, 0.2.0)

Every action works on the **calling session's goal**, except `list` / `search`, which list goals visible to the caller — goals for sessions of the **same agent id**. Another agent's goals are never exposed (the registry is shared across agents on one gateway, and goal text can contain user asks).

| Action | What it does |
|---|---|
| `list` | All non-cancelled goals for this agent (goal, status, source, turns_used, last_verdict, status_line each). |
| `search` | `query` (min 2 chars); case-insensitive match against goal text, acceptance criteria, and entry titles/descriptions. Same view as `list`. |
| `update` | Change `objective`, `acceptance_criteria`, `verification`, `max_turns`, or `subgoals` of your own goal; `revision` += 1. Refused for user-set goals. |
| `set_status` | `status=active\|completed` + non-empty `reason`. `completed` keeps the row + history (does NOT delete); `active` reopens a done/cancelled/paused goal. Refused for user-set goals (use `complete`, audited, to finish one) — unless the user already cleared it. |
| `create_entry` | Append a dated progress note (`title`, `current_state`, `description`, optional `effective_at`); returns the entry id. |
| `update_entry` | Edit an entry in place (`update_id` + at least one of title/current_state/description/effective_at). |
| `delete_entry` | Remove one entry (`update_id`). |
| `delete` | Remove the goal row entirely — only for mistakes / explicit user request; requires `confirm=true`. Refused for user-set goals. Finished goals should use `set_status` completed instead. |

Muse's `delete_briefing` has no OpenClaw equivalent and is intentionally not mirrored. Muse's `user_goal.create` / `get` map to the existing `create` / `get`; `create_entry` / `update_entry` / `delete_entry` map 1:1. Tracking is a separate surface and is not part of this plugin.

## Reference

- Spec: `goal-mechanism-spec.md` was never committed to this repo — this README plus the source headers are the spec of record (checked 2026-12-18).
- Hermes: `tools/goal_tool.py`, `hermes_cli/goals.py` (judge_goal:1313, evaluate_after_turn, next_continuation_prompt:2300).


## Flow

```mermaid
sequenceDiagram
  autonumber
  participant Agent as Agent (main session)
  participant Tool as goal tool (goal-tool plugin)
  participant Plugin as goal plugin
  participant Registry as registry.ts → goal.db
  participant Cron as Gateway Cron (api.session.workflow)
  participant Reflector as Reflector session agent:AGENT:goal-reflect
  participant Evidence as nudge.ts → gh CLI
  alt Agent requests wait / complete
    Agent->>Tool: goal(wait|complete, reason)
    Tool->>Plugin: handleGoalAction(db, sessionKey, agentId, params, cfg)
    rect rgb(253, 226, 225)
      Plugin->>Registry: saveGoal(db, g) — pendingRequest = claim + reason. Status is NOT flipped
    end
    Tool-->>Agent: ToolResult "validation pending"
    Plugin->>Cron: scheduleSessionTurn({ sessionKey: reflector key, message: evaluation prompt, delayMs: 0, tag: "goal-plugin", deliveryMode: "announce" })
    Cron->>Reflector: Agent turn starts (session materializes on first turn)
    rect rgb(215, 240, 215)
      Reflector->>Registry: getGoal(db, sessionKey) — goal, criteria, pending claim
      Reflector->>Evidence: checkLinkedWork(linkedTaskIds, 30_000) via gh issue view
    end
    Reflector->>Registry: Verdict written via the goal tool (approve / deny + reason)
    Plugin->>Plugin: api.on("agent_end") — reflector session ended → read verdict
    alt Approved
      rect rgb(253, 226, 225)
        Plugin->>Registry: saveGoal(db, g) — status flips (only writer)
      end
    else Denied
      Plugin->>Registry: saveGoal(db, g) — lastDenial recorded
      Plugin->>Cron: scheduleSessionTurn({ sessionKey: main session, message: denial + evidence, delayMs: 0 })
      Cron->>Agent: New turn — rejection lands in the agent's own session
    end
  else Turn ends in the main session
    Plugin->>Plugin: api.on("agent_end", (event, ctx)) — last assistant text from event.messages
    Plugin->>Registry: saveGoal(db, g) — pendingEval recorded (queued if this instance cannot schedule)
    Plugin->>Cron: scheduleSessionTurn({ sessionKey: reflector key, message: grade-this-turn prompt + evidence, delayMs: 0 })
    Cron->>Reflector: Grades against criteria, with tools
    Reflector->>Registry: Verdict via the goal tool (done / continue / blocked)
    Plugin->>Plugin: agent_end (reflector) or the pending sweeper → verdict applied
    rect rgb(253, 226, 225)
      Plugin->>Registry: saveGoal(db, g) — verdict, turnsUsed + 1
    end
    opt Verdict = continue
      Plugin->>Cron: scheduleSessionTurn({ sessionKey: main session, message: continuation / nudge, delayMs: 0 })
      Cron->>Agent: New turn in the agent's own session
    end
  else Driver scan (periodic) / pending sweeper (20s)
    rect rgb(215, 240, 215)
      Plugin->>Registry: listGoals(getDb())
      Plugin->>Evidence: checkLinkedWork(...) for waiting goals
    end
    opt Queued eval or undispatched request exists
      Plugin->>Cron: scheduleSessionTurn({ sessionKey: reflector key, message: evaluation prompt, delayMs: 0 })
    end
    opt Waiting and allLinkedTerminal = true
      rect rgb(253, 226, 225)
        Plugin->>Registry: saveGoal(db, g) — status = active, waiting cleared
      end
      Plugin->>Cron: scheduleSessionTurn({ sessionKey: main session, message: resume nudge, delayMs: 0 })
    end
    Note over Plugin: Fallbacks — verdict timeout (default 300s) resolves via the one-shot judge, but a wait/complete fallback first passes a mechanical gate: linked work not terminal → deny, no judge call. A fresh request defers 90s so a sibling instance's dispatch can land before any fallback runs.
  end
```

## Deployment: bundled placement required

The plugin's pushes and reflector dispatches run through
`api.session.workflow.scheduleSessionTurn`. In OpenClaw 2026.11.2 core
silently refuses that call unless the plugin record's origin is
`"bundled"` (`schedulePluginSessionTurn` returns without a job handle;
`dist/registry-*.mjs`). Origin is path-based: plugin discovery promotes
a candidate to `"bundled"` when its **realpath** is inside the core
package's bundled extensions dir (`<core>/dist/extensions`), and the
bundled root scan only accepts packages physically inside that root
(`dist/discovery-*.mjs`, `isHostBundledPluginRoot`).

Therefore, on the host:

- The real plugin directories must live at
  `<core>/dist/extensions/goal-plugin` and `<core>/dist/extensions/goal-tool`,
  and `plugins.load.paths` in `openclaw.json` must point there.
  A symlink from the bundled dir to an outside path does **not** work
  (realpath escapes the root); a symlink at the legacy path
  (`~/.openclaw/goal-plugin`) pointing **in** is fine.
- `deliveryMode` for scheduled turns is `"announce"`: with `"none"`,
  cron turns in channel-bound sessions fail in core's plugin-tool
  delivery setup ("plugin delivery capability is no longer active" —
  reproduced with a core-created job, so it is a core defect, not a
  plugin one).
- A core upgrade wipes `dist/extensions`. Pristine copies live outside
  the core tree (`~/.openclaw/goal-plugin-src`, `~/.openclaw/goal-tool-src`);
  `scripts/ensure-bundled.sh` (in this package) idempotently restores
  the bundled copies when they are missing. Run it after every core
  upgrade, then restart the gateway.

## Charter end state (2026-12-18, TDD in `docs/tdd.md`)

Den owns the objectives; the plugin compiles them into rows. No LLM anywhere in this path, and no transcript inference — that design was rejected with evidence in the TDD.

- **Charters in config**: `plugins.entries.goal.config.charters` (mirrored into `goal-tool`) — two today: Tony (`product-lead-agentpod`, repo `VibeTechnologies/AgentPod`) and Monica (`product-lead-vibebrowser`, repo `VibeTechnologies/VibeWebAgent`). On startup and in every 20s sweeper cycle the plugin ensures exactly one row per charter (`source='charter'`, canonical `agent:<id>:main` session, durable wake). A deleted or done/cancelled charter row is recreated within one sweeper cycle and logged loudly. Workers and personal agents get no rows — `create` refuses for them.
- **Agent-keyed rows**: unique `agent_id`; `goal get` from any session of the agent resolves the same row. Pushes still land only in main. Tony's 2026-11-22 agent row was adopted: charter text replaced the objective, stale criteria/`user_ask`/linked ids and the recycled verdict picture were dropped, and entries over the 50-entry cap moved to `goal_entries_archive` (history archived, never deleted). Saves are revision-checked: a stale copy merges only the fields its caller changed onto the fresh row.
- **Charter immutability**: `update` (objective/criteria), `set_status completed`, `clear`, and `delete` all refuse for charter goals — the same protection user-set goals always had. Changing an objective is Den editing one config block.
- **Milestones**: one board-sized outcome under the objective, proposed by the agent with `goal(action="milestone", title, acceptance_criteria, task_ids=["owner/repo#N"])`. Static code checks the issues exist and at least one is open; the reflector validates against live issue states before it sticks (proposed → active). `complete` claims the milestone, never the objective. Milestone done → the next push asks for the next milestone.
- **Directives inbox**: Den's messages are captured verbatim by sender id (`ownerSenderIds`: Slack `U0ABQ4MC1NC`, Telegram `1916982742`) — at receipt via `message_received`, with a guarded `agent_end` fallback — from ANY session of a charter agent, into the `directives` table. Every push into main carries the unprocessed ones verbatim (pushes are self-contained: milestone + directives, so a session can reset safely). The agent marks one processed with `goal(action="directive_done", directive_id, note)`; one that already rode a push unprocessed escalates the next prompt.
- **Reflector grades evidence**: each evaluation prompt leads with a static board snapshot (open count, `board:*` label counts, recent issues) and live linked-issue states, ahead of the agent's prose. Static code rejects a `done` verdict/claim while a linked issue is open or unverifiable, unless the claim cites a merged PR that `gh` verifies. A verdict reason naming an issue is checked against the real title/state; a mismatch (the #6210 case) downgrades the verdict to a stall escalation carrying the real facts.
- **No-tool turns skip the reflector**: `agent_end` exposes no tool calls (runId/messages/success/error only), so the plugin counts a run's tool calls from `after_tool_call`, with `llm_input` marking the run as seen. A seen run with zero tool calls and no linked-work change is a stall with backoff — no reflector call. An unseen run is "unknown", never zero, and is graded normally.
- **Static-first judging (2026-12-23)**: the reflector grades a turn ONLY when the turn changed something — a tool call with side effects (`effects.ts` classifies `after_tool_call`'s toolName+params: file writes, gh mutations, messages sent, mutating exec; unknown tools count as effects), the linked-work signature moved, or the response claims completion (always judged; wait/complete/milestone requests are judged as before). A seen run with only read-only calls (reads, searches, gh views) and no artifact delta gets the static decision — stall handling with backoff — and zero judge calls. Read-only turns used to earn a full reflector session each; on the shared free quota that was pure burn.
- **Event-driven wakes (2026-12-23)**: polling pushes are gone as a wake source (the periodic driver scan no longer pushes active goals; the sweeper's old idle push is replaced by the safety wake below). A goal wakes when something actually happens: (1) a directive lands in the inbox — capture arms a wake 30s out; (2) the charter repo's board moves — the sweeper polls the board snapshot every `boardPollMinutes` (5, gh only, no model call) and a change in the snapshot hash (open-issue set / titles / labels; comments don't move it) arms an immediate wake; (3) a scheduled wake expires — blocked re-checks, stall backoffs, the quota reset and the budget day-roll are waits, not polls, and stay. The one exception is labelled in code and config: the **safety wake**, armed `safetyWakeMinutes` (720 = 12h) out whenever an active goal carries no wake, so a missed event can't stall a goal forever. Board events respect the hard budget and quota park: while gated, the new hash is recorded and the reset/day-roll push carries the fresh board.
- **Daily budget (HARD stop, 2026-12-22)**: each row counts plugin-caused requests (pushes + reflector dispatches + judge calls) per UTC day against its limit (12). At budget, `pushOrSchedule` fires NO push for any reason (stall, idle, blocked re-check, stretch) until the UTC day rolls — it stores a wake just past the roll. Reflector dispatch and both judge fallbacks are gated the same way. Den's directives still queue in the inbox and ride the first post-roll push. (The Dec 21 4h at-budget stretch let Monica reach 15/12 on Dec 22; config pacing failed twice, so the stop is code, not config.)
- **Heartbeat invisibility (2026-12-22)**: heartbeat turns never touch goal state — no stall increment, no wake reschedule, no reflector eval, no entry. Detected at the top of `agent_end` via core's own signals: hook ctx `trigger === "heartbeat"`, a `:heartbeat` session key, or the `[OpenClaw heartbeat poll]` transcript prompt. (36 no-tool heartbeat turns on Dec 22 raised Tony's stall counter 57→98 and kept pushing his goal wake +480m.)
- **Quota park (2026-12-22)**: a daily-quota 429 observed anywhere (dead turn, judge transport failure, reflector dispatch failure) sets `quota_blocked_until` on the row to the 00:00 UTC reset. While parked, no push, eval or judge call fires; the only wake is the reset.
