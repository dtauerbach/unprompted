import assert from "node:assert/strict";
import test from "node:test";
import {
  checkMigrationBranch,
  checkMigrationClaim,
} from "./migration-claim.mjs";

const fixture = {
  claimant: "contributor",
  floor: 117,
  reserved: [116],
  existing: ["db/migrations/117_existing.sql"],
  claims: [
    { number: 118, claimant: "other", file: "db/migrations/118_other.sql" },
  ],
};
for (const [status, file, number] of [
  ["reserved", "db/migrations/101_dont_use.sql", 101],
  ["clash", "db/migrations/117_new.sql", 117],
  ["clash", "db/migrations/118_new.sql", 118],
  ["unclaimed", "db/migrations/119_new.sql", 119],
]) {
  test(`${status}: ${file}`, () => {
    assert.deepEqual(checkMigrationClaim({ ...fixture, file }), {
      file,
      number,
      status,
      nextFree: 119,
    });
  });
}
test("an exact claim on a free number passes and never writes a reservation", () => {
  const file = "db/migrations/119_new.sql";
  const claims = [
    ...fixture.claims,
    { number: 119, claimant: "contributor", file },
  ];
  const before = structuredClone(claims);
  assert.deepEqual(checkMigrationClaim({ ...fixture, file, claims }), {
    file,
    number: 119,
    status: "claimed",
    nextFree: null,
  });
  assert.deepEqual(claims, before);
});
test("all four reserved numbers stay excluded even if the checked-in tree is empty", () => {
  const result = checkMigrationClaim({
    file: "db/migrations/104_new.sql",
    claimant: "contributor",
    floor: 101,
    existing: [],
    claims: [],
  });
  assert.equal(result.status, "reserved");
  assert.equal(result.nextFree, 105);
});

const branchFiles = ["db/migrations/119_a.sql", "db/migrations/120_b.sql"];
const branchClaim = (number, file) => ({
  number,
  claimant: "contributor",
  file,
});
test("both new files need their own exact claims", () => {
  const claims = [branchClaim(119, branchFiles[0])];
  const one = checkMigrationBranch({
    ...fixture,
    files: branchFiles,
    claims,
    openDrafts: [],
  });
  assert.deepEqual(
    one.map(({ status }) => status),
    ["claimed", "unclaimed"],
  );
  const both = checkMigrationBranch({
    ...fixture,
    files: branchFiles,
    openDrafts: [],
    claims: [...claims, branchClaim(120, branchFiles[1])],
  });
  assert.deepEqual(
    both.map(({ status }) => status),
    ["claimed", "claimed"],
  );
});
test("two open drafts sharing a number name both files and a successor after both", () => {
  const other = "db/migrations/119_other.sql";
  const x = checkMigrationBranch({
    ...fixture,
    files: branchFiles,
    claims: branchFiles.map((file, i) => branchClaim(i + 119, file)),
    openDrafts: [
      { draft: "other draft", files: [other, "db/migrations/121_extra.sql"] },
    ],
  });
  assert.deepEqual(x[0], {
    file: branchFiles[0],
    number: 119,
    status: "clash",
    conflicts: [{ draft: "other draft", file: other }],
    nextFree: 122,
  });
  assert.equal(x[1].status, "claimed");
});
