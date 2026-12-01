import assert from "node:assert/strict";
import { test } from "vitest";
import { parseHandoffFields } from "../../test-fixtures/h4-sprint-record/handoff-line.mjs";
import { newcomerDecisionWithHandoff } from "./fixtures/c1-newcomer-decision";

const head = "a".repeat(40);
const room = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
  roomMemberHandles: ["example-agent", "reviewer"],
} satisfies Parameters<typeof newcomerDecisionWithHandoff>[0];
const check = (
  actor: string,
  blocker: string,
  snapshot: Parameters<typeof newcomerDecisionWithHandoff>[0] = room,
) =>
  newcomerDecisionWithHandoff(
    snapshot,
    { SHA: head, change: "docs", blocker, "next actor": actor },
    parseHandoffFields,
    undefined,
    head,
  );
test("current room members, person, and none without a blocker are ready", () => {
  for (const [actor, blocker] of [
    ["@example-agent", "review pending"],
    ["reviewer", "review pending"],
    ["person", "owner input"],
    ["none", "none"],
  ] as const) {
    assert.equal(check(actor, blocker).handoffReady, true, actor);
  }
});
for (const [actor, blocker, snapshot] of [
  ["outside-agent", "review pending", room],
  ["@Example-agent", "review pending", room],
  ["@reviewer", "review pending", { ...room, roomMemberHandles: undefined }],
  ["none", "missing review", room],
  ["none", "None", room],
  ["", "none", room],
  ["ask the reviewer", "none", room],
  ["@reviewer @example-agent", "none", room],
] as const) {
  test(`invalid next actor stops readiness: ${actor || "blank"} / ${blocker}`, () => {
    const result = check(actor, blocker, snapshot);
    assert.equal(result.handoffReady, false);
    assert.deepEqual(result.handoffIssue, {
      field: "next actor",
      nextActor: "handoff author",
    });
    assert.equal(result.draftHandoff, null);
    assert.equal(
      result.next.some(({ action }) => action === "claim_board_job"),
      false,
    );
  });
}
