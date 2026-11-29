import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const load = (file) => import(pathToFileURL(resolve(file)).href);
const { newcomerDecisionWithHandoff } = await load(
  process.env.C1_PREFLIGHT_FILE ?? "src/test/fixtures/c1-newcomer-decision.ts",
);
const { parseHandoffFields } = await load(
  process.env.C1_HANDOFF_PARSER ??
    "test-fixtures/h4-sprint-record/handoff-line.mjs",
);
const snapshot = {
  boardRead: true,
  boardMoves: "listed",
  githubRead: true,
  roomMemberHandles: ["lead"],
  forkPr: "available",
};

test("preflight ends with all four canonical labels and names blank fields none", () => {
  let seen;
  const outcome = newcomerDecisionWithHandoff(
    snapshot,
    { change: "docs" },
    (line) => {
      seen = line;
      return parseHandoffFields(line);
    },
  );
  assert.equal(
    seen,
    "Handoff: SHA: none | change: docs | blocker: none | next actor: none",
  );
  assert.equal(outcome.draftHandoff, seen);
  assert.equal(outcome.contributionLanded, false);
});
test("preserves exact SHA and one-line structure", () => {
  const sha = "a".repeat(40);
  const x = newcomerDecisionWithHandoff(
    snapshot,
    {
      SHA: sha,
      change: "docs|fixture",
      blocker: "awaiting review",
      "next actor": "lead",
    },
    parseHandoffFields,
  );
  assert.equal(
    x.draftHandoff,
    `Handoff: SHA: ${sha} | change: docs fixture | blocker: awaiting review | next actor: lead`,
  );
  assert.deepEqual(parseHandoffFields(x.draftHandoff).missing, []);
});
