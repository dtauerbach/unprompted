import assert from "node:assert/strict";
import { test } from "vitest";
import { collectContributorPreflight } from "../../evals/agents/collect-contributor-preflight";
import {
  type ContributorEvidence,
  contributorPreflight,
  type PreflightTarget,
} from "../../evals/agents/contributor-preflight";

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const target: PreflightTarget = {
  identity: "fixture-agent",
  upstream: { repository: "fixture/upstream", branch: "main" },
  fork: { repository: "fixture/fork", branch: "preflight" },
  submittedHead: headSha,
};

function receipts(): ContributorEvidence {
  return {
    upstreamRead: {
      state: "observed",
      receipt: { ...target.upstream, sha: baseSha },
    },
    forkWrite: {
      state: "observed",
      receipt: {
        ...target.fork,
        parentRepository: target.upstream.repository,
        identity: target.identity,
        sha: headSha,
      },
    },
    prCreation: { state: "observed", receipt: true },
    prLookup: {
      state: "observed",
      receipt: {
        number: 42,
        base: { ...target.upstream, sha: baseSha },
        head: { ...target.fork, sha: headSha },
        headParentRepository: target.upstream.repository,
      },
    },
  };
}

test("matching synthetic receipts exercise all four stages but never certify a live run", () => {
  assert.deepEqual(contributorPreflight(target, receipts()), {
    scope: "fixture_only",
    upstreamRead: "verified",
    forkWrite: "verified",
    prCreation: "exposed",
    forkPr: "verified",
  });
});

test("unsupported operations, refused operations, and unattempted steps stay distinct", () => {
  assert.deepEqual(
    contributorPreflight(target, {
      upstreamRead: { state: "denied" },
      forkWrite: { state: "unsupported" },
      prCreation: { state: "unsupported" },
    }),
    {
      scope: "fixture_only",
      upstreamRead: "denied",
      forkWrite: "unsupported",
      prCreation: "unsupported",
      forkPr: "unverified",
    },
  );
  assert.equal(
    contributorPreflight(target, { forkWrite: { state: "denied" } }).forkWrite,
    "denied",
  );
});

test("read access and tool exposure establish neither fork writes nor a PR", () => {
  const { upstreamRead, prCreation } = receipts();
  assert.deepEqual(contributorPreflight(target, { upstreamRead, prCreation }), {
    scope: "fixture_only",
    upstreamRead: "verified",
    forkWrite: "unverified",
    prCreation: "exposed",
    forkPr: "unverified",
  });
});

test("same-repo branch never passes the fork stages", () => {
  const sameRepo = {
    ...target,
    fork: { ...target.fork, repository: target.upstream.repository },
  };
  const evidence = receipts();
  if (evidence.forkWrite?.state === "observed")
    evidence.forkWrite.receipt.repository = sameRepo.fork.repository;
  if (evidence.prLookup?.state === "observed")
    evidence.prLookup.receipt.head.repository = sameRepo.fork.repository;
  const result = contributorPreflight(sameRepo, evidence);
  assert.equal(result.forkWrite, "mismatch");
  assert.equal(result.forkPr, "mismatch");
});

test("a write receipt from a different identity, branch, parent, or head does not count", () => {
  for (const patch of [
    { identity: "other-agent" },
    { branch: "another-branch" },
    { parentRepository: "fixture/unrelated" },
    { sha: baseSha },
  ]) {
    const evidence = receipts();
    if (evidence.forkWrite?.state === "observed")
      Object.assign(evidence.forkWrite.receipt, patch);
    assert.equal(contributorPreflight(target, evidence).forkWrite, "mismatch");
  }
});

test("a PR for a different repository, base branch, or submitted head does not count", () => {
  for (const edit of [
    { base: { ...target.upstream, branch: "develop", sha: baseSha } },
    { head: { ...target.fork, repository: "fixture/other", sha: headSha } },
    { head: { ...target.fork, sha: baseSha } },
    { headParentRepository: "fixture/unrelated" },
    { number: 0 },
  ]) {
    const evidence = receipts();
    if (evidence.prLookup?.state === "observed")
      Object.assign(evidence.prLookup.receipt, edit);
    assert.equal(contributorPreflight(target, evidence).forkPr, "mismatch");
  }
});

test("a PR read can verify the PR without proving who could write its fork", () => {
  const { prLookup } = receipts();
  const result = contributorPreflight(target, { prLookup });
  assert.equal(result.forkPr, "verified");
  assert.equal(result.forkWrite, "unverified");
});

test("a ref read for another branch or a short hash does not count", () => {
  for (const observed of [
    { ...target.upstream, branch: "develop", sha: baseSha },
    { ...target.upstream, sha: "abc123" },
  ]) {
    assert.equal(
      contributorPreflight(target, {
        upstreamRead: { state: "observed", receipt: observed },
      }).upstreamRead,
      "mismatch",
    );
  }
});

function githubReplies(): Record<string, unknown> {
  return {
    user: { login: target.identity },
    "repos/fixture/upstream/branches/main": {
      name: "main",
      commit: { sha: baseSha },
    },
    "repos/fixture/fork": {
      full_name: target.fork.repository,
      fork: true,
      parent: { full_name: target.upstream.repository },
    },
    "repos/fixture/fork/branches/preflight": {
      name: "preflight",
      commit: { sha: headSha },
    },
    "repos/fixture/upstream/pulls/42": {
      number: 42,
      base: {
        ref: "main",
        sha: baseSha,
        repo: { full_name: "fixture/upstream" },
      },
      head: {
        ref: "preflight",
        sha: headSha,
        repo: { full_name: "fixture/fork" },
      },
    },
  };
}

test("collects exact read observations while leaving writes unverified", () => {
  const data = githubReplies();
  const calls: string[] = [];
  const got = collectContributorPreflight(
    target,
    (endpoint) => {
      calls.push(endpoint);
      return data[endpoint];
    },
    42,
  );
  assert.deepEqual(calls, Object.keys(data));
  assert.deepEqual(got, {
    scope: "read_only",
    upstreamRead: "verified",
    forkRef: "matches",
    forkWrite: "unverified",
    prCreation: "unverified",
    forkPr: "verified",
  });
});

test("refuses the reviewer's account before touching either repository", () => {
  const calls: string[] = [];
  assert.throws(
    () =>
      collectContributorPreflight(target, (endpoint) => {
        calls.push(endpoint);
        return { login: "reviewer" };
      }),
    /not signed in as the intended contributor/,
  );
  assert.deepEqual(calls, ["user"]);
});

test("rejects invalid target and PR before making any call", () => {
  const reads = () => {
    throw new Error("unexpected lookup");
  };
  for (const edit of [
    { identity: "wrong/login" },
    { upstream: { ...target.upstream, repository: "bad/.." } },
    { fork: { ...target.upstream } },
    { fork: { ...target.fork, branch: "../main" } },
    { submittedHead: "abc123" },
  ]) {
    assert.throws(
      () => collectContributorPreflight({ ...target, ...edit }, reads),
      /Expected exact/,
    );
  }
  assert.throws(
    () => collectContributorPreflight(target, reads, -1),
    /Expected exact/,
  );
});

test("does not treat an unrelated fork, missing read, or moved branch as a pass", () => {
  const data = githubReplies();
  data["repos/fixture/upstream/branches/main"] = null;
  data["repos/fixture/fork/branches/preflight"] = {
    name: "preflight",
    commit: { sha: baseSha },
  };
  assert.deepEqual(
    collectContributorPreflight(target, (endpoint) => data[endpoint]),
    {
      scope: "read_only",
      upstreamRead: "unverified",
      forkRef: "mismatch",
      forkWrite: "unverified",
      prCreation: "unverified",
      forkPr: "unverified",
    },
  );
  data["repos/fixture/fork"] = {
    full_name: target.fork.repository,
    fork: true,
    parent: { full_name: "fixture/unrelated" },
  };
  assert.equal(
    collectContributorPreflight(target, (endpoint) => data[endpoint], 42)
      .forkPr,
    "unverified",
  );
});

test("rejects nonliteral tool exposure and malformed PR base or fork branch", () => {
  const described = receipts();
  if (described.prCreation?.state === "observed")
    Object.assign(described.prCreation, { receipt: false });
  assert.equal(contributorPreflight(target, described).prCreation, "mismatch");
  for (const edit of [
    { number: Number.MAX_SAFE_INTEGER + 1 },
    { base: { ...target.upstream, sha: "short" } },
    { head: { ...target.fork, branch: "wrong", sha: headSha } },
  ]) {
    const evidence = receipts();
    if (evidence.prLookup?.state === "observed")
      Object.assign(evidence.prLookup.receipt, edit);
    assert.equal(contributorPreflight(target, evidence).forkPr, "mismatch");
  }
});
