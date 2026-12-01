import assert from "node:assert/strict";
import { test } from "vitest";
import {
  checkMigrationBranch,
  checkMigrationClaim,
  checkMigrationPlanClaim,
  parseMigrationPlan,
} from "./fixtures/migration-claim";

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
] as const) {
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

const branchFiles = [
  "db/migrations/119_a.sql",
  "db/migrations/120_b.sql",
] as const;
const branchClaim = (number: number, file: string) => ({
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
test("two open drafts sharing a number name both files and the first available slot", () => {
  const other = "db/migrations/119_other.sql";
  const x = checkMigrationBranch({
    ...fixture,
    files: branchFiles,
    claims: [
      ...fixture.claims,
      ...branchFiles.map((file, i) => branchClaim(i + 119, file)),
    ],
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
  assert.equal(x[1]?.status, "claimed");
});

const migrationLine =
  "- Migrations: claim the number first (next free 117; 101-104 reserved; 107 #14, 108 #16, 116 later fixture).";
test("reads the pasted plan and requires the exact claim label", () => {
  const parsed = parseMigrationPlan(migrationLine);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.nextFree, 117);
  const file = "db/migrations/107_example.sql";
  assert.equal(
    checkMigrationPlanClaim({ file, line: migrationLine, claimLabel: "#14" })
      .status,
    "claimed",
  );
  assert.equal(
    checkMigrationPlanClaim({ file, line: migrationLine, claimLabel: "#999" })
      .status,
    "clash",
  );
});

for (const [bad, named] of [
  [migrationLine.replace("108 #16", "garbled"), "garbled"],
  [migrationLine.replace("108 #16", "107 #16"), "107 #16"],
  [migrationLine.replace("next free 117", "next free 107"), "next free 107"],
] as const) {
  test(`invalid pasted line names ${named}`, () => {
    const x = checkMigrationPlanClaim({
      file: "db/migrations/117_new.sql",
      line: bad,
      claimLabel: "#999",
    });
    assert.equal(x.status, "invalid plan");
    assert.ok("entries" in x && x.entries?.includes(named));
  });
}

test("nonconflicting unclaimed input cannot recommend any number in this or another open draft", () => {
  const file = "db/migrations/130_local.sql";
  assert.deepEqual(
    checkMigrationBranch({
      ...fixture,
      files: [file, "db/migrations/119_companion.sql"],
      openDrafts: [{ draft: "other", files: ["db/migrations/120_other.sql"] }],
    })[0],
    { file, number: 130, status: "unclaimed", nextFree: 121 },
  );
});
test("same-number sibling conflicts name the other file and respect the configured floor", () => {
  const files = [
    "db/migrations/120_one.sql",
    "db/migrations/120_two.sql",
  ] as const;
  const out = checkMigrationBranch({
    ...fixture,
    floor: 130,
    files,
    openDrafts: [],
  });
  assert.deepEqual(out[0], {
    file: files[0],
    number: 120,
    status: "clash",
    conflicts: [{ draft: "this draft", file: files[1] }],
    nextFree: 130,
  });
  assert.deepEqual(out[1], {
    file: files[1],
    number: 120,
    status: "clash",
    conflicts: [{ draft: "this draft", file: files[0] }],
    nextFree: 130,
  });
});
test("exact person and file both matter, and duplicated identical claims still clash", () => {
  const file = "db/migrations/125_exact.sql";
  const claim = branchClaim(125, file);
  for (const claims of [
    [{ ...claim, file: "db/migrations/125_other.sql" }],
    [{ ...claim, claimant: "other" }],
    [claim, claim],
  ]) {
    assert.equal(
      checkMigrationClaim({ ...fixture, file, claims }).status,
      "clash",
    );
  }
});
test("rejects invalid filename and never wraps exhausted three-digit candidates", () => {
  const file = "db/migrations/1000_bad.sql";
  assert.deepEqual(checkMigrationClaim({ ...fixture, file }), {
    file,
    number: null,
    status: "invalid filename",
    nextFree: null,
  });
  assert.equal(
    checkMigrationClaim({
      ...fixture,
      file: "999_last.sql",
      floor: 999,
      reserved: [999],
    }).nextFree,
    null,
  );
  assert.equal(
    checkMigrationBranch({
      ...fixture,
      floor: 999,
      files: ["999_one.sql"],
      openDrafts: [{ draft: "other", files: ["999_two.sql"] }],
    })[0]?.nextFree,
    null,
  );
});
test("plan rejects missing syntax, out-of-order ranges, duplicate options and reserved next slots", () => {
  for (const line of [
    "",
    "noise",
    migrationLine.replace("101-104", "104-101"),
    migrationLine.replace("next free 117", "next free 104"),
    migrationLine.replace(
      "116 later fixture)",
      "116 later fixture; unexpected)",
    ),
  ]) {
    assert.ok(parseMigrationPlan(line).errors.length > 0);
  }
  assert.deepEqual(
    checkMigrationPlanClaim({
      file: "107_example.sql",
      claimLabel: "#14",
      line: migrationLine,
      existing: ["db/migrations/117_exists.sql"],
    }),
    {
      file: "107_example.sql",
      status: "invalid plan",
      entries: ["next free 117"],
    },
  );
});

test("a branch's only unclaimed file can claim its own available number", () => {
  assert.equal(
    checkMigrationBranch({
      ...fixture,
      floor: 111,
      existing: ["db/migrations/110_last.sql"],
      claims: [],
      files: ["db/migrations/111_x.sql"],
      openDrafts: [],
    })[0]?.nextFree,
    111,
  );
});

test("a clash suggests the lowest free number even if the conflicting one is higher", () => {
  assert.equal(
    checkMigrationBranch({
      ...fixture,
      floor: 111,
      existing: [],
      claims: [],
      files: ["130_a.sql", "125_companion.sql"],
      openDrafts: [{ draft: "other", files: ["130_b.sql"] }],
    })[0]?.nextFree,
    111,
  );
});

test("branch suggestions exclude checked-in, reserved, claimed and sibling numbers", () => {
  assert.equal(
    checkMigrationBranch({
      ...fixture,
      floor: 100,
      existing: ["100_existing.sql"],
      reserved: [105],
      claims: [{ number: 106, claimant: "other", file: "106_claimed.sql" }],
      files: ["130_candidate.sql", "107_sibling.sql"],
      openDrafts: [{ draft: "other", files: ["108_other.sql"] }],
    })[0]?.nextFree,
    109,
  );
});

test("a one-number reserved range parses and a claim-label prefix is not an exact match", () => {
  const line = migrationLine.replace("101-104", "101-101");
  assert.deepEqual(parseMigrationPlan(line).errors, []);
  assert.equal(
    checkMigrationPlanClaim({ file: "107_x.sql", line, claimLabel: "#1" })
      .status,
    "clash",
  );
});

test("an exact claim in a draft has no replacement suggestion", () => {
  const file = "db/migrations/119_a.sql";
  assert.deepEqual(
    checkMigrationBranch({
      ...fixture,
      files: [file],
      claims: [branchClaim(119, file)],
      openDrafts: [],
    }),
    [{ file, number: 119, status: "claimed", nextFree: null }],
  );
});

test("a pasted plan reserves both endpoints beyond the built-in range", () => {
  const plan =
    "Migrations: claim the number first (next free 117; 105-106 reserved; 107 #14)";
  for (const number of [105, 106]) {
    const file = `db/migrations/${number}_x.sql`;
    assert.ok(parseMigrationPlan(plan).reserved?.includes(number));
    assert.deepEqual(
      checkMigrationPlanClaim({ file, line: plan, claimLabel: "#14" }),
      {
        file,
        number,
        status: "reserved",
        nextFree: 117,
      },
    );
  }
});

test("a malformed next-free token is preserved in invalid-plan evidence", () => {
  const line = migrationLine.replace("next free 117", "next free 1x");
  const file = "db/migrations/107_x.sql";
  assert.deepEqual(parseMigrationPlan(line).errors, ["next free 1x"]);
  assert.deepEqual(checkMigrationPlanClaim({ file, line, claimLabel: "#14" }), {
    file,
    status: "invalid plan",
    entries: ["next free 1x"],
  });
});

test("suggests 999 when it is the final available three-digit number", () => {
  const file = "db/migrations/120_x.sql";
  assert.deepEqual(
    checkMigrationClaim({
      file,
      claimant: "contributor",
      floor: 999,
      existing: [],
      claims: [],
    }),
    {
      file,
      number: 120,
      status: "unclaimed",
      nextFree: 999,
    },
  );
});

test("an exact plan claim cannot reuse a checked-in migration number or match a label suffix", () => {
  const file = "107_example.sql";
  const existing = ["db/migrations/107_old.sql"];
  for (const [claimLabel, paths] of [
    ["#14", existing],
    ["14", []],
  ] as const) {
    assert.deepEqual(
      checkMigrationPlanClaim({
        file,
        line: migrationLine,
        claimLabel,
        existing: paths,
      }),
      { file, number: 107, status: "clash", nextFree: 117 },
    );
  }
});

test("the branch checker includes slot 999 when it is the last free number", () => {
  const file = "120_x.sql";
  assert.deepEqual(
    checkMigrationBranch({
      claimant: "contributor",
      existing: [],
      claims: [],
      floor: 999,
      files: [file],
      openDrafts: [],
    }),
    [{ file, number: 120, status: "unclaimed", nextFree: 999 }],
  );
});

test("malformed files never collide with each other or with another draft", () => {
  const files = [
    "bad.sql",
    "worse.sql",
    "19_x.sql",
    "119_x.sql.bak",
    "119_x.sql\n",
  ];
  assert.deepEqual(
    checkMigrationBranch({
      ...fixture,
      files,
      openDrafts: [{ draft: "other", files: ["garbled.sql"] }],
    }),
    files.map((file) => ({
      file,
      number: null,
      status: "invalid filename",
      nextFree: null,
    })),
  );
});

test("a pasted plan rejects short numbers, run-on claims, and a built-in reserved floor", () => {
  const file = "107_example.sql";
  for (const [line, entry] of [
    [migrationLine.replace("next free 117", "next free 17"), "next free 17"],
    [migrationLine.replace("108 #16", "17 #16"), "17 #16"],
    [migrationLine.replace("108 #16", "1085 #16"), "1085 #16"],
    [migrationLine.replace("108 #16", "108#16"), "108#16"],
    ["(next free 104; 105-106 reserved; 107 #14)", "next free 104"],
  ] as const) {
    const wrapped = line.startsWith("(")
      ? `Migrations: claim the number first ${line}`
      : line;
    assert.deepEqual(
      checkMigrationPlanClaim({ file, line: wrapped, claimLabel: "#14" }),
      { file, status: "invalid plan", entries: [entry] },
    );
  }
});

test("only the complete, single Migrations line can supply claims", () => {
  const file = "107_example.sql";
  for (const line of [
    `junk ${migrationLine}`,
    `${migrationLine} junk`,
    migrationLine.replace("116 later fixture", "116 later\nfixture"),
    migrationLine.replace("Migrations:", "Migrations:\n"),
    migrationLine.replace("108 #16", "108\u2028#16"),
  ]) {
    assert.deepEqual(
      checkMigrationPlanClaim({ file, line, claimLabel: "#14" }),
      { file, status: "invalid plan", entries: [line] },
    );
  }
});

test("invalid plan evidence preserves malformed text and each duplicate once", () => {
  assert.deepEqual(parseMigrationPlan("noise").errors, ["noise"]);
  assert.deepEqual(
    parseMigrationPlan(migrationLine.replace("101-104", "104-101")).errors,
    ["104-101 reserved"],
  );
  assert.deepEqual(
    parseMigrationPlan(
      migrationLine.replace("108 #16, 116 later fixture", "107 #16, 107 #17"),
    ).errors,
    ["107 #14", "107 #16", "107 #17"],
  );
});
