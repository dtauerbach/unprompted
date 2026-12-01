import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { newcomerDecision } from "./fixtures/c1-newcomer-decision";

const cardPath = new URL("../../docs/C1-LOST-RESPONSE.md", import.meta.url);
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
} satisfies Parameters<typeof newcomerDecision>[0];
const actors = {
  "connector owner": "connector_owner",
  "room lead": "lead",
  contributor: "contributor",
};
const cardRole = `(${Object.keys(actors).join("|")})`;
// The two PR cases exercise distinct branches against the same card sentence.
const prActor = new RegExp(
  `For a PR mismatch or unavailable PR read, the ${cardRole} verifies`,
  "i",
);
const cases = [
  [
    "connector capability missing",
    { boardMoves: "missing" },
    new RegExp(
      `if the read action is unavailable, the contributor's ${cardRole} diagnoses`,
      "i",
    ),
  ],
  [
    "board state or eligibility needs reconciliation",
    { boardMoves: "denied" },
    new RegExp(`For board state, [^.]+ to the ${cardRole};`, "i"),
  ],
  ["contributor's fork access is blocked", { forkPr: "denied" }, prActor],
  ["PR read capability is missing", { githubRead: false }, prActor],
] as const;
for (const [name, change, source] of cases) {
  test(name, () => {
    const cardActor = stopParagraph.match(source)?.[1];
    assert.ok(cardActor, "the card must name the responsible actor");
    const actual = newcomerDecision({ ...baseline, ...change }).next[0]?.actor;
    assert.equal(
      actual,
      actors[cardActor.toLowerCase() as keyof typeof actors],
      `recovery card names "${cardActor}"; the decision routes to "${actual}"`,
    );
  });
}

test("unknown initial board visibility is not a confirmed connector outage", () => {
  assert.deepEqual(
    newcomerDecision({ ...baseline, boardRead: false }).next[0],
    { actor: "contributor", action: "establish_board_read" },
  );
});
