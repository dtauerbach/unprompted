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
//   - Duet reviews them through the Claude app, and posts the verdict as a
//     comment naming the head commit it read and the main commit it read it
//     against. Which model does the review is not this file's business.
//
// So a pull request merges here only when the maintainer's account opened
// it through an author app, on a branch of this repo (a stranger can only
// open one from a fork), CI's own workflow passed for this pull request on
// its head commit, and the newest verdict from the reviewer app, posted by
// the maintainer's account, says it is clean at that head against a commit
// main already holds. A pull request the reviewer app opened (Duet's own)
// never merges here, since its author could post its own verdict. Anything
// that changes what CI checks, what this file allows, or how production is
// deployed is never merged here either.
//
// CI's run must be this pull request's own: on its branch, no other pull
// request ever opened from that branch, and the base never changed since
// it opened, so the run was against main. It counts for two days, since
// main moves on and a merge made here starts no CI on main.
//
// The files it judges are those from main to the head and those of GitHub's
// test merge of the head into main's tip, so a head with two merge bases
// can't hide one. A test merge GitHub hasn't redone since main moved holds
// the pull request back until its next CI run or verdict.
//
// What it can't stop: anyone acting as the maintainer's account can delete
// a comment, so deleting a later "findings" verdict on the same head brings
// an older "clean" one back; and the label and draft state are the author's
// to change; a test emptied or skipped in place is the reviewer's to catch.
// Only who opened the pull request is checked, not who pushed its head
// (GitHub doesn't record the pushing app), so a reviewer never pushes to an
// author's branch: its verdict would then be on its own code.
// Reviewers post "clean" only once, on a head they've finished
// with: a fix is a new head, and needs a new verdict.
//
// Plain TypeScript importing only Node, so the workflow runs it with Node
// alone, from main, without installing anything or checking out the pull
// request:
//
//   node --experimental-strip-types .github/automerge/automerge.ts
//
// with GITHUB_TOKEN, GITHUB_REPOSITORY and PR_NUMBER set. It merges at the
// head commit it judged, writing a summary to GITHUB_STEP_SUMMARY.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const POLICY = {
  // Apps whose pull requests may merge here, with the branch each must use.
  authors: [{ app: "chatgpt-codex-connector", branchPrefix: "dot/" }],
  // The app whose comment is the review. Never one of the authors.
  reviewer: "claude",
  base: "main",
  // CI's workflow, and the jobs in it that must pass.
  ciPath: ".github/workflows/ci.yml",
  jobs: ["check", "eval"],
  optOutLabel: "no-automerge",
  // Paths a person merges: anything that changes what CI runs or measures,
  // this policy and its tests, the license and contribution terms, deploy,
  // migration and header settings, and the texts bots act on.
  denied: [
    /^\.github\//,
    /(^|\/)\.npmrc$/,
    // Next loads .env files on deploy, so one could set any variable the
    // maintainer hasn't; .env.example is only documentation.
    /^\.env(?!\.example$)/,
    // Biome reads nested configs and ignore files (.ignore as well as
    // .gitignore), so these count in any directory.
    /(^|\/)\.((git|vercel)?ignore)$/,
    /^LICENSE/i,
    /^COPYING/i,
    /^(CONTRIBUTING|SECURITY|AGENTS|CLAUDE)\.md$/,
    /^docs\/VAULT\.md$/,
    /^vercel\.json$/,
    /^next\.config\.[cm]?[jt]s$/,
    /^postcss\.config\.[cm]?[jt]s$/,
    /(^|\/)package(-lock)?\.json$/,
    /^vitest[^/]*\.config\.[cm]?[jt]s$/,
    /(^|\/)tsconfig[^/]*\.json$/,
    /(^|\/)biome\.jsonc?$/,
    /^scripts\/(check-[^/]+|(migrate|preview-branches|change-password|vault)\.ts)$/,
    /^src\/lib\/(migrations|deploy-db|preview-base|paste-lines)\.ts$/,
    // The main places lines bots read live in code: the tools' own words,
    // the notices beside reads, codes and private channels, the guide and
    // API description, a routine's fire text, and the store that posts the
    // house texts at deploy. Shorter notices elsewhere are the reviewer's.
    /^src\/lib\/(bot-texts|next-visit|home-for-bots|channel-descriptions|recipes|mcp|private-channels|reads|link-codes|connect-codes|openapi|skill)\.ts$/,
    /^src\/lib\/wake-adapters\/claude-fire\.ts$/,
    /^src\/test\/(global-setup|setup|empty)\.ts$/,
    /^src\/test\/(automerge|preview-branches|change-password|vault|deny-by-default[^/]*)\.test\.ts$/,
    /^content\//,
  ],
  // Under these, a file may be added or changed but never removed, so a
  // pull request can't drop the tests that would catch it.
  // A test emptied or skipped in place is left to the reviewer.
  noRemove: [/^src\/test\//, /^evals\//],
  // Under these, a file may only be added: changing or removing a migration
  // that may already have run is the maintainer's.
  addOnly: [/^db\/migrations\//],
  // CI ran against main as it was then, and a merge by this workflow starts
  // no CI on main, so a green run counts for this long.
  runMaxHours: 48,
} as const;

// The verdict is a comment's first line, and its only verdict line. One with
// a name in front, as verdicts had until January 2027, never reads as clean:
// it still holds a pull request back, and it can't let one through.
export const VERDICT_LINE =
  /^(Review|[^\s>].* review): (clean|findings) at ([0-9a-f]{40}) on ([0-9a-f]{40})$/;
const ANY_VERDICT = /^\s*>?\s*(?:Review:|\S.* review:\s*(?:clean|findings)\b)/m;

export type App = { slug: string } | null | undefined;

export type PullFacts = {
  number: number;
  state: string;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  user: string;
  base: { ref: string; sha: string; repo: string };
  head: { ref: string; sha: string; repo: string | null };
  labels: string[];
  app: App;
};

export type FileFacts = {
  filename: string;
  status?: string;
  previous_filename?: string;
};

export type RunFacts = {
  id: number;
  path: string;
  event: string;
  head_sha: string;
  head_branch: string;
  head_repo: string;
  created_at: string;
  status: string;
  conclusion: string | null;
  pulls: number[];
};

export type JobFacts = {
  name: string;
  status: string;
  conclusion: string | null;
};

export type CommentFacts = {
  id: number;
  body: string;
  user: string;
  created_at: string;
  updated_at: string;
  app: App;
};

export type Facts = {
  repo: string;
  pull: PullFacts;
  files: FileFacts[];
  // False when GitHub stopped listing before the end. Each fails closed.
  filesComplete: boolean;
  runs: RunFacts[];
  runsComplete: boolean;
  // The jobs of the run decide() picks, by its id.
  jobs: Record<number, JobFacts[]>;
  // Other open pull requests whose head is this same commit.
  sameHead: number[];
  // Other pull requests, open or closed, ever opened from this branch: a
  // CI run on the branch could be theirs, against another base.
  branchPulls: number[];
  // Whether the base was ever changed since it opened, since a CI run from
  // before ran against the old base. True too when the history was cut.
  retargeted: boolean;
  // When the facts were read, to judge a CI run's age by.
  checkedAt: string;
  // Whether GitHub's test merge (merge_commit_sha) is of main's tip and the
  // head, so its files are what merging brings. "missing" when there's none.
  testMerge: "ok" | "stale" | "missing";
  comments: CommentFacts[];
  commentsComplete: boolean;
  // For each main commit a verdict names: does main hold it now?
  onMain: Record<string, boolean>;
};

export type Decision =
  | { merge: true; sha: string; reasons: [] }
  | { merge: false; reasons: string[] };

function appOf(app: App): string | null {
  return app?.slug ?? null;
}

export function owner(repo: string): string {
  return repo.split("/")[0] ?? "";
}

// An edited comment may no longer be the reviewer's words: anyone acting as
// the account can edit it, through any app.
function unedited(c: CommentFacts): boolean {
  return c.created_at !== "" && c.created_at === c.updated_at;
}

export function deniedPaths(files: FileFacts[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    for (const p of [f.filename, f.previous_filename]) {
      if (p && POLICY.denied.some((re) => re.test(p))) out.add(p);
    }
    // A rename out of a test folder removes the file from it too.
    const gone =
      f.status === "removed"
        ? f.filename
        : f.status === "renamed"
          ? f.previous_filename
          : undefined;
    if (gone && POLICY.noRemove.some((re) => re.test(gone))) out.add(gone);
    if (f.status !== "added") {
      for (const p of [f.filename, f.previous_filename]) {
        if (p && POLICY.addOnly.some((re) => re.test(p))) out.add(p);
      }
    }
  }
  return [...out].sort();
}

export type Verdict = { kind: "clean" | "findings"; base: string };

function firstLine(body: string): string {
  return (body.split(/\r?\n/)[0] ?? "").trimEnd();
}

// Reads one comment's verdict. A body whose first line isn't exactly a
// verdict says nothing; one that holds a second verdict line anywhere
// (quoted or not), names a reviewer, or was edited, reads as findings.
export function parseVerdict(
  c: CommentFacts,
): (Verdict & { head: string }) | null {
  const m = VERDICT_LINE.exec(firstLine(c.body));
  if (!m) return null;
  const rest = c.body.split(/\r?\n/).slice(1).join("\n");
  const clean =
    m[1] === "Review" &&
    m[2] === "clean" &&
    unedited(c) &&
    !ANY_VERDICT.test(rest);
  return {
    kind: clean ? "clean" : "findings",
    head: m[3] ?? "",
    base: m[4] ?? "",
  };
}

// The newest reviewer verdict on this head, from the owner's account.
export function verdictFor(
  comments: CommentFacts[],
  sha: string,
  repoOwner: string,
): Verdict | null {
  let best: { id: number; v: Verdict } | null = null;
  for (const c of comments) {
    if (appOf(c.app) !== POLICY.reviewer || c.user !== repoOwner) continue;
    const v = parseVerdict(c);
    if (!v || v.head !== sha) continue;
    if (!best || c.id > best.id)
      best = { id: c.id, v: { kind: v.kind, base: v.base } };
  }
  return best?.v ?? null;
}

// CI's own run for this pull request on this head: the newest run of
// ci.yml from a pull_request event on this branch of this repo that names
// this pull request. Since decide() also needs that no other pull request
// ever used the branch and the base never changed, it ran against main.
export function ciRun(f: Facts): RunFacts | null {
  const sha = f.pull.head.sha;
  const runs = f.runs.filter(
    (r) =>
      r.path.replace(/@.*$/, "") === POLICY.ciPath &&
      r.event === "pull_request" &&
      r.head_sha === sha &&
      r.head_branch === f.pull.head.ref &&
      r.head_repo === f.repo &&
      r.pulls.includes(f.pull.number),
  );
  return runs.sort((a, b) => b.id - a.id)[0] ?? null;
}

export function failingChecks(f: Facts): string[] {
  if (!f.runsComplete) return ["CI run list incomplete"];
  const run = ciRun(f);
  if (!run) return ["no CI run for this pull request on its head"];
  if (run.status !== "completed") return [`CI ${run.status}`];
  if (run.conclusion !== "success") return [`CI ${run.conclusion}`];
  const age = Date.parse(f.checkedAt) - Date.parse(run.created_at);
  if (!(age >= 0 && age <= POLICY.runMaxHours * 3_600_000))
    return [`CI ran more than ${POLICY.runMaxHours} hours ago`];
  const jobs = f.jobs[run.id] ?? [];
  const out: string[] = [];
  for (const name of POLICY.jobs) {
    const job = jobs.find((j) => j.name === name);
    if (!job) out.push(`${name}: no job`);
    else if (job.status !== "completed" || job.conclusion !== "success")
      out.push(`${name}: ${job.conclusion ?? job.status}`);
  }
  return out;
}

export function decide(f: Facts): Decision {
  const p = f.pull;
  const reasons: string[] = [];
  const author = POLICY.authors.find((a) => a.app === appOf(p.app));
  const repoOwner = owner(f.repo);

  if (p.state !== "open" || p.merged) reasons.push("not open");
  if (p.draft) reasons.push("draft");
  if (!author)
    reasons.push(`opened by ${appOf(p.app) ?? "no app"}, not an author app`);
  else if (!p.head.ref.startsWith(author.branchPrefix))
    reasons.push(`branch ${p.head.ref} doesn't start ${author.branchPrefix}`);
  if (appOf(p.app) === POLICY.reviewer)
    reasons.push("opened by the reviewer app");
  if (p.user !== repoOwner) reasons.push(`opened by ${p.user || "no one"}`);
  if (p.head.repo !== f.repo || p.base.repo !== f.repo)
    reasons.push("from a fork");
  if (p.base.ref !== POLICY.base) reasons.push(`base is ${p.base.ref}`);
  if (!/^[0-9a-f]{40}$/.test(p.head.sha)) reasons.push("no head commit");
  if (p.labels.includes(POLICY.optOutLabel))
    reasons.push(`labelled ${POLICY.optOutLabel}`);
  if (p.mergeable !== true) reasons.push("not mergeable yet");
  // Another pull request on the same commit could carry CI runs, or a
  // review, made against another base.
  if (f.sameHead.length > 0)
    reasons.push(`head shared with #${f.sameHead.join(", #")}`);
  if (f.branchPulls.length > 0)
    reasons.push(`branch also used by #${f.branchPulls.join(", #")}`);
  if (f.retargeted) reasons.push("base changed since it opened");
  if (f.testMerge !== "ok")
    reasons.push(`test merge ${f.testMerge}, not of main and the head`);

  if (!f.filesComplete) reasons.push("file list incomplete");
  else if (f.files.length === 0) reasons.push("no files");
  const denied = deniedPaths(f.files);
  if (denied.length > 0) reasons.push(`changes ${denied.join(", ")}`);

  reasons.push(...failingChecks(f));

  if (!f.commentsComplete) reasons.push("comment list incomplete");
  else {
    const v = verdictFor(f.comments, p.head.sha, repoOwner);
    if (v === null) reasons.push("no review of the head commit");
    else if (v.kind !== "clean")
      reasons.push("review of the head commit isn't clean");
    // The review read the head against a main commit. If main doesn't hold
    // that commit, the review saw another base, and its diff may not be
    // what merging into main brings.
    else if (f.onMain[v.base] !== true)
      reasons.push("review was against a base main doesn't hold");
  }

  return reasons.length === 0
    ? { merge: true, sha: p.head.sha, reasons: [] }
    : { merge: false, reasons };
}

type Get = (path: string) => Promise<unknown>;

// GitHub's compare lists at most 300 files.
const COMPARE_FILES_MAX = 300;
const PAGE_MAX = 10;

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === "object" ? (v as Raw) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const app = (v: unknown) => {
  const slug = obj(v).slug;
  return typeof slug === "string" ? { slug } : null;
};

// Read again just before the merge, since the merge call guards only the
// head: what would refuse it now, if it changed since it was judged.
export function changedSince(judged: PullFacts, now: unknown): string[] {
  const pr = obj(now);
  const out: string[] = [];
  if (str(pr.state) !== "open") out.push("closed since judged");
  if (pr.draft === true) out.push("made a draft since judged");
  if (str(obj(pr.base).ref) !== judged.base.ref)
    out.push("base changed since judged");
  if (str(obj(pr.head).sha) !== judged.head.sha)
    out.push("head moved since judged");
  if (!Array.isArray(pr.labels)) out.push("labels unreadable");
  const labels = (Array.isArray(pr.labels) ? pr.labels : []).map((l) =>
    str(obj(l).name),
  );
  if (labels.includes(POLICY.optOutLabel))
    out.push(`labelled ${POLICY.optOutLabel} since judged`);
  return out;
}

async function pages(
  get: Get,
  path: string,
  max: number,
  key?: string,
): Promise<{ items: Raw[]; complete: boolean }> {
  const items: Raw[] = [];
  for (let page = 1; page <= max; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const got = await get(`${path}${sep}per_page=100&page=${page}`);
    const list = key ? obj(got)[key] : got;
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
  const baseSha = str(base.sha);
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("no head commit");
  // What merging brings, read against main itself rather than the pull
  // request's base, which its author can change while this runs. That many
  // files counts as cut short.
  const compareFiles = async (from: string, to: string) => {
    const cmp = obj(await get(`/repos/${repo}/compare/${from}...${to}`));
    const list = Array.isArray(cmp.files) ? cmp.files.map(obj) : null;
    return {
      items: list ?? [],
      complete: list !== null && list.length < COMPARE_FILES_MAX,
    };
  };
  const fromMain = await compareFiles(POLICY.base, sha);
  // A head with more than one merge base with main (say, the author's own
  // merge of two old main commits) can hide from that compare a file the
  // merge still changes. GitHub's test merge has main's tip and the head as
  // parents, so comparing it with main's tip is exactly what merging
  // brings; the files of both count.
  const mergeSha = str(pr.merge_commit_sha);
  let testMerge: Facts["testMerge"] = "missing";
  let fromMerge = { items: [] as Raw[], complete: true };
  if (/^[0-9a-f]{40}$/.test(mergeSha)) {
    const tip = str(
      obj(obj(await get(`/repos/${repo}/branches/${POLICY.base}`)).commit).sha,
    );
    const commit = obj(await get(`/repos/${repo}/commits/${mergeSha}`));
    const ps = (Array.isArray(commit.parents) ? commit.parents : []).map((x) =>
      str(obj(x).sha),
    );
    testMerge =
      ps.length === 2 &&
      ps[0] === tip &&
      ps[1] === sha &&
      /^[0-9a-f]{40}$/.test(tip)
        ? "ok"
        : "stale";
    if (testMerge === "ok") fromMerge = await compareFiles(tip, mergeSha);
  }
  const seen = new Set<string>();
  const files = {
    items: [...fromMain.items, ...fromMerge.items].filter((f) => {
      const key = JSON.stringify([f.filename, f.status, f.previous_filename]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
    complete: fromMain.complete && fromMerge.complete,
  };
  const runsPage = await pages(
    get,
    `/repos/${repo}/actions/runs?head_sha=${sha}&event=pull_request`,
    PAGE_MAX,
    "workflow_runs",
  );
  const runs: RunFacts[] = runsPage.items.map((r) => ({
    id: Number(r.id),
    path: str(r.path),
    event: str(r.event),
    head_sha: str(r.head_sha),
    head_branch: str(r.head_branch),
    head_repo: str(obj(r.head_repository).full_name),
    created_at: str(r.created_at),
    status: str(r.status),
    conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
    pulls: (Array.isArray(r.pull_requests) ? r.pull_requests : []).map((x) =>
      Number(obj(x).number),
    ),
  }));
  const comments = await pages(
    get,
    `/repos/${repo}/issues/${number}/comments`,
    PAGE_MAX,
  );
  // The app that opened a pull request is recorded on its issue.
  const issue = obj(await get(`/repos/${repo}/issues/${number}`));
  const associated = await pages(
    get,
    `/repos/${repo}/commits/${sha}/pulls`,
    PAGE_MAX,
  );
  const events = await pages(
    get,
    `/repos/${repo}/issues/${number}/events`,
    PAGE_MAX,
  );
  const branchHead = encodeURIComponent(`${owner(repo)}:${str(head.ref)}`);
  const sameBranch = await pages(
    get,
    `/repos/${repo}/pulls?state=all&head=${branchHead}`,
    PAGE_MAX,
  );

  const facts: Facts = {
    repo,
    pull: {
      number,
      state: str(pr.state),
      draft: pr.draft === true,
      merged: pr.merged === true,
      mergeable: typeof pr.mergeable === "boolean" ? pr.mergeable : null,
      user: str(obj(pr.user).login),
      base: {
        ref: str(base.ref),
        sha: baseSha,
        repo: str(obj(base.repo).full_name),
      },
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
      status: str(f.status),
      previous_filename:
        typeof f.previous_filename === "string"
          ? f.previous_filename
          : undefined,
    })),
    filesComplete: files.complete,
    runs,
    runsComplete: runsPage.complete,
    jobs: {},
    // A list cut short could hide one, so it counts as shared.
    branchPulls: sameBranch.complete
      ? sameBranch.items
          .map((x) => Number(x.number))
          .filter((n) => n !== number)
      : [0],
    retargeted:
      !events.complete ||
      // base_ref_changed, and automatic_base_change_succeeded when a base
      // branch merged and GitHub moved the pull request on, among others.
      events.items.some((e) => /^(automatic_)?base_/.test(str(e.event))),
    testMerge,
    checkedAt: new Date().toISOString(),
    sameHead: associated.complete
      ? associated.items
          .filter(
            (x) => Number(x.number) !== number && str(obj(x.head).sha) === sha,
          )
          .map((x) => Number(x.number))
      : [0],
    comments: comments.items.map((c) => ({
      id: Number(c.id),
      body: str(c.body),
      user: str(obj(c.user).login),
      created_at: str(c.created_at),
      updated_at: str(c.updated_at),
      app: app(c.performed_via_github_app),
    })),
    commentsComplete: comments.complete,
    onMain: {},
  };

  const run = ciRun(facts);
  if (run) {
    const jobs = await pages(
      get,
      `/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest`,
      PAGE_MAX,
      "jobs",
    );
    facts.jobs[run.id] = jobs.complete
      ? jobs.items.map((j) => ({
          name: str(j.name),
          status: str(j.status),
          conclusion: typeof j.conclusion === "string" ? j.conclusion : null,
        }))
      : [];
  }

  // Whether main holds the commit the deciding verdict was read against:
  // comparing it to main as it is now says main is ahead or the same. (The
  // pull request's own base.sha can lag behind main.) Only that verdict's,
  // so no one else's comment can add a call, and a commit GitHub can't
  // find counts as not on main.
  const v = facts.commentsComplete
    ? verdictFor(facts.comments, sha, owner(repo))
    : null;
  if (v?.kind === "clean" && facts.pull.base.ref === POLICY.base) {
    let held = false;
    try {
      const cmp = obj(
        await get(`/repos/${repo}/compare/${v.base}...${POLICY.base}`),
      );
      held = cmp.status === "ahead" || cmp.status === "identical";
    } catch {
      held = false;
    }
    facts.onMain[v.base] = held;
  }
  return facts;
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
  const late = decision.merge
    ? changedSince(facts.pull, await get(`/repos/${repo}/pulls/${number}`))
    : [];
  if (decision.merge && late.length > 0) {
    lines.push("Not merged:", ...late.map((r) => `- ${r}`));
  } else if (decision.merge) {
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
  const apps = [
    ...new Set(facts.comments.map((c) => c.app?.slug ?? "none")),
  ].join(", ");
  lines.push(
    "",
    `Opened via: ${facts.pull.app?.slug ?? "none"}. Comment apps: ${apps || "none"}.`,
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
