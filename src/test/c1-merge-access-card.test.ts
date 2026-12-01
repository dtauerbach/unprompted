import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { newcomerDecision } from "./fixtures/c1-newcomer-decision";

const card = readFileSync(
  new URL("../../docs/C1-MERGE-ACCESS.md", import.meta.url),
  "utf8",
);

const caseFor = (
  exactHeadCleanAndGreen: boolean,
  access: "available" | "denied",
) =>
  newcomerDecision({
    boardRead: true,
    boardMoves: "available",
    githubRead: true,
    forkPr: "available",
    mergeReview: { exactHeadCleanAndGreen, access },
  });

test("the merge-access card names the shared decision's next actor", () => {
  const decision = caseFor(true, "denied").next[0];
  assert.ok(
    decision,
    "the shared fixture covers a green head with refused access",
  );
  const actor = card.match(
    /^\*\*Next actor: (person|leader|contributor)\.\*\*/m,
  )?.[1];
  assert.ok(actor, "the card must name the next actor");
  assert.equal(
    actor === "leader" ? "lead" : actor,
    decision.actor,
    `merge-access card names "${actor}"; the shared decision routes to "${decision.actor}"`,
  );
});

test("incomplete exact-head evidence stays with the contributor", () => {
  for (const access of ["available", "denied"] as const) {
    assert.deepEqual(caseFor(false, access).next, [
      { actor: "contributor", action: "verify_exact_head_review_and_checks" },
    ]);
  }
});

test("an authorized lead keeps the merge when the exact head is clean and green", () => {
  const outcome = caseFor(true, "available");
  assert.deepEqual(outcome.next, [
    { actor: "lead", action: "finish_verified_merge" },
  ]);
  assert.equal(outcome.contributionLanded, false);
});
