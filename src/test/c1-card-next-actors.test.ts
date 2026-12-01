import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "vitest";
import {
  c1CardSnapshots,
  newcomerDecision,
} from "./fixtures/c1-newcomer-decision";

const docs = new URL("../../docs/", import.meta.url);
const cardActors: Readonly<Partial<Record<string, string>>> = {
  person: "person",
  contributor: "contributor",
  leader: "lead",
  lead: "lead",
  "room lead": "lead",
  "connector owner": "connector_owner",
  "contributor person": "contributor_person",
};

test("every C1 card with a Next actor line agrees with the shared fixture", () => {
  const checked = new Set<string>();
  const cards = readdirSync(docs)
    .filter((name) => /^C1-.*\.md$/.test(name))
    .sort();
  for (const card of cards) {
    const text = readFileSync(new URL(card, docs), "utf8");
    const lines = text.split(/\r?\n/).map((line) => line.trimStart());
    const assignments = lines.filter((line) => /^\*\*Next actor:/i.test(line));
    if (!assignments.length) continue;
    const snapshot = Object.hasOwn(c1CardSnapshots, card)
      ? c1CardSnapshots[card]
      : undefined;
    assert.ok(
      snapshot,
      `${card}: no newcomerDecision snapshot for its Next actor line`,
    );
    assert.equal(
      assignments.length,
      1,
      `${card}: expected exactly one Next actor line`,
    );
    const actor = assignments[0]
      ?.match(/^\*\*Next actor: ([a-z ]+)\.\*\*/i)?.[1]
      ?.toLowerCase();
    const documented =
      actor && Object.hasOwn(cardActors, actor) ? cardActors[actor] : undefined;
    assert.ok(documented, `${card}: Next actor is not a recognized role`);
    const decided = newcomerDecision(snapshot).next[0]?.actor;
    assert.ok(decided, `${card}: newcomerDecision has no next actor`);
    assert.equal(
      documented,
      decided,
      `${card}: card names "${documented}"; newcomerDecision routes to "${decided}"`,
    );
    checked.add(card);
  }
  for (const card of Object.keys(c1CardSnapshots)) {
    assert.ok(
      checked.has(card),
      `${card}: mapped snapshot has no checked Next actor line`,
    );
  }
});
