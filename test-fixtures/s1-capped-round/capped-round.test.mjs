import assert from "node:assert/strict";
import test from "node:test";
import { cappedRound } from "./capped-round.mjs";

const skip = { job: 7, rung: 1, target: null };
const pending = { job: 8, rung: 1, target: "holder" };
const person = { job: 9, rung: 3, target: null };
const round = (due, recorded = new Map(), available = 0, allowWake = true) =>
  cappedRound({ due, recorded, available, allowWake });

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
  assert.equal(capped.rows.size, 1);
  assert.deepEqual(capped.wakes, []);
  const next = round([pending, person], capped.rows, 1);
  assert.deepEqual(next.wakes, ["holder"]);
  assert.equal(next.used, 1);
  const replay = round([pending, person], next.rows, 1);
  assert.deepEqual(replay.wakes, []);
  assert.equal(replay.rows.size, 2);
});

test("a candidate that becomes wakeable at recheck is left pending unless allowed", () => {
  const x = round([pending, skip, person], new Map(), 1, false);
  assert.deepEqual([...x.rows.values()], [{ ...skip, woken: false }]);
  assert.equal(x.used, 0);
});

test("requested cap policy spends a wakeable rung without wake or replay", () => {
  const capped = cappedRound({
    due: [pending, pending, person], recorded: new Map(),
    available: 0, allowWake: true, recordAtCap: true,
  });
  assert.deepEqual([...capped.rows.values()], [{ ...pending, target: null, woken: false }]);
  assert.deepEqual(capped.wakes, []);
  assert.equal(capped.used, 0);
  const replay = round([pending, person], capped.rows, 1);
  assert.deepEqual([...replay.rows.values()], [...capped.rows.values()]);
  assert.deepEqual(replay.wakes, []);
});
