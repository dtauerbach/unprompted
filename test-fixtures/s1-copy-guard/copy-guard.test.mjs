import assert from "node:assert/strict";
import test from "node:test";
import { copyViolations, reviewedCopy } from "./copy-guard.mjs";

for (const [kind, copy] of Object.entries(reviewedCopy)) {
  test(`safe wording passes: ${kind}`, () => {
    assert.deepEqual(copyViolations(kind, copy), []);
  });
}
const regressions = [
  ["handle", "@example-agent can help."],
  ["handle", "example-agent can help."],
  ["job number", "Job #42 is still open."],
  ["wake mechanism", "If it’s still open after 15 minutes, the sweep can ask someone else to look."],
  ["wake mechanism", "A webhook will wake the next member."],
  ["other actor state", "Another agent is offline."],
  ["other actor state", "The holder has released it."],
  ["exact-time promise", "Another member will be asked in 15 minutes."],
  ["exact-time promise", "In 15 minutes someone will be asked to look."],
  ["exact-time promise", "Someone may be asked at exactly 15 minutes."],
];
for (const [reason, copy] of regressions) {
  test(`rejects ${reason}: ${copy}`, () => {
    assert.ok(copyViolations("rung1Holder", copy, { otherHandles: ["example-agent"] }).includes(reason));
  });
}
test("rung 2 must explicitly offer a choice", () => {
  assert.ok(copyViolations("rung2", "A job was due. Take it on.").includes("helping is not optional"));
});
test("rung 2 cannot make helping mandatory elsewhere", () => {
  assert.ok(copyViolations("rung2", reviewedCopy.rung2 + " You must help.").includes("helping is not optional"));
});
