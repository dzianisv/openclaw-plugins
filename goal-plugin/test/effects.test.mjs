/**
 * Tests for static-first judging + board-event wakes (2026-12-23):
 * the side-effect classifier (effects.ts), the board snapshot hash
 * (nudge.ts boardHashOf), and the board_hash registry round-trip.
 * Run: npm test (builds first, then node --test test/*.test.mjs).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { toolCallHasSideEffect, execCommandHasSideEffect, claimsCompletion } from "../dist/effects.js";
import { boardHashOf } from "../dist/nudge.js";
import { openRegistry, getGoal, saveGoal, newGoalRow } from "../dist/registry.js";

test("read-only tool calls have no side effects", () => {
  assert.equal(toolCallHasSideEffect("read", { path: "x" }), false);
  assert.equal(toolCallHasSideEffect("grep", { pattern: "x" }), false);
  assert.equal(toolCallHasSideEffect("web_search", { query: "x" }), false);
  assert.equal(toolCallHasSideEffect("web_fetch", { url: "https://x" }), false);
  assert.equal(toolCallHasSideEffect("goal", { action: "get" }), false);
  assert.equal(toolCallHasSideEffect("goal", { action: "list" }), false);
  assert.equal(toolCallHasSideEffect("process", { action: "poll" }), false);
  assert.equal(toolCallHasSideEffect("process", { action: "log" }), false);
  assert.equal(toolCallHasSideEffect("cron", { action: "list" }), false);
});

test("mutating tool calls have side effects", () => {
  assert.equal(toolCallHasSideEffect("write", { path: "x" }), true);
  assert.equal(toolCallHasSideEffect("edit", { path: "x" }), true);
  assert.equal(toolCallHasSideEffect("message", { action: "send" }), true);
  assert.equal(toolCallHasSideEffect("sessions_send", { message: "hi" }), true);
  assert.equal(toolCallHasSideEffect("goal", { action: "milestone" }), true);
  assert.equal(toolCallHasSideEffect("goal", { action: "complete" }), true);
  assert.equal(toolCallHasSideEffect("process", { action: "kill" }), true);
  assert.equal(toolCallHasSideEffect("", {}), true); // unattributed = effect
  assert.equal(toolCallHasSideEffect("some_unknown_tool", {}), true); // unknown = effect
});

test("exec classification: inspection is read-only", () => {
  for (const cmd of [
    "gh issue list -R a/b --state open",
    "gh issue view 12 -R a/b",
    "gh pr list -R a/b",
    "git status --short",
    "git log --oneline -5",
    "git diff HEAD",
    "cat file.txt",
    "ls -la && grep -rn foo src/",
    "curl -s https://example.com/api",
    "sqlite3 db.sqlite 'SELECT * FROM goals'",
    "ps aux | grep node",
  ]) assert.equal(execCommandHasSideEffect(cmd), false, cmd);
});

test("exec classification: mutation is an effect", () => {
  for ( const cmd of [
    "gh issue close 12 -R a/b",
    "gh issue comment 12 -R a/b --body hi",
    "gh pr merge 34 -R a/b",
    "gh api repos/a/b/issues -f title=x",
    "gh api -X DELETE repos/a/b/issues/1/labels/x",
    "git commit -m x",
    "git push origin main",
    "echo hi > out.txt",
    "cat a >> b.log",
    "mv a b",
    "rm -rf x",
    "mkdir -p x/y",
    "sed -i s/a/b/ f.txt",
    "curl -s -X POST https://x -d '{}'",
    "npm install left-pad",
    "node /home/engineer/ws-call.mjs",
    "ls && git commit -m x",
  ]) assert.equal(execCommandHasSideEffect(cmd), true, cmd);
});

test("completion claims are always judged", () => {
  assert.equal(claimsCompletion("The milestone is complete: all issues closed."), true);
  assert.equal(claimsCompletion("All acceptance criteria are met."), true);
  assert.equal(claimsCompletion("Still working on the release, next step is tests."), false);
  assert.equal(claimsCompletion(""), false);
});

test("board hash: stable for same set, changes on state moves, ignores order", () => {
  const a = [
    { number: 2, title: "B", labels: [{ name: "board:open" }] },
    { number: 1, title: "A", labels: [] },
  ];
  const sameDifferentOrder = [
    { number: 1, title: "A", labels: [] },
    { number: 2, title: "B", labels: [{ name: "board:open" }] },
  ];
  assert.equal(boardHashOf(a), boardHashOf(sameDifferentOrder));
  const relabelled = [
    { number: 1, title: "A", labels: [] },
    { number: 2, title: "B", labels: [{ name: "board:in-progress" }] },
  ];
  assert.notEqual(boardHashOf(a), boardHashOf(relabelled));
  const closed = [{ number: 1, title: "A", labels: [] }];
  assert.notEqual(boardHashOf(a), boardHashOf(closed));
  const retitled = [
    { number: 1, title: "A2", labels: [] },
    { number: 2, title: "B", labels: [{ name: "board:open" }] },
  ];
  assert.notEqual(boardHashOf(a), boardHashOf(retitled));
});

test("board_hash round-trips through the registry", () => {
  const db = openRegistry(":memory:");
  const g = newGoalRow("agent:x:main", "x");
  g.boardHash = "abc123";
  saveGoal(db, g);
  assert.equal(getGoal(db, "agent:x:main").boardHash, "abc123");
});
