import assert from "node:assert/strict";
import { test } from "vitest";

import { newcomerDecision } from "./fixtures/c1-newcomer-decision";
import { checkMigrationPlanClaim } from "./fixtures/migration-claim";

const plan =
  "Migrations: claim the number first (next free 117; 101-104 reserved; 110 #16).";
const base = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
} satisfies Parameters<typeof newcomerDecision>[0];
const check = (file: string) =>
  checkMigrationPlanClaim({ file, line: plan, claimLabel: "#17" });
for (const [number, status] of [
  [101, "reserved"],
  [110, "clash"],
  [111, "unclaimed"],
]) {
  test(`blocks ${status} migration`, () => {
    const file = `db/migrations/${number}_new.sql`;
    const result = newcomerDecision({ ...base, migrationFiles: [file] }, check);
    assert.deepEqual(result.next, [
      {
        actor: "contributor",
        action: "resolve_migration_claim",
        file,
        status,
        nextFree: 117,
      },
    ]);
    assert.equal(result.contributionLanded, false);
  });
}
test("no new migration does not call the checker", () => {
  assert.deepEqual(
    newcomerDecision(base, () => {
      throw new Error("unexpected check");
    }).next,
    [{ actor: "contributor", action: "claim_board_job" }],
  );
});
