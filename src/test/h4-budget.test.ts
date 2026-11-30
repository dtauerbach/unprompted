import assert from "node:assert/strict";
import { test } from "vitest";
import { dryRunBudget, dryRunFromUsageLine } from "./fixtures/budget";

const cap = { used: 40, cap: 80 };
test("uses remaining budget in order and stops before overspend", () => {
  const x = dryRunBudget(
    [
      { name: "fixture build", minutes: 18 },
      { name: "rehearsal eval", minutes: 23 },
      { name: "later step", minutes: 1 },
    ],
    cap,
  );
  assert.deepEqual(
    x.planned.map((s) => s.name),
    ["fixture build"],
  );
  assert.equal(x.projected, 58);
  assert.deepEqual(x.friction, [
    {
      kind: "runner-budget",
      step: "rehearsal eval",
      reason: "runner-minute cap would be exceeded",
      nextActor: "person",
    },
  ]);
  assert.deepEqual(x.landed, []);
});
test("missing estimate stops before running the step or later work", () => {
  const x = dryRunBudget(
    [{ name: "unknown" }, { name: "small", minutes: 1 }],
    cap,
  );
  assert.deepEqual(x.planned, []);
  assert.equal(x.projected, 40);
  assert.equal(x.friction[0]?.nextActor, "person");
  assert.match(x.friction[0]?.reason ?? "", /estimate/);
  assert.deepEqual(x.landed, []);
});
test("exactly the remaining forty minutes is within cap but still lands nothing", () => {
  const x = dryRunBudget([{ name: "at limit", minutes: 40 }], cap);
  assert.equal(x.projected, 80);
  assert.deepEqual(x.friction, []);
  assert.deepEqual(x.landed, []);
});

test("pasted H4 usage controls available budget without a hidden default", () => {
  const steps = [{ name: "build", minutes: 2 }];
  const a = dryRunFromUsageLine(
    steps,
    "H4 usage (12): 79/80 runner-min, fixture-only.",
  );
  assert.deepEqual(a.planned, []);
  assert.equal(a.projected, 79);
  const b = dryRunFromUsageLine(
    steps,
    "H4 usage (12): 20/22 runner-min, fixture-only.",
  );
  assert.equal(b.projected, 22);
  assert.equal(b.planned.length, 1);
});
for (const [line, reason] of [
  ["", /missing/],
  ["H4 usage: many/80 runner-min", /malformed/],
  ["H4 usage: 81/80 runner-min", /exceeds/],
] as const) {
  test(`bad input stops all steps: ${reason}`, () => {
    const steps = [{ name: "should not run", minutes: 1 }];
    const x = dryRunFromUsageLine(steps, line);
    assert.deepEqual(x.planned, []);
    assert.deepEqual(x.landed, []);
    assert.equal(x.friction[0]?.nextActor, "person");
    assert.match(x.friction[0]?.reason ?? "", reason);
  });
}
