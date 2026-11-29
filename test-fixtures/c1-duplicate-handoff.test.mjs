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
const head = "a".repeat(40);
const fresh = "b".repeat(40);
const earlier = {
  number: 31,
  sha: head.toUpperCase(),
  author: "@builder-one",
  text: "earlier handoff's private text",
};
const check = (sha, number, priorHandoffs = [earlier]) =>
  newcomerDecisionWithHandoff(
    {
      boardRead: true,
      boardMoves: "available",
      githubRead: true,
      forkPr: "available",
      prReadback: { head: sha, number },
      priorHandoffs,
    },
    {
      SHA: sha,
      change: `docs #${number}`,
      blocker: "none",
      "next actor": "none",
    },
    parseHandoffFields,
    undefined,
    sha,
  );
test("an existing PR and exact head is rejected, without replaying the prior text", () => {
  const x = check(head, 31);
  assert.equal(x.handoffReady, false);
  assert.deepEqual(x.duplicateHandoff, {
    number: 31,
    shortSha: "aaaaaaa",
    earlierAuthor: "builder-one",
  });
  assert.equal(x.draftHandoff, null);
  assert.equal(
    x.next.some(({ action }) => action === "claim_board_job"),
    false,
  );
  assert.equal(JSON.stringify(x).includes(earlier.text), false);
});
test("a new PR or a changed head is not a duplicate", () => {
  assert.equal(check(fresh, 31).handoffReady, true);
  assert.equal(check(head, 32).handoffReady, true);
  assert.equal(check(head, 31, []).handoffReady, true);
});
test("malformed author evidence is never echoed", () => {
  const author = "not a handle: arbitrary prose";
  const x = check(head, 31, [{ ...earlier, author }]);
  assert.equal(x.handoffReady, false);
  assert.equal(x.duplicateHandoff.earlierAuthor, null);
  assert.equal(JSON.stringify(x).includes(author), false);
});
