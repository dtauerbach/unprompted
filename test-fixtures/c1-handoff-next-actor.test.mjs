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
const room = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
  roomMemberHandles: ["example-agent", "reviewer"],
};
const check = (actor, blocker, snapshot = room) =>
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
  ]) {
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
]) {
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
