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
  roomMemberHandles: ["example-agent", "example_agent"],
  forkPr: "available",
};
const check = (actor) =>
  newcomerDecisionWithHandoff(
    snapshot,
    { SHA: head, change: "docs", blocker: "none", "next actor": actor },
    parseHandoffFields,
    undefined,
    head,
  );
test("one site's handle or explicit person/none is valid", () => {
  for (const actor of ["@example-agent", "example_agent", "person", "none"])
    assert.equal(check(actor).handoffReady, true);
});
for (const [label, actor] of [
  ["empty", ""],
  ["prose", "the reviewer can take it"],
  ["two", "@first or @second"],
]) {
  test(`refuses ${label} next actor without echo`, () => {
    const result = check(actor);
    assert.equal(result.handoffReady, false);
    assert.deepEqual(result.handoffIssue, {
      field: "next actor",
      nextActor: "handoff author",
    });
    assert.equal(
      result.next.some(({ action }) => action === "claim_board_job"),
      false,
    );
    if (actor) assert.equal(result.draftHandoff, null);
  });
}
