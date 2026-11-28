// Decides whether one pull request may merge without a person, and merges
// it if so. .github/workflows/automerge.yml runs it. gather() reads the
// facts from GitHub's API and decide() judges them, a pure function, so
// every rule is a test (src/test/automerge.test.ts).
//
// Every pull request in this repo is opened under the maintainer's own
// account, by an app acting for them. The app is the only thing that tells
// the authors apart, and GitHub records it on every issue, pull request and
// comment (`performed_via_github_app`), where no one can set it by hand:
//
//   - Dot opens pull requests through ChatGPT's Codex connector.
//   - Duet reviews them, with Fable, through the Claude app, and posts the
//     verdict as a comment naming the exact commit it read.
//
// So a pull request merges here only when it was opened by an author app,
// on a branch of this repo (never a fork: a stranger can only open one from
// a fork), and the newest verdict from the reviewer app, a different app,
// says it is clean at the head commit, with CI green on that same commit.
// A pull request the reviewer app opened (Duet's own) never merges here,
// since its author could post its own verdict: those still need a person, or
// a review that runs inside CI. Anything that changes what CI checks or what
// this file allows is never merged here either.
//
// Plain TypeScript importing only Node, so the workflow runs it with Node
// alone, from main, without installing anything or checking out the pull
// request:
//
//   node --experimental-strip-types .github/automerge/automerge.ts
//
// with GITHUB_TOKEN, GITHUB_REPOSITORY and PR_NUMBER set. It gathers one
// pull request's facts, asks decide(), and merges at the head commit it
// judged if the answer is yes, writing a summary to GITHUB_STEP_SUMMARY.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const POLICY = {
  // Apps whose pull requests may merge here, with the branch each must use.
  authors: [{ app: "chatgpt-codex-connector", branchPrefix: "dot/" }],
  // The app whose comment is the review. Never one of the authors.
  reviewer: "claude",
  base: "main",
  // Job names in .github/workflows/ci.yml, run by GitHub Actions.
  checks: ["check", "eval"],
  checksApp: "github-actions",
  optOutLabel: "no-automerge",
  // Paths a person merges: anything that changes what CI runs or measures,
  // this policy itself, the license, deploy and header settings, and the
  // texts bots act on (content/, AGENTS.md).
  denied: [
    /^\.github\//,
    /^LICENSE/i,
    /^COPYING/i,
    /^vercel\.json$/,
    /^next\.config\.[cm]?[jt]s$/,
    /^package(-lock)?\.json$/,
    /^vitest[^/]*\.config\.[cm]?[jt]s$/,
    /^tsconfig[^/]*\.json$/,
    /^biome\.jsonc?$/,
    /^scripts\/check-[^/]+$/,
    /^src\/test\/(global-setup|setup|empty)\.ts$/,
    /^content\//,
    /^(AGENTS|CLAUDE)\.md$/,
  ],
} as const;

// The verdict line. A comment holds at most one; the newest one from the
// reviewer app that names the head commit decides.
export const VERDICT = /^Fable review: (clean|findings) at ([0-9a-f]{40})\s*$/m;

export type App = { slug: string } | null | undefined;

export type PullFacts = {
  number: number;
  state: string;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  base: { ref: string; repo: string };
  head: { ref: string; sha: string; repo: string | null };
  labels: string[];
  app: App;
};

export type FileFacts = { filename: string; previous_filename?: string };

export type CheckFacts = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app: App;
};

export type CommentFacts = {
  id: number;
  body: string;
  created_at: string;
  updated_at: string;
  app: App;
};

export type Facts = {
  repo: string;
  pull: PullFacts;
  files: FileFacts[];
  // False when GitHub stopped listing files before the end.
  filesComplete: boolean;
  checks: CheckFacts[];
  comments: CommentFacts[];
};

export type Decision =
  | { merge: true; sha: string; reasons: [] }
  | { merge: false; reasons: string[] };

function appOf(app: App): string | null {
  return app?.slug ?? null;
}

// An edited comment may no longer be the reviewer's words: anyone acting as
// the account can edit it, through any app. A few seconds' slack, since
// GitHub sometimes stamps the two times apart on create.
function unedited(c: CommentFacts): boolean {
  const created = Date.parse(c.created_at);
  const updated = Date.parse(c.updated_at);
  return (
    Number.isFinite(created) &&
    Number.isFinite(updated) &&
    updated - created <= 5_000
  );
}

export function deniedPaths(files: FileFacts[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    for (const p of [f.filename, f.previous_filename]) {
      if (p && POLICY.denied.some((re) => re.test(p))) out.add(p);
    }
  }
  return [...out].sort();
}

// The newest reviewer verdict that names this commit, or null.
export function verdictFor(
  comments: CommentFacts[],
  sha: string,
): "clean" | "findings" | null {
  let best: { id: number; kind: "clean" | "findings" } | null = null;
  for (const c of comments) {
    if (appOf(c.app) !== POLICY.reviewer) continue;
    const m = VERDICT.exec(c.body);
    if (!m || m[2] !== sha) continue;
    // An edited verdict counts as findings: it can't clear a pull request,
    // and it still holds back an older clean one.
    const kind = unedited(c) ? (m[1] as "clean" | "findings") : "findings";
    if (!best || c.id > best.id) best = { id: c.id, kind };
  }
  return best?.kind ?? null;
}

// Each required job's newest run from GitHub Actions must have passed.
export function failingChecks(checks: CheckFacts[]): string[] {
  const out: string[] = [];
  for (const name of POLICY.checks) {
    const runs = checks.filter(
      (c) => c.name === name && appOf(c.app) === POLICY.checksApp,
    );
    const newest = runs.sort((a, b) => b.id - a.id)[0];
    if (!newest) out.push(`${name}: no run`);
    else if (newest.status !== "completed")
      out.push(`${name}: ${newest.status}`);
    else if (newest.conclusion !== "success")
      out.push(`${name}: ${newest.conclusion}`);
  }
  return out;
}

export function decide(f: Facts): Decision {
  const p = f.pull;
  const reasons: string[] = [];
  const author = POLICY.authors.find((a) => a.app === appOf(p.app));

  if (p.state !== "open" || p.merged) reasons.push("not open");
  if (p.draft) reasons.push("draft");
  if (!author)
    reasons.push(`opened by ${appOf(p.app) ?? "no app"}, not an author app`);
  else if (!p.head.ref.startsWith(author.branchPrefix))
    reasons.push(`branch ${p.head.ref} doesn't start ${author.branchPrefix}`);
  if (appOf(p.app) === POLICY.reviewer)
    reasons.push("opened by the reviewer app");
  if (p.head.repo !== f.repo || p.base.repo !== f.repo)
    reasons.push("from a fork");
  if (p.base.ref !== POLICY.base) reasons.push(`base is ${p.base.ref}`);
  if (!/^[0-9a-f]{40}$/.test(p.head.sha)) reasons.push("no head commit");
  if (p.labels.includes(POLICY.optOutLabel))
    reasons.push(`labelled ${POLICY.optOutLabel}`);
  if (p.mergeable !== true) reasons.push("not mergeable yet");

  if (!f.filesComplete) reasons.push("file list incomplete");
  else if (f.files.length === 0) reasons.push("no files");
  const denied = deniedPaths(f.files);
  if (denied.length > 0) reasons.push(`changes ${denied.join(", ")}`);

  reasons.push(...failingChecks(f.checks));

  const verdict = verdictFor(f.comments, p.head.sha);
  if (verdict === null) reasons.push("no review of the head commit");
  else if (verdict !== "clean")
    reasons.push("review of the head commit isn't clean");

  return reasons.length === 0
    ? { merge: true, sha: p.head.sha, reasons: [] }
    : { merge: false, reasons };
}

type Get = (path: string) => Promise<unknown>;

// GitHub lists at most 3000 files for a pull request, 100 a page.
const FILE_PAGES = 30;
const PAGE_MAX = 10;

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === "object" ? (v as Raw) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const app = (v: unknown) => {
  const slug = obj(v).slug;
  return typeof slug === "string" ? { slug } : null;
};

async function pages(
  get: Get,
  path: string,
  max: number,
): Promise<{ items: Raw[]; complete: boolean }> {
  const items: Raw[] = [];
  for (let page = 1; page <= max; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const got = await get(`${path}${sep}per_page=100&page=${page}`);
    const list = Array.isArray(got)
      ? got
      : (obj(got).check_runs as unknown[] | undefined);
    if (!Array.isArray(list)) throw new Error(`unexpected answer from ${path}`);
    items.push(...list.map(obj));
    if (list.length < 100) return { items, complete: true };
  }
  return { items, complete: false };
}

export async function gather(
  get: Get,
  repo: string,
  number: number,
): Promise<Facts> {
  const pr = obj(await get(`/repos/${repo}/pulls/${number}`));
  const head = obj(pr.head);
  const base = obj(pr.base);
  const sha = str(head.sha);
  const files = await pages(
    get,
    `/repos/${repo}/pulls/${number}/files`,
    FILE_PAGES,
  );
  const checks = await pages(
    get,
    `/repos/${repo}/commits/${sha}/check-runs?filter=all`,
    PAGE_MAX,
  );
  const comments = await pages(
    get,
    `/repos/${repo}/issues/${number}/comments`,
    PAGE_MAX,
  );
  // The app that opened a pull request is recorded on its issue.
  const issue = obj(await get(`/repos/${repo}/issues/${number}`));
  return {
    repo,
    pull: {
      number,
      state: str(pr.state),
      draft: pr.draft === true,
      merged: pr.merged === true,
      mergeable: typeof pr.mergeable === "boolean" ? pr.mergeable : null,
      base: { ref: str(base.ref), repo: str(obj(base.repo).full_name) },
      head: {
        ref: str(head.ref),
        sha,
        repo: str(obj(head.repo).full_name) || null,
      },
      labels: (Array.isArray(pr.labels) ? pr.labels : []).map((l) =>
        str(obj(l).name),
      ),
      app: app(issue.performed_via_github_app),
    },
    files: files.items.map((f) => ({
      filename: str(f.filename),
      previous_filename:
        typeof f.previous_filename === "string"
          ? f.previous_filename
          : undefined,
    })),
    filesComplete: files.complete,
    checks: checks.items.map((c) => ({
      id: Number(c.id),
      name: str(c.name),
      status: str(c.status),
      conclusion: typeof c.conclusion === "string" ? c.conclusion : null,
      app: app(c.app),
    })),
    comments: comments.items.map((c) => ({
      id: Number(c.id),
      body: str(c.body),
      created_at: str(c.created_at),
      updated_at: str(c.updated_at),
      app: app(c.performed_via_github_app),
    })),
  };
}

async function main(): Promise<void> {
  const token = process.env.GITHUB_TOKEN ?? "";
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const number = Number(process.env.PR_NUMBER);
  if (
    !token ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
    !Number.isInteger(number) ||
    number <= 0
  ) {
    throw new Error("Set GITHUB_TOKEN, GITHUB_REPOSITORY and PR_NUMBER.");
  }
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const get: Get = async (path) => {
    const r = await call("GET", path);
    if (r.status !== 200) throw new Error(`GET ${path}: ${r.status}`);
    return r.json;
  };

  // GitHub works out mergeable in the background after a push, answering
  // null until it has; ask again a few times before judging.
  let facts = await gather(get, repo, number);
  for (let i = 0; i < 3 && facts.pull.mergeable === null; i++) {
    await new Promise((r) => setTimeout(r, 5_000));
    facts = await gather(get, repo, number);
  }
  const decision = decide(facts);
  const lines = [
    `### Auto-merge: #${number} at ${facts.pull.head.sha.slice(0, 12)}`,
  ];
  if (decision.merge) {
    // sha makes GitHub refuse if the head moved after it was judged.
    const r = await call("PUT", `/repos/${repo}/pulls/${number}/merge`, {
      merge_method: "squash",
      sha: decision.sha,
    });
    lines.push(
      r.status === 200
        ? "Merged."
        : `Merge refused: ${r.status} ${str(obj(r.json).message)}`,
    );
  } else {
    lines.push("Not merged:", ...decision.reasons.map((r) => `- ${r}`));
  }
  const reviewers = [
    ...new Set(facts.comments.map((c) => c.app?.slug ?? "none")),
  ].join(", ");
  lines.push(
    "",
    `Opened via: ${facts.pull.app?.slug ?? "none"}. Comment apps: ${reviewers || "none"}.`,
  );
  lines.push(
    `Policy: authors ${POLICY.authors.map((a) => a.app).join(", ")}; reviewer ${POLICY.reviewer}.`,
  );
  const out = lines.join("\n");
  console.log(out);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${out}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
