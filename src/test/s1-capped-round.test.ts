import assert from "node:assert/strict";
import { test } from "vitest";
import { cappedRound } from "./fixtures/capped-round";

const skip = { job: 7, rung: 1, target: null };
const pending = { job: 8, rung: 1, target: "holder" };
const person = { job: 9, rung: 3, target: null };
const round = (
  due: Parameters<typeof cappedRound>[0]["due"],
  recorded = new Map(),
  available = 0,
  allowWake = true,
) => cappedRound({ due, recorded, available, allowWake });

test("at cap an eligible no-wake rung is recorded just once without spending", () => {
  const first = round([skip, skip, person]);
  assert.deepEqual([...first.rows.values()], [{ ...skip, woken: false }]);
  assert.deepEqual(first.wakes, []);
  assert.equal(first.used, 0);
  const replay = round([{ ...skip, target: "now-reachable" }], first.rows, 1);
  assert.deepEqual([...replay.rows.values()], [...first.rows.values()]);
  assert.deepEqual(replay.wakes, []);
  assert.equal(replay.used, 0);
});

test("a rung with a reachable target waits at cap and wakes once next round", () => {
  const capped = round([pending, skip, person]);
  assert.deepEqual([...capped.rows.values()], [{ ...skip, woken: false }]);
  assert.equal(capped.used, 0);
  assert.deepEqual(capped.wakes, []);
  const next = round([pending, person], capped.rows, 1);
  assert.deepEqual(next.wakes, ["holder"]);
  assert.equal(next.used, 1);
  const replay = round([pending, person], next.rows, 1);
  assert.deepEqual(replay.wakes, []);
  assert.equal(replay.rows.size, 2);
  assert.equal(replay.used, 0);
  assert.deepEqual([...replay.rows.values()], [...next.rows.values()]);
});

test("a candidate that becomes wakeable at recheck is left pending unless allowed", () => {
  const x = round([pending, skip, person], new Map(), 1, false);
  assert.deepEqual([...x.rows.values()], [{ ...skip, woken: false }]);
  assert.equal(x.used, 0);
});

test.todo("proposal, not main: record a wakeable rung as skipped when at cap");
