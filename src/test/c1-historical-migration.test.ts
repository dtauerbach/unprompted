import assert from "node:assert/strict";
import { test } from "vitest";

import { newcomerDecision } from "./fixtures/c1-newcomer-decision";

const oldFile = "db/migrations/110_example.sql";
const newFile = "db/migrations/117_example.sql";
const base = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
  mainMigrationPaths: [oldFile],
} satisfies Parameters<typeof newcomerDecision>[0];
for (const change of [
  { kind: "modified", file: oldFile },
  { kind: "renamed", file: newFile, previousFile: oldFile },
] as const) {
  test(`main migration ${change.kind} is not ready`, () => {
    const x = newcomerDecision({ ...base, migrationDiff: [change] });
    assert.deepEqual(x.next, [
      {
        actor: "contributor",
        action: "preserve_main_migration",
        file: oldFile,
        advice: "add a new migration instead",
      },
    ]);
  });
}
test("new-only and no-migration branches pass this guard", () => {
  for (const migrationDiff of [
    [],
    [{ kind: "added" as const, file: newFile }],
  ] as const) {
    assert.deepEqual(
      newcomerDecision({ ...base, migrationDiff: [...migrationDiff] }).next,
      [{ actor: "contributor", action: "claim_board_job" }],
    );
  }
});
