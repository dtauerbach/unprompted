import assert from "node:assert/strict";
import { test } from "vitest";
import { parseHandoffFields } from "../../test-fixtures/h4-sprint-record/handoff-line.mjs";
import { newcomerDecisionWithHandoff } from "./fixtures/c1-newcomer-decision";

const snapshot = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
} satisfies Parameters<typeof newcomerDecisionWithHandoff>[0];
const head = "a".repeat(40);
const draft = { change: "docs", blocker: "none", "next actor": "none" };
test("exact full SHA matches the observed branch head", () => {
  assert.equal(
    newcomerDecisionWithHandoff(
      snapshot,
      { ...draft, SHA: head },
      parseHandoffFields,
      undefined,
      head,
    ).handoffReady,
    true,
  );
});
for (const sha of ["b".repeat(40), head.slice(0, 7), undefined]) {
  test(`nonmatching SHA is not ready (${sha?.length ?? 0} characters)`, () => {
    const x = newcomerDecisionWithHandoff(
      snapshot,
      { ...draft, SHA: sha },
      parseHandoffFields,
      undefined,
      head,
    );
    assert.equal(x.handoffReady, false);
    assert.deepEqual(x.handoffIssue, {
      field: "SHA",
      nextActor: "contributor",
    });
    assert.equal(
      x.next.some((item) => item.action === "claim_board_job"),
      false,
    );
  });
}

test("equal strings do not prove the revision unless both are full hex", () => {
  for (const malformed of [head.slice(0, 39), `${head}a`, "g".repeat(40)]) {
    const x = newcomerDecisionWithHandoff(
      snapshot,
      { ...draft, SHA: malformed },
      parseHandoffFields,
      undefined,
      malformed,
    );
    assert.equal(x.handoffReady, false, malformed);
    assert.deepEqual(x.handoffIssue, {
      field: "SHA",
      nextActor: "contributor",
    });
    assert.equal(
      x.next.some((item) => item.action === "claim_board_job"),
      false,
    );
  }
});
