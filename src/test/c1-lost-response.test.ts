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
