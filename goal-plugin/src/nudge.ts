/**
 * The nudge — the goal plugin's external push.
 *
 * The turn-end Judge only runs when the goal's own session has turns. A
 * goal parked in waiting/subagents, or an active goal whose session went
 * idle, has no turns — so nothing ever wakes it. The nudge is the push
 * that lands anyway: it carries the goal's current state (status, last
 * verdict, linked-work state) plus the standing NO BLOCKERS pushback,
 * and it is delivered into the goal's OWN session via pushContinuation.
 *
 * Linked work: goal.linkedTaskIds holds free-form ids. Ids that resolve
 * to a GitHub issue (owner/repo#N or an issue URL) are checked live via
 * `gh`; a CLOSED issue is terminal. Anything else is "unknown" — never
 * treated as terminal, so an unresolvable id can never auto-resume a
 * goal on a guess.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { GoalRow } from "./registry.js";

export interface LinkedItemState {
  id: string;
  kind: "github-issue" | "unknown";
  state: "open" | "closed" | "unknown";
  detail: string;
}

export function parseIssueRef(id: string): { repo: string; number: number } | null {
  const url = id.match(/github\.com\/([^/\s]+)\/([^/\s#]+)\/issues\/(\d+)/);
  if (url) return { repo: `${url[1]}/${url[2]}`, number: Number(url[3]) };
  const full = id.match(/^([^/\s#]+)\/([^/\s#]+)#(\d+)$/);
  if (full) return { repo: `${full[1]}/${full[2]}`, number: Number(full[3]) };
  return null;
}

function runGh(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(String(stdout));
    });
  });
}

export async function checkLinkedItem(id: string, timeoutMs: number): Promise<LinkedItemState> {
  const ref = parseIssueRef(id);
  if (!ref) {
    return {
      id,
      kind: "unknown",
      state: "unknown",
      detail: "not a resolvable GitHub issue ref (use owner/repo#N or an issue URL)",
    };
  }
  try {
    const out = await runGh(
      ["issue", "view", String(ref.number), "--repo", ref.repo, "--json", "state,title"],
      timeoutMs,
    );
    const parsed = JSON.parse(out) as { state?: string; title?: string };
    const st = String(parsed.state ?? "").toUpperCase();
    return {
      id,
      kind: "github-issue",
      state: st === "CLOSED" ? "closed" : st === "OPEN" ? "open" : "unknown",
      detail: String(parsed.title ?? "").slice(0, 120),
    };
  } catch (err) {
    return {
      id,
      kind: "github-issue",
      state: "unknown",
      detail: `gh check failed: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`,
    };
  }
}

export async function checkLinkedWork(ids: string[], timeoutMs: number): Promise<LinkedItemState[]> {
  const out: LinkedItemState[] = [];
  for (const id of ids) out.push(await checkLinkedItem(id, timeoutMs));
  return out;
}

/** Terminal = at least one linked item and every item provably closed. */
export function allLinkedTerminal(states: LinkedItemState[]): boolean {
  return states.length > 0 && states.every((s) => s.state === "closed");
}

/**
 * The standing NO BLOCKERS pushback (Den, 2026-11-19), baked into every
 * nudge. A blocker is exactly two things: a payment proven from the
 * provider's own billing record, or a credential proven absent from
 * every store. Everything else gets routed around, not reported.
 */
export const NO_BLOCKERS_PUSHBACK =
  "NO BLOCKERS — before you claim one, read this. There are NO blockers except: " +
  "(a) a required payment — stated as the exact amount + what it buys, proven from the provider's own billing record; and " +
  "(b) a credential that is missing after checking EVERY store. Credentials are not assumed missing: they live in " +
  "Bitwarden Secrets Manager and are fetched with secretsmctl (projects: agentpod, vibebrowser, shared_infra); also " +
  "check this host's .env files and the OpenClaw credentials store before claiming one is missing. A blocker claim " +
  "without that check is rejected — run the check and continue the work in the same turn. Everything else gets " +
  "routed around, not reported.";

const BLOCKER_CLAIM_RE =
  /\b(blocked|blocker|stuck|waiting on|no access|cannot access|can't access|need(s|ed)?\b[^.]{0,80}\b(fingerprint|credential|permission|approval|token|ssh|access)\b)/i;

/** If the agent's last response claimed a blocker, return the excerpt to reject. */
export function detectBlockerClaim(lastResponseSnippet: string): string {
  const text = (lastResponseSnippet || "").trim();
  if (!text) return "";
  const m = text.match(BLOCKER_CLAIM_RE);
  if (!m) return "";
  const start = Math.max(0, (m.index ?? 0) - 60);
  return text.slice(start, start + 300).replace(/\s+/g, " ").trim();
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

export function buildNudgePrompt(
  goal: GoalRow,
  linkedStates: LinkedItemState[],
  opts: { wake: "periodic" | "resumed" | "linked-work-terminal"; rejectedClaim?: string },
): string {
  const lines: string[] = [
    "[goal plugin] This is a push from your goal plugin — not a user message. Your goal is not complete, so the loop does not stop: plan → dispatch → verify → repeat.",
    `Goal: ${goal.goal}`,
  ];
  if (goal.acceptanceCriteria?.trim()) lines.push(`Acceptance criteria: ${goal.acceptanceCriteria.trim()}`);
  if (goal.verification?.trim()) lines.push(`Verification: ${goal.verification.trim()}`);
  lines.push(
    `Status: ${goal.status} · turns used ${goal.turnsUsed}/${goal.maxTurns} · last verdict: ${goal.lastVerdict || "-"}` +
      (goal.lastReason ? ` — ${truncate(goal.lastReason, 400)}` : ""),
  );
  if (goal.lastDenial) {
    lines.push(
      `LAST REFLECTOR DENIAL: ${truncate(goal.lastDenial, 500)} — a denied wait/complete request is final for that claim: do not re-ask it; act on the evidence it cites.`,
    );
  }
  if (goal.pendingRequest) {
    lines.push(
      `Validation pending: your ${goal.pendingRequest.kind} request ("${truncate(goal.pendingRequest.reason, 200)}") is with the reflector — the goal stays active and driven until the verdict lands.`,
    );
  }
  if (opts.wake === "resumed" || opts.wake === "linked-work-terminal") {
    lines.push(
      "Your goal was parked waiting on subagents. The linked work has reached a terminal state, so the goal is ACTIVE again — pick it up now.",
    );
  }
  if (linkedStates.length > 0) {
    lines.push(
      "Linked work:\n" +
        linkedStates.map((s) => `- ${s.id} — ${s.state.toUpperCase()}${s.detail ? ` — ${s.detail}` : ""}`).join("\n"),
    );
  } else {
    lines.push(
      'Linked work: none. When you dispatch work, link it so its completion can wake you: goal(action="link", task_ids=["owner/repo#N", ...]).',
    );
  }
  if (goal.pendingHumanDecisions.length > 0) {
    lines.push(
      "Waiting on the user (recorded — do not ask again, work around them):\n" +
        goal.pendingHumanDecisions.map((q) => `- ${truncate(q, 200)}`).join("\n"),
    );
  }
  if (opts.rejectedClaim) {
    lines.push(
      `REJECTED BLOCKER CLAIM: your last turn claimed a blocker ("${opts.rejectedClaim}"). It was not proven — no payment amount with billing-record proof, and no credential check across secretsmctl + .env + the credentials store. The claim is rejected: run the check now and continue the work in this same turn.`,
    );
  }
  lines.push(NO_BLOCKERS_PUSHBACK);
  lines.push(
    "Continue the loop in this turn: pick the next unblocked item and dispatch it with a receipt (issue URL + owner wake + worker session id), or verify a completion that landed (PR merged + live proof read back). " +
      'If you cannot act until something finishes, declare it: goal(action="wait", on="subagents" | "process" | "seconds" | "user"). If genuinely nothing changed and nothing is dispatchable, end quiet — no status post.',
  );
  return lines.join("\n");
}

// ---- static evidence for the reflector (TDD §5, 2026-12-18) ----
// The reflector is the same free model as the worker, so its independence
// comes from its inputs: this snapshot goes into the prompt AHEAD of the
// agent's prose, and the checks below run in static code around the verdict.

export interface BoardSnapshot {
  repo: string;
  openIssues: number;
  labelCounts: Record<string, number>;
  recent: { number: number; title: string; labels: string[] }[];
  /** Event-detection hash over the FULL open-issue set (number, title,
   * labels), not just the recent slice: an issue opening, closing,
   * being retitled or relabelled (board:* moves) changes it; a mere
   * comment does not (updatedAt is deliberately excluded). "" when the
   * fetch failed — an error snapshot is never a board event. */
  hash: string;
  error?: string;
  at: number;
}

/** Pure hash of an open-issue list, exported for tests. */
export function boardHashOf(issues: { number: number; title: string; labels?: { name: string }[] }[]): string {
  const lines = [...issues]
    .sort((a, b) => a.number - b.number)
    .map((i) => `${i.number}|${i.title}|${(i.labels ?? []).map((l) => l.name).sort().join(",")}`);
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 24);
}

const boardCache = new Map<string, BoardSnapshot>();

export async function fetchBoardSnapshot(repo: string, timeoutMs = 30_000): Promise<BoardSnapshot | null> {
  if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) return null;
  const cached = boardCache.get(repo);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached;
  try {
    const out = await runGh(
      ["issue", "list", "--repo", repo, "--state", "open", "--limit", "200", "--json", "number,title,labels,updatedAt"],
      timeoutMs,
    );
    const issues = JSON.parse(out) as { number: number; title: string; labels?: { name: string }[]; updatedAt?: string }[];
    const labelCounts: Record<string, number> = {};
    for (const i of issues) for (const l of i.labels ?? []) {
      if (l.name.startsWith("board:") || l.name === "inprogress" || l.name === "release" || l.name === "production-readiness")
        labelCounts[l.name] = (labelCounts[l.name] ?? 0) + 1;
    }
    const snap: BoardSnapshot = {
      repo, openIssues: issues.length, labelCounts,
      recent: [...issues].sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
        .slice(0, 12).map((i) => ({ number: i.number, title: i.title.slice(0, 140), labels: (i.labels ?? []).map((l) => l.name) })),
      hash: boardHashOf(issues),
      at: Date.now(),
    };
    boardCache.set(repo, snap);
    return snap;
  } catch (err) {
    return { repo, openIssues: -1, labelCounts: {}, recent: [], hash: "", at: Date.now(),
      error: `gh board check failed: ${err instanceof Error ? err.message.slice(0, 160) : String(err)}` };
  }
}

export function boardSnapshotBlock(snap: BoardSnapshot | null): string {
  if (!snap) return "";
  if (snap.error) return `LIVE BOARD (${snap.repo}): unavailable — ${snap.error}. Do not invent board state.`;
  const labels = Object.entries(snap.labelCounts).map(([k, v]) => `${k}=${v}`).join(", ") || "none";
  return [
    `LIVE BOARD SNAPSHOT — ${snap.repo}, fetched mechanically by the plugin just now (this outranks any agent prose below):`,
    `open issues: ${snap.openIssues} · labels: ${labels}`,
    `most recently updated open issues:`,
    ...snap.recent.map((i) => `- #${i.number} [${i.labels.join(",") || "no labels"}] ${i.title}`),
  ].join("\n");
}

/** Verify a merged PR cited in text (PR URL, or "PR #N" / "owner/repo#N" near
 * the word PR). Returns the verified ref, or null. Static gh check only. */
export async function verifyMergedPr(text: string, defaultRepo: string, timeoutMs = 30_000): Promise<string | null> {
  const refs: { repo: string; number: number }[] = [];
  for (const m of text.matchAll(/github\.com\/([^/\s]+)\/([^/\s#]+)\/pull\/(\d+)/g))
    refs.push({ repo: `${m[1]}/${m[2]}`, number: Number(m[3]) });
  for (const m of text.matchAll(/\bPR\s*(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)\b/gi))
    refs.push({ repo: m[1] ?? defaultRepo, number: Number(m[2]) });
  for (const ref of refs.filter((r) => r.repo).slice(0, 5)) {
    try {
      const out = await runGh(["pr", "view", String(ref.number), "--repo", ref.repo, "--json", "state,mergedAt,title"], timeoutMs);
      const pr = JSON.parse(out) as { state?: string; mergedAt?: string; title?: string };
      if (String(pr.state).toUpperCase() === "MERGED" && pr.mergedAt)
        return `${ref.repo}#${ref.number} MERGED ${pr.mergedAt} — ${String(pr.title ?? "").slice(0, 120)}`;
    } catch { /* not a PR, or gh failed: unverifiable, never counts as proof */ }
  }
  return null;
}

export interface IssueRefCheck { mismatches: string[]; facts: string[] }

const STOPWORDS = new Set("the a an and or of to in on for with is are was were be been still not no now this that it its at by from as into over after before issue issues pr open closed done unresolved resolved blocked blocking work task goal verdict continue missing needs need fix fixed".split(" "));

/**
 * Check issue numbers a verdict reason names against the real title/state
 * (the #6210 case: 8+ verdicts called a post-deploy-check issue a missing
 * Slack token). A mismatch is: the issue does not exist, the reason's state
 * claim contradicts GitHub, or a descriptive phrase attached to the ref
 * shares no content word with the real title. Bare "#N unresolved" carries
 * no description and is judged on state only — this check must not punish
 * terse-but-true reasons.
 */
export async function checkIssueRefs(text: string, defaultRepo: string, timeoutMs = 30_000): Promise<IssueRefCheck> {
  const out: IssueRefCheck = { mismatches: [], facts: [] };
  if (!text) return out;
  const found = new Map<string, { repo: string; number: number; context: string }>();
  const patterns = [
    /([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)/g,
    /#(\d+)\b/g,
  ];
  for (const m of text.matchAll(patterns[0])) {
    const key = `${m[1]}#${m[2]}`;
    if (!found.has(key)) found.set(key, { repo: m[1], number: Number(m[2]), context: text.slice(Math.max(0, (m.index ?? 0) - 90), (m.index ?? 0) + m[0].length + 90) });
  }
  if (defaultRepo) for (const m of text.matchAll(patterns[1])) {
    const key = `${defaultRepo}#${m[1]}`;
    if (![...found.keys()].some((k) => k.endsWith(`#${m[1]}`)))
      found.set(key, { repo: defaultRepo, number: Number(m[1]), context: text.slice(Math.max(0, (m.index ?? 0) - 90), (m.index ?? 0) + m[0].length + 90) });
  }
  for (const ref of [...found.values()].slice(0, 6)) {
    const id = `${ref.repo}#${ref.number}`;
    const st = await checkLinkedItem(id, timeoutMs);
    if (st.state === "unknown") {
      // A gh outage is not a mismatch; a missing issue is.
      if (/not found|404|could not resolve/i.test(st.detail)) out.mismatches.push(`${id} does not exist on GitHub (${st.detail})`);
      else out.facts.push(`${id} — unverifiable right now (${st.detail})`);
      continue;
    }
    out.facts.push(`${id} is ${st.state.toUpperCase()} — "${st.detail}"`);
    const ctx = ref.context;
    const claimsClosed = new RegExp(`#${ref.number}[^.;]{0,60}\\b(closed|done|resolved|merged|complete[d]?)\\b|\\b(closed|resolved)\\b[^.;]{0,40}#${ref.number}`, "i").test(ctx);
    const claimsOpen = new RegExp(`#${ref.number}[^.;]{0,60}\\b(open|unresolved|still failing|not done)\\b`, "i").test(ctx);
    if (claimsClosed && st.state === "open") { out.mismatches.push(`reason treats #${ref.number} as closed/done; GitHub says OPEN — "${st.detail}"`); continue; }
    if (claimsOpen && st.state === "closed") { out.mismatches.push(`reason treats #${ref.number} as open; GitHub says CLOSED — "${st.detail}"`); continue; }
    // Descriptive phrase attached to the ref: "… <phrase> (#N)", "#N (<phrase>)",
    // "#N — <phrase>", or a quoted phrase next to the ref.
    const phrase =
      ctx.match(new RegExp(`([A-Za-z][^.;:()]{12,80}?)\\s*\\(?#${ref.number}\\b`))?.[1] ??
      ctx.match(new RegExp(`#${ref.number}\\s*(?:\\(|—|--|-|:)\\s*([^.;()]{12,80})`))?.[1] ?? "";
    const words = (x: string) => new Set(x.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w)));
    const pw = words(phrase.replace(/#\d+/g, " "));
    const tw = words(st.detail);
    if (pw.size >= 3 && tw.size > 0 && ![...pw].some((w) => tw.has(w) || [...tw].some((t) => t.startsWith(w.slice(0, 5)) || w.startsWith(t.slice(0, 5)))))
      out.mismatches.push(`reason describes #${ref.number} as "${phrase.trim().slice(0, 90)}"; the real issue is ${st.state.toUpperCase()} — "${st.detail}"`);
  }
  return out;
}
