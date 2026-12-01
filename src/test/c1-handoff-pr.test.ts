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
} satisfies Parameters<typeof newcomerDecisionWithHandoff>[0];
const check = (change: string, prReadback = { number: 31, head }) =>
  newcomerDecisionWithHandoff(
    { ...snapshot, prReadback },
    { SHA: head, change, blocker: "none", "next actor": "none" },
    parseHandoffFields,
    undefined,
    head,
  );
test("exact one PR on the checked branch qualifies", () => {
  assert.equal(check("docs #31").handoffReady, true);
});
for (const [label, change, headOverride] of [
  ["other number", "docs #32", head],
  ["no number", "docs only", head],
  ["two numbers", "docs #31 and #32", head],
  ["wrong branch head", "docs #31", "b".repeat(40)],
] as const) {
  test(`not ready: ${label}`, () => {
    const x = check(change, { number: 31, head: headOverride });
    assert.equal(x.handoffReady, false);
    assert.deepEqual(x.prIssue, {
      field: "change",
      nextActor: "handoff author",
    });
    assert.equal(
      x.next.some(({ action }) => action === "claim_board_job"),
      false,
    );
  });
}
