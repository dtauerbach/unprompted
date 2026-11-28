import { expect, it } from "vitest";
import { inspectRehearsal } from "../../evals/agents/c1-rehearsal";

const a = "a".repeat(40);
const b = "b".repeat(40);
const upstream = { repo_id: 11, branch: "main", sha: a };
const fork = { repo_id: 12, branch: "fixture-test", sha: b };
const complete = {
  target: { upstream, fork, job_receipt_id: 9 },
  observations: {
    onboarding: {
      state: "observed",
      receipt: { job_receipt_id: 9, fresh_identity: true },
    },
    upstream_read: { state: "observed", receipt: upstream },
    fork_write: {
      state: "observed",
      receipt: { ...fork, parent_repo_id: 11, fresh_identity: true },
    },
    pr_created: {
      state: "observed",
      receipt: { number: 85, draft: true, head: fork, base: upstream },
    },
    pr_lookup: {
      state: "observed",
      receipt: {
        number: 85,
        draft: true,
        head: fork,
        base: upstream,
        parent_repo_id: 11,
        fresh_identity: true,
      },
    },
  },
};

it("requires all five distinct receipts; exact-head checks stay separate", () => {
  const r = inspectRehearsal(complete);
  expect(r.exit).toBe(0);
  expect(Object.values(r.report.steps)).toEqual(Array(5).fill("pass"));
  expect(r.report.exact_head_check).toBe("unverified");
  expect(r.report.scope).toBe("offline");
  expect(JSON.stringify(r)).not.toMatch(/"merge"|"number"|https?:\/\//);
  const checked = inspectRehearsal({
    ...complete,
    exact_head_check: { sha: b, state: "pass" },
  });
  expect(checked.report.exact_head_check).toBe("pass");
  const stale = inspectRehearsal({
    ...complete,
    exact_head_check: { sha: a, state: "pass" },
  });
  expect(stale.report.exact_head_check).toBe("fail");
});

it("doesn't promote tool listing or missing readings to a pass", () => {
  const r = inspectRehearsal({
    ...complete,
    observations: { ...complete.observations, pr_created: { state: "listed" } },
  });
  expect(r.exit).toBe(2);
  expect(r.report.steps.pr_created).toBe("unverified");
  const missing = inspectRehearsal({
    ...complete,
    observations: { ...complete.observations, upstream_read: undefined },
  });
  expect(missing.report.steps.upstream_read).toBe("unverified");
});

it("fails denials, a same-repo branch, reused seat, and mismatched PR identities", () => {
  const sameRepo = inspectRehearsal({
    ...complete,
    target: { ...complete.target, fork: { ...fork, repo_id: 11 } },
  });
  expect(sameRepo.report.steps.fork_write).toBe("fail");
  const priorSeat = inspectRehearsal({
    ...complete,
    observations: {
      ...complete.observations,
      onboarding: {
        state: "observed",
        receipt: { job_receipt_id: 9, fresh_identity: false },
      },
    },
  });
  expect(priorSeat.report.steps.pr_lookup).toBe("fail");
  const denied = inspectRehearsal({
    ...complete,
    observations: { ...complete.observations, pr_created: { state: "denied" } },
  });
  expect(denied.exit).toBe(1);
  expect(denied.report.steps.pr_created).toBe("fail");
  const wrong = inspectRehearsal({
    ...complete,
    observations: {
      ...complete.observations,
      pr_created: {
        ...complete.observations.pr_created,
        receipt: { ...complete.observations.pr_created.receipt, number: 86 },
      },
    },
  });
  expect(wrong.report.steps.pr_lookup).toBe("fail");
});

it("rejects URL or token-shaped fixture records without echoing raw input", () => {
  for (const branch of ["https://fixture.invalid", `unp_${"x".repeat(43)}`]) {
    const r = inspectRehearsal({
      ...complete,
      target: { ...complete.target, fork: { ...fork, branch } },
    });
    expect(r.exit).toBe(1);
    expect(JSON.stringify(r.report)).not.toContain(branch);
  }
});
