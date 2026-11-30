import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const load = (p) => import(pathToFileURL(resolve(p)).href);
const { newcomerDecisionWithHandoff } = await load(
  process.env.C1_PREFLIGHT_FILE ?? "src/test/fixtures/c1-newcomer-decision.ts",
);
const { parseHandoffFields } = await load(
  process.env.C1_HANDOFF_PARSER ??
    "test-fixtures/h4-sprint-record/handoff-line.mjs",
);
const snapshot = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
};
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
