import assert from "node:assert/strict";
import { test } from "vitest";
import { parseHandoffFields } from "../../test-fixtures/h4-sprint-record/handoff-line.mjs";
import {
  newcomerDecision,
  newcomerDecisionWithHandoff,
} from "./fixtures/c1-newcomer-decision";

const head = "a".repeat(40);
const file = "db/migrations/117_new.sql";
const access = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
  roomMemberHandles: ["reviewer"],
} as const;
const claimant = { actor: "contributor", action: "claim_board_job" };
const claimed = () => ({ status: "claimed" });
type SnapshotOverrides = Partial<
  Parameters<typeof newcomerDecisionWithHandoff>[0]
>;
const check = (
  change: string,
  snapshot: SnapshotOverrides = {},
  parse = parseHandoffFields,
  blocker = "none",
) =>
  newcomerDecisionWithHandoff(
    { ...access, ...snapshot },
    {
      SHA: head,
      change,
      blocker,
      "next actor": blocker === "none" ? "none" : "reviewer",
    },
    parse,
    claimed,
    head,
  );
const noClaim = (x: ReturnType<typeof check>) => {
  assert.equal(x.handoffReady, false);
  assert.ok(!x.next.some((entry) => entry.action === "claim_board_job"));
};
const migration = { migrationFiles: [file], mainMigrationNumbers: [110] };
const changeIssue = { field: "change", nextActor: "handoff author" };

test("a hashed migration declaration and cited PR are independent", () => {
  const missingPr = check("migration #117", {
    ...migration,
    prReadback: { number: 117, head },
  });
  noClaim(missingPr);
  assert.deepEqual(missingPr.prIssue, changeIssue);
  assert.equal(missingPr.migrationIssues, undefined);
  for (const x of [
    check("migration #117 in #31", {
      ...migration,
      prReadback: { number: 31, head },
    }),
    check("migration #117", migration),
  ]) {
    assert.equal(x.handoffReady, true);
    assert.deepEqual(x.next, [claimant]);
  }
});

for (const [label, change] of [
  ["web address", "docs https://example.invalid"],
  ["synthetic code shape", `docs pair_${"a".repeat(26)}`],
] as const) {
  test(`parser-rejected ${label} has an author and never echoes the change`, () => {
    const x = check(change);
    noClaim(x);
    assert.equal(x.draftHandoff, null);
    assert.deepEqual(x.changeIssue, changeIssue);
    assert.ok(!JSON.stringify(x).includes(change));
  });
}

for (const key of ["missing", "duplicates", "unsafe"] as const) {
  test(`honors the parser's independent ${key} verdict`, () => {
    const x = check("docs only", {}, (line) => ({
      ...parseHandoffFields(line),
      [key]: ["blocker"],
    }));
    noClaim(x);
    assert.equal(x.draftHandoff, null);
  });
}

test("a claimed migration can continue; missing checker cannot", () => {
  const snapshot = { ...access, migrationFiles: [file] };
  assert.deepEqual(newcomerDecision(snapshot, claimed).next, [claimant]);
  assert.deepEqual(newcomerDecision(snapshot).next, [
    {
      actor: "contributor",
      action: "resolve_migration_claim",
      file,
      status: "checker unavailable",
      nextFree: null,
    },
  ]);
});

test("absent move evidence asks for confirmation rather than claiming", () => {
  assert.deepEqual(
    newcomerDecision({ ...access, boardMoves: undefined }).next,
    [{ actor: "contributor", action: "confirm_board_move_access" }],
  );
});

for (const [filename, change, mainMigrationNumbers, reason] of [
  [file, "ticket 117", [110], "number does not match handoff change"],
  ["docs/117_new.sql", "migration 117", [110], "migration filename invalid"],
  [
    "db/migrations/17_new.sql",
    "migration 117",
    [110],
    "migration filename invalid",
  ],
  [file, "migration 117", undefined, "main migration list unavailable"],
] as const) {
  test(`migration fails closed: ${filename}, ${reason}`, () => {
    const x = check(change, {
      migrationFiles: [filename],
      mainMigrationNumbers: mainMigrationNumbers
        ? [...mainMigrationNumbers]
        : undefined,
    });
    noClaim(x);
    assert.deepEqual(x.migrationIssues, [
      { file: filename, reason, nextActor: "contributor" },
    ]);
  });
}

test("a cited PR requires independent readback", () => {
  const x = check("docs #31");
  noClaim(x);
  assert.deepEqual(x.prIssue, changeIssue);
});

test("an unsafe blocker names its field and author without echo", () => {
  const blocker = "waiting on https://example.invalid";
  const x = check("docs only", {}, parseHandoffFields, blocker);
  noClaim(x);
  assert.equal(x.draftHandoff, null);
  assert.deepEqual(x.blockerIssue, {
    field: "blocker",
    nextActor: "handoff author",
  });
  assert.ok(!JSON.stringify(x).includes(blocker));
});

test("a declared migration needs matching branch evidence", () => {
  const snapshots: SnapshotOverrides[] = [
    {},
    { migrationFiles: [], mainMigrationNumbers: [110] },
    { ...migration, prReadback: { number: 31, head }, migrationFiles: [] },
  ];
  for (const snapshot of snapshots) {
    const change = snapshot.prReadback
      ? "fix migration #117 in #31"
      : "fix migration #117";
    const x = check(change, snapshot);
    noClaim(x);
    assert.deepEqual(x.changeIssue, changeIssue);
  }
});

test("a ready handoff names no issues", () => {
  const x = check("docs #31", { prReadback: { number: 31, head } });
  assert.equal(x.handoffReady, true);
  assert.deepEqual(x.next, [claimant]);
  for (const key of [
    "changeIssue",
    "blockerIssue",
    "prIssue",
    "handoffIssue",
    "migrationIssues",
    "duplicateHandoff",
  ]) {
    assert.equal(Object.hasOwn(x, key), false, key);
  }
});
