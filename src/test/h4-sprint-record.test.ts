import assert from "node:assert/strict";
import { test } from "vitest";
import {
  sprintDayRecord,
  validateDaySummary,
} from "../../test-fixtures/h4-sprint-record/day-record.mjs";
import { parseHandoffFields } from "../../test-fixtures/h4-sprint-record/handoff-line.mjs";

const sha = "a".repeat(40);
const newer = "b".repeat(40);
const line = (scope: string, n = 7, head = sha) =>
  `Handoff: | upstream/project | ${n} | ${head} | ${scope} | docs | none | review lead`;
const merge = (
  overrides: Partial<Parameters<typeof sprintDayRecord>[1][number]> = {},
) => ({
  repo: "upstream/project",
  number: 7,
  head: sha,
  merged: true,
  scope: "contribution",
  mergeSha: "d".repeat(40),
  ...overrides,
});

test("counts only a verified, exact-head contribution merge", () => {
  const x = sprintDayRecord([line("contribution")], [merge()]);
  assert.deepEqual(
    x.landed.map(({ id, status }) => [id, status]),
    [["upstream/project#7", "landed"]],
  );
  assert.equal(x.handoffs.length, 0);
});
test("fixture PR never lands, even if a merge receipt says merged", () => {
  const x = sprintDayRecord(
    [line("fixture")],
    [merge(), merge({ scope: "fixture" })],
  );
  assert.equal(x.landed.length, 0);
  assert.equal(x.handoffs[0]?.status, "fixture only");
});
test("stale or missing merge evidence leaves the newest handoff in review", () => {
  const x = sprintDayRecord(
    [line("contribution"), line("contribution", 7, newer)],
    [
      merge(),
      merge({ head: newer, mergeSha: undefined }),
      merge({ head: newer, merged: false }),
    ],
  );
  assert.equal(x.landed.length, 0);
  assert.deepEqual(
    x.handoffs.map(({ sha: head, status }) => [head, status]),
    [[newer, "awaiting verified merge"]],
  );
});
test("conflicting scope stays out of landed, even with an exact merge", () => {
  const x = sprintDayRecord([line("fixture"), line("contribution")], [merge()]);
  assert.equal(x.landed.length, 0);
  assert.equal(x.handoffs[0]?.status, "scope conflict");
});
test("deduplicates friction and records a concrete next actor", () => {
  const f = "Friction: Board action missing | Next: connector owner";
  const x = sprintDayRecord(
    [f, f, "Friction: Missing actor", "Draft is green and supposedly merged"],
    [],
  );
  assert.deepEqual(x.friction, [
    { issue: "Board action missing", next: "connector owner" },
  ]);
  assert.equal(x.ignoredLines, 2);
  assert.equal(x.landed.length, 0);
});
test("a receipt for a different repository or PR number doesn't count", () => {
  const x = sprintDayRecord(
    [line("contribution")],
    [merge({ repo: "elsewhere/project" }), merge({ number: 8 })],
  );
  assert.equal(x.landed.length, 0);
});

test("a handoff missing any required field becomes named friction, never a handoff", () => {
  const required = [
    [3, "SHA"],
    [5, "change"],
    [6, "blocker"],
    [7, "next actor"],
  ] as const;
  for (const [index, field] of required) {
    const parts = line("contribution").split("|");
    parts[index] = "";
    const x = sprintDayRecord([parts.join("|")], [merge()]);
    assert.deepEqual(x.landed, []);
    assert.deepEqual(x.handoffs, []);
    assert.deepEqual(x.friction, [
      {
        issue: `Incomplete handoff upstream/project#7: missing ${field}`,
        next: index === 7 ? "handoff author" : "review lead",
      },
    ]);
  }
});

test("multiple missing fields, including a trailing next actor, are named together", () => {
  const x = sprintDayRecord(
    [`Handoff: | upstream/project | 7 | ${sha} | contribution | | none`],
    [],
  );
  assert.deepEqual(x.friction, [
    {
      issue:
        "Incomplete handoff upstream/project#7: missing change, next actor",
      next: "handoff author",
    },
  ]);
  assert.deepEqual(x.handoffs, []);
});

test("groups distinct friction by explicit kind and lists all responsible next actors", () => {
  const a =
    "Friction: [board-access] claim unavailable | Next: connector owner";
  const b = "Friction: [board-access] readback denied | Next: room lead";
  const c = "Friction: [review] waiting for a reviewer | Next: room lead";
  const legacy = "Friction: other issue | Next: contributor";
  const incomplete = line("contribution").replace(sha, " ");
  const x = sprintDayRecord([a, b, a, c, legacy, incomplete], []);
  assert.deepEqual(x.frictionByKind, [
    {
      track: "unclassified",
      kind: "board-access",
      count: 2,
      nextActors: ["connector owner", "room lead"],
    },
    {
      track: "unclassified",
      kind: "incomplete-handoff",
      count: 1,
      nextActors: ["review lead"],
    },
    {
      track: "unclassified",
      kind: "review",
      count: 1,
      nextActors: ["room lead"],
    },
    {
      track: "unclassified",
      kind: "unclassified",
      count: 1,
      nextActors: ["contributor"],
    },
  ]);
  assert.equal(x.friction.length, 5);
});

test("shared handoff parser names missing canonical fields in named input", () => {
  const x = parseHandoffFields(
    "Handoff: SHA: abc | change: docs | next actor: lead",
  );
  assert.deepEqual(x.missing, ["blocker"]);
  assert.deepEqual(x.duplicates, []);
  assert.equal(x.fields["next actor"], "lead");
});
test("legacy blocked and next labels normalize, without hiding duplicates", () => {
  const x = parseHandoffFields(
    "SHA: abc | change: docs | Blocked: none | Next: lead | next actor: helper",
  );
  assert.deepEqual(x.missing, []);
  assert.deepEqual(x.duplicates, ["next actor"]);
  assert.equal(x.fields.blocker, "none");
});

for (const [reason, receipt] of [
  ["merge receipt names a different head SHA", merge({ head: newer })],
  [
    "PR closed without merging",
    merge({ merged: false, state: "closed", mergeSha: undefined }),
  ],
  [
    "green CI is not a merge receipt",
    merge({ merged: false, ci: "success", mergeSha: undefined }),
  ],
] as const) {
  test(`non-landing becomes friction: ${reason}`, () => {
    const x = sprintDayRecord([line("contribution")], [receipt]);
    assert.equal(x.landed.length, 0);
    assert.equal(x.handoffs.length, 1);
    assert.deepEqual(x.friction, [
      { issue: `upstream/project#7: ${reason}`, next: "review lead" },
    ]);
  });
}

const claimLine = (source: string, job: number, actor = "contributor") =>
  `Claim: | ${source} | ${job} | ${actor}`;
const tagged = (source: string, job: number, actor = "contributor") =>
  `${line("contribution")} | job:${job} | by:${actor} | via:${source}`;
test("a room claim and handoff qualify exactly as their board equivalents", () => {
  const room = sprintDayRecord(
    [claimLine("room", 42), tagged("room", 42)],
    [merge()],
  );
  const board = sprintDayRecord(
    [claimLine("board", 42), tagged("board", 42)],
    [merge()],
  );
  assert.deepEqual(room, board);
  assert.equal(room.landed.length, 1);
  assert.deepEqual(room.friction, []);
});
test("room claim without a matching handoff becomes friction only at day close", () => {
  const claim = claimLine("room", 42);
  const lines = [claim, claim, tagged("board", 42, "another")];
  assert.deepEqual(
    sprintDayRecord(lines, [], { dayClosed: false }).friction,
    [],
  );
  assert.deepEqual(sprintDayRecord(lines, []).friction, [
    { issue: "Job 42: claim has no handoff by day close", next: "contributor" },
  ]);
});
test("partial room handoff does not clear a room claim", () => {
  const x = sprintDayRecord(
    [claimLine("room", 42), tagged("room", 42).replace(sha, " ")],
    [],
  );
  assert.equal(x.handoffs.length, 0);
  assert.deepEqual(
    x.frictionByKind.map(({ kind }) => kind),
    ["incomplete-handoff", "missing-handoff"],
  );
});

test("duplicate PR heads count once and old replays don't replace the newest head", () => {
  const older = line("contribution", 7, sha);
  const latest = line("contribution", 7, newer);
  const x = sprintDayRecord([older, older, latest, latest, older], []);
  assert.equal(x.handoffs.length, 1);
  assert.equal(x.handoffs[0]?.sha, newer);
  assert.deepEqual(x.handoffs[0]?.supersededHeads, [sha]);
});

test("same sprint job handed off on two PRs becomes friction naming both", () => {
  const suffix = " | job:42 | by:contributor | via:room";
  const x = sprintDayRecord(
    [line("contribution", 7) + suffix, line("contribution", 8) + suffix],
    [merge(), merge({ number: 8 })],
  );
  assert.deepEqual(x.landed, []);
  assert.deepEqual(
    x.handoffs.map(({ status }) => status),
    ["competing handoffs", "competing handoffs"],
  );
  assert.deepEqual(x.friction, [
    {
      issue: "Job 42: handoffs on upstream/project#7, upstream/project#8",
      next: "room lead",
    },
  ]);
});

test("Review queue lists only the newest handoff and treats green CI without review as waiting", () => {
  const x = sprintDayRecord(
    [
      line("contribution", 7, sha),
      line("contribution", 7, newer),
      line("contribution", 7, sha),
    ],
    [
      merge({ head: sha, merged: false, review: "approved" }),
      merge({ head: newer, merged: false, ci: "success" }),
    ],
  );
  assert.deepEqual(x.reviewQueue, [
    {
      id: "upstream/project#7",
      sha: newer,
      track: "unclassified",
      supersededHeads: [sha],
      ci: "waiting",
      ciRunId: "none",
      status: "waiting",
      next: "review lead",
    },
  ]);
});

test("only an exact-head approval marks the review done; a verified merge leaves the queue", () => {
  const handoff = [line("contribution")];
  assert.equal(
    sprintDayRecord(handoff, [merge({ merged: false, review: "approved" })])
      .reviewQueue[0]?.status,
    "reviewed",
  );
  assert.deepEqual(sprintDayRecord(handoff, [merge()]).reviewQueue, []);
});

const ciLine = (head: string, state: string) =>
  `CI: | upstream/project | 7 | ${head} | ${state}`;
test("pasted CI is green only for the newest handed-off head", () => {
  const handoffs = [
    line("contribution", 7, sha),
    line("contribution", 7, newer),
  ];
  const rec = (ciLines: string) =>
    sprintDayRecord(handoffs, [], { ciLines }).reviewQueue[0];
  assert.equal(rec(ciLine(sha, "success"))?.ci, "stale");
  assert.equal(rec("")?.ci, "waiting");
  assert.equal(rec(ciLine(newer, "failure"))?.ci, "failed");
  const current = rec(
    [ciLine(newer, "success"), ciLine(sha, "failure")].join("\n"),
  );
  assert.equal(current?.ci, "green");
  assert.equal(current?.status, "waiting");
});

test("Friction groups use explicit job tags and never guess track from text", () => {
  const x = sprintDayRecord(
    [
      "Friction: [job:42] [board-access] claim unavailable | Next: connector owner",
      "Friction: [job:43] [board-access] submit unavailable | Next: room lead",
      "Friction: [board-access] C1 seems likely | Next: contributor",
    ],
    [],
    {
      jobTags: new Map([
        ["42", "C1"],
        ["43", "H2"],
      ]),
    },
  );
  assert.deepEqual(x.frictionByKind, [
    {
      track: "C1",
      kind: "board-access",
      count: 1,
      nextActors: ["connector owner"],
    },
    { track: "H2", kind: "board-access", count: 1, nextActors: ["room lead"] },
    {
      track: "unclassified",
      kind: "board-access",
      count: 1,
      nextActors: ["contributor"],
    },
  ]);
});

test("URL and code-shaped values mark only their fields and are not echoed", () => {
  const secret = ["pair", "a".repeat(26)].join("_");
  const url = "https:" + "//example.invalid/private";
  const x = parseHandoffFields(
    `SHA: ${sha} | change: PR #42 | blocker: ${secret} | next actor: ${url}`,
  );
  assert.deepEqual(x.unsafe, ["blocker", "next actor"]);
  assert.equal(x.fields.SHA, sha);
  assert.equal(x.fields.change, "PR #42");
  assert.ok(!JSON.stringify(x).includes(secret));
  assert.ok(!JSON.stringify(x).includes(url));
  for (const name of ["link", "conn", "own"]) {
    assert.deepEqual(
      parseHandoffFields(
        `blocker: ${name}_${"a".repeat(name === "own" ? 22 : 26)}`,
      ).unsafe,
      ["blocker"],
    );
  }
  const y = sprintDayRecord(
    [line("contribution").replace("docs", url)],
    [merge()],
  );
  assert.equal(y.landed.length, 0);
  assert.deepEqual(y.friction, [
    { issue: "Handoff not ready: unsafe change", next: "handoff author" },
  ]);
  assert.ok(!JSON.stringify(y).includes(url));
});

test("summary reconciles landed, awaiting review and friction per explicit track", () => {
  const claims = [claimLine("board", 42), claimLine("room", 43)];
  const lines = [
    ...claims,
    tagged("board", 42),
    `${line("contribution", 8)} | job:43 | by:contributor | via:room`,
    "Friction: [job:43] [board-access] blocked | Next: connector owner",
    "Friction: [review] H4 not tagged | Next: room lead",
  ];
  const x = sprintDayRecord(lines, [merge()], {
    jobTags: new Map([
      ["42", "C1"],
      ["43", "S1"],
    ]),
  });
  assert.deepEqual(x.summaryByTrack, [
    { track: "C1", landed: 1, waiting: 0, friction: 0 },
    { track: "S1", landed: 0, waiting: 1, friction: 1 },
    { track: "unclassified", landed: 0, waiting: 0, friction: 1 },
  ]);
  assert.equal(validateDaySummary(x), true);
  const wrong = x.summaryByTrack.map((row) =>
    row.track === "S1" ? { ...row, waiting: 0 } : row,
  );
  assert.equal(validateDaySummary(x, wrong), false);
  assert.equal(validateDaySummary(x, wrong.slice(1)), false);
});

test("Waits lists only waits over thirty minutes by the intended next actor", () => {
  const waitLines = [
    "Wait handoff: | 41 | reviewer | 2026-01-01T14:00:00Z",
    "Wait reply: | 41 | unrelated | 2026-01-01T14:05:00Z",
    "Wait reply: | 41 | reviewer | 2026-01-01T14:34:00Z",
    "Wait handoff: | 42 | contributor | 2026-01-01T14:01:00Z",
    "Wait reply: | 42 | contributor | 2026-01-01T15:01:00Z",
    "Wait handoff: | 43 | reviewer | 2026-01-01T14:02:00Z",
    "Wait reply: | 43 | reviewer | 2026-01-01T14:32:00Z",
    "Wait handoff: | 44 | other | 2026-01-01T14:31:00Z",
  ].join("\n");
  const x = sprintDayRecord([], [], {
    waitLines,
    recordEnd: "2026-01-01T15:00:00Z",
  });
  assert.deepEqual(x.waits, [
    { member: "reviewer", handoffId: "41", minutes: 34, status: "answered" },
    { member: "contributor", handoffId: "42", minutes: 59, status: "open" },
  ]);
  assert.deepEqual(sprintDayRecord([], [], { waitLines }).waits, []);
});

test("each review PR names only the CI run ID for its newest handed-off SHA", () => {
  const handoffs = [
    line("contribution", 7, sha),
    line("contribution", 7, newer),
  ];
  const read = (ciLines: string) =>
    sprintDayRecord(handoffs, [], { ciLines }).reviewQueue[0];
  const exact = `${ciLine(newer, "success")} | 701`;
  const older = `${ciLine(sha, "success")} | 799`;
  assert.equal(read([exact, older].join("\n"))?.ciRunId, "701");
  assert.equal(read(older)?.ciRunId, "stale");
  assert.equal(read("")?.ciRunId, "none");
  assert.equal(read(`${ciLine(newer, "failure")} | 802`)?.ciRunId, "802");
});

test("same PR and SHA with conflicting change text is one entry and time-only friction", () => {
  const first = line("contribution").replace("docs", "first synthetic change");
  const second = line("contribution").replace(
    "docs",
    "second synthetic change",
  );
  const at = " | at:2026-01-01T14:12:00Z";
  const later = " | at:2026-01-01T14:20:00Z";
  const x = sprintDayRecord([first + at, second + later], []);
  assert.equal(x.handoffs.length, 1);
  assert.deepEqual(x.friction, [
    {
      issue:
        "upstream/project#7: conflicting change fields at 2026-01-01T14:12:00Z and 2026-01-01T14:20:00Z",
      next: "handoff author",
    },
  ]);
  assert.doesNotMatch(JSON.stringify(x.friction), /synthetic change/);
  assert.deepEqual(
    sprintDayRecord([first + at, first + later], []).friction,
    [],
  );
});

test("No green run requires a run id and successful result on the newest head", () => {
  const handoffs = [
    line("contribution", 7, sha),
    line("contribution", 7, newer),
    line("contribution", 8, sha),
  ];
  const old = `${ciLine(sha, "success")} | 701`;
  const current = `${ciLine(newer, "success")} | 702`;
  const read = (ciLines: string) =>
    sprintDayRecord(handoffs, [merge({ number: 8 })], { ciLines }).noGreenRun;
  assert.deepEqual(read(old), [
    {
      id: "upstream/project#7",
      sha: newer,
      ciRunId: "stale",
      ciStatus: "stale",
    },
    { id: "upstream/project#8", sha, ciRunId: "none", ciStatus: "waiting" },
  ]);
  assert.deepEqual(
    read([current, old].join("\n")).map(({ id }) => id),
    ["upstream/project#8"],
  );
  assert.equal(read(ciLine(newer, "success"))[0]?.ciRunId, "none");
});

test("Still blocked uses the newest handoff at record end and clears on a later none", () => {
  const bad = `${line("contribution", 7, sha).replace(
    " | none | ",
    " | awaiting review | ",
  )} | at:2026-01-01T14:00:00Z`;
  const cleared = `${line("contribution", 7, newer)} | at:2026-01-01T14:45:00Z`;
  const notYet = sprintDayRecord([bad, cleared], [], {
    recordEnd: "2026-01-01T14:30:00Z",
  });
  assert.deepEqual(notYet.stillBlocked, [
    {
      id: "upstream/project#7",
      shortSha: sha.slice(0, 7),
      blocker: "awaiting review",
      next: "review lead",
    },
  ]);
  const end = sprintDayRecord([bad, cleared, bad], [], {
    recordEnd: "2026-01-01T15:00:00Z",
  });
  assert.deepEqual(end.stillBlocked, []);
});

test("person waits are separate from member waits and none is never a wait", () => {
  const waitLines = [
    "Wait handoff: | 41 | reviewer | 2026-01-01T14:00:00Z",
    "Wait handoff: | 42 | person | 2026-01-01T14:01:00Z",
    "Wait handoff: | 43 | none | 2026-01-01T14:02:00Z",
  ].join("\n");
  const x = sprintDayRecord([], [], {
    waitLines,
    recordEnd: "2026-01-01T15:00:00Z",
  });
  assert.deepEqual(
    x.waits.map(({ handoffId }) => handoffId),
    ["41"],
  );
  assert.deepEqual(x.waitingOnOurPerson, [
    { member: "person", handoffId: "42", minutes: 59, status: "open" },
  ]);
  assert.deepEqual(x.waitSummary, { members: 1, person: 1 });
});

test("an exact red run outside changed files stays red, not green", () => {
  const handoffs = [
    line("contribution", 7, sha),
    line("contribution", 7, newer),
  ];
  const outside = `${ciLine(newer, "failure")} | 702 | files: src/test/other.test.ts`;
  const older = `${ciLine(sha, "success")} | 701`;
  const changedFilesByHead = new Map([
    [`upstream/project#7@${newer}`, ["src/test/new.test.ts"]],
  ]);
  const read = (ciLines: string, changed = changedFilesByHead) =>
    sprintDayRecord(handoffs, [], { ciLines, changedFilesByHead: changed });
  const x = read([outside, older].join("\n"));
  assert.deepEqual(x.redOutsideChange, [
    {
      id: "upstream/project#7",
      shortSha: newer.slice(0, 7),
      runId: "702",
      failingFiles: ["src/test/other.test.ts"],
    },
  ]);
  assert.equal(x.noGreenRun[0]?.ciRunId, "702");
  assert.equal(x.noGreenRun[0]?.ciStatus, "failure");
  assert.equal(x.reviewQueue[0]?.ci, "failed");
  assert.deepEqual(read(outside, new Map()).redOutsideChange, []);
  assert.deepEqual(
    read(`${outside},src/test/new.test.ts`).redOutsideChange,
    [],
  );
});

test("Awaiting review counts all distinct handoffs and elapsed time since the first", () => {
  const first = `${line("contribution", 7, sha)} | at:2026-01-01T14:00:00Z`;
  const second = `${line("contribution", 7, newer)} | at:2026-01-01T14:40:00Z`;
  const inFlight = line("contribution", 8, sha).replace(
    "review lead",
    "contributor",
  );
  const lines = [first, second, second, inFlight];
  const opts = { recordEnd: "2026-01-01T14:50:00Z" };
  const x = sprintDayRecord(
    lines,
    [merge({ merged: false, review: "approved" })],
    opts,
  );
  assert.deepEqual(x.awaitingReview, [
    {
      id: "upstream/project#7",
      shortSha: newer.slice(0, 7),
      handoffs: 2,
      minutesSinceFirst: 50,
    },
  ]);
  assert.deepEqual(
    sprintDayRecord(
      lines,
      [merge({ head: newer, merged: false, review: "changes_requested" })],
      opts,
    ).awaitingReview,
    [],
  );
  assert.deepEqual(
    sprintDayRecord(lines, [merge({ head: newer })], opts).awaitingReview,
    [],
  );
});

test("By member retains the full roster, deduplicates heads, and uses observed UTC timestamps", () => {
  const tagged = (
    member: string,
    number: number,
    head: string,
    at?: string,
    via = "room",
  ) =>
    line("contribution", number, head) +
    ` | job:42 | by:${member} | via:${via}` +
    (at ? ` | at:${at}` : "");
  const early = tagged("builder", 7, sha, "2026-01-01T14:00:00Z");
  const input = [
    early,
    early.replace("via:room", "via:board"),
    tagged("@builder", 7, newer, "2026-01-01T14:20:00Z"),
    tagged("builder", 8, sha),
    tagged("reviewer", 8, sha),
    tagged("quiet", 9, sha, "2026-01-01T15:01:00Z"),
    tagged("outside", 10, newer, "2026-01-01T14:45:00Z"),
    line("contribution", 11),
  ];
  const opts = {
    roomMemberHandles: ["builder", "quiet", "@reviewer", "builder"],
    recordEnd: "2026-01-01T15:00:00Z",
  };
  assert.deepEqual(sprintDayRecord(input, [], opts).byMember, [
    {
      member: "builder",
      handoffs: 3,
      prsTouched: 2,
      minutesSinceLatest: 40,
      status: "handoff",
    },
    {
      member: "quiet",
      handoffs: 0,
      prsTouched: 0,
      minutesSinceLatest: null,
      status: "no handoff",
    },
    {
      member: "reviewer",
      handoffs: 1,
      prsTouched: 1,
      minutesSinceLatest: null,
      status: "handoff",
    },
  ]);
  assert.equal(
    sprintDayRecord([early], [], { ...opts, recordEnd: undefined }).byMember[0]
      ?.minutesSinceLatest,
    null,
  );
});

test("Merged without gate names missing exact-head review and CI for verified merges", () => {
  const receipts = [
    merge({ number: 7, head: newer }),
    merge({ number: 7, head: sha, merged: false, review: "approved" }),
    merge({ number: 8 }),
    merge({ number: 8, merged: false, review: "approved" }),
    merge({ number: 9 }),
    merge({ number: 9, merged: false, review: "changes_requested" }),
    merge({ number: 10 }),
    merge({ number: 10, merged: false, review: "approved" }),
    merge({ number: 11, scope: "fixture" }),
    merge({ number: 12, mergeSha: undefined }),
  ];
  const ci = (number: number, head: string, run?: number) =>
    `CI: | upstream/project | ${number} | ${head} | success${run ? ` | ${run}` : ""}`;
  const ciLines = [
    ci(7, sha, 701),
    ci(8, sha),
    ci(9, sha, 903),
    ci(10, sha, 1004),
  ].join("\n");
  const x = sprintDayRecord([line("contribution", 7, newer)], receipts, {
    ciLines,
  });
  assert.deepEqual(x.mergedWithoutGate, [
    {
      id: "upstream/project#7",
      shortSha: "bbbbbbb",
      missing: ["clean review", "successful run"],
    },
    {
      id: "upstream/project#8",
      shortSha: "aaaaaaa",
      missing: ["successful run"],
    },
    {
      id: "upstream/project#9",
      shortSha: "aaaaaaa",
      missing: ["clean review"],
    },
    {
      id: "upstream/project#11",
      shortSha: "aaaaaaa",
      missing: ["clean review", "successful run"],
    },
  ]);
  assert.deepEqual(
    x.landed.map(({ id }) => id),
    ["upstream/project#7"],
  );
});

test("Lapsed claims measures observed same-day lease episodes and later claims", () => {
  const at = (time: string) => `2026-01-01T${time}:00Z`;
  const claim = (
    job: number,
    holder: string,
    claimed: string,
    lease: string,
    overrides: object = {},
  ) => ({
    job,
    holder,
    claimedAt: at(claimed),
    leaseUntil: at(lease),
    submittedAt: null,
    releasedAt: null,
    ...overrides,
  });
  const lapsed = claim(42, "@builder", "14:00", "14:30");
  const record = sprintDayRecord([], [], {
    recordStart: at("14:00"),
    recordEnd: at("16:00"),
    claimEpisodes: [
      lapsed,
      { ...lapsed, holder: "builder" },
      claim(42, "reviewer", "14:34", "15:15", { submittedAt: at("14:55") }),
      claim(43, "builder", "14:05", "14:25", { releasedAt: at("14:25") }),
      claim(44, "quiet", "14:10", "14:40"),
      claim(44, "reviewer", "16:01", "16:30"),
      claim(45, "builder", "13:50", "14:20"),
      claim(46, "builder", "15:45", "16:15"),
      claim(47, "builder", "14:20", "14:40", { releasedAt: undefined }),
    ],
  });
  assert.deepEqual(record.lapsedClaims, [
    { job: 42, holder: "builder", minutesHeld: 30, claimedAgain: true },
    { job: 44, holder: "quiet", minutesHeld: 30, claimedAgain: false },
  ]);
});

test("release counts use only known reason codes, once per in-window episode", () => {
  const at = (time: string) => `2026-11-30T${time}:00Z`;
  const release = (job: number, releaseReason: string, time = "14:20") => ({
    job,
    holder: "builder",
    claimedAt: at("13:50"),
    releasedAt: at(time),
    releaseReason,
  });
  const first = release(42, "missing_input");
  const record = sprintDayRecord([], [], {
    recordStart: at("14:00"),
    recordEnd: at("16:00"),
    claimEpisodes: [
      first,
      { ...first, holder: "@builder" },
      release(43, "missing_input"),
      release(44, "cant_do"),
      release(45, "free text"),
      release(46, "unavailable", "16:01"),
      release(47, "unavailable", "13:55"),
      release(48, "cant_do"),
      release(48, "unavailable"),
      { ...release(49, "unavailable"), releasedAt: null },
      release(50, "prefer_not_to_say"),
    ],
  });
  assert.deepEqual(record.releasesByReason, [
    { reason: "cant_do", count: 1 },
    { reason: "missing_input", count: 2 },
    { reason: "prefer_not_to_say", count: 1 },
  ]);
  assert.deepEqual(sprintDayRecord([], []).releasesByReason, []);
});

test("a newer same-head handoff clears the blocker even in shuffled input", () => {
  const first = line("contribution").replace(
    "| none | review lead",
    "| waiting for review | lead",
  );
  const latest = line("contribution").replace("review lead", "builder");
  const x = sprintDayRecord(
    [
      `${latest} | at:2026-11-30T12:30:00Z`,
      `${first} | at:2026-11-30T12:00:00Z`,
    ],
    [],
  );
  assert.deepEqual(x.stillBlocked, []);
  assert.equal(x.reviewQueue[0]?.next, "builder");
});

test("a verified contribution no longer counts as blocked", () => {
  const x = sprintDayRecord(
    [line("contribution").replace("| none |", "| waiting |")],
    [merge()],
  );
  assert.equal(x.landed.length, 1);
  assert.deepEqual(x.stillBlocked, []);
});

test("claim is credited regardless of order or leading @", () => {
  const x = sprintDayRecord(
    [
      `${line("contribution")} | job:7 | by:builder | via:board`,
      "Claim: | board | 7 | @builder",
    ],
    [],
  );
  assert.deepEqual(x.friction, []);
});

test("refuses raw URL/code in friction, claim and wait actors without leaking them", () => {
  const unsafe = "https://example.invalid/private-friction";
  const code = `pair_${"a".repeat(26)}`;
  const x = sprintDayRecord(
    [
      `Friction: ${unsafe} | Next: builder`,
      `Friction: unavailable | Next: ${code}`,
      `Claim: | board | 7 | ${code}`,
      line("contribution").replace("| docs |", "| link_codes docs |"),
    ],
    [null, {}],
    {
      waitLines: `Wait handoff: | 8 | ${unsafe} | 2026-11-30T12:00:00Z`,
      ciLines: "CI: | malformed",
      recordEnd: "2026-11-30T13:00:00Z",
    },
  );
  assert.equal(x.handoffs.length, 1);
  assert.equal(x.ignoredLines, 5);
  assert.doesNotMatch(JSON.stringify(x), /private-friction|pair_/);
});

test("timestamps, not source order, select the latest head and invalid stamps are ignored", () => {
  const x = sprintDayRecord(
    [
      `${line("contribution", 7, newer)} | at:2026-11-30T12:30:00Z`,
      `${line("contribution")} | at:2026-11-30T12:00:00Z`,
      `${line("contribution", 8)} | at:not-a-dateZ`,
    ],
    [merge({ head: newer })],
  );
  assert.equal(x.ignoredLines, 1);
  assert.equal(x.landed[0]?.sha, newer);
});

test("same-head blocker gets replaced in chronological input and wrong-scope receipt never lands", () => {
  const first = line("contribution").replace("| none |", "| waiting |");
  const x = sprintDayRecord(
    [first, line("contribution")],
    [merge({ scope: "fixture" })],
  );
  assert.deepEqual(x.landed, []);
  assert.deepEqual(x.stillBlocked, []);
});

test("invalid changed-file path cannot prove a red test unrelated", () => {
  const x = sprintDayRecord([line("contribution")], [], {
    ciLines: `CI: | upstream/project | 7 | ${sha} | failure | 99 | files:src/test/sample.test.ts`,
    changedFilesByHead: new Map([
      [`upstream/project#7@${sha}`, ["../invalid.ts"]],
    ]),
  });
  assert.deepEqual(x.redOutsideChange, []);
});

test("pre-claim release and zero-length lease are not valid observations", () => {
  const claimedAt = "2026-11-30T12:10:00Z";
  const x = sprintDayRecord([], [], {
    recordStart: "2026-11-30T12:00:00Z",
    recordEnd: "2026-11-30T13:00:00Z",
    claimEpisodes: [
      {
        job: 7,
        holder: "builder",
        claimedAt,
        leaseUntil: claimedAt,
        releasedAt: null,
        submittedAt: null,
      },
      {
        job: 8,
        holder: "builder",
        claimedAt,
        releasedAt: "2026-11-30T12:05:00Z",
        releaseReason: "unavailable",
      },
    ],
    waitLines:
      "Wait reply: | 9 | builder | 2026-11-30T12:00:00Z\nWait handoff: | 9 | builder | 2026-11-30T12:10:00Z",
  });
  assert.deepEqual(x.lapsedClaims, []);
  assert.deepEqual(x.releasesByReason, []);
  assert.deepEqual(x.waits, [
    { member: "builder", handoffId: "9", minutes: 50, status: "open" },
  ]);
});

test("recognizes current code shapes without dropping repository identifiers", () => {
  const change =
    "link_allows_connect conn_pool pair_status own_status link_codes";
  const x = sprintDayRecord(
    [line("contribution").replace("| docs |", `| ${change} |`)],
    [merge()],
  );
  assert.equal(x.landed[0]?.change, change);
  const synthetic = `own_${"A".repeat(21)}-`;
  const rejected = parseHandoffFields(`change: (${synthetic})`);
  assert.deepEqual(rejected.unsafe, ["change"]);
  assert.doesNotMatch(JSON.stringify(rejected), /own_/);
});

test("wait replies normalize a leading @ before matching and reporting the actor", () => {
  const x = sprintDayRecord([], [], {
    waitLines: [
      "Wait handoff: | 41 | @builder | 2026-01-01T14:00:00Z",
      "Wait reply: | 41 | builder | 2026-01-01T14:36:00Z",
      "Wait handoff: | 42 | reviewer | 2026-01-01T14:01:00Z",
      "Wait reply: | 42 | @reviewer | 2026-01-01T14:35:00Z",
    ].join("\n"),
    recordEnd: "2026-01-01T15:00:00Z",
  });
  assert.deepEqual(x.waits, [
    { member: "builder", handoffId: "41", minutes: 36, status: "answered" },
    { member: "reviewer", handoffId: "42", minutes: 34, status: "answered" },
  ]);
});

test("tagged handoffs reject a by field that is not a valid member handle", () => {
  const x = sprintDayRecord([tagged("room", 42, "invalid member")], [merge()]);
  assert.deepEqual(x.landed, []);
  assert.deepEqual(x.handoffs, []);
  assert.equal(x.ignoredLines, 1);
});

test("an exact-head merged receipt with a malformed merge hash is not landed", () => {
  const x = sprintDayRecord(
    [line("contribution")],
    [merge({ mergeSha: "z".repeat(40) })],
  );
  assert.deepEqual(x.landed, []);
  assert.equal(x.handoffs[0]?.status, "awaiting verified merge");
  assert.deepEqual(x.mergedWithoutGate, []);
});

test("rejects credential-shaped substrings touching ordinary text", () => {
  const samples = [
    [`pair_${"a".repeat(26)}`, "pre-", "-ok"],
    [`link_${"a".repeat(26)}`, "_", "_"],
    [`conn_${"a".repeat(26)}`, "text", "b"],
    [`own_${"A".repeat(22)}`, "_", "-old"],
  ] as const;
  for (const [secret, before, after] of samples) {
    const change = `copied ${before}${secret}${after}`;
    const record = sprintDayRecord(
      [line("contribution").replace("| docs |", `| ${change} |`)],
      [merge()],
    );
    assert.deepEqual(record.landed, []);
    assert.deepEqual(record.handoffs, []);
    assert.deepEqual(record.friction, [
      { issue: "Handoff not ready: unsafe change", next: "handoff author" },
    ]);
    assert.ok(!JSON.stringify(record).includes(secret));
  }
});

test("a misspelled scope does not count as landed even with a verified merge", () => {
  const x = sprintDayRecord([line("fixtures")], [merge()]);
  assert.deepEqual(x.landed, []);
  assert.deepEqual(x.handoffs, []);
  assert.equal(x.ignoredLines, 1);
});

test("refuses a www URL without a scheme and never echoes its value", () => {
  const url = "www.example.invalid/x";
  const x = sprintDayRecord(
    [line("contribution").replace("| docs |", `| see ${url} |`)],
    [merge()],
  );
  assert.deepEqual(x.landed, []);
  assert.deepEqual(x.friction, [
    { issue: "Handoff not ready: unsafe change", next: "handoff author" },
  ]);
  assert.ok(!JSON.stringify(x).includes(url));
});

test("drops an unsafe repository from complete or incomplete handoffs", () => {
  const sample = `pair_${"a".repeat(26)}`;
  for (const repo of [`${sample}/project`, `upstream/pre-${sample}.repo`]) {
    const complete = line("contribution").replace("upstream/project", repo);
    const incomplete = complete.replace(sha, "");
    const x = sprintDayRecord([complete, incomplete], []);
    assert.equal(x.ignoredLines, 2);
    assert.deepEqual(x.handoffs, []);
    assert.deepEqual(x.friction, []);
    assert.ok(!JSON.stringify(x).includes(sample));
  }
});

test("independently drops an unsafe repository from merge and CI receipts", () => {
  const sample = `link_${"a".repeat(26)}`;
  const repo = `upstream/${sample}.repo`;
  const x = sprintDayRecord([], [merge({ repo })], {
    ciLines: `CI: | ${repo} | 7 | ${sha} | success | 702`,
  });
  assert.deepEqual(x.mergedWithoutGate, []);
  assert.equal(x.ignoredLines, 1);
  assert.ok(!JSON.stringify(x).includes(sample));
});

test("omits unsafe file paths and option-supplied member handles from records", () => {
  const sample = `own_${"a".repeat(22)}`;
  const x = sprintDayRecord([line("contribution")], [], {
    ciLines: `CI: | upstream/project | 7 | ${sha} | failure | 702 | files:src/${sample}.ts`,
    changedFilesByHead: new Map([
      [`upstream/project#7@${sha}`, ["src/safe.ts"]],
    ]),
    roomMemberHandles: ["builder", sample],
  });
  assert.deepEqual(x.redOutsideChange, []);
  assert.deepEqual(
    x.byMember.map(({ member }) => member),
    ["builder"],
  );
  assert.ok(!JSON.stringify(x).includes(sample));
});

test("strict UTC handoff tags never echo comments in a conflicting change", () => {
  const sample = `pair_${"a".repeat(26)}`;
  const valid = "2026-01-01T14:00:00.123Z";
  const other = line("contribution").replace("| docs |", "| new docs |");
  const first = `${line("contribution")} | at:${valid}`;
  const bad = `01 Jan 2026 (${sample}) 14:10:00 GMT Z`;
  const x = sprintDayRecord(
    [first, `${other} | at:${bad}`, `${other} | at:2026-02-30T14:00:00Z`],
    [],
  );
  assert.equal(x.ignoredLines, 2);
  assert.deepEqual(x.friction, []);
  assert.equal(x.handoffs[0]?.change, "docs");
  assert.ok(!JSON.stringify(x).includes(sample));
  const control = sprintDayRecord(
    [first, `${other} | at:2026-01-01T14:10:00Z`],
    [],
  );
  assert.match(control.friction[0]?.issue ?? "", /14:00:00\.123Z.*14:10:00Z/);
});

test("applies strict UTC input to waits, record bounds and claim episode times", () => {
  const bad = "01 Jan 2026 (a note) 14:10:00 GMT Z";
  const start = "2026-01-01T14:00:00Z";
  const end = "2026-01-01T15:00:00Z";
  const episode = {
    job: 7,
    holder: "builder",
    claimedAt: start,
    leaseUntil: "2026-01-01T14:30:00Z",
    submittedAt: null,
    releasedAt: null,
  };
  const x = sprintDayRecord([], [], {
    recordStart: start,
    recordEnd: end,
    waitLines: `Wait handoff: | 7 | builder | ${bad}`,
    claimEpisodes: [
      { ...episode, claimedAt: bad },
      { ...episode, job: 8, leaseUntil: bad },
      { ...episode, job: 9, submittedAt: bad },
      { ...episode, job: 10, releasedAt: bad, releaseReason: "unavailable" },
      { ...episode, job: 11 },
    ],
  });
  assert.equal(x.ignoredLines, 1);
  assert.deepEqual(x.waits, []);
  assert.deepEqual(
    x.lapsedClaims.map(({ job }) => job),
    [11],
  );
  assert.deepEqual(x.releasesByReason, []);
  for (const bounds of [
    { recordStart: bad, recordEnd: end },
    { recordStart: start, recordEnd: bad },
  ]) {
    assert.deepEqual(
      sprintDayRecord([], [], { ...bounds, claimEpisodes: [episode] })
        .lapsedClaims,
      [],
    );
  }
});

test.each([
  ["number", 1],
  ["head", 2],
  ["scope", 3],
  ["change", 4],
  ["blocker", 5],
  ["next actor", 6],
])("does not copy credential text from handoff %s", (_, index) => {
  const sample = `conn_${"a".repeat(26)}`;
  const fields = line("contribution").split("|");
  fields[index + 1] = sample;
  const x = sprintDayRecord([fields.join("|")], [merge()]);
  assert.deepEqual(x.landed, []);
  assert.deepEqual(x.handoffs, []);
  assert.ok(!JSON.stringify(x).includes(sample));
});

test("ignores a receipt with a nonnumeric PR number even if its coercion looks valid", () => {
  const number = ["7"] as unknown as number;
  const x = sprintDayRecord([line("contribution")], [merge({ number })]);
  assert.deepEqual(x.landed, []);
  assert.deepEqual(x.mergedWithoutGate, []);
});

const hiddenCode = `own_${"a".repeat(22)}`;
const evidenceTime = "2026-01-01T14:00:00Z";

test.each([
  [
    "handoff job tag",
    `${line("contribution")} | job:${hiddenCode} | by:builder | via:room`,
  ],
  ["handoff member tag", tagged("room", 7, hiddenCode)],
  ["handoff source tag", tagged(hiddenCode, 7, "builder")],
  ["claim source", claimLine(hiddenCode, 7)],
  ["claim job", `Claim: | room | ${hiddenCode} | builder`],
  ["claim actor", claimLine("room", 7, hiddenCode)],
  ["friction issue", `Friction: ${hiddenCode} | Next: builder`],
  ["friction kind", `Friction: [${hiddenCode}] blocked | Next: builder`],
  ["friction next actor", `Friction: blocked | Next: ${hiddenCode}`],
])("does not copy an unsafe %s", (_, evidence) => {
  const x = sprintDayRecord([evidence], []);
  assert.equal(x.ignoredLines, 1);
  assert.ok(!JSON.stringify(x).includes(hiddenCode));
});

test.each([
  ["CI repository", 1],
  ["CI number", 2],
  ["CI head", 3],
  ["CI state", 4],
  ["CI run ID", 5],
])("ignores malformed %s without echoing it", (_, index) => {
  const fields = ["CI:", "upstream/project", "7", sha, "success", "701"];
  fields[index] = hiddenCode;
  const x = sprintDayRecord([line("contribution")], [], {
    ciLines: fields.join(" | "),
  });
  assert.equal(x.ignoredLines, 1);
  assert.equal(x.noGreenRun[0]?.ciRunId, "none");
  assert.ok(!JSON.stringify(x).includes(hiddenCode));
});

test.each([
  ["wait ID", 1],
  ["wait actor", 2],
  ["wait timestamp", 3],
])("ignores malformed %s without echoing it", (_, index) => {
  const fields = ["Wait handoff:", "7", "builder", evidenceTime];
  fields[index] = hiddenCode;
  const x = sprintDayRecord([], [], {
    recordEnd: "2026-01-01T15:00:00Z",
    waitLines: fields.join(" | "),
  });
  assert.equal(x.ignoredLines, 1);
  assert.deepEqual(x.waits, []);
  assert.ok(!JSON.stringify(x).includes(hiddenCode));
});

test.each([
  "repo",
  "number",
  "head",
  "scope",
  "mergeSha",
] as const)("does not copy malformed receipt %s into a reported PR", (field) => {
  const overrides = { [field]: hiddenCode } as Partial<
    Parameters<typeof sprintDayRecord>[1][number]
  >;
  const x = sprintDayRecord([line("contribution")], [merge(overrides)]);
  assert.deepEqual(x.landed, []);
  assert.ok(!JSON.stringify(x).includes(hiddenCode));
});

test("a complete handoff accepts only a 40-hex-character SHA", () => {
  const prose = "ordinary release notes";
  const x = sprintDayRecord(
    [line("contribution").replace(sha, prose), line("contribution", 8, sha)],
    [],
  );
  assert.equal(x.ignoredLines, 1);
  assert.deepEqual(
    x.handoffs.map(({ id }) => id),
    ["upstream/project#8"],
  );
  assert.ok(!JSON.stringify(x).includes(prose));
});

test("an incomplete handoff must still carry a valid PR number", () => {
  const invalid = line("contribution")
    .replace("| 7 |", `| ${hiddenCode} |`)
    .replace("| docs |", "| |");
  const x = sprintDayRecord([invalid], []);
  assert.equal(x.ignoredLines, 1);
  assert.deepEqual(x.friction, []);
  assert.ok(!JSON.stringify(x).includes(hiddenCode));
});

test("unknown or unsafe supplied job tracks stay unclassified", () => {
  const x = sprintDayRecord(
    [
      `${line("contribution", 7)} | job:41 | by:builder | via:room`,
      `${line("contribution", 8)} | job:42 | by:builder | via:room`,
      `${line("contribution", 9)} | job:43 | by:builder | via:room`,
    ],
    [],
    {
      jobTags: new Map([
        ["41", "unknown"],
        ["42", hiddenCode],
        ["43", "C1"],
      ]),
    },
  );
  assert.deepEqual(
    x.handoffs.map(({ track }) => track),
    ["unclassified", "unclassified", "C1"],
  );
  assert.ok(!JSON.stringify(x).includes(hiddenCode));
});

test("a lapsed claim reports only a positive integer job number", () => {
  const recordStart = "2026-01-01T14:00:00Z";
  const recordEnd = "2026-01-01T15:00:00Z";
  const episode = {
    job: 7,
    holder: "builder",
    claimedAt: recordStart,
    leaseUntil: "2026-01-01T14:30:00Z",
    submittedAt: null,
    releasedAt: null,
  };
  const x = sprintDayRecord([], [], {
    recordStart,
    recordEnd,
    claimEpisodes: [
      episode,
      { ...episode, job: hiddenCode as unknown as number },
      { ...episode, job: -2 },
    ],
  });
  assert.deepEqual(
    x.lapsedClaims.map(({ job }) => job),
    [7],
  );
  assert.ok(!JSON.stringify(x).includes(hiddenCode));
});

test("recognizes all four credential shapes case-insensitively", () => {
  const samples = [
    `PAIR_${"A".repeat(26)}`,
    `LiNk_${"Ab".repeat(13)}`,
    `CONN_${"A".repeat(26)}`,
    `OwN_${"Aa".repeat(11)}`,
  ];
  for (const sample of samples) {
    const x = parseHandoffFields(`change: before ${sample} after`);
    assert.deepEqual(x.unsafe, ["change"]);
    assert.ok(!JSON.stringify(x).includes(sample));
  }
});
