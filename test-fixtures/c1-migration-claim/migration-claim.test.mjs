import assert from "node:assert/strict";
import test from "node:test";
import { checkMigrationClaim } from "./migration-claim.mjs";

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
