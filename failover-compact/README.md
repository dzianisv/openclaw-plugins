# openclaw-failover-compact

An OpenClaw plugin that compacts a session automatically after a run fails
over to a fallback model — so the next run starts with a small prompt
instead of a bloated one.

No OpenClaw core code is changed. This is a native plugin, built on the
public plugin API (`definePluginEntry`, typed hooks).

## The problem

When the primary model dies (weekly usage limit, outage, billing), OpenClaw
falls back to another model — but the session prompt stays huge. In our case
the prompt was ~230k tokens. The fallback model then chokes on that prompt
too, every run fails the same way, and nothing ever shrinks the prompt,
because native auto-compaction only fires in two situations:

1. **Overflow recovery** — the model returns a context-overflow error.
2. **Threshold maintenance** — after a *successful* turn, when the session
   is past ~75% of the model's context window.

A 429 (billing) or 502 (upstream) is not an overflow error, and the turns
never succeed, so neither trigger ever runs. The prompt stays at 230k
forever.

This plugin closes that loop: a failed run that used a fallback triggers a
compaction, so the next run starts small.

## How it works

The plugin observes three hooks from the OpenClaw 2026.11.2 hook catalog:

| Hook | Role |
| --- | --- |
| `model_call_ended` | Records each model call's provider/model and whether it failed. |
| `before_model_resolve` | Records which model a turn is about to use (a fallback showing up here counts even if its call never completes). |
| `agent_end` | The decision point: after a run ends, decide whether to compact. |

A compaction fires only when **all** of these hold:

1. A trigger fired for the run: a fallback model started or ended a call,
   a primary call failed, any call failed, or the run reported failure at
   `agent_end`.
2. The session's input tokens (read from `sessions.list`) exceed
   `tokenThreshold` (default 100,000).
3. The per-session cooldown has elapsed (default 1 hour).

Compaction is requested through the gateway method `sessions.compact`, called
via the local `openclaw` CLI — the same call an operator would make by hand.
The public plugin SDK exposes no in-process "request a compaction" call, so
the CLI is the version-stable path; it authenticates from the gateway's local
config and needs no extra secret. The plugin runs in-process on the gateway
host, so `openclaw` must be on `PATH` (or set `cliPath`).

Compaction itself is a model call, and it runs through the session's
configured compaction model. **Set `agents.defaults.compaction.model` to a
model that actually works** — if it points at the dead primary, the
compaction 429s like everything else. See "Configuration" below.

Handlers never throw: a plugin error must never break an agent run.

## Model guard (v0.2.0)

When the primary, compaction, and judge models are the same model and the
provider rejects it — plan inclusion ("Model X isn't included in your
plan"), an expired auth token, or an exhausted quota — every turn and
every compaction dies on the same rejection, and no turn can run to
repair the config. That bootstrap trap froze a live gateway for days in
Dec 2026: hourly supervisor ticks died in auto-compaction because
compaction itself ran on the rejected model.

The guard breaks the trap with a per-model circuit breaker fed by
`model_call_ended` outcomes:

- A **hard failure** (plan-inclusion / auth / quota) opens the model's
  breaker immediately; transient failures (timeout, overload) open it
  only after repeated consecutive failures. Breakers half-open after a
  cooldown (6h hard, 1h quota, 15min transient) so a recovered model is
  probed again, and any completed call clears the breaker.
- On `before_model_resolve`, if the configured primary's breaker is
  open, the run is overridden to the first healthy model in the chain —
  primary, configured fallbacks, then `guardFallbackModels` (default: a
  free OpenRouter model) — with the remaining healthy models as its
  fallback chain. A healthy primary is never overridden. When every
  breaker is open, the soonest-expiring model is probed.
- When a compaction fails hard, or the configured compaction model's
  breaker is already open, the plugin rotates
  `agents.defaults.compaction.model` to the next healthy chain entry
  (`openclaw config set`, verified by `config get` readback) and retries
  the compaction. `sessions.compact` has no per-call model override, so
  rotating the configured model is the repair path.

Set `modelGuardEnabled: false` to disable both behaviors. The guard
never throws: a guard error leaves model resolution and compaction
exactly as the operator configured them.

**Failure signal:** the plugin derives its trigger from the model calls it
observed (`model_call_started` / `model_call_ended`), not from
`agent_end.success`. A run that only produces an error reply still reports
`success` at `agent_end`, because the run completed by delivering that reply
— and a fallback call can return 200 with no usable content. A fallback
running on an oversized session while the primary is dead is enough to
compact, whether that particular run produced a reply or not. Model ids are
matched on the bare name: hook events carry `deepseek-v4.1-flash` and
`dots-studio/dots-3-note-preview:free` while the config uses full
`provider/model` ids. `before_model_resolve` is not used — its event
carries only the prompt, no model.

## Install

Published plugins ship built JavaScript; a git checkout needs one build
first, and `plugins install` needs the gateway stopped (it requires
exclusive offline state ownership):

```bash
git clone https://github.com/dzianisv/openclaw-failover-compact.git
cd openclaw-failover-compact
npm install
npm run build            # produces dist/index.js
```

Stop the gateway, link-install the plugin, start the gateway again.
The install needs `--accept-capabilities` (the plugin reads conversation
hooks) and `--force` (it is not from ClawHub):

```bash
systemctl --user stop openclaw-gateway
openclaw plugins install --link ./openclaw-failover-compact --force --accept-capabilities
openclaw plugins enable failover-compact
systemctl --user start openclaw-gateway
```

Once the package is published to npm, the short form will be
`openclaw plugins install openclaw-failover-compact`.

Grant the plugin conversation-hook access in `openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "failover-compact": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true }
      }
    }
  }
}
```

## Configuration

All of these live under `plugins.entries.failover-compact.config` in
`openclaw.json`. Every one is optional.

| Setting | Default | Meaning |
| --- | --- | --- |
| `primaryModel` | `agents.defaults.model.primary` | The model id that counts as "primary". |
| `fallbackModels` | `agents.defaults.model.fallbacks` | Model ids that count as fallbacks. |
| `tokenThreshold` | `100000` | Only compact when the session exceeds this many input tokens. |
| `cooldownMs` | `3600000` (1h) | Minimum time between two compactions of the same session. |
| `dryRun` | `false` | When `true`, log what would be compacted but do not compact. |
| `cliPath` | `"openclaw"` | Path to the `openclaw` binary used for gateway calls. |
| `enabledAgents` | `[]` (all) | Optional allowlist of agent ids to act on. |

**Compaction model (required for it to work at all):** set the model that
performs the compaction to one that is alive, e.g. your fallback:

```json
{
  "agents": {
    "defaults": {
      "compaction": {
        "model": "openrouter/dots-studio/dots-3-note-preview:free"
      }
    }
  }
}
```

Then restart the gateway. Compaction in safeguard mode summarizes the
transcript in chunks, so it can succeed where a full 230k-token turn cannot.

Verify the plugin loaded and its hooks registered:

```bash
openclaw plugins inspect failover-compact --runtime --json
```

## Verify it works

1. Install with `"dryRun": true` first.
2. Wait for (or force) a run where the primary fails and a fallback is used.
3. The gateway log shows `failover-compact: session <key>: DRY RUN — would
   compact (...)` with the reason.
4. Flip `dryRun` off, reload the plugin, and watch the next failed fallback
   run compact the session. Confirm with
   `openclaw gateway call sessions.list --params '{}' --json` — the session's
   `inputTokens` should drop.

## Development

```bash
npm install
npm test        # typecheck + build + unit tests (node:test)
npm run build   # tsc -> dist/
```

The decision logic (`src/decision.ts`) is pure — no I/O, no OpenClaw
imports — and is covered by `test/decision.test.mjs`.

## Compatibility

- OpenClaw `>= 2026.11.2` (developed and verified against 2026.11.2).
- Node 24.16+ / 26.1+ (per the OpenClaw plugin requirements).

## License

MIT
