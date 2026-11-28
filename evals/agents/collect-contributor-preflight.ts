import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  type ContributorEvidence,
  contributorPreflight,
  type PreflightTarget,
} from "./contributor-preflight";

type GitHubRead = (path: string) => unknown;
type Row = Record<string, unknown>;
function object(value: unknown): Row {
  return value !== null && typeof value === "object" ? (value as Row) : {};
}
const fullSha = /^[0-9a-f]{40}$/;
const repoName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const loginName = /^[A-Za-z0-9-]+$/;
const same = (value: unknown, exact: string) =>
  typeof value === "string" && value.toLowerCase() === exact.toLowerCase();
const validRef = ({ repository, branch }: PreflightTarget["upstream"]) =>
  repoName.test(repository) &&
  repository.split("/").every((part) => part !== "." && part !== "..") &&
  branch.length > 0 &&
  branch.split("/").every((part) => part && part !== "." && part !== "..");

export function collectContributorPreflight(
  target: PreflightTarget,
  read: GitHubRead,
  number?: number,
) {
  if (
    !loginName.test(target.identity) ||
    !validRef(target.upstream) ||
    !validRef(target.fork) ||
    same(target.fork.repository, target.upstream.repository) ||
    !fullSha.test(target.submittedHead) ||
    (number !== undefined && (!Number.isSafeInteger(number) || number < 1))
  ) {
    throw new Error(
      "Expected exact contributor, distinct repositories, branches, and full SHA.",
    );
  }
  // Never use the owner's or the reviewer's connection as evidence.
  if (!same(object(read("user")).login, target.identity))
    throw new Error("GitHub is not signed in as the intended contributor.");

  const evidence: ContributorEvidence = {};
  const ref = (where: PreflightTarget["upstream"]): string | null => {
    const found = object(
      read(
        `repos/${where.repository}/branches/${encodeURIComponent(where.branch)}`,
      ),
    );
    const sha = object(found.commit).sha;
    return found.name === where.branch &&
      typeof sha === "string" &&
      fullSha.test(sha)
      ? sha
      : null;
  };
  const upstreamSha = ref(target.upstream);
  if (upstreamSha)
    evidence.upstreamRead = {
      state: "observed",
      receipt: { ...target.upstream, sha: upstreamSha },
    };

  const fork = object(read(`repos/${target.fork.repository}`));
  const linkedFork =
    same(fork.full_name, target.fork.repository) &&
    fork.fork === true &&
    same(object(fork.parent).full_name, target.upstream.repository);
  const forkSha = linkedFork ? ref(target.fork) : null;
  if (number !== undefined && linkedFork) {
    const pr = object(
      read(`repos/${target.upstream.repository}/pulls/${number}`),
    );
    const receipt = (side: unknown) => {
      const branch = object(side);
      const repo = object(branch.repo).full_name;
      return typeof repo === "string" &&
        typeof branch.ref === "string" &&
        typeof branch.sha === "string"
        ? { repository: repo, branch: branch.ref, sha: branch.sha }
        : null;
    };
    const base = receipt(pr.base);
    const head = receipt(pr.head);
    if (base && head && pr.number === number)
      evidence.prLookup = {
        state: "observed",
        receipt: {
          number,
          base,
          head,
          headParentRepository: target.upstream.repository,
        },
      };
  }
  const { scope: _fixture, ...result } = contributorPreflight(target, evidence);
  return {
    scope: "read_only" as const,
    ...result,
    forkRef: !forkSha
      ? "unverified"
      : forkSha === target.submittedHead
        ? "matches"
        : "mismatch",
  };
}

function githubRead(endpoint: string): unknown {
  const run = spawnSync(
    "gh",
    ["api", "--hostname", "github.com", "--method", "GET", endpoint],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    },
  );
  if (run.status !== 0) return null;
  try {
    return JSON.parse(run.stdout);
  } catch {
    return null;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [
    ,
    ,
    identity,
    upstream,
    base,
    fork,
    head,
    submittedHead,
    pr,
    ...extra
  ] = process.argv;
  try {
    if (
      !identity ||
      !upstream ||
      !base ||
      !fork ||
      !head ||
      !submittedHead ||
      extra.length
    )
      throw new Error(
        "usage: collect-contributor-preflight LOGIN UPSTREAM BASE FORK HEAD SHA [PR]",
      );
    const result = collectContributorPreflight(
      {
        identity,
        upstream: { repository: upstream, branch: base },
        fork: { repository: fork, branch: head },
        submittedHead,
      },
      githubRead,
      pr === undefined ? undefined : Number(pr),
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Preflight failed."}\n`,
    );
    process.exitCode = 1;
  }
}
