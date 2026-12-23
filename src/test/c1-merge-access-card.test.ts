import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

const card = readFileSync(
  new URL("../../docs/C1-MERGE-ACCESS.md", import.meta.url),
  "utf8",
);

// Offline routing table; this does not check or extend anybody's access.
const decisionTable = [
  { exactHeadCleanAndGreen: false, mergeAccess: "denied", next: "contributor" },
  {
    exactHeadCleanAndGreen: false,
    mergeAccess: "available",
    next: "contributor",
  },
  { exactHeadCleanAndGreen: true, mergeAccess: "available", next: "leader" },
  { exactHeadCleanAndGreen: true, mergeAccess: "denied", next: "person" },
] as const;

test("the merge-access card names the decision table's next actor", () => {
  const decision = decisionTable.find(
    (row) => row.exactHeadCleanAndGreen && row.mergeAccess === "denied",
  );
  assert.ok(
    decision,
    "the decision table covers a green head with refused access",
  );
  const actor = card.match(
    /^\*\*Next actor: (person|leader|contributor)\.\*\*/m,
  )?.[1];
  assert.ok(actor, "the card must name the next actor");
  assert.equal(
    actor,
    decision.next,
    `merge-access card names "${actor}"; the decision table routes to "${decision.next}"`,
  );
});
