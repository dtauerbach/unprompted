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
};
const check = (change, prReadback = { number: 31, head }) =>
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
]) {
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
