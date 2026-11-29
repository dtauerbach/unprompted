import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// Pass checked-out files from #262 and #264 explicitly until both are on main.
const preflightPath =
  process.env.C1_PREFLIGHT_FILE ?? "src/test/fixtures/c1-newcomer-decision.ts";
const cardPath = process.env.C1_RECOVERY_CARD ?? "docs/C1-LOST-RESPONSE.md";
const { newcomerDecision } = await import(
  pathToFileURL(resolve(preflightPath)).href
);
const card = readFileSync(cardPath, "utf8");
const stopParagraph = card
  .split(/\r?\n/)
  .find((line) =>
    line.startsWith(
      "**If readback is missing, incomplete, or conflicting, do not repeat the write.**",
    ),
  );
assert.ok(stopParagraph, "read the actual card's stop paragraph");

const baseline = {
  boardRead: true,
  boardMoves: "available",
  githubRead: true,
  forkPr: "available",
};
const actors = {
  "connector owner": "connector_owner",
  "room lead": "lead",
  contributor: "contributor",
};
const cases = [
  [
    "connector capability missing",
    { boardMoves: "missing" },
    /if the read action is unavailable, the contributor's (connector owner) diagnoses/i,
  ],
  [
    "board state or eligibility needs reconciliation",
    { boardMoves: "denied" },
    /For board state, [^.]+ to the (room lead);/i,
  ],
  [
    "contributor's fork access is blocked",
    { forkPr: "denied" },
    /For a PR mismatch or unavailable PR read, the (contributor) verifies/i,
  ],
  [
    "PR read capability is missing",
    { githubRead: false },
    /For a PR mismatch or unavailable PR read, the (contributor) verifies/i,
  ],
];
for (const [name, change, source] of cases) {
  test(name, () => {
    const cardActor = stopParagraph.match(source)?.[1];
    assert.ok(cardActor, "the card must name the responsible actor");
    assert.equal(
      newcomerDecision({ ...baseline, ...change }).next[0]?.actor,
      actors[cardActor],
    );
  });
}

test("unknown initial board visibility is not a confirmed connector outage", () => {
  assert.deepEqual(
    newcomerDecision({ ...baseline, boardRead: false }).next[0],
    { actor: "contributor", action: "establish_board_read" },
  );
});
