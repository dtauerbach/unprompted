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
  roomMemberHandles: ["reviewer"],
  forkPr: "available",
};
const check = (blocker) =>
  newcomerDecisionWithHandoff(
    snapshot,
    {
      SHA: head,
      change: "docs",
      blocker,
      "next actor": blocker === "none" ? "none" : "reviewer",
    },
    parseHandoffFields,
    undefined,
    head,
  );
test("an explicit none or one-line blocker is ready", () => {
  for (const value of ["none", "waiting for review"])
    assert.equal(check(value).handoffReady, true);
});
for (const [label, value] of [
  ["missing", undefined],
  ["blank", " "],
  ["multi-line", "first synthetic\nsecond synthetic"],
]) {
  test(`refuses ${label} blocker and names only field and author`, () => {
    const x = check(value);
    assert.equal(x.handoffReady, false);
    assert.deepEqual(x.blockerIssue, {
      field: "blocker",
      nextActor: "handoff author",
    });
    assert.equal(
      x.next.some((n) => n.action === "claim_board_job"),
      false,
    );
    if (label === "multi-line") assert.equal(x.draftHandoff, null);
  });
}
