import assert from "node:assert/strict";
import { test } from "vitest";
import { parseHandoffFields } from "../../test-fixtures/h4-sprint-record/handoff-line.mjs";
import { newcomerDecisionWithHandoff } from "./fixtures/c1-newcomer-decision";

const head = "a".repeat(40);
const snapshot = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  roomMemberHandles: ["example-agent", "example_agent"],
  forkPr: "available",
} satisfies Parameters<typeof newcomerDecisionWithHandoff>[0];
const check = (actor: string) =>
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
] as const) {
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
