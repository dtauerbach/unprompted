import assert from "node:assert/strict";
import { test } from "vitest";
import { parseHandoffFields } from "../../test-fixtures/h4-sprint-record/handoff-line.mjs";
import { newcomerDecisionWithHandoff } from "./fixtures/c1-newcomer-decision";

const head = "a".repeat(40);
const base = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
} satisfies Parameters<typeof newcomerDecisionWithHandoff>[0];
const outcome = (migrationFiles: string[], change: string) =>
  newcomerDecisionWithHandoff(
    { ...base, migrationFiles, mainMigrationNumbers: [98, 110] },
    { SHA: head, change, blocker: "none", "next actor": "none" },
    parseHandoffFields,
    () => ({ status: "claimed" }),
    head,
  );
for (const [file, change, reason] of [
  ["db/migrations/110_one.sql", "migration 110", "number already on main"],
  [
    "db/migrations/117_new.sql",
    "migration 118",
    "number does not match handoff change",
  ],
] as const) {
  test(`not ready: ${reason}`, () => {
    const x = outcome([file], change);
    assert.equal(x.handoffReady, false);
    assert.deepEqual(x.migrationIssues, [
      { file, reason, nextActor: "contributor" },
    ]);
    assert.equal(
      x.next.some((n) => n.action === "claim_board_job"),
      false,
    );
  });
}
test("new unused migration matches the handoff, no-migration branch skips", () => {
  assert.equal(
    outcome(["db/migrations/117_new.sql"], "migration 117").handoffReady,
    true,
  );
  const noMigration = outcome([], "docs only");
  assert.equal(noMigration.handoffReady, true);
  assert.equal(noMigration.migrationIssues, undefined);
});
