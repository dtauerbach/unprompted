import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  doneWith,
  idle,
  isPreviewBranch,
  type NeonBranch,
  optionsFrom,
  run,
} from "../../scripts/preview-branches";

// The cleanup that deletes a preview's Neon branch once nothing needs it. It
// must never touch production, preview-base, or any branch the integration
// didn't make for a preview.

const now = new Date("2026-12-23T12:00:00Z");
const daysAgo = (d: number) =>
  new Date(now.getTime() - d * 86_400_000).toISOString();

const REPO = "dtauerbach/unprompted";

const production: NeonBranch = {
  id: "br-floral-union-b4mdz5cf",
  name: "production",
  created_at: daysAgo(60),
  creation_source: "console",
  restricted_actions: [{ name: "delete", reason: "vercel production branch" }],
};
const base: NeonBranch = {
  id: "br-noisy-hill-b44huec2",
  name: "preview-base",
  created_at: daysAgo(20),
  creation_source: "mcp",
  primary: true,
  default: true,
};
const mine: NeonBranch = {
  id: "br-calm-tree-a1b2c3d4",
  name: "preview/claude/thread-1",
  created_at: daysAgo(2),
  creation_source: "vercel",
};
const other: NeonBranch = {
  id: "br-quiet-lake-e5f6a7b8",
  name: "preview/feature/x",
  created_at: daysAgo(3),
  creation_source: "vercel",
};
const all = [production, base, mine, other];

describe("which Neon branches count as a preview's", () => {
  it("only ones Vercel made, under preview/, that Neon doesn't guard", () => {
    expect(all.filter(isPreviewBranch)).toEqual([mine, other]);
    for (const change of [
      { default: true },
      { primary: true },
      { protected: true },
      { restricted_actions: [{ name: "delete" }] },
      { creation_source: "console" },
      { creation_source: undefined },
      { name: "preview/" },
      { name: "preview-base" },
      { name: "previews/x" },
      { name: "Preview/x" },
      // An id that isn't one never reaches a delete address.
      { id: "br-x/../../production" },
      { id: "../br-x" },
    ])
      expect(
        isPreviewBranch({ ...mine, ...change }),
        JSON.stringify(change),
      ).toBe(false);
    expect(isPreviewBranch({ ...mine, restricted_actions: [] })).toBe(true);
  });

  it("not production or preview-base, even renamed under preview/", () => {
    expect(isPreviewBranch({ ...production, name: "preview/main" })).toBe(
      false,
    );
    expect(
      isPreviewBranch({ ...base, name: "preview/base", default: false }),
    ).toBe(false);
  });
});

describe("a preview with no open pull request", () => {
  const week = { ...mine, created_at: daysAgo(8) };
  const at = (sha: string, days = 0) => ({ sha, at: daysAgo(days) });

  it("goes once its pull request closed where the git branch still is", () => {
    expect(doneWith(mine, "abc", at("abc"), now)).toBe("closed");
    expect(doneWith(mine, "abc", "gone", now)).toBe("closed");
  });

  it("stays if the git branch was used again after it closed", () => {
    expect(doneWith(mine, "abc", at("def"), now)).toBeUndefined();
    // However old its database is: the branch restarted from main keeps it.
    expect(doneWith(week, "abc", at("def"), now)).toBeUndefined();
    expect(doneWith(week, "abc", at("def", 8), now)).toBe("old");
  });

  it("stays until a week after the last push if it never had one", () => {
    expect(doneWith(week, undefined, at("abc", 6), now)).toBeUndefined();
    expect(doneWith(mine, undefined, at("abc", 8), now)).toBeUndefined();
    expect(doneWith(week, undefined, at("abc", 8), now)).toBe("old");
  });

  it("goes when its git branch is gone, a day after it was made", () => {
    expect(doneWith(mine, undefined, "gone", now)).toBe("gone");
    expect(
      doneWith({ ...mine, created_at: daysAgo(0.9) }, undefined, "gone", now),
    ).toBeUndefined();
  });

  it("stays when GitHub didn't say where its git branch is", () => {
    expect(doneWith(week, "abc", undefined, now)).toBeUndefined();
    expect(doneWith(week, undefined, undefined, now)).toBeUndefined();
  });

  it("stays when a date can't be read", () => {
    expect(
      doneWith({ ...mine, created_at: "soon" }, undefined, at("abc", 8), now),
    ).toBeUndefined();
    expect(
      doneWith(week, undefined, { sha: "abc", at: "" }, now),
    ).toBeUndefined();
  });
});

describe("a preview with an open pull request", () => {
  const week = { ...mine, created_at: daysAgo(8) };
  const pr = (updatedAt: string) => ({ ref: "x", sha: "abc", updatedAt });

  it("goes only once both it and the pull request are a week quiet", () => {
    expect(idle(week, [pr(daysAgo(8))], now)).toBe(true);
    expect(idle(week, [pr(daysAgo(6))], now)).toBe(false);
    // Just made again by a push: a new database isn't idle.
    expect(idle(mine, [pr(daysAgo(8))], now)).toBe(false);
  });

  it("stays while any pull request from its git branch is busy", () => {
    expect(idle(week, [pr(daysAgo(9)), pr(daysAgo(1))], now)).toBe(false);
  });

  it("stays when a date can't be read", () => {
    expect(idle(week, [pr("")], now)).toBe(false);
  });
});

type Call = { url: string; method: string };
// A closed one's `made` is its age in days, for the order GitHub is asked for.
type FakePull = {
  made?: number;
  ref: string;
  sha?: string;
  repo?: string | null;
  updated?: string;
};

function fakeApis(
  branches: NeonBranch[],
  opts: {
    open?: FakePull[];
    closed?: FakePull[];
    // Asked again about one git branch, what's open by then.
    openLater?: FakePull[];
    // Where each git branch is; one not here is gone.
    git?: Record<string, string>;
    gitStatus?: number;
    // How GitHub answers when asked for its list of matching refs.
    refsStatus?: number;
    pushed?: string;
    pullsStatus?: number;
    deleteStatus?: number | ((id: string, attempt: number) => number);
    pageSize?: number;
  } = {},
) {
  const calls: Call[] = [];
  const attempts = new Map<string, number>();
  const f = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    const ok = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status });
    const auth = new Headers(init?.headers).get("authorization");
    if (url.startsWith("https://console.neon.tech/api/v2/projects/")) {
      expect(auth).toBe("Bearer neon-key");
      if (method === "DELETE") {
        const id = url.slice(url.lastIndexOf("/") + 1);
        const n = (attempts.get(id) ?? 0) + 1;
        attempts.set(id, n);
        const st = opts.deleteStatus;
        return ok({}, typeof st === "function" ? st(id, n) : (st ?? 200));
      }
      const size = opts.pageSize ?? branches.length;
      const cursor = Number(new URL(url).searchParams.get("cursor") ?? "0");
      const page = branches.slice(cursor, cursor + size);
      const next =
        cursor + size < branches.length ? String(cursor + size) : undefined;
      return ok({ branches: page, pagination: next ? { next } : {} });
    }
    // Only GitHub's own token goes to GitHub, and only to read.
    expect(auth).toBe("Bearer gh-token");
    expect(method).toBe("GET");
    const gh = `https://api.github.com/repos/${REPO}/`;
    if (url.startsWith(`${gh}pulls?`)) {
      if (opts.pullsStatus) return ok({}, opts.pullsStatus);
      const q = new URL(url).searchParams;
      const head = q.get("head");
      let list =
        (q.get("state") === "open"
          ? ((head && opts.openLater) ?? opts.open)
          : opts.closed) || [];
      if (head) list = list.filter((p) => head === `dtauerbach:${p.ref}`);
      if (q.get("state") === "closed") {
        expect(q.get("sort")).toBe("created");
        const up = q.get("direction") === "asc" ? -1 : 1;
        list = [...list].sort((a, b) => up * ((a.made ?? 0) - (b.made ?? 0)));
      }
      const per = Number(q.get("per_page"));
      const from = (Number(q.get("page") ?? "1") - 1) * per;
      return ok(
        list.slice(from, from + per).map((p) => ({
          updated_at: p.updated ?? daysAgo(0),
          head: {
            ref: p.ref,
            sha: p.sha ?? "abc",
            repo: p.repo === null ? null : { full_name: p.repo ?? REPO },
          },
        })),
      );
    }
    if (url.startsWith(`${gh}git/matching-refs/heads/`)) {
      if (opts.refsStatus) return ok({ message: "No" }, opts.refsStatus);
      const start = decodeURIComponent(
        url.slice(`${gh}git/matching-refs/heads/`.length),
      );
      return ok(
        Object.keys(opts.git ?? {})
          .filter((n) => n.startsWith(start))
          .map((n) => ({ ref: `refs/heads/${n}` })),
      );
    }
    if (url.startsWith(`${gh}branches/`)) {
      // GitHub takes this for a question about a branch's protection.
      if (url.endsWith("/protection"))
        return ok({ message: "Branch not found" }, 404);
      if (opts.gitStatus) return ok({ message: "Not Found" }, opts.gitStatus);
      const name = url
        .slice(`${gh}branches/`.length)
        .split("/")
        .map(decodeURIComponent)
        .join("/");
      const sha = opts.git?.[name];
      return sha
        ? ok({
            name,
            commit: {
              sha,
              commit: { committer: { date: opts.pushed ?? daysAgo(0) } },
            },
          })
        : ok({ message: "Branch not found" }, 404);
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  return { f, calls };
}

const env = {
  NEON_API_KEY: "neon-key",
  NEON_PROJECT_ID: "bold-fire-97549624",
  GITHUB_REPOSITORY: REPO,
  GITHUB_TOKEN: "gh-token",
};
const deletes = (calls: Call[]) =>
  calls.filter((c) => c.method === "DELETE").map((c) => c.url);
const quiet = { now, log: () => {} };

describe("running the cleanup", () => {
  it("deletes a merged pull request's preview by id, and no other", async () => {
    const { f, calls } = fakeApis(all, {
      open: [{ ref: "feature/x" }],
      closed: [{ ref: "claude/thread-1", sha: "abc" }],
      git: { "claude/thread-1": "abc", "feature/x": "def" },
    });
    const r = await run(env, { f, ...quiet });
    expect(r.deleted).toEqual([mine.name]);
    expect(deletes(calls)).toEqual([
      `https://console.neon.tech/api/v2/projects/bold-fire-97549624/branches/${mine.id}`,
    ]);
  });

  it("keeps one whose branch is used again after its pull request closed", async () => {
    const { f } = fakeApis([mine], {
      closed: [{ ref: "claude/thread-1", sha: "abc" }],
      git: { "claude/thread-1": "new" },
    });
    expect((await run(env, { f, ...quiet })).deleted).toEqual([]);
  });

  it("keeps one whose branch has a new pull request open", async () => {
    const { f } = fakeApis([mine], {
      open: [{ ref: "claude/thread-1", sha: "abc" }],
      closed: [{ ref: "claude/thread-1", sha: "abc" }],
      git: { "claude/thread-1": "abc" },
    });
    expect((await run(env, { f, ...quiet })).deleted).toEqual([]);
  });

  it("goes by the newest closed pull request from that branch", async () => {
    const { f } = fakeApis([mine], {
      closed: [
        { ref: "claude/thread-1", sha: "first", made: 9 },
        { ref: "claude/thread-1", sha: "second", made: 1 },
      ],
      git: { "claude/thread-1": "first" },
    });
    expect((await run(env, { f, ...quiet })).deleted).toEqual([]);
  });

  it("counts a fork's pull requests for nothing", async () => {
    // Open ones don't keep our database, and closed ones don't end it.
    const fork = [
      { ref: "claude/thread-1", repo: "someone/unprompted" },
      { ref: "claude/thread-1", repo: null },
    ];
    const live = fakeApis([mine], {
      open: fork,
      closed: fork,
      git: { "claude/thread-1": "abc" },
    });
    expect((await run(env, { f: live.f, ...quiet })).deleted).toEqual([]);
    const gone = fakeApis([mine], { open: fork, closed: fork });
    expect((await run(env, { f: gone.f, ...quiet })).deleted).toEqual([
      mine.name,
    ]);
  });

  it("deletes a parked pull request's preview after a quiet week", async () => {
    const parked = { ...other, created_at: daysAgo(30) };
    const quietPull = { ref: "feature/x", updated: daysAgo(10) };
    const { f } = fakeApis([mine, parked], {
      open: [quietPull, { ref: "claude/thread-1" }],
    });
    expect((await run(env, { f, ...quiet })).deleted).toEqual([parked.name]);
  });

  it("never asks to delete production or preview-base", async () => {
    // Every git branch gone and every pull request closed: nothing left to
    // keep a branch but the check on which ones are a preview's.
    const odd = [
      production,
      base,
      { ...production, id: "br-a-1", name: "preview/production" },
      { ...base, id: "br-a-2", name: "preview/preview-base" },
      { ...mine, id: "br-a-3", creation_source: "console" },
    ];
    const { f, calls } = fakeApis(odd);
    expect((await run(env, { f, ...quiet })).deleted).toEqual([]);
    expect(deletes(calls)).toEqual([]);
  });

  it("deletes nothing on a dry run, and says why it would", async () => {
    const { f, calls } = fakeApis([mine]);
    const lines: string[] = [];
    const r = await run(env, {
      f,
      now,
      dryRun: true,
      log: (s) => lines.push(s),
    });
    expect(r.deleted).toEqual([]);
    expect(deletes(calls)).toEqual([]);
    expect(lines.join("\n")).toContain(
      `Would delete ${mine.name} (${mine.id}): its git branch is gone.`,
    );
  });

  it("does nothing, and calls nobody, without a key", async () => {
    const { f, calls } = fakeApis(all);
    const r = await run({ ...env, NEON_API_KEY: "" }, { f, now });
    expect(r).toEqual({ deleted: [], skipped: "NEON_API_KEY is not set" });
    expect(calls).toEqual([]);
  });

  it("deletes nothing when GitHub can't say what's open", async () => {
    const { f, calls } = fakeApis(all, { pullsStatus: 502 });
    await expect(run(env, { f, ...quiet })).rejects.toThrow(/answered 502/);
    expect(deletes(calls)).toEqual([]);
  });

  it.each([
    401, 403, 404, 429, 500,
  ])("deletes nothing when GitHub answers %i for where a branch is", async (gitStatus) => {
    const old = { ...mine, created_at: daysAgo(30) };
    const { f, calls } = fakeApis([old, other], {
      gitStatus,
      closed: [{ ref: "claude/thread-1" }],
    });
    expect((await run(env, { f, ...quiet })).deleted).toEqual([]);
    expect(deletes(calls)).toEqual([]);
  });

  it("looks again just before deleting, and keeps one in use by then", async () => {
    const parked = { ...other, created_at: daysAgo(30) };
    const { f, calls } = fakeApis([parked], {
      open: [{ ref: "feature/x", updated: daysAgo(10) }],
      openLater: [{ ref: "feature/x", updated: daysAgo(0) }],
    });
    const lines: string[] = [];
    await run(env, { f, now, log: (s) => lines.push(s) });
    expect(deletes(calls)).toEqual([]);
    expect(lines[0]).toBe("Kept preview/feature/x: it's in use again.");
  });

  it("asks about the exact git branch, whatever characters it has", async () => {
    const odd = { ...mine, name: "preview/fix/a#b?c" };
    const { f, calls } = fakeApis([odd], { git: { "fix/a#b?c": "abc" } });
    expect((await run(env, { f, ...quiet })).deleted).toEqual([]);
    expect(calls.map((c) => c.url)).toContain(
      `https://api.github.com/repos/${REPO}/branches/fix/a%23b%3Fc`,
    );
  });

  it("keeps one named like a page of GitHub's own while its git branch is there", async () => {
    const odd: NeonBranch = {
      ...mine,
      name: "preview/fix/protection",
      created_at: daysAgo(3),
    };
    const there = fakeApis([odd], { git: { "fix/protection": "abc" } });
    expect((await run(env, { f: there.f, ...quiet })).deleted).toEqual([]);
    expect(deletes(there.calls)).toEqual([]);
    // One whose name only starts the same isn't it.
    const other = fakeApis([odd], { git: { "fix/protection-2": "abc" } });
    expect((await run(env, { f: other.f, ...quiet })).deleted).toEqual([
      odd.name,
    ]);
  });

  it("keeps one GitHub calls missing when its list of refs can't be read", async () => {
    const lost: NeonBranch = { ...mine, created_at: daysAgo(3) };
    for (const refsStatus of [403, 404, 500]) {
      const { f, calls } = fakeApis([lost], { refsStatus });
      expect((await run(env, { f, ...quiet })).deleted).toEqual([]);
      expect(deletes(calls)).toEqual([]);
    }
  });

  it("takes --dry-run and no other argument", () => {
    expect(optionsFrom([])).toEqual({ dryRun: false });
    expect(optionsFrom(["--dry-run"])).toEqual({ dryRun: true });
    for (const a of ["", "--dryrun", "sweep"])
      expect(() => optionsFrom([a])).toThrow(/Unknown argument/);
  });

  it("reads every page of open pull requests before calling one closed", async () => {
    const open = Array.from({ length: 150 }, (_, i) => ({ ref: `b-${i}` }));
    open.push({ ref: "claude/thread-1" });
    const { f } = fakeApis([mine], { open });
    expect((await run(env, { f, ...quiet })).deleted).toEqual([]);
  });

  it("stops rather than guess past the pages it reads", async () => {
    const open = Array.from({ length: 2000 }, (_, i) => ({ ref: `b-${i}` }));
    const { f, calls } = fakeApis([mine], { open });
    await expect(run(env, { f, ...quiet })).rejects.toThrow(/Too many open/);
    expect(deletes(calls)).toEqual([]);
  });

  it("takes an already-deleted branch in its stride", async () => {
    const { f } = fakeApis(all, { deleteStatus: 404 });
    expect((await run(env, { f, ...quiet })).deleted).toEqual([]);
  });

  it("fails loudly when Neon refuses a delete, after trying the rest", async () => {
    const { f, calls } = fakeApis([production, mine, other], {
      deleteStatus: (id) => (id === mine.id ? 403 : 200),
    });
    const lines: string[] = [];
    await expect(
      run(env, { f, now, log: (l) => lines.push(l) }),
    ).rejects.toThrow(/Couldn't delete preview\/claude\/thread-1/);
    expect(deletes(calls)).toHaveLength(2);
    expect(lines.join("\n")).toMatch(/::warning::.*answered 403/);
    expect(lines.join("\n")).toContain("Deleted preview/feature/x");
  });

  it("tries a busy branch once more", async () => {
    const { f, calls } = fakeApis([mine], {
      deleteStatus: (_id, n) => (n === 1 ? 423 : 200),
    });
    const r = await run(env, { f, ...quiet, retryDelayMs: 0 });
    expect(r.deleted).toEqual([mine.name]);
    expect(deletes(calls)).toHaveLength(2);
  });

  it("reads every page of Neon's branch list", async () => {
    const { f, calls } = fakeApis(all, { pageSize: 1 });
    const r = await run(env, { f, ...quiet });
    expect(r.deleted).toEqual([mine.name, other.name]);
    expect(
      calls.filter(
        (c) => c.method === "GET" && c.url.includes("console.neon.tech"),
      ),
    ).toHaveLength(4);
  });

  it("refuses a project id that isn't one", async () => {
    const { f, calls } = fakeApis(all);
    await expect(
      run({ ...env, NEON_PROJECT_ID: "../x" }, { f, now }),
    ).rejects.toThrow(/NEON_PROJECT_ID/);
    expect(calls).toEqual([]);
  });

  it("says how many branches are left, and warns when they pile up", async () => {
    const busy = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        ...mine,
        id: `br-b-${i}`,
        name: `preview/open-${i}`,
      }));
    const said = async (n: number) => {
      const lines: string[] = [];
      const { f } = fakeApis([production, base, ...busy(n)], {
        open: busy(n).map((b) => ({ ref: b.name.slice("preview/".length) })),
      });
      await run(env, { f, now, log: (s) => lines.push(s) });
      return lines.join("\n");
    };
    expect(await said(8)).toBe("10 Neon branches left.");
    expect(await said(9)).toMatch(/::warning::.*11 branches/);
  });
});

describe("the cleanup workflow", () => {
  const yml = readFileSync(
    path.join(process.cwd(), ".github/workflows/preview-db-cleanup.yml"),
    "utf8",
  );
  const code = yml.replace(/^\s*#.*$/gm, "");

  it("runs after merges and on the clock, never for a pull request", () => {
    // GitHub blocks pull_request_target in public repositories, and
    // pull_request would run a pull request's own copy with the key.
    expect(code).toMatch(/push:\s*\n\s*branches: \[main\]/);
    expect(code).toMatch(/schedule:\s*\n\s*- cron: "\d+ \* \* \* \*"/);
    expect(code).not.toContain("pull_request");
    expect(code).not.toContain("workflow_run");
  });

  it("runs main's code with the key, and installs nothing", () => {
    expect(code).toMatch(
      /uses: actions\/checkout@v4\s*\n\s*with:\s*\n\s*ref: main/,
    );
    expect(code).not.toMatch(/npm (ci|install)/);
    expect(code).toMatch(/persist-credentials: false/);
  });

  it("only lists when run by hand, unless told otherwise", () => {
    expect(code).toMatch(/dry_run:[\s\S]*?type: boolean\s*\n\s*default: true/);
    expect(code).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub's syntax.
      "DRY_RUN: ${{ github.event_name == 'workflow_dispatch' && inputs.dry_run && '--dry-run' || '' }}",
    );
    expect(code).toMatch(
      /run: node .*scripts\/preview-branches\.ts \$DRY_RUN$/m,
    );
  });

  it("never cuts a run short, and lists in a queue of its own", () => {
    expect(code).toContain("cancel-in-progress: false");
    expect(code).toContain("inputs.dry_run && '-list'");
  });

  it("splices nothing into a shell line", () => {
    const runLines = code.match(/^\s*(- )?run:.*$/gm) ?? [];
    expect(runLines).toHaveLength(1);
    for (const l of runLines) expect(l).not.toContain("${{");
  });

  it("can only read the repository", () => {
    expect(code).toMatch(
      /permissions:\s*\n\s*contents: read\s*\n\s*pull-requests: read\s*\n/,
    );
    expect(code).not.toMatch(/: write/);
  });

  it("hands the Neon key to the one step that runs the script", () => {
    const uses = code.match(/secrets\.NEON_API_KEY/g) ?? [];
    expect(uses).toHaveLength(1);
    const at = code.indexOf("secrets.NEON_API_KEY");
    expect(code.indexOf("actions/setup-node")).toBeLessThan(at);
    expect(code.lastIndexOf("scripts/preview-branches.ts")).toBeGreaterThan(at);
  });
});
