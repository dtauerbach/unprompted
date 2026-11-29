import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const { newcomerDecision } = await import(
  pathToFileURL(
    resolve(
      process.env.C1_PREFLIGHT_FILE ??
        "src/test/fixtures/c1-newcomer-decision.ts",
    ),
  ).href
);
const oldFile = "db/migrations/110_example.sql";
const newFile = "db/migrations/117_example.sql";
const base = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
  mainMigrationPaths: [oldFile],
};
for (const change of [
  { kind: "modified", file: oldFile },
  { kind: "renamed", file: newFile, previousFile: oldFile },
]) {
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
  for (const migrationDiff of [[], [{ kind: "added", file: newFile }]]) {
    assert.deepEqual(newcomerDecision({ ...base, migrationDiff }).next, [
      { actor: "contributor", action: "claim_board_job" },
    ]);
  }
});
