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
const check = (change) =>
  newcomerDecisionWithHandoff(
    {
      boardRead: true,
      boardMoves: "available",
      githubRead: true,
      forkPr: "available",
    },
    { SHA: head, change, blocker: "none", "next actor": "none" },
    parseHandoffFields,
    undefined,
    head,
  );
test("a change can be a single nonblank line", () => {
  assert.equal(check("update contributor notes").handoffReady, true);
});
for (const [label, change] of [
  ["missing", undefined],
  ["empty", ""],
  ["whitespace only", " \t "],
  ["multiline", "sample first line\nsample second line"],
  ["trailing newline", "sample change\n"],
  ["Unicode line separator", "sample first line\u2028sample second line"],
]) {
  test(`invalid change: ${label}`, () => {
    const x = check(change);
    assert.equal(x.handoffReady, false);
    assert.equal(x.draftHandoff, null);
    assert.deepEqual(x.changeIssue, {
      field: "change",
      nextActor: "handoff author",
    });
    assert.equal(
      x.next.some(({ action }) => action === "claim_board_job"),
      false,
    );
  });
}
