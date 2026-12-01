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
    assert.equal(copy.split("{dueTime}").length, 2);
  });
}
const regressions = [
  ["handle", "@unnamed can help."],
  ["handle", "EXAMPLE-AGENT can help."],
  ["job number", "Job 42 is late."],
  ["exact-time promise", "The next check is in 15 minutes."],
  ["exact-time promise", "You may leave it. The next check is in 15 minutes."],
  ["job number", "Check the job number."],
  ["job number", "Check the job id."],
  ["wake mechanism", "You will wake at the due time."],
  ["wake mechanism", "It wakes a reviewer."],
  ["wake mechanism", "Waking was delayed."],
  ["wake mechanism", "A wake-up was sent."],
  ["wake mechanism", "You were woken instead."],
  ["wake mechanism", "The scheduler ran."],
  ["wake mechanism", "Call catch_up."],
  ["wake mechanism", "A push notification was sent."],
  ["other actor state", "The holder was banned."],
  ["other actor state", "The lead is suspended."],
  ["other actor state", "The asker is frozen."],
  ["other actor state", "The holder's lease ended."],
  ["other actor state", "The reviewer's state changed."],
  ["other actor state", "The member’s status changed."],
  ["exact-time promise", "Someone else gets asked in 15 minutes."],
  ["exact-time promise", "The lead is then asked after 15 minutes."],
  ["exact-time promise", "In 15 mins the lead will look."],
  ["exact-time promise", "Within 15 minutes someone will look."],
  ["exact-time promise", "After 15 minutes two members are asked."],
  ["exact-time promise", "After 15 minutes the lead shall look."],
  [
    "exact-time promise",
    "You may keep working, but another lead will look in 15 minutes.",
  ],
  ["exact-time promise", "You may wait; the lead gets asked after 15 minutes."],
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

for (const text of [
  "You may take it on.",
  "Take it on, or leave it.",
  "You may take it on. It isn't optional.",
  "You may take it on. It isn’t optional.",
  "You may take it on, or leave it. You never have a choice.",
  "You may take it on, or leave it. It's never optional.",
  "You may take it on, or leave it. You need to respond.",
  "You may take it on, or leave it. You are required to look.",
  "You may take it on, or leave it. You have to help.",
  "You may take it on, or leave it. You are expected to act.",
]) {
  test(`rung 2 refuses: ${text}`, () => {
    assert.ok(
      copyViolations("rung2", text).includes("helping is not optional"),
    );
  });
}

for (const text of [
  "Someone may be asked to look in 15 mins.",
  "After fifteen minutes, someone might be asked to look.",
  "Someone can be asked to look within 15 minutes.",
]) {
  test(`permits possible, not promised escalation: ${text}`, () => {
    assert.deepEqual(copyViolations("rung1Ready", text), []);
  });
}

test("rung 1 stays silent for inactive work and missing recipients", () => {
  for (const state of ["done", "canceled", "waiting"]) {
    assert.equal(rung1Notice({ state, lead: "lead-example" }), null);
  }
  assert.equal(rung1Notice({ state: "claimed", lead: "lead-example" }), null);
  assert.equal(rung1Notice({ state: "ready" }), null);
  assert.equal(rung1Notice({ state: "review" }), null);
  assert.equal(rung1Notice({ state: "" }), null);
});

test("rung 2 stays silent for absent or empty recipients", () => {
  assert.equal(rung2Notice({}), null);
  assert.equal(rung2Notice({ recipient: "" }), null);
});

for (const copy of [
  "You may wait; the lead takes over after 15 minutes.",
  "You may wait; the lead looks after 15 minutes.",
  "You may keep working, but the lead checks after 15 minutes.",
  "You may keep working and the lead calls after 15 minutes.",
  "You may wait and then the lead looks after 15 minutes.",
  "You may wait, the lead shall check after 15 minutes.",
  "You may wait, the lead must check after 15 minutes.",
  "You may wait, the lead is asked after 15 minutes.",
  "You may wait, two members are asked after 15 minutes.",
  "After 15 minutes the lead shall check, if you may wait.",
  "After 15 minutes the lead must check even if you may wait.",
  "After 15 minutes the lead is asked even if you may wait.",
  "After 15 minutes two members are asked even if you may wait.",
  "If you may wait, then after 15 minutes the lead looks.",
]) {
  test(`refuses a separate timed promise: ${copy}`, () => {
    assert.ok(
      copyViolations("rung1Holder", copy).includes("exact-time promise"),
    );
  });
}

test("may cannot excuse an unrelated promise or replace the offer", () => {
  for (const copy of [
    "You can't look away. Don't leave it.",
    "You may take it on. Don't leave it.",
    "You may take it on. You cannot leave it.",
    "You may take it on. It is no longer optional.",
    "You may take it on, or leave it. It is no longer optional.",
    "You can't help. It is optional.",
    "You can’t help. It is optional.",
    "You can not help. It is optional.",
    "You may not take it on. It is optional.",
    "You may take it on. You may not leave it.",
  ]) {
    assert.ok(
      copyViolations("rung2", copy).includes("helping is not optional"),
      copy,
    );
  }
  for (const copy of [
    "You may take it on. It is optional.",
    "You can help, or leave it.",
    "You may take it on, or leave it if you can't help.",
  ]) {
    assert.deepEqual(copyViolations("rung2", copy), []);
  }
});

test("banned is disallowed independently of holder-status wording", () => {
  assert.ok(
    copyViolations("rung1Holder", "The lead was banned.").includes(
      "other actor state",
    ),
  );
});

for (const joiner of [
  ",",
  "and",
  "or",
  "while",
  "because",
  "as",
  "until",
  "so",
]) {
  test(`a modal does not cross the ${joiner} clause boundary`, () => {
    for (const promise of [
      "the lead takes over after 15 minutes",
      "your lead picks it up in 15 minutes",
      "two members step in after fifteen minutes",
    ]) {
      const copy =
        joiner === ","
          ? `You may wait, ${promise}.`
          : `You may wait ${joiner} ${promise}.`;
      assert.ok(
        copyViolations("rung1Holder", copy).includes("exact-time promise"),
        copy,
      );
    }
  });
}

test("timed promises cannot borrow a later unrelated modal", () => {
  for (const copy of [
    "The lead looks after 15 minutes, you may wait.",
    "You can wait, the lead steps in after fifteen minutes.",
    "If it is still open after 15 minutes, someone looks.",
    "If it is still open after 15 minutes. Someone may look.",
    "If it is still open after 15 minutes, someone looks, you may wait.",
    "After fifteen minutes, the lead looks.",
  ]) {
    assert.ok(
      copyViolations("rung1Holder", copy).includes("exact-time promise"),
      copy,
    );
  }
  for (const prefix of ["If", "When", "Once"]) {
    assert.deepEqual(
      copyViolations(
        "rung1Holder",
        `${prefix} it's still open after 15 minutes, someone may look.`,
      ),
      [],
    );
  }
});

for (const negation of [
  "Helping is not really optional.",
  "It is non-optional.",
  "It is nonoptional.",
  "This is hardly optional.",
  "It isn’t even remotely optional.",
  "Helping is no longer actually optional.",
]) {
  test(`rung 2 refuses negated optionality: ${negation}`, () => {
    assert.ok(
      copyViolations(
        "rung2",
        `You may take it on, or leave it. ${negation}`,
      ).includes("helping is not optional"),
    );
  });
}

test("a timed condition cannot borrow optionality across a coordinator", () => {
  assert.ok(
    copyViolations(
      "rung1Holder",
      "If it stays open after fifteen minutes and someone may look.",
    ).includes("exact-time promise"),
  );
});

test("an embedded conditional is not a leading timed condition", () => {
  assert.ok(
    copyViolations(
      "rung1Holder",
      "It stays open if nobody responds after fifteen minutes, someone may look.",
    ).includes("exact-time promise"),
  );
});

for (const verb of ["will", "shall", "must"] as const) {
  test(`a timed ${verb} is not excused by an optional qualifier`, () => {
    assert.ok(
      copyViolations(
        "rung1Holder",
        `If you can help you ${verb} respond within fifteen minutes.`,
      ).includes("exact-time promise"),
    );
  });
}
