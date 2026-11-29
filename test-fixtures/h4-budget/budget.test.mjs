import assert from "node:assert/strict";
import test from "node:test";
import { dryRunBudget } from "./budget.mjs";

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
  assert.equal(x.friction[0].nextActor, "person");
  assert.match(x.friction[0].reason, /estimate/);
  assert.deepEqual(x.landed, []);
});
test("exactly the remaining forty minutes is within cap but still lands nothing", () => {
  const x = dryRunBudget([{ name: "at limit", minutes: 40 }], cap);
  assert.equal(x.projected, 80);
  assert.deepEqual(x.friction, []);
  assert.deepEqual(x.landed, []);
});
