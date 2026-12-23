/**
 * Side-effect classification for static-first judging (2026-12-23).
 *
 * The reflector (an LLM session) used to grade EVERY turn-end that made
 * any tool call at all — including turns that only read files, listed
 * issues and searched the web. Those turns provably changed nothing, so
 * grading them burned the shared free quota for a verdict static code
 * already knew: not done, nothing moved, count a stall. The reflector
 * now runs only when the finished turn changed something:
 *
 *   - a tool call with side effects (this module's classification), or
 *   - the linked-work signature changed during the turn (artifact delta,
 *     computed by the caller from gh state), or
 *   - the response claims completion (a done claim is always judged —
 *     static code never waves one through), or
 *   - the run was never seen by llm_input/after_tool_call, so "no
 *     change" cannot be proven (unknown is graded, never assumed zero —
 *     the same honesty rule as the artifact-delta gate).
 *
 * Classification is deliberately conservative: an unknown tool counts
 * as side-effecting, and an exec command counts unless it is plainly
 * read-only. A false positive costs one reflector call; a false
 * negative would let real work go ungraded.
 */

/** Tools that only ever observe. Anything not listed here and not
 * matched by the mutating patterns below still counts as an effect
 * (unknown = effect); this set exists so common read paths are cheap. */
const READONLY_TOOLS = new Set([
  "read", "grep", "glob", "search", "find", "list", "ls", "view", "get",
  "describe", "status", "poll", "log", "logs", "history", "lookup",
  "web_search", "web_fetch", "fetch", "memory_search", "memory_get",
  "sessions_list", "sessions_history", "session_status", "show",
  "inspect", "check", "cat", "head", "tail", "echo",
]);

const MUTATING_NAME = /(write|edit|patch|creat|delet|remov|renam|mov|send|post|publish|reply|react|spawn|kill|stop|restart|start|update|assign|label|merge|close|reopen|approve|deny|upload|download|install|uninstall|enable|disable|add|set|push|commit)/i;

function paramsRecord(params: unknown): Record<string, unknown> {
  return typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
}

function firstString(rec: Record<string, unknown>, ...names: string[]): string {
  for (const n of names) {
    const v = rec[n];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

/**
 * Does this shell command mutate anything? Read-only means: plain
 * inspection (cat/grep/ls/gh view/list, git status/log/diff, curl GET
 * with no body, ps, date...). Anything unrecognized returns true —
 * exec is the agent's main work tool, and a script file being executed
 * can do anything, so script execution counts as an effect while
 * inline read-only probes are pattern-checked like any other command.
 */
export function execCommandHasSideEffect(raw: string): boolean {
  const cmd = (raw || "").trim();
  if (!cmd) return false;
  // One mutating segment anywhere in a pipeline/chain is enough.
  for (const seg of cmd.split(/\n|&&|\|\||;/)) {
    if (segmentHasSideEffect(seg.trim())) return true;
  }
  return false;
}

function segmentHasSideEffect(seg: string): boolean {
  if (!seg) return false;
  const s = seg.replace(/^\s*(sudo|env\s+\S+=\S*|command|time)\s+/, "");
  // Output redirection to a real file (not /dev/null, not a fd dup).
  if (/>>?\s*(?!\/dev\/null|&)/.test(s)) return true;
  // gh: mutating subcommands and API writes.
  if (/\bgh\s+api\b/.test(s) && /(-X\s*(POST|PUT|PATCH|DELETE)|--method\s+(POST|PUT|PATCH|DELETE)|\s-[fF]\s|--field\b|--raw-field\b|--input\b)/i.test(s)) return true;
  if (/\bgh\s+(issue|pr|release|repo|gist|label|milestone|project|secret|variable|workflow|run|cache|ssh-key|gpg-key)\s+(create|close|reopen|edit|comment|merge|review|delete|ready|lock|unlock|pin|unpin|add|remove|set|enable|disable|rerun|cancel|promote|sync|fork)\b/.test(s)) return true;
  if (/\bgh\s+auth\s+(login|logout)\b/.test(s)) return true;
  // git: anything beyond inspection.
  if (/\bgit\s+(commit|push|merge|rebase|reset|add|apply|cherry-pick|revert|restore|rm|mv|clean|stash\s+(push|pop|drop|apply)|branch\s+-[dDmM]|checkout\s+-[bB]|switch\s+-[cC]|tag\s+-[a-z]*[adfm])\b/.test(s)) return true;
  // Filesystem / system mutation commands at command position.
  if (/^(mv|rm|cp|mkdir|touch|chmod|chown|ln|install|truncate|dd|tee|kill|pkill|systemctl\s+(start|stop|restart|enable|disable|mask)|service\s+\S+\s+(start|stop|restart))\b/.test(s)) return true;
  if (/\btee\s/.test(s)) return true;
  if (/\bsed\s+[^|]*(-[a-zA-Z]*i\b|--in-place)/.test(s)) return true;
  if (/\bperl\s+-[a-zA-Z]*i/.test(s)) return true;
  // HTTP writes.
  if (/\bcurl\b/.test(s) && /(-X\s*(POST|PUT|PATCH|DELETE)|--request\s+(POST|PUT|PATCH|DELETE)|\s-d\s|--data|--form|\s-F\s)/.test(s)) return true;
  if (/\bwget\b/.test(s) && /(--post|--body)/.test(s)) return true;
  // Package managers / installers.
  if (/\b(npm|pnpm|yarn|bun)\s+(install|add|remove|uninstall|publish|link|update)\b/.test(s)) return true;
  if (/\bpip3?\s+install\b/.test(s) || /\bapt(-get)?\s+(install|remove|purge)\b/.test(s)) return true;
  // The OpenClaw CLI: running an agent turn, changing cron/config, or
  // sending a message all change the world; read subcommands don't.
  if (/\bopenclaw\s+(agent\b|cron\s+(add|edit|remove|run|enable|disable)|message\b|plugins\s+(install|enable|disable|update)|config\s+(set|unset)|gateway\s+(restart|stop|start))/.test(s)) return true;
  // Script files: executing one can do anything (ws-call.mjs sends chat
  // messages) — counts as an effect. Inline -e/-c code is checked for
  // write-shaped calls instead of blanket-counted.
  if (/^(node|python3?|bash|sh|deno|bun)\s+(?!-)/.test(s)) return true;
  if (/^(node|python3?)\s+(-e|-c)\s/.test(s) && /\.(send|post|put|patch|delete|create|update|close|merge|writeFile|writeFileSync|appendFile|appendFileSync|unlink|rm|mkdir)\s*\(/.test(s)) return true;
  // Method-call shaped writes in inline code generally.
  if (/\bfetch\s*\([^)]*method\s*:\s*["'](POST|PUT|PATCH|DELETE)["']/i.test(s)) return true;
  return false;
}

/**
 * Classify one tool call from after_tool_call (event.toolName +
 * event.params, both present in core 2026.11.2). True = the call may
 * have changed the world and a turn containing it earns a reflector
 * call. False = provably read-only.
 */
export function toolCallHasSideEffect(toolName: string, params: unknown): boolean {
  const name = (toolName || "").trim().toLowerCase();
  if (!name) return true; // unattributed call: unknown = effect
  const rec = paramsRecord(params);
  if (name === "exec" || name === "shell" || name === "bash" || name === "run_command") {
    return execCommandHasSideEffect(firstString(rec, "command", "cmd", "script"));
  }
  if (name === "process") {
    // process log/poll/list observe a running exec; write/kill act on it.
    const action = firstString(rec, "action").toLowerCase();
    return !(action === "poll" || action === "log" || action === "list" || action === "status");
  }
  if (name === "goal") {
    // Reads of the goal are free; every other goal action changes goal
    // state (milestone, wait/complete requests, directive_done, edits).
    const action = firstString(rec, "action").toLowerCase();
    return !(action === "get" || action === "list" || action === "status" || action === "search" || action === "");
  }
  if (name === "cron") {
    const action = firstString(rec, "action").toLowerCase();
    return !(action === "list" || action === "status" || action === "runs" || action === "get");
  }
  if (READONLY_TOOLS.has(name)) return false;
  if (MUTATING_NAME.test(name)) return true;
  // Unknown tool: conservative — a turn using it is graded.
  return true;
}

/**
 * A prose completion claim. Static code never lets one pass unjudged:
 * the sanctioned completion path is the goal tool's complete action
 * (which creates a pending request and is always judged), but an agent
 * that claims done in prose gets the reflector too, as before.
 */
export function claimsCompletion(text: string): boolean {
  const t = (text || "").slice(0, 4000);
  return (
    /\b(goal|milestone|objective|task|work|release|launch)\b[^.\n]{0,60}\b(complete|completed|done|achieved|finished|shipped|live)\b/i.test(t) ||
    /\ball\s+(acceptance\s+)?criteria\s+(are\s+)?met\b/i.test(t) ||
    /\bmilestone\s+(is\s+)?(complete|done)\b/i.test(t)
  );
}
