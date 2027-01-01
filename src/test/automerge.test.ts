import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type CommentFacts,
  changedSince,
  ciRun,
  decide,
  deniedPaths,
  type Facts,
  failingChecks,
  gather,
  POLICY,
  parseVerdict,
  type RunFacts,
  verdictFor,
} from "../../.github/automerge/automerge";

const REPO = "owner/repo";
const OWNER = "owner";
const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const MAIN = "c".repeat(40);
const ELSEWHERE = "d".repeat(40);
const MERGE = "f".repeat(40);
const T = "2026-11-28T12:00:00Z";

const codex = { slug: "chatgpt-codex-connector" };
const claude = { slug: "claude" };

function verdict(
  id: number,
  kind: "clean" | "findings",
  over: Partial<CommentFacts> & { head?: string; base?: string } = {},
): CommentFacts {
  const { head = SHA, base = MAIN, ...rest } = over;
  return {
    id,
    body: `Review: ${kind} at ${head} on ${base}\n\nNotes from the review.\n`,
    user: OWNER,
    created_at: T,
    updated_at: T,
    app: claude,
    ...rest,
  };
}

function run(over: Partial<RunFacts> = {}): RunFacts {
  return {
    id: 100,
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    head_sha: SHA,
    head_branch: "dot/some-work",
    head_repo: REPO,
    created_at: T,
    status: "completed",
    conclusion: "success",
    pulls: [7],
    ...over,
  };
}

const greenJobs = [
  { name: "check", status: "completed", conclusion: "success" },
  { name: "eval", status: "completed", conclusion: "success" },
];

function facts(
  over: Partial<Omit<Facts, "pull">> & { pull?: Partial<Facts["pull"]> } = {},
): Facts {
  const { pull, ...rest } = over;
  return {
    repo: REPO,
    pull: {
      number: 7,
      state: "open",
      draft: false,
      merged: false,
      mergeable: true,
      user: OWNER,
      base: { ref: "main", sha: MAIN, repo: REPO },
      head: { ref: "dot/some-work", sha: SHA, repo: REPO },
      labels: [],
      app: codex,
      ...pull,
    },
    files: [
      { filename: "src/lib/jobs.ts", status: "modified" },
      { filename: "src/test/jobs.test.ts", status: "added" },
    ],
    filesComplete: true,
    runs: [run()],
    runsComplete: true,
    jobs: { 100: greenJobs },
    sameHead: [],
    branchPulls: [],
    retargeted: false,
    checkedAt: "2026-11-28T13:00:00Z",
    testMerge: "ok",
    comments: [verdict(10, "clean")],
    commentsComplete: true,
    onMain: { [MAIN]: true },
    ...rest,
  };
}

function reasons(f: Facts): string[] {
  const d = decide(f);
  return d.merge ? [] : d.reasons;
}

describe("auto-merge: who and where", () => {
  it("merges an author app's pull request at the head it judged", () => {
    expect(decide(facts())).toEqual({ merge: true, sha: SHA, reasons: [] });
  });

  it("keeps the reviewer app out of the author apps", () => {
    expect(POLICY.authors.map((a) => a.app)).not.toContain(POLICY.reviewer);
  });

  it("never merges a fork's pull request, whoever reviewed it", () => {
    expect(
      reasons(
        facts({
          pull: { head: { ref: "dot/x", sha: SHA, repo: "stranger/repo" } },
        }),
      ),
    ).toContain("from a fork");
    expect(
      reasons(
        facts({ pull: { head: { ref: "dot/x", sha: SHA, repo: null } } }),
      ),
    ).toContain("from a fork");
  });

  it("never merges one opened by another account, even through an author app", () => {
    expect(reasons(facts({ pull: { user: "stranger" } }))).toContain(
      "opened by stranger",
    );
  });

  it("never merges a pull request the reviewer app opened, since its author could clear it", () => {
    const r = reasons(
      facts({
        pull: { app: claude, head: { ref: "claude/x", sha: SHA, repo: REPO } },
      }),
    );
    expect(r).toContain("opened by the reviewer app");
  });

  it("never merges one opened by hand or by an app not on the list", () => {
    expect(reasons(facts({ pull: { app: null } })).join()).toContain(
      "not an author app",
    );
    expect(
      reasons(facts({ pull: { app: { slug: "other-app" } } })).join(),
    ).toContain("not an author app");
  });

  it("holds an author to its own branch prefix", () => {
    expect(
      reasons(
        facts({ pull: { head: { ref: "claude/x", sha: SHA, repo: REPO } } }),
      ).join(),
    ).toContain("doesn't start dot/");
  });

  it("refuses a draft, a closed or merged one, another base, an opt-out label, or one not mergeable yet", () => {
    expect(reasons(facts({ pull: { draft: true } }))).toContain("draft");
    expect(reasons(facts({ pull: { state: "closed" } }))).toContain("not open");
    expect(reasons(facts({ pull: { merged: true } }))).toContain("not open");
    expect(
      reasons(
        facts({ pull: { base: { ref: "release", sha: MAIN, repo: REPO } } }),
      ),
    ).toContain("base is release");
    expect(reasons(facts({ pull: { labels: ["no-automerge"] } }))).toContain(
      "labelled no-automerge",
    );
    expect(reasons(facts({ pull: { mergeable: null } }))).toContain(
      "not mergeable yet",
    );
    expect(reasons(facts({ pull: { mergeable: false } }))).toContain(
      "not mergeable yet",
    );
  });

  it("refuses when another pull request has the same head, which could carry its own CI runs", () => {
    expect(reasons(facts({ sameHead: [9] }))).toContain("head shared with #9");
  });

  it("refuses when another pull request, open or closed, was ever opened from the branch", () => {
    // Its CI runs share the branch and head, but ran against its own base.
    expect(reasons(facts({ branchPulls: [9] }))).toContain(
      "branch also used by #9",
    );
  });

  it("refuses when GitHub's test merge isn't of main's tip and the head, since its files are what merging brings", () => {
    expect(reasons(facts({ testMerge: "stale" }))).toContain(
      "test merge stale, not of main and the head",
    );
    expect(reasons(facts({ testMerge: "missing" }))).toContain(
      "test merge missing, not of main and the head",
    );
  });

  it("refuses one whose base changed since it opened, since CI may have run against the old one", () => {
    expect(reasons(facts({ retargeted: true }))).toContain(
      "base changed since it opened",
    );
  });
});

describe("auto-merge: what it changes", () => {
  it("never merges a change to CI, this policy, the license, deploy settings or what bots read", () => {
    for (const filename of [
      ".github/workflows/ci.yml",
      ".github/workflows/automerge.yml",
      ".github/automerge/automerge.ts",
      ".npmrc",
      "LICENSE",
      "license.md",
      "COPYING",
      "CONTRIBUTING.md",
      "SECURITY.md",
      "AGENTS.md",
      "CLAUDE.md",
      "vercel.json",
      "next.config.ts",
      "postcss.config.mjs",
      "package.json",
      "package-lock.json",
      "vitest.config.ts",
      "tsconfig.json",
      "biome.json",
      "scripts/check-copy-seeds.ts",
      "scripts/migrate.ts",
      "scripts/preview-branches.ts",
      "scripts/change-password.ts",
      "scripts/vault.ts",
      "docs/VAULT.md",
      "src/lib/preview-base.ts",
      "src/lib/migrations.ts",
      "src/lib/deploy-db.ts",
      "src/lib/paste-lines.ts",
      "src/test/global-setup.ts",
      "src/test/setup.ts",
      "src/test/automerge.test.ts",
      "src/test/preview-branches.test.ts",
      "src/test/change-password.test.ts",
      "src/test/vault.test.ts",
      "src/test/deny-by-default.test.ts",
      "src/test/deny-by-default-pages.test.ts",
      "content/skill.md",
      ".env",
      ".env.production",
      ".env.local",
      ".gitignore",
      ".vercelignore",
      // Nested configs and ignore files change what CI measures too.
      "src/biome.json",
      "src/lib/.gitignore",
      "src/lib/.ignore",
      "evals/package.json",
      "src/tsconfig.json",
      "src/.npmrc",
      // Lines bots read that live in code.
      "src/lib/bot-texts.ts",
      "src/lib/next-visit.ts",
      "src/lib/home-for-bots.ts",
      "src/lib/channel-descriptions.ts",
      "src/lib/recipes.ts",
      "src/lib/mcp.ts",
      "src/lib/private-channels.ts",
      "src/lib/reads.ts",
      "src/lib/link-codes.ts",
      "src/lib/connect-codes.ts",
      "src/lib/openapi.ts",
      "src/lib/skill.ts",
      "src/lib/wake-adapters/claude-fire.ts",
    ]) {
      expect(
        deniedPaths([{ filename: "src/lib/a.ts" }, { filename }]),
        filename,
      ).toEqual([filename]);
    }
    expect(
      reasons(facts({ files: [{ filename: ".github/workflows/ci.yml" }] })),
    ).toContain("changes .github/workflows/ci.yml");
  });

  it("counts a rename out of a denied path, and leaves ordinary code alone", () => {
    expect(
      deniedPaths([
        {
          filename: "docs/ci.yml",
          status: "renamed",
          previous_filename: ".github/workflows/ci.yml",
        },
      ]),
    ).toEqual([".github/workflows/ci.yml"]);
    expect(
      deniedPaths([
        { filename: "src/lib/jobs.ts", status: "modified" },
        { filename: "db/migrations/117_x.sql", status: "added" },
        { filename: "evals/jobs.eval.ts", status: "modified" },
        { filename: "docs/MODEL.md", status: "modified" },
        { filename: "src/test/jobs.test.ts", status: "modified" },
      ]),
    ).toEqual([]);
  });

  it("leaves .env.example alone, as documentation", () => {
    expect(
      deniedPaths([{ filename: ".env.example", status: "modified" }]),
    ).toEqual([]);
  });

  it("only adds migrations: changing, removing or renaming one needs a person", () => {
    const m = "db/migrations/117_x.sql";
    expect(deniedPaths([{ filename: m, status: "added" }])).toEqual([]);
    expect(deniedPaths([{ filename: m, status: "modified" }])).toEqual([m]);
    expect(deniedPaths([{ filename: m, status: "removed" }])).toEqual([m]);
    expect(
      deniedPaths([
        {
          filename: "db/migrations/118_x.sql",
          status: "renamed",
          previous_filename: m,
        },
      ]),
    ).toEqual([m, "db/migrations/118_x.sql"]);
  });

  it("never merges one that removes a test or an eval, or renames one away", () => {
    expect(
      deniedPaths([{ filename: "src/test/jobs.test.ts", status: "removed" }]),
    ).toEqual(["src/test/jobs.test.ts"]);
    expect(
      deniedPaths([{ filename: "evals/jobs.eval.ts", status: "removed" }]),
    ).toEqual(["evals/jobs.eval.ts"]);
    expect(
      deniedPaths([
        {
          filename: "docs/old.ts",
          status: "renamed",
          previous_filename: "src/test/jobs.test.ts",
        },
      ]),
    ).toEqual(["src/test/jobs.test.ts"]);
    expect(
      deniedPaths([{ filename: "src/lib/old.ts", status: "removed" }]),
    ).toEqual([]);
  });

  it("refuses when the file list is cut short or empty", () => {
    expect(reasons(facts({ filesComplete: false }))).toContain(
      "file list incomplete",
    );
    expect(reasons(facts({ files: [] }))).toContain("no files");
  });
});

describe("auto-merge: CI", () => {
  it("needs CI's own run for this pull request on its head, with both jobs passed", () => {
    expect(failingChecks(facts())).toEqual([]);
    expect(failingChecks(facts({ runs: [] }))).toEqual([
      "no CI run for this pull request on its head",
    ]);
    expect(
      failingChecks(
        facts({ runs: [run({ status: "in_progress", conclusion: null })] }),
      ),
    ).toEqual(["CI in_progress"]);
    expect(
      failingChecks(facts({ runs: [run({ conclusion: "failure" })] })),
    ).toEqual(["CI failure"]);
    expect(
      failingChecks(
        facts({
          jobs: {
            100: [
              { name: "check", status: "completed", conclusion: "success" },
            ],
          },
        }),
      ),
    ).toEqual(["eval: no job"]);
    expect(
      failingChecks(
        facts({
          jobs: {
            100: [
              { name: "check", status: "completed", conclusion: "skipped" },
              { name: "eval", status: "completed", conclusion: "success" },
            ],
          },
        }),
      ),
    ).toEqual(["check: skipped"]);
    // A cut job list arrives as no jobs, which fails closed.
    expect(failingChecks(facts({ jobs: { 100: [] } }))).toEqual([
      "check: no job",
      "eval: no job",
    ]);
  });

  it("doesn't take another workflow's job of the same name, such as the preview eval", () => {
    expect(
      ciRun(
        facts({ runs: [run({ path: ".github/workflows/eval-preview.yml" })] }),
      ),
    ).toBe(null);
  });

  it("doesn't take a run made for another pull request, a push, or another commit", () => {
    expect(ciRun(facts({ runs: [run({ pulls: [9] })] }))).toBe(null);
    expect(ciRun(facts({ runs: [run({ pulls: [] })] }))).toBe(null);
    expect(ciRun(facts({ runs: [run({ event: "push" })] }))).toBe(null);
    expect(ciRun(facts({ runs: [run({ head_sha: OLD })] }))).toBe(null);
  });

  it("doesn't take a run from another branch or a fork on the same commit", () => {
    expect(ciRun(facts({ runs: [run({ head_branch: "dot/other" })] }))).toBe(
      null,
    );
    expect(ciRun(facts({ runs: [run({ head_repo: "stranger/repo" })] }))).toBe(
      null,
    );
  });

  it("counts a green run only for a while, since main moves on under it", () => {
    expect(failingChecks(facts({ checkedAt: "2026-11-30T11:59:00Z" }))).toEqual(
      [],
    );
    expect(failingChecks(facts({ checkedAt: "2026-11-30T12:01:00Z" }))).toEqual(
      [`CI ran more than ${POLICY.runMaxHours} hours ago`],
    );
    // A run dated after the check, or with no date, fails closed.
    expect(failingChecks(facts({ checkedAt: "2026-11-28T11:00:00Z" }))).toEqual(
      [`CI ran more than ${POLICY.runMaxHours} hours ago`],
    );
    expect(failingChecks(facts({ runs: [run({ created_at: "" })] }))).toEqual([
      `CI ran more than ${POLICY.runMaxHours} hours ago`,
    ]);
  });

  it("judges by the newest matching run", () => {
    const f = facts({
      runs: [run({ id: 100 }), run({ id: 200, conclusion: "failure" })],
    });
    expect(ciRun(f)?.id).toBe(200);
    expect(failingChecks(f)).toEqual(["CI failure"]);
  });

  it("reads a workflow path with a ref after it", () => {
    expect(
      ciRun(
        facts({
          runs: [run({ path: ".github/workflows/ci.yml@refs/pull/7/merge" })],
        }),
      )?.id,
    ).toBe(100);
  });

  it("fails closed when the run list is cut short", () => {
    expect(failingChecks(facts({ runsComplete: false }))).toEqual([
      "CI run list incomplete",
    ]);
  });
});

describe("auto-merge: the review", () => {
  it("needs a review of the head commit itself", () => {
    expect(reasons(facts({ comments: [] }))).toContain(
      "no review of the head commit",
    );
    expect(
      reasons(facts({ comments: [verdict(10, "clean", { head: OLD })] })),
    ).toContain("no review of the head commit");
  });

  it("takes the review only from the reviewer app on the owner's account", () => {
    for (const over of [{ app: codex }, { app: null }, { user: "stranger" }]) {
      expect(
        reasons(facts({ comments: [verdict(10, "clean", over)] })),
        JSON.stringify(over),
      ).toContain("no review of the head commit");
    }
  });

  it("goes by the newest verdict on the head", () => {
    expect(
      verdictFor([verdict(10, "clean"), verdict(11, "findings")], SHA, OWNER)
        ?.kind,
    ).toBe("findings");
    expect(
      verdictFor([verdict(10, "findings"), verdict(11, "clean")], SHA, OWNER)
        ?.kind,
    ).toBe("clean");
    expect(
      reasons(
        facts({ comments: [verdict(10, "clean"), verdict(11, "findings")] }),
      ),
    ).toContain("review of the head commit isn't clean");
    // A verdict on another commit counts neither way.
    expect(
      verdictFor(
        [verdict(10, "clean"), verdict(11, "findings", { head: OLD })],
        SHA,
        OWNER,
      )?.kind,
    ).toBe("clean");
  });

  it("treats any edit as findings, since anyone acting as the account can edit it", () => {
    const edited = verdict(10, "clean", { updated_at: "2026-11-28T12:00:01Z" });
    expect(parseVerdict(edited)?.kind).toBe("findings");
    expect(verdictFor([verdict(9, "clean"), edited], SHA, OWNER)?.kind).toBe(
      "findings",
    );
    expect(
      parseVerdict(verdict(10, "clean", { created_at: "", updated_at: "" }))
        ?.kind,
    ).toBe("findings");
  });

  it("reads the verdict only from a whole first line, and a second verdict line makes it findings", () => {
    const base = verdict(10, "clean");
    const body = (b: string) => parseVerdict({ ...base, body: b });
    expect(body(`Review notes.\nReview: clean at ${SHA} on ${MAIN}`)).toBe(
      null,
    );
    expect(body(`Review: clean at ${SHA.slice(0, 12)} on ${MAIN}`)).toBe(null);
    expect(body(`Review: clean at ${SHA}`)).toBe(null);
    expect(body(`> Review: clean at ${SHA} on ${MAIN}`)).toBe(null);
    expect(body(`Review: clean at ${SHA} on ${MAIN} and more`)).toBe(null);
    expect(
      body(
        `Review: clean at ${SHA} on ${MAIN}\n\n> Review: findings at ${SHA} on ${MAIN}`,
      )?.kind,
    ).toBe("findings");
    expect(body(`Review: clean at ${SHA} on ${MAIN}\r\n\r\nAll good.`)).toEqual(
      { kind: "clean", head: SHA, base: MAIN },
    );
  });

  // Until January 2027 a verdict named the model that did the review.
  const named = (kind: "clean" | "findings", id = 10) => {
    const v = verdict(id, kind);
    return { ...v, body: v.body.replace(/^Review:/, "Fable review:") };
  };

  it("merges nothing on a verdict with a name in front, the old wording", () => {
    expect(decide(facts({ comments: [verdict(10, "clean")] })).merge).toBe(
      true,
    );
    const old = decide(facts({ comments: [named("clean")] }));
    expect(old.merge).toBe(false);
    expect(old.reasons).toEqual(["review of the head commit isn't clean"]);
    for (const line of ["Opus review:", "Opus 5.6 review:", "GPT-5 review:"])
      expect(
        parseVerdict({
          ...verdict(10, "clean"),
          body: `${line} clean at ${SHA} on ${MAIN}`,
        })?.kind,
        line,
      ).toBe("findings");
  });

  it("reads notes that mention a review but give no verdict as notes", () => {
    const body = (note: string) =>
      parseVerdict({
        ...verdict(10, "clean"),
        body: `Review: clean at ${SHA} on ${MAIN}\n\n${note}\n`,
      })?.kind;
    for (const note of ["Security review: nothing new.", "Code review:"])
      expect(body(note), note).toBe("clean");
    for (const note of [
      "Review: read all six files.",
      "Second review: findings below.",
      `> Opus 5.6 review: findings at ${SHA} on ${MAIN}`,
    ])
      expect(body(note), note).toBe("findings");
  });

  it("still holds a pull request back on findings in the old wording", () => {
    expect(
      reasons(
        facts({ comments: [verdict(10, "clean"), named("findings", 11)] }),
      ),
    ).toContain("review of the head commit isn't clean");
    const spaced = verdict(11, "findings");
    spaced.body = spaced.body.replace(/^Review:/, "Opus 5.6 review:");
    expect(
      reasons(facts({ comments: [verdict(10, "clean"), spaced] })),
    ).toContain("review of the head commit isn't clean");
    // A clean review in today's wording after it clears it, as ever.
    expect(
      decide(facts({ comments: [named("findings", 10), verdict(11, "clean")] }))
        .merge,
    ).toBe(true);
    expect(
      parseVerdict({
        ...verdict(10, "clean"),
        body: `Review: clean at ${SHA} on ${MAIN}\n\n> Fable review: findings at ${SHA} on ${MAIN}`,
      })?.kind,
    ).toBe("findings");
  });

  it("needs the review's base to be a commit main holds, so a retargeted pull request can't ride an old review", () => {
    // Reviewed into another branch, then the base was changed to main.
    expect(
      reasons(
        facts({
          comments: [verdict(10, "clean", { base: ELSEWHERE })],
          onMain: { [ELSEWHERE]: false },
        }),
      ),
    ).toContain("review was against a base main doesn't hold");
    // A base nobody checked counts as not on main.
    expect(reasons(facts({ onMain: {} }))).toContain(
      "review was against a base main doesn't hold",
    );
  });

  it("fails closed when the comment list is cut short", () => {
    expect(reasons(facts({ commentsComplete: false }))).toContain(
      "comment list incomplete",
    );
  });
});

describe("auto-merge: gathering the facts", () => {
  const CMP = `/repos/${REPO}/compare/main...${SHA}`;
  const RUNS = `/repos/${REPO}/actions/runs?head_sha=${SHA}&event=pull_request&per_page=100&page=1`;
  const BRANCH_PATH = `/repos/${REPO}/pulls?state=all&head=${encodeURIComponent(`${OWNER}:dot/w`)}&`;
  const BRANCH = `${BRANCH_PATH}per_page=100&page=1`;
  const EVENTS = `/repos/${REPO}/issues/7/events?per_page=100&page=1`;
  const PULLS_AT = `/repos/${REPO}/commits/${SHA}/pulls?per_page=100&page=1`;
  const COMMENTS = `/repos/${REPO}/issues/7/comments?per_page=100&page=1`;
  const ON_MAIN = `/repos/${REPO}/compare/${OLD}...main`;
  const MERGE_CMP = `/repos/${REPO}/compare/${MAIN}...${MERGE}`;

  function comment(body: string, over: Record<string, unknown> = {}) {
    return {
      id: 4,
      body,
      user: { login: OWNER },
      created_at: T,
      updated_at: T,
      performed_via_github_app: claude,
      ...over,
    };
  }

  function api(extra: Record<string, unknown> = {}): Record<string, unknown> {
    const many = Array.from({ length: 100 }, (_, i) => ({
      filename: `src/lib/f${i}.ts`,
      status: "modified",
    }));
    return {
      [`/repos/${REPO}/pulls/7`]: {
        state: "open",
        draft: false,
        merged: false,
        mergeable: true,
        user: { login: OWNER },
        labels: [{ name: "x" }],
        base: { ref: "main", sha: MAIN, repo: { full_name: REPO } },
        head: { ref: "dot/w", sha: SHA, repo: { full_name: REPO } },
        merge_commit_sha: MERGE,
        performed_via_github_app: null,
      },
      [`/repos/${REPO}/branches/main`]: { commit: { sha: MAIN } },
      [`/repos/${REPO}/commits/${MERGE}`]: {
        parents: [{ sha: MAIN }, { sha: SHA }],
      },
      [MERGE_CMP]: {
        files: [{ filename: "src/lib/f0.ts", status: "modified" }],
      },
      [CMP]: {
        status: "ahead",
        files: [
          ...many,
          {
            filename: "docs/x.md",
            status: "renamed",
            previous_filename: ".github/old.yml",
          },
        ],
      },
      [RUNS]: {
        workflow_runs: [
          {
            id: 55,
            path: ".github/workflows/ci.yml",
            event: "pull_request",
            head_sha: SHA,
            head_branch: "dot/w",
            head_repository: { full_name: REPO },
            created_at: T,
            status: "completed",
            conclusion: "success",
            pull_requests: [{ number: 7 }],
          },
        ],
      },
      [`/repos/${REPO}/actions/runs/55/jobs?filter=latest&per_page=100&page=1`]:
        {
          jobs: greenJobs,
        },
      [COMMENTS]: [comment(`Review: clean at ${SHA} on ${OLD}`)],
      [`/repos/${REPO}/issues/7`]: { performed_via_github_app: codex },
      [PULLS_AT]: [
        { number: 7, head: { sha: SHA } },
        // A stacked pull request holds the commit but has another head.
        { number: 8, head: { sha: "e".repeat(40) } },
      ],
      [EVENTS]: [{ event: "labeled" }, { event: "head_ref_force_pushed" }],
      [BRANCH]: [{ number: 7 }],
      [ON_MAIN]: { status: "ahead" },
      ...extra,
    };
  }

  async function gathered(answers: Record<string, unknown>) {
    const asked: string[] = [];
    const f = await gather(
      async (p) => {
        asked.push(p);
        if (!(p in answers)) throw new Error(`unexpected ${p}`);
        return answers[p];
      },
      REPO,
      7,
    );
    return { f, asked };
  }

  it("maps GitHub's answers into facts", async () => {
    const { f } = await gathered(api());
    expect(f.pull).toMatchObject({
      app: codex,
      user: OWNER,
      labels: ["x"],
      base: { sha: MAIN, repo: REPO },
      head: { repo: REPO, sha: SHA },
    });
    expect(f.files).toHaveLength(101);
    expect(f.files[100]).toEqual({
      filename: "docs/x.md",
      status: "renamed",
      previous_filename: ".github/old.yml",
    });
    expect(f.filesComplete).toBe(true);
    expect(f.runs[0]).toMatchObject({
      pulls: [7],
      head_branch: "dot/w",
      head_repo: REPO,
      created_at: T,
    });
    expect(f.jobs[55]).toEqual(greenJobs);
    expect(f.comments[0]).toMatchObject({ app: claude, user: OWNER });
    expect(f.sameHead).toEqual([]);
    expect(f.branchPulls).toEqual([]);
    expect(f.retargeted).toBe(false);
    expect(f.onMain).toEqual({ [OLD]: true });
    // Judged an hour after the run, only the rename out of .github/ holds
    // it back.
    expect(reasons({ ...f, checkedAt: "2026-11-28T13:00:00Z" })).toEqual([
      "changes .github/old.yml",
    ]);
  });

  it("reads the files from main to the head, not from the pull request, whose base can change", async () => {
    const { asked } = await gathered(api());
    expect(asked).toContain(CMP);
    expect(asked.some((p) => p.includes("/pulls/7/files"))).toBe(false);
  });

  it("adds the files of GitHub's test merge, which a head with two merge bases can hide from the compare", async () => {
    // The head reverts a test to an old merge base's copy: the compare from
    // main misses it, the test merge deletes it.
    const { f } = await gathered(
      api({
        [CMP]: { files: [{ filename: "src/lib/a.ts", status: "modified" }] },
        [MERGE_CMP]: {
          files: [
            { filename: "src/lib/a.ts", status: "modified" },
            { filename: "src/test/nudges.test.ts", status: "removed" },
          ],
        },
      }),
    );
    expect(f.testMerge).toBe("ok");
    expect(f.files).toEqual([
      { filename: "src/lib/a.ts", status: "modified" },
      { filename: "src/test/nudges.test.ts", status: "removed" },
    ]);
    expect(deniedPaths(f.files)).toEqual(["src/test/nudges.test.ts"]);
  });

  it("marks a test merge of another main commit or another head as stale, and none as missing", async () => {
    for (const parents of [
      [{ sha: OLD }, { sha: SHA }],
      [{ sha: MAIN }, { sha: OLD }],
      [{ sha: MAIN }],
      [{ sha: MAIN }, { sha: SHA }, { sha: OLD }],
    ]) {
      const { f, asked } = await gathered(
        api({ [`/repos/${REPO}/commits/${MERGE}`]: { parents } }),
      );
      expect(f.testMerge, JSON.stringify(parents)).toBe("stale");
      expect(asked).not.toContain(MERGE_CMP);
    }
    const answers = api();
    const pr = answers[`/repos/${REPO}/pulls/7`] as Record<string, unknown>;
    answers[`/repos/${REPO}/pulls/7`] = { ...pr, merge_commit_sha: null };
    expect((await gathered(answers)).f.testMerge).toBe("missing");
  });

  it("counts a test merge compare cut at its limit as incomplete", async () => {
    const full = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` }));
    expect(
      (await gathered(api({ [MERGE_CMP]: { files: full } }))).f.filesComplete,
    ).toBe(false);
  });

  it("counts a compare cut at its limit, or with no file list, as incomplete", async () => {
    const full = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` }));
    expect(
      (await gathered(api({ [CMP]: { files: full } }))).f.filesComplete,
    ).toBe(false);
    expect(
      (await gathered(api({ [CMP]: { status: "ahead" } }))).f.filesComplete,
    ).toBe(false);
  });

  it("finds another open pull request on the same head", async () => {
    const { f } = await gathered(
      api({
        [PULLS_AT]: [
          { number: 7, head: { sha: SHA } },
          { number: 9, head: { sha: SHA } },
        ],
      }),
    );
    expect(f.sameHead).toEqual([9]);
  });

  it("finds a closed pull request from the same branch", async () => {
    const { f } = await gathered(
      api({ [BRANCH]: [{ number: 7 }, { number: 9, state: "closed" }] }),
    );
    expect(f.branchPulls).toEqual([9]);
  });

  it("finds a change of base, and counts a cut history as one", async () => {
    for (const event of [
      "base_ref_changed",
      "automatic_base_change_succeeded",
      "automatic_base_change_failed",
      "base_ref_force_pushed",
      "base_ref_deleted",
    ]) {
      expect(
        (await gathered(api({ [EVENTS]: [{ event }] }))).f.retargeted,
        event,
      ).toBe(true);
    }
    const page = Array.from({ length: 100 }, () => ({ event: "labeled" }));
    const cut = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        `/repos/${REPO}/issues/7/events?per_page=100&page=${i + 1}`,
        page,
      ]),
    );
    expect((await gathered(api(cut))).f.retargeted).toBe(true);
  });

  it("marks a review base main doesn't hold, or one GitHub can't find", async () => {
    for (const status of ["diverged", "behind"]) {
      const { f } = await gathered(api({ [ON_MAIN]: { status } }));
      expect(f.onMain, status).toEqual({ [OLD]: false });
    }
    const answers = api();
    delete answers[ON_MAIN];
    expect((await gathered(answers)).f.onMain).toEqual({ [OLD]: false });
  });

  it("checks only the deciding verdict's base, so others' comments add no calls", async () => {
    const junk = Array.from({ length: 6 }, (_, i) =>
      comment(`Review: clean at ${SHA} on ${String(i).repeat(40)}`, {
        id: 10 + i,
        user: { login: "stranger" },
        performed_via_github_app: null,
      }),
    );
    const answers = api();
    answers[COMMENTS] = [...junk, ...(answers[COMMENTS] as unknown[])];
    const { f, asked } = await gathered(answers);
    expect(asked.filter((p) => p.endsWith("...main"))).toEqual([ON_MAIN]);
    expect(f.onMain).toEqual({ [OLD]: true });
  });

  it("checks no base when the verdict isn't clean or the pull request isn't into main", async () => {
    const a = await gathered(
      api({
        [COMMENTS]: [comment(`Review: findings at ${SHA} on ${OLD}`)],
      }),
    );
    expect(a.asked.some((p) => p.endsWith("...main"))).toBe(false);

    const answers = api();
    const pr = answers[`/repos/${REPO}/pulls/7`] as Record<string, unknown>;
    answers[`/repos/${REPO}/pulls/7`] = {
      ...pr,
      base: { ref: "dot/base", sha: MAIN, repo: { full_name: REPO } },
    };
    const b = await gathered(answers);
    expect(b.f.onMain).toEqual({});
    expect(b.asked.some((p) => p.endsWith("...main"))).toBe(false);
  });

  it("asks for no jobs when there's no CI run to judge", async () => {
    const { f, asked } = await gathered(api({ [RUNS]: { workflow_runs: [] } }));
    expect(f.jobs).toEqual({});
    expect(asked.some((p) => p.includes("/jobs"))).toBe(false);
  });

  it("counts cut lists of pull requests as shared", async () => {
    const cut = (prefix: string) =>
      Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [
          `${prefix}per_page=100&page=${i + 1}`,
          Array.from({ length: 100 }, (_, j) => ({
            number: 1000 + j,
            head: { sha: OLD },
          })),
        ]),
      );
    const { f } = await gathered(
      api({
        ...cut(`/repos/${REPO}/commits/${SHA}/pulls?`),
        ...cut(BRANCH_PATH),
      }),
    );
    expect(f.sameHead).toEqual([0]);
    expect(f.branchPulls).toEqual([0]);
  });

  it("refuses to judge with no head commit", async () => {
    await expect(
      gathered({ [`/repos/${REPO}/pulls/7`]: { head: {}, base: {} } }),
    ).rejects.toThrow("no head commit");
  });
});

describe("auto-merge: the workflow", () => {
  const wf = readFileSync(
    path.join(process.cwd(), ".github/workflows/automerge.yml"),
    "utf8",
  );
  const code = wf
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");

  it("is off until the repository variable turns it on", () => {
    expect(code).toContain("vars.AUTOMERGE == 'on'");
  });

  it("never runs a pull request's code with a write token", () => {
    expect(code).not.toContain("pull_request_target");
    expect(code).toMatch(
      /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/,
    );
    expect(code).toContain("persist-credentials: false");
    expect(code).toContain("sparse-checkout: .github/automerge");
    expect(code).not.toMatch(/npm (ci|install|run)/);
    // The workflow's own default is read-only; only the one job writes.
    expect(code).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(code).toContain("actions: read");
    expect(code).not.toContain("checks:");
  });

  it("runs on a comment only when the reviewer app posted it", () => {
    expect(code).toContain(
      "github.event.comment.performed_via_github_app.slug == 'claude'",
    );
    expect(POLICY.reviewer).toBe("claude");
  });

  it("runs on the verdict line the script takes and the guide gives, which names no model", () => {
    const start = /startsWith\(github\.event\.comment\.body, '([^']+)'\)/.exec(
      code,
    )?.[1];
    expect(start).toBe("Review: clean at ");
    expect(
      parseVerdict({
        ...verdict(10, "clean"),
        body: `${start}${SHA} on ${MAIN}`,
      })?.kind,
    ).toBe("clean");
    const read = (f: string) =>
      readFileSync(path.join(process.cwd(), f), "utf8");
    const guide = read("CONTRIBUTING.md");
    expect(guide).toContain(`\`${start}<full head commit id> on <full main`);
    for (const text of [wf, guide, read(".github/automerge/automerge.ts")])
      expect(text).not.toMatch(/\b(fable|opus|sonnet|haiku|gpt)\b/i);
  });

  it("puts nothing from the event into a shell line", () => {
    for (const line of code.split("\n").filter((l) => /^\s*run:/.test(l))) {
      expect(line).not.toContain("${{");
    }
  });

  it("only follows CI runs for this repo's own pull requests", () => {
    expect(code).toContain("github.event.workflow_run.event == 'pull_request'");
    expect(code).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository",
    );
  });

  it("queues each pull request on its own", () => {
    expect(code).toMatch(
      /group: automerge-\$\{\{ github\.event\.workflow_run\.pull_requests\[0\]\.number \|\| github\.event\.issue\.number \}\}/,
    );
    expect(code).toContain("cancel-in-progress: false");
  });

  it("names CI's workflow and the jobs the policy requires", () => {
    const ci = readFileSync(path.join(process.cwd(), POLICY.ciPath), "utf8");
    expect(ci).toMatch(/^name: CI$/m);
    expect(code).toContain("workflows: [CI]");
    for (const job of POLICY.jobs)
      expect(ci).toMatch(new RegExp(`^ {2}${job}:$`, "m"));
  });
});

describe("auto-merge: read again before merging", () => {
  const now = (over: Record<string, unknown> = {}) => ({
    state: "open",
    draft: false,
    base: { ref: "main" },
    head: { sha: SHA },
    labels: [{ name: "x" }],
    ...over,
  });

  it("finds nothing when the pull request is as judged", () => {
    expect(changedSince(facts().pull, now())).toEqual([]);
  });

  it("stops on a change of base, head, state, draft or the opt-out label since it was judged", () => {
    const judged = facts().pull;
    expect(changedSince(judged, now({ base: { ref: "dot/other" } }))).toEqual([
      "base changed since judged",
    ]);
    expect(changedSince(judged, now({ head: { sha: OLD } }))).toEqual([
      "head moved since judged",
    ]);
    expect(changedSince(judged, now({ state: "closed" }))).toEqual([
      "closed since judged",
    ]);
    expect(changedSince(judged, now({ draft: true }))).toEqual([
      "made a draft since judged",
    ]);
    expect(
      changedSince(judged, now({ labels: [{ name: "no-automerge" }] })),
    ).toEqual(["labelled no-automerge since judged"]);
  });

  it("stops on an answer it can't read", () => {
    expect(changedSince(facts().pull, null).length).toBeGreaterThan(0);
    expect(changedSince(facts().pull, now({ labels: undefined }))).toEqual([
      "labels unreadable",
    ]);
  });

  it("reads the pull request again between judging and the merge call", () => {
    const code = readFileSync(
      path.join(process.cwd(), ".github/automerge/automerge.ts"),
      "utf8",
    );
    const reread = code.indexOf("changedSince(facts.pull, await get(");
    const put = code.indexOf('call("PUT"');
    expect(reread).toBeGreaterThan(0);
    expect(put).toBeGreaterThan(reread);
  });
});
