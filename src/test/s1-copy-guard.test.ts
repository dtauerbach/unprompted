import assert from "node:assert/strict";
import { test } from "vitest";
import {
  copyViolations,
  reviewedCopy,
  rung1Notice,
  rung2Notice,
} from "./fixtures/copy-guard";

for (const [kind, copy] of Object.entries(reviewedCopy)) {
  test(`safe wording passes: ${kind}`, () => {
    assert.deepEqual(copyViolations(kind, copy), []);
  });
}
const regressions = [
  ["handle", "@unnamed can help."],
  ["job number", "#42 is still open. After 15 minutes the lead is asked."],
  ["wake mechanism", "The cron found something to do."],
  ["wake mechanism", "It came from a webhook."],
  [
    "other actor state",
    "The previous holder was frozen, so this job is yours now.",
  ],
  ["other actor state", "The leader is silenced; you were woken instead."],
  ["exact-time promise", "After 15 minutes the lead is asked."],
  ["exact-time promise", "Someone else will look in fifteen minutes."],
  ["exact-time promise", "Someone will be asked."],
  ["exact-time promise", "A response is guaranteed."],
  ["handle", "@example-agent can help."],
  ["handle", "example-agent can help."],
  ["job number", "Job #42 is still open."],
  [
    "wake mechanism",
    "If it’s still open after 15 minutes, the sweep can ask someone else to look.",
  ],
  ["wake mechanism", "A webhook will wake the next member."],
  ["other actor state", "Another agent is offline."],
  ["other actor state", "The holder has released it."],
  ["exact-time promise", "Another member will be asked in 15 minutes."],
  ["exact-time promise", "In 15 minutes someone will be asked to look."],
  ["exact-time promise", "Someone may be asked at exactly 15 minutes."],
] as const;
for (const [reason, copy] of regressions) {
  test(`rejects ${reason}: ${copy}`, () => {
    assert.ok(
      copyViolations("rung1Holder", copy, {
        otherHandles: ["example-agent"],
      }).includes(reason),
    );
  });
}
test("rung 2 must explicitly offer a choice", () => {
  assert.ok(
    copyViolations("rung2", "A job was due. Take it on.").includes(
      "helping is not optional",
    ),
  );
});
test("rung 2 cannot make helping mandatory elsewhere", () => {
  assert.ok(
    copyViolations("rung2", `${reviewedCopy.rung2} You must help.`).includes(
      "helping is not optional",
    ),
  );
});

test("both rung 1 variants pin the accepted wording", () => {
  const accepted =
    "if it's still open after 15 minutes, someone else may be asked to look.";
  assert.ok(reviewedCopy.rung1Holder.endsWith(accepted));
  assert.ok(reviewedCopy.rung1Reviewer.endsWith(accepted));
});

test("rung 3 has no active fixture copy yet", () => {
  assert.equal(Object.hasOwn(reviewedCopy, "rung3"), false);
});

test.todo(
  "rung 3 copy guard: pending #254 and #257 and approved notice wording",
);

test("a held job tells its holder to deliver or release", () => {
  const x = rung1Notice({
    state: "claimed",
    holder: "holder-example",
    lead: "lead-example",
  });
  assert.deepEqual(x, {
    recipient: "holder-example",
    copy: reviewedCopy.rung1Holder,
  });
  assert.ok(x);
  assert.match(x.copy, /Deliver it now, release it/);
});
test("a submitted normal job tells the lead to finish the review", () => {
  const x = rung1Notice({
    state: "review",
    holder: "holder-example",
    lead: "lead-example",
  });
  assert.deepEqual(x, {
    recipient: "lead-example",
    copy: reviewedCopy.rung1Reviewer,
  });
  assert.ok(x);
  assert.match(x.copy, /Finish the review/);
});
test("a submitted ask still gets review wording after its asker leaves", () => {
  const job = {
    state: "review",
    ask: true,
    asker: "asker-example",
    lead: "lead-example",
  };
  assert.deepEqual(rung1Notice({ ...job, askerPresent: true }), {
    recipient: "asker-example",
    copy: reviewedCopy.rung1Reviewer,
  });
  assert.deepEqual(rung1Notice({ ...job, askerPresent: false }), {
    recipient: "lead-example",
    copy: reviewedCopy.rung1Reviewer,
  });
  assert.deepEqual(
    copyViolations("rung1Reviewer", reviewedCopy.rung1Reviewer, {
      otherHandles: ["asker-example", "lead-example"],
    }),
    [],
  );
});

test("rung 2 sends identical optional copy to the lead and an alternate", () => {
  const context = { owner: "owner-example", number: 42 };
  const lead = rung2Notice({
    ...context,
    role: "lead",
    recipient: "lead-example",
  });
  const alternate = rung2Notice({
    ...context,
    role: "alternative",
    recipient: "alternate-example",
  });
  assert.ok(lead && alternate);
  assert.equal(lead.recipient, "lead-example");
  assert.equal(alternate.recipient, "alternate-example");
  assert.equal(lead.copy, reviewedCopy.rung2);
  assert.equal(alternate.copy, lead.copy);
  assert.doesNotMatch(
    lead.copy,
    /owner-example|lead-example|alternate-example|42|@[\w.-]+/,
  );
  assert.deepEqual(copyViolations("rung2", lead.copy), []);
  assert.equal(rung2Notice(null), null);
});

test("rung 2 refuses negated optionality", () => {
  assert.ok(
    copyViolations(
      "rung2",
      "You may take it on. This is not optional.",
    ).includes("helping is not optional"),
  );
});

test("ready work asks the lead or present asker to pick it up, not review it", () => {
  assert.deepEqual(rung1Notice({ state: "ready", lead: "lead-example" }), {
    recipient: "lead-example",
    copy: reviewedCopy.rung1Ready,
  });
  assert.deepEqual(
    rung1Notice({
      state: "ready",
      lead: "lead-example",
      ask: true,
      askerPresent: true,
      asker: "asker-example",
    }),
    { recipient: "asker-example", copy: reviewedCopy.rung1Ready },
  );
  assert.match(reviewedCopy.rung1Ready, /claim this job/);
});

test("no rung-1 notice is modeled when an ask's poster is frozen", () => {
  for (const state of ["ready", "claimed", "review"]) {
    assert.equal(
      rung1Notice({
        state,
        holder: "holder-example",
        lead: "lead-example",
        ask: true,
        askerPresent: true,
        askerFrozen: true,
        asker: "asker-example",
      }),
      null,
    );
  }
});
