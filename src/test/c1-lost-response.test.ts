import assert from "node:assert/strict";
import { test } from "vitest";
import { recoverLostResponse } from "./fixtures/lost-response";

const room = "private:12";
const handle = "contributor-example";
const sha = "a".repeat(40);
const intended = {
  room,
  number: 7,
  title: "Same title",
  handle,
  ifSeq: 8,
  attempt: 1,
  now: Date.parse("2026-01-01T00:00:00Z"),
  head: { repo: "contributor/example", branch: "topic", sha },
  base: { repo: "maintainer/example", branch: "main" },
  pins: [{ store: "github", ref: "maintainer/example#19", revision: sha }],
};
const job = { room, number: 7, title: "Same title" };
const claim = {
  ...job,
  state: "claimed",
  holder: handle,
  attempt: 2,
  leaseUntil: "2026-01-01T00:10:00Z",
  history: [{ seq: 9, attempt: 2, move: "claim", by: handle }],
};
const pr: [
  {
    number: number;
    draft: boolean;
    state: string;
    head: typeof intended.head;
    base: typeof intended.base;
  },
] = [
  {
    number: 19,
    draft: true,
    state: "open",
    head: intended.head,
    base: intended.base,
  },
];
const submit = {
  ...job,
  state: "review",
  attempt: 1,
  outputs: intended.pins,
  history: [{ seq: 9, attempt: 1, move: "submit", by: handle }],
};

const cases: [
  string,
  Parameters<typeof recoverLostResponse>[0],
  Awaited<ReturnType<Parameters<typeof recoverLostResponse>[2]["read"]>>,
  (string | number | null)[],
][] = [
  ["claim: exact readback", "claim", claim, ["continue", null]],
  [
    "claim: expired lease",
    "claim",
    { ...claim, leaseUntil: "2025-12-31T23:59:00Z" },
    ["stop", "room lead"],
  ],
  [
    "claim: reader unavailable",
    "claim",
    undefined,
    ["stop", "connector owner"],
  ],
  ["draft: exact readback", "draft", pr, ["use existing draft", null, 19]],
  [
    "draft: head SHA differs",
    "draft",
    [{ ...pr[0], head: { ...intended.head, sha: "b".repeat(40) } }],
    ["stop", "contributor"],
  ],
  ["draft: reader unavailable", "draft", undefined, ["stop", "contributor"]],
  ["submit: exact readback", "submit", submit, ["delivered for review", null]],
  [
    "submit: output revision differs",
    "submit",
    { ...submit, outputs: [{ ...intended.pins[0], revision: "b".repeat(40) }] },
    ["stop", "room lead"],
  ],
  [
    "submit: reader unavailable",
    "submit",
    undefined,
    ["stop", "connector owner"],
  ],
  [
    "claim: same title, wrong job number",
    "claim",
    { ...claim, number: 8 },
    ["stop", "room lead"],
  ],
];

for (const [name, kind, observation, expected] of cases) {
  test(name, async () => {
    const calls: unknown[][] = [];
    const result = await recoverLostResponse(kind, intended, {
      read: async (target) => {
        calls.push(["read", target]);
        if (observation === undefined) throw new Error("read unavailable");
        return observation;
      },
      write: async () => {
        calls.push(["write"]);
      },
    });
    assert.deepEqual(
      calls,
      [["read", intended]],
      "read once and never repeat the write",
    );
    assert.deepEqual(
      [
        result.decision,
        result.nextActor,
        ...(result.number ? [result.number] : []),
      ],
      expected,
    );
  });
}

const matching = pr[0];
const stopDraft: (string | number | null)[] = ["stop", "contributor"];
for (const [name, observations] of [
  ["two matching drafts", [matching, { ...matching, number: 20 }]],
  ["not open", [{ ...matching, state: "closed" }]],
  ["not a draft", [{ ...matching, draft: false }]],
  [
    "different head repo",
    [{ ...matching, head: { ...matching.head, repo: "other/contributor" } }],
  ],
  [
    "different head branch",
    [{ ...matching, head: { ...matching.head, branch: "other-topic" } }],
  ],
  [
    "different base repo",
    [{ ...matching, base: { ...matching.base, repo: "other/maintainer" } }],
  ],
  [
    "different base branch",
    [{ ...matching, base: { ...matching.base, branch: "release" } }],
  ],
] as const) {
  test(`draft: ${name} stops readback`, async () => {
    const result = await recoverLostResponse("draft", intended, {
      read: async () => [...observations],
    });
    assert.deepEqual([result.decision, result.nextActor], stopDraft);
  });
}

const claimMove = { seq: 9, attempt: 2, move: "claim", by: handle };
for (const [name, readback] of [
  ["not a claim", { ...claim, history: [{ ...claimMove, move: "revise" }] }],
  [
    "move belongs to another bot",
    { ...claim, history: [{ ...claimMove, by: "other-bot" }] },
  ],
  [
    "historical attempt differs",
    { ...claim, history: [{ ...claimMove, attempt: 3 }] },
  ],
  ["readback attempt differs", { ...claim, attempt: 3 }],
  ["not claimed", { ...claim, state: "ready" }],
  ["other holder", { ...claim, holder: "other-bot" }],
  ["other room", { ...claim, room: "private:13" }],
] as const) {
  test(`claim: ${name} stops readback`, async () => {
    assert.deepEqual(
      await recoverLostResponse("claim", intended, {
        read: async () => readback,
      }),
      { decision: "stop", nextActor: "room lead" },
    );
  });
}

const [one] = intended.pins;
if (!one) throw new Error("fixture pin missing");
for (const [name, outputs] of [
  ["different store", [{ ...one, store: "other" }]],
  ["different ref", [{ ...one, ref: "fixture#8" }]],
  ["redacted ref", [{ ...one, ref: null }]],
  ["missing pin", []],
  ["extra pin", [one, one]],
] as const) {
  test(`submit: ${name} is inconclusive`, async () => {
    assert.deepEqual(
      await recoverLostResponse("submit", intended, {
        read: async () => ({ ...submit, outputs }),
      }),
      { decision: "stop", nextActor: "room lead" },
    );
  });
}

test("submit: only review or an accepted current attempt confirms a submission", async () => {
  const run = (state: string, attempt = 1, seq = 10) =>
    recoverLostResponse("submit", intended, {
      read: async () => ({
        ...submit,
        state,
        history: [
          ...submit.history,
          { seq, move: "accept", attempt, by: "lead" },
        ],
      }),
    });
  assert.deepEqual(await run("done"), {
    decision: "accepted",
    nextActor: null,
  });
  assert.equal((await run("done", 2)).decision, "stop");
  assert.equal((await run("done", 1, 8)).decision, "stop");
  assert.equal((await run("ready")).decision, "stop");
});

test("lost submit requires each ordered output pin to match", async () => {
  const first = intended.pins[0];
  if (!first) throw new Error("fixture pin missing");
  const second = { ...first, ref: "maintainer/example#20" };
  const two = { ...intended, pins: [first, second] };
  for (const [outputs, decision, nextActor] of [
    [[first, second], "delivered for review", null],
    [[first, { ...second, revision: "b".repeat(40) }], "stop", "room lead"],
    [[second, first], "stop", "room lead"],
  ] as const) {
    const x = await recoverLostResponse("submit", two, {
      read: async () => ({ ...submit, outputs: [...outputs] }),
    });
    assert.deepEqual([x.decision, x.nextActor], [decision, nextActor]);
  }
});

test("lost claim requires the exact successor move in newest-first history", async () => {
  const exact = {
    seq: intended.ifSeq + 1,
    attempt: 2,
    move: "claim",
    by: handle,
  };
  const newer = {
    seq: intended.ifSeq + 2,
    attempt: 2,
    move: "release",
    by: "other-bot",
  };
  for (const [history, decision, nextActor] of [
    [[{ ...exact, seq: intended.ifSeq + 2 }], "stop", "room lead"],
    [[newer, exact], "continue", null],
  ] as const) {
    const x = await recoverLostResponse("claim", intended, {
      read: async () => ({ ...claim, history: [...history] }),
    });
    assert.deepEqual([x.decision, x.nextActor], [decision, nextActor]);
  }
});
