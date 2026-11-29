import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const { newcomerDecision } = await import(
  pathToFileURL(
    resolve(
      process.env.C1_PREFLIGHT_FILE ??
        "src/test/fixtures/c1-newcomer-decision.ts",
    ),
  ).href
);
const lock = JSON.parse(
  readFileSync(process.env.C1_COPY_SEEDS ?? "src/lib/copy-seeds.json", "utf8"),
);
const key = Object.keys(lock)[0];
const fresh = "fixture.new-piece";
const base = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
};
test("checks touched piece keys against the actual seed lock", () => {
  const answer = newcomerDecision({
    ...base,
    copySeeds: {
      touchedKeys: [fresh, key],
      base: lock,
      head: { ...lock, [key]: "stale-synthetic-seed" },
    },
  });
  assert.deepEqual(answer.next, [
    {
      actor: "contributor",
      action: "resolve_copy_seed",
      key: fresh,
      advice: "run npm run copy-lock",
    },
    {
      actor: "contributor",
      action: "resolve_copy_seed",
      key,
      advice: "add a new key",
    },
  ]);
});
test("unchanged existing seeds and registered new keys pass", () => {
  const answer = newcomerDecision({
    ...base,
    copySeeds: {
      touchedKeys: [fresh, key],
      base: lock,
      head: { ...lock, [fresh]: "fresh-synthetic-seed" },
    },
  });
  assert.deepEqual(answer.next, [
    { actor: "contributor", action: "claim_board_job" },
  ]);
});
test("no new or changed candidate piece skips the check", () => {
  const answer = newcomerDecision({
    ...base,
    copySeeds: {
      touchedKeys: [],
      base: lock,
      head: { ...lock, [key]: "stale-synthetic-seed" },
    },
  });
  assert.deepEqual(answer.next, [
    { actor: "contributor", action: "claim_board_job" },
  ]);
});
