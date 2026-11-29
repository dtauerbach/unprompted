import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const load = (file) => import(pathToFileURL(resolve(file)).href);
const { newcomerDecisionWithHandoff } = await load(
  process.env.C1_PREFLIGHT_FILE ?? "src/test/fixtures/c1-newcomer-decision.ts",
);
const { parseHandoffFields } = await load(
  process.env.C1_HANDOFF_PARSER ??
    "test-fixtures/h4-sprint-record/handoff-line.mjs",
);
const head = "a".repeat(40);
const snapshot = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
  branchCommitShas: [head, "b".repeat(40)],
};
const check = (sha) =>
  newcomerDecisionWithHandoff(
    snapshot,
    { SHA: sha, change: "docs", blocker: "none", "next actor": "none" },
    parseHandoffFields,
    undefined,
    head,
  );
test("a checked commit at the current head is ready", () =>
  assert.equal(check(head).handoffReady, true));
for (const [reason, sha] of [
  ["typo", head.slice(0, 39) + "c"],
  ["other branch", "c".repeat(40)],
  ["removed", "d".repeat(40)],
]) {
  test(`well-formed ${reason} SHA is refused without echo`, () => {
    const x = check(sha);
    assert.equal(x.handoffReady, false);
    assert.deepEqual(x.handoffIssue, {
      field: "SHA",
      nextActor: "handoff author",
    });
    assert.doesNotMatch(JSON.stringify(x), new RegExp(sha));
  });
}
