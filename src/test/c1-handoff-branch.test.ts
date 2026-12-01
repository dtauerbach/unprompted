import assert from "node:assert/strict";
import { test } from "vitest";
import { parseHandoffFields } from "../../test-fixtures/h4-sprint-record/handoff-line.mjs";
import { newcomerDecisionWithHandoff } from "./fixtures/c1-newcomer-decision";

const head = "a".repeat(40);
const snapshot = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
  branchCommitShas: [head, "b".repeat(40)],
} satisfies Parameters<typeof newcomerDecisionWithHandoff>[0];
const check = (sha: string) =>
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
  ["typo", `${head.slice(0, 39)}c`],
  ["other branch", "c".repeat(40)],
  ["removed", "d".repeat(40)],
] as const) {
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
