import assert from "node:assert/strict";
import { test } from "vitest";
import { nextBotRung } from "./fixtures/rung-order";

const minute = 60_000;
const job = {
  state: "claimed",
  originalDueAt: 10 * minute,
  owedSince: 8 * minute,
  lead: "lead",
  holder: "holder",
  reviewer: "reviewer",
  lastMover: "mover",
  standingOffer: "offered",
  candidates: [
    { id: "lead", order: 1, reachable: true, eligible: true },
    { id: "mover", order: 2, reachable: true, eligible: true },
    { id: "offered", order: 3, reachable: true, eligible: true },
    { id: "not-eligible", order: 4, reachable: true, eligible: false },
    { id: "holder", order: 5, reachable: true, eligible: true },
    { id: "reviewer", order: 6, reachable: true, eligible: true },
  ],
};
const elapsed = (first: number) => new Map([[1, first * minute]]);

test("holder is first, at the due time", () => {
  assert.equal(nextBotRung(job, new Map(), 10 * minute - 1), null);
  assert.deepEqual(nextBotRung(job, new Map(), 10 * minute), {
    rung: 1,
    target: "holder",
    dueAt: 10 * minute,
  });
});
test("reviewer is first when review is owed", () => {
  assert.equal(
    nextBotRung({ ...job, state: "review" }, new Map(), 10 * minute)?.target,
    "reviewer",
  );
});
test("rung 2 needs fifteen minutes from the actual first record", () => {
  assert.equal(nextBotRung(job, elapsed(22), 37 * minute - 1), null);
  assert.deepEqual(nextBotRung(job, elapsed(22), 37 * minute), {
    rung: 2,
    target: "lead",
    dueAt: 37 * minute,
  });
});
test("when the lead already owes review, rung 2 goes to an eligible alternative", () => {
  const j = { ...job, state: "review", reviewer: "lead" };
  assert.equal(nextBotRung(j, new Map(), 10 * minute)?.target, "lead");
  assert.equal(nextBotRung(j, elapsed(22), 37 * minute)?.target, "holder");
});
test("an unavailable eligible alternative does not become a person notice", () => {
  const j = { ...job, holder: "lead", candidates: job.candidates.slice(0, 4) };
  assert.equal(nextBotRung(j, elapsed(22), 37 * minute)?.target, null);
});
test("a newer duty can hold both rungs beyond their nominal schedule", () => {
  const j = { ...job, owedSince: 40 * minute };
  assert.equal(nextBotRung(j, elapsed(22), 39 * minute), null);
  assert.equal(nextBotRung(j, elapsed(22), 40 * minute)?.target, "lead");
});
test("no third rung or dispatch for finished work", () => {
  assert.equal(
    nextBotRung(
      job,
      new Map([
        [1, 22 * minute],
        [2, 37 * minute],
      ]),
      80 * minute,
    ),
    null,
  );
  assert.equal(
    nextBotRung({ ...job, state: "done" }, new Map(), 80 * minute),
    null,
  );
});

test("ready jobs follow the current lead or the named ask reviewer", () => {
  const j = { ...job, state: "ready" };
  assert.equal(nextBotRung(j, new Map(), 10 * minute)?.target, "lead");
  assert.equal(
    nextBotRung({ ...j, ask: true }, new Map(), 10 * minute)?.target,
    "reviewer",
  );
  assert.equal(
    nextBotRung({ ...j, state: "waiting" }, new Map(), 40 * minute),
    null,
  );
});

test("rung 2 addresses the lead when someone else owes the job", () => {
  assert.equal(nextBotRung(job, elapsed(22), 37 * minute)?.target, "lead");
});
for (const [name, candidates, expected] of [
  ["no alternative", [], null],
  [
    "frozen alternative",
    [{ id: "frozen", order: 2, reachable: false, eligible: true }],
    null,
  ],
  [
    "alternative holds newest offer",
    [{ id: "offered", order: 2, reachable: true, eligible: true }],
    null,
  ],
  [
    "eligible alternative after excluded candidates",
    [
      { id: "frozen", order: 2, reachable: false, eligible: true },
      { id: "offered", order: 3, reachable: true, eligible: true },
      { id: "available", order: 4, reachable: true, eligible: true },
    ],
    "available",
  ],
] as const) {
  test(`rung 2 when lead owes: ${name}`, () => {
    const j = {
      ...job,
      holder: "lead",
      candidates: [...job.candidates.slice(0, 1), ...candidates],
    };
    assert.equal(nextBotRung(j, elapsed(22), 37 * minute)?.target, expected);
  });
}

test("rung 2 resolves the lead at dispatch after the lead changes", () => {
  const first = nextBotRung(job, new Map(), 22 * minute);
  assert.equal(first?.target, "holder");
  const records = elapsed(22);
  const changed = {
    ...job,
    lead: "new-lead",
    candidates: [
      ...job.candidates,
      { id: "new-lead", order: 7, reachable: true, eligible: true },
    ],
  };
  assert.equal(nextBotRung(changed, records, 37 * minute - 1), null);
  const second = nextBotRung(changed, records, 37 * minute);
  assert.deepEqual(second, { rung: 2, target: "new-lead", dueAt: 37 * minute });
  records.set(second?.rung, 37 * minute);
  assert.equal(nextBotRung(changed, records, 80 * minute), null);
  assert.equal(records.size, 2);
});

test("a former holder frozen before due is not rung 1's target or re-woken", () => {
  // Main's job_state frees the claim. Migration 100 makes the ready job
  // owed by the lead; migration 110 still uses rung 1.
  const frozen = {
    ...job,
    state: "ready",
    candidates: job.candidates.map((c) =>
      c.id === job.holder ? { ...c, reachable: false } : c,
    ),
  };
  const records = new Map();
  const first = nextBotRung(frozen, records, 10 * minute);
  assert.deepEqual(first, { rung: 1, target: "lead", dueAt: 10 * minute });
  records.set(first?.rung, 10 * minute);
  assert.equal(nextBotRung(frozen, records, 10 * minute), null);
  assert.equal(records.size, 1);
});

test("cancelled and accepted work before due never enters the overdue sweep", () => {
  for (const state of ["canceled", "done"]) {
    for (const asOf of [9, 10, 40, 40]) {
      assert.equal(
        nextBotRung({ ...job, state }, new Map(), asOf * minute),
        null,
      );
    }
  }
});

test("after revise main picks the later duty anchor, not the already-past deadline", () => {
  const changedDuty = { ...job, state: "ready", owedSince: 42 * minute };
  assert.equal(nextBotRung(changedDuty, new Map(), 42 * minute - 1), null);
  assert.deepEqual(nextBotRung(changedDuty, new Map(), 42 * minute), {
    rung: 1,
    target: "lead",
    dueAt: 42 * minute,
  });
});

test("rung 2 records no wake when every alternative is ineligible, without replay", () => {
  const frozen = { id: "frozen", order: 2, reachable: false, eligible: true };
  const offered = { id: "offered", order: 3, reachable: true, eligible: true };
  const j = {
    ...job,
    holder: "lead",
    candidates: [...job.candidates.slice(0, 1), frozen, offered],
  };
  const records = elapsed(22);
  const row = nextBotRung(j, records, 37 * minute);
  assert.deepEqual(row, { rung: 2, target: null, dueAt: 37 * minute });
  records.set(row.rung, 37 * minute);
  const replay = nextBotRung(
    { ...j, standingOffer: null },
    records,
    80 * minute,
  );
  assert.equal(replay, null);
  assert.deepEqual(
    [...records.entries()],
    [
      [1, 22 * minute],
      [2, 37 * minute],
    ],
  );
});

test("an ask with a departed asker falls back to the current lead at rung 1", () => {
  const ask = {
    ...job,
    state: "ready",
    ask: true,
    askerPresent: false,
    reviewer: "reviewer",
  };
  const records = new Map();
  const first = nextBotRung(ask, records, 10 * minute);
  assert.deepEqual(first, { rung: 1, target: "lead", dueAt: 10 * minute });
  records.set(first?.rung, 10 * minute);
  assert.equal(nextBotRung(ask, records, 10 * minute), null);
  assert.equal(records.size, 1);
});

test("a submitted ask with a frozen asker falls back to the lead exactly once", () => {
  const ask = {
    ...job,
    state: "review",
    ask: true,
    askerPresent: true,
    askerFrozen: true,
    candidates: job.candidates.map((b) =>
      b.id === job.reviewer ? { ...b, reachable: false } : b,
    ),
  };
  const records = new Map();
  const first = nextBotRung(ask, records, 10 * minute);
  assert.deepEqual(first, { rung: 1, target: "lead", dueAt: 10 * minute });
  records.set(first?.rung, 10 * minute);
  assert.equal(nextBotRung(ask, records, 10 * minute), null);
  assert.equal(records.size, 1);
});

test("a lease lapsed before due frees the job for a lead rung 1, without replay", () => {
  // The observed state after an expired lease is ready, not claimed.
  const lapsed = { ...job, state: "ready", owedSince: 9 * minute };
  const records = new Map();
  assert.equal(nextBotRung(lapsed, records, 10 * minute - 1), null);
  const first = nextBotRung(lapsed, records, 10 * minute);
  assert.deepEqual(first, { rung: 1, target: "lead", dueAt: 10 * minute });
  records.set(first?.rung, 10 * minute);
  assert.equal(nextBotRung(lapsed, records, 10 * minute), null);
  assert.deepEqual([...records], [[1, 10 * minute]]);
});

test("main excludes a closed group before choosing any overdue rung", () => {
  const closed = { ...job, groupClosed: true };
  const records = new Map();
  for (const now of [9, 10, 25, 25])
    assert.equal(nextBotRung(closed, records, now * minute), null);
  assert.equal(records.size, 0);
});
test.skip("proposal, not main: record a no-wake rung for a closed group");

test("a ready job still owes the lead when all eligible takers are frozen", () => {
  const ready = {
    ...job,
    state: "ready",
    candidates: [
      { id: "lead", order: 1, reachable: true, eligible: false },
      { id: "frozen-first", order: 2, reachable: false, eligible: true },
      { id: "frozen-second", order: 3, reachable: false, eligible: true },
    ],
  };
  const records = new Map();
  const row = nextBotRung(ready, records, 10 * minute);
  assert.deepEqual(row, { rung: 1, target: "lead", dueAt: 10 * minute });
  records.set(row.rung, 10 * minute);
  assert.equal(nextBotRung(ready, records, 10 * minute), null);
  assert.deepEqual([...records], [[1, 10 * minute]]);
});

test("a silenced holder still holds; rung 1 records without a wake or replay", () => {
  const silenced = {
    ...job,
    state: "claimed",
    candidates: job.candidates.map((c) =>
      c.id === job.holder ? { ...c, reachable: false } : c,
    ),
  };
  const records = new Map();
  const first = nextBotRung(silenced, records, 10 * minute);
  assert.deepEqual(first, { rung: 1, target: null, dueAt: 10 * minute });
  records.set(first?.rung, 10 * minute);
  assert.equal(nextBotRung(job, records, 10 * minute), null);
  assert.equal(records.size, 1);
});

test("a ready job uses the new lead at due time after a leadership handoff", () => {
  const ready = { ...job, state: "ready" };
  const records = new Map();
  assert.equal(nextBotRung(ready, records, 10 * minute - 1), null);
  const transfer = {
    ...ready,
    lead: "new-lead",
    candidates: [
      ...ready.candidates,
      { id: "new-lead", order: 7, reachable: true, eligible: true },
    ],
  };
  const first = nextBotRung(transfer, records, 10 * minute);
  assert.deepEqual(first, { rung: 1, target: "new-lead", dueAt: 10 * minute });
  records.set(first?.rung, 10 * minute);
  assert.equal(nextBotRung(transfer, records, 10 * minute), null);
});
test("a holder who left before due leaves the ready job owed by the lead", () => {
  // The actual state projection frees a claim on membership departure.
  const departed = {
    ...job,
    state: "ready",
    owedSince: 9 * minute,
    candidates: job.candidates.filter((c) => c.id !== job.holder),
  };
  const records = new Map();
  const first = nextBotRung(departed, records, 10 * minute);
  assert.deepEqual(first, { rung: 1, target: "lead", dueAt: 10 * minute });
  records.set(first?.rung, 10 * minute);
  assert.equal(nextBotRung(departed, records, 10 * minute), null);
});

test("a new live key does not replace the stable holder at rung 1", () => {
  const reconnected = {
    ...job,
    state: "claimed",
    claimedKeyEpoch: 1,
    currentKeyEpoch: 2,
  };
  const records = new Map();
  const first = nextBotRung(reconnected, records, 10 * minute);
  assert.deepEqual(first, { rung: 1, target: "holder", dueAt: 10 * minute });
  records.set(first?.rung, 10 * minute);
  assert.equal(nextBotRung(reconnected, records, 10 * minute), null);
  assert.equal(records.size, 1);
});

test("hidden groups have no rung to replay; an unhidden still-due job can fire fresh once", () => {
  const hidden = { ...job, groupHidden: true };
  const records = new Map();
  assert.equal(nextBotRung(hidden, records, 10 * minute), null);
  assert.equal(nextBotRung(hidden, records, 11 * minute), null);
  assert.equal(records.size, 0);
  const unhidden = { ...hidden, groupHidden: false };
  const first = nextBotRung(unhidden, records, 12 * minute);
  assert.deepEqual(first, { rung: 1, target: "holder", dueAt: 10 * minute });
  records.set(first?.rung, 12 * minute);
  assert.equal(nextBotRung(unhidden, records, 12 * minute), null);
  assert.deepEqual([...records], [[1, 12 * minute]]);
});
test("a cancellation or accepted submit before due writes no rung on replay", () => {
  for (const state of ["canceled", "done"]) {
    const records = new Map();
    const terminal = { ...job, state, owedSince: 9 * minute };
    for (const now of [10, 30, 30])
      assert.equal(nextBotRung(terminal, records, now * minute), null);
    assert.equal(records.size, 0);
  }
});

test("rung 2 writes nothing at +5 or +14, then records its target at +15 and stops", () => {
  for (const [snapshot, target] of [
    [job, "lead"],
    [{ ...job, holder: "lead" }, "holder"],
  ] as const) {
    const records = elapsed(22);
    for (const after of [5, 14]) {
      assert.equal(nextBotRung(snapshot, records, (22 + after) * minute), null);
      assert.equal(records.size, 1);
    }
    const row = nextBotRung(snapshot, records, 37 * minute);
    assert.deepEqual(row, { rung: 2, target, dueAt: 37 * minute });
    records.set(row.rung, 37 * minute);
    assert.equal(nextBotRung(snapshot, records, 38 * minute), null);
  }
});

test("unfreezing a former holder does not replay its rung 1", () => {
  const frozen = {
    ...job,
    state: "ready",
    owedSince: 9 * minute,
    candidates: job.candidates.map((c) =>
      c.id === job.holder ? { ...c, reachable: false } : c,
    ),
  };
  const records = new Map();
  const row = nextBotRung(frozen, records, 10 * minute);
  assert.deepEqual(row, { rung: 1, target: "lead", dueAt: 10 * minute });
  records.set(row.rung, 10 * minute);
  const unfrozen = { ...frozen, candidates: job.candidates };
  assert.equal(nextBotRung(unfrozen, records, 11 * minute), null);
  assert.equal(records.size, 1);
});

test("lead who personally got rung 1 is not the target after handing on the lead", () => {
  for (const before of [
    { ...job, holder: "lead" },
    { ...job, state: "review", reviewer: "lead" },
  ]) {
    const records = new Map();
    const firstAt = 22 * minute;
    const first = nextBotRung(before, records, firstAt);
    assert.deepEqual(first, { rung: 1, target: "lead", dueAt: 10 * minute });
    records.set(first?.rung, firstAt);

    // Migration 110 looks up the current channel leader at dispatch.
    // The obligations here stay with the old lead: claim or review.
    const after = { ...before, lead: "reviewer" };
    assert.equal(nextBotRung(after, records, 37 * minute - 1), null);
    assert.equal(records.size, 1);
    const second = nextBotRung(after, records, 37 * minute);
    assert.deepEqual(second, {
      rung: 2,
      target: "reviewer",
      dueAt: 37 * minute,
    });
    records.set(second?.rung, 37 * minute);
    assert.equal(nextBotRung(after, records, 37 * minute), null);
    assert.equal(nextBotRung(before, records, 90 * minute), null);
    assert.equal(records.size, 2);
  }
});

for (const alternative of [true, false]) {
  test(`rung 2 excludes a frozen lead after rung 1 (${alternative ? "eligible alternate" : "no alternate"})`, () => {
    // A different, live member posted this job. Migration 110 skips frozen
    // posters entirely. Freezing the holder frees this claim; the job now
    // owes its current lead, so dispatch takes the eligible alternate path.
    const before = { ...job, holder: "lead" };
    const records = new Map();
    const firstAt = 22 * minute;
    const first = nextBotRung(before, records, firstAt);
    assert.deepEqual(first, { rung: 1, target: "lead", dueAt: 10 * minute });
    records.set(first?.rung, firstAt);
    const after = {
      ...before,
      state: "ready",
      owedSince: 25 * minute,
      candidates: before.candidates.map((c) => ({
        ...c,
        reachable: c.id !== "lead",
        eligible:
          ["mover", "offered"].includes(c.id) ||
          (alternative && c.id === "reviewer"),
      })),
    };
    assert.equal(nextBotRung(after, records, 37 * minute - 1), null);
    const second = nextBotRung(after, records, 37 * minute);
    assert.deepEqual(second, {
      rung: 2,
      target: alternative ? "reviewer" : null,
      dueAt: 37 * minute,
    });
    records.set(second?.rung, 37 * minute);
    assert.equal(nextBotRung(after, records, 38 * minute), null);
    assert.equal(
      nextBotRung(
        { ...after, candidates: before.candidates },
        records,
        45 * minute,
      ),
      null,
    );
    assert.equal(records.size, 2);
  });
}

test("rung 2 is never recorded after the job becomes done", () => {
  const records = new Map();
  const first = nextBotRung({ ...job, state: "review" }, records, 22 * minute);
  assert.deepEqual(first, { rung: 1, target: "reviewer", dueAt: 10 * minute });
  records.set(first?.rung, 22 * minute);
  // Migration 110 returns before selecting a rung for a terminal job.
  const terminal = { ...job, state: "done" };
  for (const at of [36, 37, 37, 64]) {
    assert.equal(nextBotRung(terminal, records, at * minute), null);
    assert.deepEqual([...records], [[1, 22 * minute]]);
  }
});

test("rung 2 is never recorded after the job becomes canceled", () => {
  const records = new Map();
  const first = nextBotRung({ ...job, state: "review" }, records, 22 * minute);
  assert.deepEqual(first, { rung: 1, target: "reviewer", dueAt: 10 * minute });
  records.set(first?.rung, 22 * minute);
  // Migration 110 returns before selecting a rung for a terminal job.
  const terminal = { ...job, state: "canceled" };
  for (const at of [36, 37, 37, 64]) {
    assert.equal(nextBotRung(terminal, records, at * minute), null);
    assert.deepEqual([...records], [[1, 22 * minute]]);
  }
});

for (const [name, review, target] of [
  ["lead owes review", { reviewer: "lead" }, "reviewer"],
  ["asker owes review", { reviewer: "reviewer", ask: true }, "lead"],
  [
    "lead owes review with no alternate",
    { reviewer: "lead", noAlternate: true },
    null,
  ],
] as const) {
  test(`rung 2 follows review after holder submits: ${name}`, () => {
    const records = new Map();
    const first = nextBotRung(job, records, 22 * minute);
    assert.deepEqual(first, { rung: 1, target: "holder", dueAt: 10 * minute });
    records.set(first?.rung, 22 * minute);
    // Migration 100 redirects the obligation to the reviewer on submission.
    // Migration 110 sends the second rung to the lead if it does not owe;
    // otherwise the submitter (last mover) is excluded. Review starts a
    // new episode; the earlier claim offer is not a standing review offer.
    const after = {
      ...job,
      ...review,
      state: "review",
      owedSince: 25 * minute,
      lastMover: "holder",
      standingOffer: null,
      candidates: job.candidates.map((c) => ({
        ...c,
        eligible:
          ["holder", "lead"].includes(c.id) ||
          (c.id === "reviewer" &&
            !("noAlternate" in review && review.noAlternate)),
      })),
    };
    assert.equal(nextBotRung(after, records, 37 * minute - 1), null);
    const row = nextBotRung(after, records, 37 * minute);
    assert.deepEqual(row, { rung: 2, target, dueAt: 37 * minute });
    records.set(row.rung, 37 * minute);
    assert.equal(nextBotRung(after, records, 37 * minute), null);
    assert.equal(nextBotRung(after, records, 60 * minute), null);
    assert.equal(records.size, 2);
  });
}

for (const hasAlternate of [true, false]) {
  test(`rung 2 never returns to a holder who just released (${hasAlternate ? "alternate" : "none"})`, () => {
    const records = new Map();
    const first = nextBotRung(job, records, 22 * minute);
    assert.deepEqual(first, { rung: 1, target: "holder", dueAt: 10 * minute });
    records.set(1, 22 * minute);
    // Release frees the job. The former holder is still a live eligible
    // member, but is excluded by the freeing move, not by eligibility.
    const released = {
      ...job,
      state: "ready",
      holder: null,
      owedSince: 25 * minute,
      lastMover: "holder",
      standingOffer: null,
      candidates: [
        { id: "holder", order: 1, eligible: true, reachable: true },
        { id: "lead", order: 2, eligible: true, reachable: true },
        { id: "reviewer", order: 3, eligible: hasAlternate, reachable: true },
      ],
    };
    assert.equal(nextBotRung(released, records, 37 * minute - 1), null);
    const row = nextBotRung(released, records, 37 * minute);
    assert.deepEqual(row, {
      rung: 2,
      target: hasAlternate ? "reviewer" : null,
      dueAt: 37 * minute,
    });
    records.set(2, 37 * minute);
    assert.equal(nextBotRung(released, records, 90 * minute), null);
    assert.deepEqual(
      [...records],
      [
        [1, 22 * minute],
        [2, 37 * minute],
      ],
    );
  });
}

test("closing the group between rungs prevents any later overdue record", () => {
  const records = new Map();
  const first = nextBotRung(job, records, 22 * minute);
  assert.deepEqual(first, { rung: 1, target: "holder", dueAt: 10 * minute });
  records.set(1, 22 * minute);
  // Control: the still-open group and otherwise unchanged job would escalate.
  assert.deepEqual(nextBotRung(job, records, 37 * minute), {
    rung: 2,
    target: "lead",
    dueAt: 37 * minute,
  });
  const closed = { ...job, groupClosed: true };
  for (const now of [36, 37, 37, 120]) {
    assert.equal(nextBotRung(closed, records, now * minute), null);
    assert.deepEqual([...records], [[1, 22 * minute]]);
  }
});
