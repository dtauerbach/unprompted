// Deletes the Neon branches that previews ran on, once nothing needs them.
//
// Neon's Vercel integration makes a branch named preview/<git branch> from
// the project's default one, preview-base, for each git branch that gets a
// preview, and hands that preview its own DATABASE_URL (src/lib/deploy-db.ts).
// Its own cleanup deletes one only after the git branch is gone, and only the
// next time some preview deploys, and every branch past what the Neon plan
// includes is billed by the hour. So a GitHub Action
// (.github/workflows/preview-db-cleanup.yml) runs this once an hour and on
// pushes to main. It deletes a preview's branch when:
//
//   closed:  its pull request has closed and the git branch hasn't moved
//            since, or is gone;
//   gone:    it has no open pull request, its git branch is gone, and it's
//            over a day old;
//   old:     it has no open pull request, and it and the git branch's last
//            commit are over a week old (a branch pushed and left);
//   idle:    its pull request is open, but nothing has happened on it for a
//            week, and the preview's branch is over a week old.
//
// Whatever GitHub doesn't answer clearly keeps the branch, and each is looked
// at again just before it's deleted, since the lists were read a while before.
//
// A git branch kept after its pull request merges loses its preview's database
// too, a redeploy in Vercel alone doesn't count as something happening, and a
// fork's preview goes after a day. None of them held anything real: a preview
// whose database is gone gets a new one, from preview-base, the next time it
// deploys, so push to its branch or redeploy it in Vercel.
//
// It only ever deletes a branch that Neon says Vercel made, whose name starts
// with preview/, and that Neon doesn't mark as the project's primary, default
// or protected branch or restrict in any way, so never production or
// preview-base. It prints what it did and why. With --dry-run it deletes
// nothing.
//
// Plain Node and fetch, no dependencies, so the Action runs it with
// `node --experimental-strip-types` and no npm install.
import { pathToFileURL } from "node:url";

export const PREFIX = "preview/";
const NEON_API = "https://console.neon.tech/api/v2";
const GITHUB_API = "https://api.github.com";
const DAY = 86_400_000;
const IDLE_DAYS = 7;
// More than this at once is worth a look: each one past the plan's is billed.
const CROWDED = 10;

export type NeonBranch = {
  id: string;
  name: string;
  created_at: string;
  primary?: boolean;
  default?: boolean;
  protected?: boolean;
  // "vercel" for one its Vercel integration made; people's say otherwise.
  creation_source?: string;
  // What Neon won't let anyone do to it, such as delete production's.
  restricted_actions?: unknown[];
};

export type PullRequest = { ref: string; sha: string; updatedAt: string };
// Where a git branch is: its last commit and when that was made, "gone", or
// undefined when GitHub didn't say.
export type GitBranch = { sha: string; at: string } | "gone" | undefined;
export type Reason = "closed" | "gone" | "old" | "idle";

type Fetch = typeof fetch;
type Env = Record<string, string | undefined>;

export function isPreviewBranch(b: NeonBranch): boolean {
  return (
    b.name.startsWith(PREFIX) &&
    b.name.length > PREFIX.length &&
    b.creation_source === "vercel" &&
    !b.restricted_actions?.length &&
    !b.primary &&
    !b.default &&
    !b.protected &&
    /^br-[a-z0-9-]+$/.test(b.id)
  );
}

// Whether a time is over so many days ago. One that can't be read isn't.
function olderThan(time: string, now: Date, days: number): boolean {
  const t = Date.parse(time);
  return Number.isFinite(t) && t < now.getTime() - days * DAY;
}

// An open pull request keeps its preview's database while anything happens on
// it. A comment counts as much as a push: GitHub gives one time for both.
export function idle(b: NeonBranch, open: PullRequest[], now: Date): boolean {
  return (
    olderThan(b.created_at, now, IDLE_DAYS) &&
    open.every((p) => olderThan(p.updatedAt, now, IDLE_DAYS))
  );
}

// Why a preview with no open pull request can lose its database now, if it
// can. `closedSha` is where its newest closed pull request ended.
export function doneWith(
  b: NeonBranch,
  closedSha: string | undefined,
  git: GitBranch,
  now: Date,
): Reason | undefined {
  if (!git) return undefined;
  if (git === "gone") {
    if (closedSha) return "closed";
    return olderThan(b.created_at, now, 1) ? "gone" : undefined;
  }
  if (closedSha === git.sha) return "closed";
  // Pushed to since, or never had a pull request: someone may be about to open
  // one, so it keeps a working preview for a week after the last commit.
  if (
    olderThan(b.created_at, now, IDLE_DAYS) &&
    olderThan(git.at, now, IDLE_DAYS)
  )
    return "old";
  return undefined;
}

async function json(
  res: Response,
  what: string,
): Promise<Record<string, unknown>> {
  if (!res.ok) throw new Error(`${what} answered ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

export async function listBranches(
  projectId: string,
  apiKey: string,
  f: Fetch = fetch,
): Promise<NeonBranch[]> {
  const out: NeonBranch[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const q = new URLSearchParams({ limit: "100" });
    if (cursor) q.set("cursor", cursor);
    const body = await json(
      await f(
        `${NEON_API}/projects/${encodeURIComponent(projectId)}/branches?${q}`,
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
          },
        },
      ),
      "Listing Neon branches",
    );
    const got = (body.branches ?? []) as NeonBranch[];
    out.push(...got);
    const next = (body.pagination as { next?: string } | undefined)?.next;
    if (!next || got.length === 0 || next === cursor) break;
    cursor = next;
  }
  return out;
}

type Pull = {
  updated_at?: string;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
};

async function pulls(
  repo: string,
  query: Record<string, string>,
  token: string | undefined,
  f: Fetch,
): Promise<{ got: number; ours: PullRequest[] }> {
  const res = await f(
    `${GITHUB_API}/repos/${repo}/pulls?${new URLSearchParams(query)}`,
    { headers: github(token) },
  );
  if (!res.ok) throw new Error(`Listing pull requests answered ${res.status}`);
  const page = (await res.json()) as Pull[];
  const ours: PullRequest[] = [];
  // A fork's branch can share a name with one of ours: it isn't ours.
  for (const p of page)
    if (p.head?.ref && p.head.repo?.full_name === repo)
      ours.push({
        ref: p.head.ref,
        sha: p.head.sha ?? "",
        updatedAt: p.updated_at ?? "",
      });
  return { got: page.length, ours };
}

function github(token: string | undefined): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export async function openPullRequests(
  repo: string,
  token: string | undefined,
  f: Fetch = fetch,
): Promise<Map<string, PullRequest[]>> {
  const byRef = new Map<string, PullRequest[]>();
  for (let page = 1; page <= 20; page++) {
    const { got, ours } = await pulls(
      repo,
      { state: "open", per_page: "100", page: String(page) },
      token,
      f,
    );
    for (const p of ours) byRef.set(p.ref, [...(byRef.get(p.ref) ?? []), p]);
    if (got < 100) return byRef;
  }
  // Taking the rest as closed would delete databases still in use.
  throw new Error("Too many open pull requests to read them all");
}

const fromBranch = (repo: string, ref: string) => ({
  head: `${repo.split("/")[0]}:${ref}`,
  per_page: "100",
});

// The open pull requests from one git branch, as they are now.
export async function openFrom(
  repo: string,
  ref: string,
  token: string | undefined,
  f: Fetch = fetch,
): Promise<PullRequest[]> {
  const { ours } = await pulls(
    repo,
    { state: "open", ...fromBranch(repo, ref) },
    token,
    f,
  );
  return ours.filter((p) => p.ref === ref);
}

// Where a git branch's newest closed pull request ended.
export async function lastClosedSha(
  repo: string,
  ref: string,
  token: string | undefined,
  f: Fetch = fetch,
): Promise<string | undefined> {
  const { ours } = await pulls(
    repo,
    {
      state: "closed",
      sort: "created",
      direction: "desc",
      ...fromBranch(repo, ref),
    },
    token,
    f,
  );
  return ours.find((p) => p.ref === ref)?.sha || undefined;
}

// Only GitHub's own words for a missing branch say it's gone, and then only once
// its list of refs lacks it too: asked for one named fix/protection, GitHub
// answers about how a branch named fix is protected, in the same words. Any
// other 404, such as one for the whole repository, or any error, says nothing.
export async function gitBranch(
  repo: string,
  name: string,
  token: string | undefined,
  f: Fetch = fetch,
): Promise<GitBranch> {
  const at = name.split("/").map(encodeURIComponent).join("/");
  const res = await f(`${GITHUB_API}/repos/${repo}/branches/${at}`, {
    headers: github(token),
  });
  const body = (await res.json().catch(() => ({}))) as {
    message?: string;
    commit?: { sha?: string; commit?: { committer?: { date?: string } } };
  };
  if (res.status === 404 && body.message === "Branch not found") {
    const list = await f(
      `${GITHUB_API}/repos/${repo}/git/matching-refs/heads/${at}`,
      { headers: github(token) },
    );
    const refs: unknown = await list.json().catch(() => undefined);
    if (!list.ok || !Array.isArray(refs)) return undefined;
    return refs.some((r) => r?.ref === `refs/heads/${name}`)
      ? undefined
      : "gone";
  }
  if (!res.ok || !body.commit?.sha) return undefined;
  return {
    sha: body.commit.sha,
    at: body.commit.commit?.committer?.date ?? "",
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const WHY: Record<Reason, string> = {
  closed: "its pull request closed",
  gone: "its git branch is gone",
  old: "no open pull request, and nothing pushed for a week",
  idle: "nothing has happened on its pull request for a week",
};

export type RunResult = { deleted: string[]; skipped?: string };

export async function run(
  env: Env,
  options: {
    f?: Fetch;
    now?: Date;
    dryRun?: boolean;
    log?: (s: string) => void;
    retryDelayMs?: number;
  } = {},
): Promise<RunResult> {
  const f = options.f ?? fetch;
  const log = options.log ?? console.log;
  const apiKey = env.NEON_API_KEY;
  const projectId = env.NEON_PROJECT_ID;
  const repo = env.GITHUB_REPOSITORY;
  if (!apiKey) return { deleted: [], skipped: "NEON_API_KEY is not set" };
  if (!projectId || !/^[a-z0-9-]{1,60}$/.test(projectId))
    throw new Error("NEON_PROJECT_ID is not set or not a Neon project id");
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new Error("GITHUB_REPOSITORY is not set");

  const [branches, open] = await Promise.all([
    listBranches(projectId, apiKey, f),
    openPullRequests(repo, env.GITHUB_TOKEN, f),
  ]);
  const now = options.now ?? new Date();
  const token = env.GITHUB_TOKEN;
  const judge = async (
    branch: NeonBranch,
    inUse: PullRequest[] | undefined,
  ): Promise<Reason | undefined> => {
    if (inUse?.length) return idle(branch, inUse, now) ? "idle" : undefined;
    const ref = branch.name.slice(PREFIX.length);
    const [closedSha, git] = await Promise.all([
      lastClosedSha(repo, ref, token, f),
      gitBranch(repo, ref, token, f),
    ]);
    return doneWith(branch, closedSha, git, now);
  };
  const doomed: NeonBranch[] = [];
  for (const b of branches.filter(isPreviewBranch))
    if (await judge(b, open.get(b.name.slice(PREFIX.length)))) doomed.push(b);

  const deleted: string[] = [];
  const failed: string[] = [];
  const del = () => ({
    method: "DELETE",
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
  });
  for (const b of doomed) {
    // Again, with its own pull requests read just now.
    const ref = b.name.slice(PREFIX.length);
    const why = await judge(b, await openFrom(repo, ref, token, f));
    if (!why) {
      log(`Kept ${b.name}: it's in use again.`);
      continue;
    }
    if (options.dryRun) {
      log(`Would delete ${b.name} (${b.id}): ${WHY[why]}.`);
      continue;
    }
    const at = `${NEON_API}/projects/${encodeURIComponent(projectId)}/branches/${b.id}`;
    try {
      let res = await f(at, del());
      // 423: the branch is busy with another operation. Once more, later.
      if (res.status === 423) {
        await sleep(options.retryDelayMs ?? 10_000);
        res = await f(at, del());
      }
      // Already gone (the integration's own cleanup got there first) is fine.
      if (res.status === 404) {
        log(`${b.name} was already gone.`);
        continue;
      }
      if (!res.ok) throw new Error(`answered ${res.status}`);
      deleted.push(b.name);
      log(`Deleted ${b.name} (${b.id}): ${WHY[why]}.`);
    } catch (e) {
      // One stuck branch doesn't keep the others: carry on, fail at the end.
      failed.push(b.name);
      log(
        `::warning::Deleting ${b.name} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  const left = branches.length - deleted.length;
  log(`${left} Neon branches left.`);
  if (left > CROWDED)
    log(
      `::warning::The Neon project has ${left} branches. Each one past what the plan includes is billed by the hour.`,
    );
  if (failed.length)
    throw new Error(
      `Couldn't delete ${failed.join(", ")}; see the warnings above.`,
    );
  return { deleted };
}

// A slip in the one flag must never turn a listing into a delete.
export function optionsFrom(args: string[]): { dryRun: boolean } {
  const odd = args.find((a) => a !== "--dry-run");
  if (odd !== undefined) throw new Error(`Unknown argument ${odd}`);
  return { dryRun: args.length > 0 };
}

const invoked =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  run(process.env, optionsFrom(process.argv.slice(2)))
    .then((r) => {
      if (r.skipped) console.log(`::notice::Nothing to do: ${r.skipped}.`);
    })
    .catch((e: unknown) => {
      console.error(`::error::${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    });
}
