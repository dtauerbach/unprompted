import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type CommentFacts,
  decide,
  deniedPaths,
  type Facts,
  failingChecks,
  gather,
  POLICY,
  verdictFor,
} from "../../.github/automerge/automerge";

const REPO = "owner/repo";
const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const T = "2026-11-28T12:00:00Z";

const codex = { slug: "chatgpt-codex-connector" };
const claude = { slug: "claude" };
const actions = { slug: "github-actions" };

function verdict(
  id: number,
  kind: "clean" | "findings",
  sha = SHA,
  extra: Partial<CommentFacts> = {},
): CommentFacts {
  return {
    id,
    body: `Fable review of this pull request.\n\nFable review: ${kind} at ${sha}\n`,
    created_at: T,
    updated_at: T,
    app: claude,
    ...extra,
  };
}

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
      base: { ref: "main", repo: REPO },
      head: { ref: "dot/some-work", sha: SHA, repo: REPO },
      labels: [],
      app: codex,
      ...pull,
    },
    files: [
      { filename: "src/lib/jobs.ts" },
      { filename: "src/test/jobs.test.ts" },
    ],
    filesComplete: true,
    checks: [
      {
        id: 1,
        name: "check",
        status: "completed",
        conclusion: "success",
        app: actions,
      },
      {
        id: 2,
        name: "eval",
        status: "completed",
        conclusion: "success",
        app: actions,
      },
    ],
    comments: [verdict(10, "clean")],
    ...rest,
  };
}

function reasons(f: Facts): string[] {
  const d = decide(f);
  return d.merge ? [] : d.reasons;
}

describe("auto-merge policy", () => {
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
      reasons(facts({ pull: { base: { ref: "release", repo: REPO } } })),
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

  it("never merges a change to CI, this policy, the license, deploy settings or what bots read", () => {
    for (const filename of [
      ".github/workflows/ci.yml",
      ".github/workflows/automerge.yml",
      ".github/automerge/automerge.ts",
      "LICENSE",
      "vercel.json",
      "next.config.ts",
      "package.json",
      "package-lock.json",
      "vitest.config.ts",
      "vitest.eval.config.ts",
      "tsconfig.json",
      "biome.json",
      "scripts/check-migrations.ts",
      "src/test/global-setup.ts",
      "src/test/setup.ts",
      "content/skill.md",
      "AGENTS.md",
      "CLAUDE.md",
    ]) {
      expect(
        reasons(
          facts({ files: [{ filename: "src/lib/a.ts" }, { filename }] }),
        ).join(),
        filename,
      ).toContain(`changes ${filename}`);
    }
  });

  it("counts a rename out of a denied path, and leaves ordinary code alone", () => {
    expect(
      deniedPaths([
        {
          filename: "docs/ci.yml",
          previous_filename: ".github/workflows/ci.yml",
        },
      ]),
    ).toEqual([".github/workflows/ci.yml"]);
    expect(
      deniedPaths([
        { filename: "src/lib/jobs.ts" },
        { filename: "db/migrations/117_x.sql" },
        { filename: "evals/jobs.eval.ts" },
        { filename: "docs/MODEL.md" },
        { filename: "src/test/jobs.test.ts" },
      ]),
    ).toEqual([]);
  });

  it("refuses when the file list is cut short or empty", () => {
    expect(reasons(facts({ filesComplete: false }))).toContain(
      "file list incomplete",
    );
    expect(reasons(facts({ files: [] }))).toContain("no files");
  });

  it("needs both CI jobs passed on the head, from GitHub Actions", () => {
    expect(failingChecks([])).toEqual(["check: no run", "eval: no run"]);
    expect(
      failingChecks([
        {
          id: 1,
          name: "check",
          status: "in_progress",
          conclusion: null,
          app: actions,
        },
        {
          id: 2,
          name: "eval",
          status: "completed",
          conclusion: "failure",
          app: actions,
        },
      ]),
    ).toEqual(["check: in_progress", "eval: failure"]);
    // A run another app reports under the same name doesn't count.
    expect(
      failingChecks([
        {
          id: 1,
          name: "check",
          status: "completed",
          conclusion: "success",
          app: codex,
        },
        {
          id: 2,
          name: "eval",
          status: "completed",
          conclusion: "success",
          app: actions,
        },
      ]),
    ).toEqual(["check: no run"]);
  });

  it("judges each job by its newest run", () => {
    const ok = { status: "completed", conclusion: "success", app: actions };
    const bad = { status: "completed", conclusion: "failure", app: actions };
    expect(
      failingChecks([
        { id: 1, name: "check", ...bad },
        { id: 5, name: "check", ...ok },
        { id: 2, name: "eval", ...ok },
      ]),
    ).toEqual([]);
    expect(
      failingChecks([
        { id: 5, name: "check", ...bad },
        { id: 1, name: "check", ...ok },
        { id: 2, name: "eval", ...ok },
      ]),
    ).toEqual(["check: failure"]);
  });

  it("needs a review of the head commit itself", () => {
    expect(reasons(facts({ comments: [] }))).toContain(
      "no review of the head commit",
    );
    expect(reasons(facts({ comments: [verdict(10, "clean", OLD)] }))).toContain(
      "no review of the head commit",
    );
  });

  it("takes the review only from the reviewer app, so an author can't clear itself", () => {
    expect(
      reasons(facts({ comments: [verdict(10, "clean", SHA, { app: codex })] })),
    ).toContain("no review of the head commit");
    expect(
      reasons(facts({ comments: [verdict(10, "clean", SHA, { app: null })] })),
    ).toContain("no review of the head commit");
  });

  it("goes by the newest verdict on the head", () => {
    expect(
      verdictFor([verdict(10, "clean"), verdict(11, "findings")], SHA),
    ).toBe("findings");
    expect(
      verdictFor([verdict(10, "findings"), verdict(11, "clean")], SHA),
    ).toBe("clean");
    expect(
      reasons(
        facts({ comments: [verdict(10, "clean"), verdict(11, "findings")] }),
      ),
    ).toContain("review of the head commit isn't clean");
    // A verdict on an older commit doesn't count either way.
    expect(
      verdictFor([verdict(10, "clean"), verdict(11, "findings", OLD)], SHA),
    ).toBe("clean");
  });

  it("treats an edited verdict as findings, since anyone acting as the account can edit it", () => {
    const edited = verdict(10, "clean", SHA, {
      updated_at: "2026-11-28T12:05:00Z",
    });
    expect(verdictFor([edited], SHA)).toBe("findings");
    expect(verdictFor([verdict(9, "clean"), edited], SHA)).toBe("findings");
    expect(
      verdictFor(
        [verdict(10, "clean", SHA, { updated_at: "2026-11-28T12:00:03Z" })],
        SHA,
      ),
    ).toBe("clean");
    expect(
      verdictFor(
        [verdict(10, "clean", SHA, { updated_at: "not a time" })],
        SHA,
      ),
    ).toBe("findings");
  });

  it("reads the verdict only from a line of its own, with a full commit id", () => {
    const quoted = {
      ...verdict(10, "clean"),
      body: `> Fable review: clean at ${SHA} soon`,
    };
    expect(verdictFor([quoted], SHA)).toBe(null);
    const short = {
      ...verdict(10, "clean"),
      body: `Fable review: clean at ${SHA.slice(0, 12)}`,
    };
    expect(verdictFor([short], SHA)).toBe(null);
  });
});

describe("gathering the facts", () => {
  it("maps GitHub's answers, the app on the issue and every page of files", async () => {
    const many = Array.from({ length: 100 }, (_, i) => ({
      filename: `src/lib/f${i}.ts`,
    }));
    const asked: string[] = [];
    const answers: Record<string, unknown> = {
      [`/repos/${REPO}/pulls/7`]: {
        state: "open",
        draft: false,
        merged: false,
        mergeable: true,
        labels: [{ name: "x" }],
        base: { ref: "main", repo: { full_name: REPO } },
        head: { ref: "dot/w", sha: SHA, repo: { full_name: REPO } },
        performed_via_github_app: null,
      },
      [`/repos/${REPO}/pulls/7/files?per_page=100&page=1`]: many,
      [`/repos/${REPO}/pulls/7/files?per_page=100&page=2`]: [
        { filename: "docs/x.md", previous_filename: ".github/old.yml" },
      ],
      [`/repos/${REPO}/commits/${SHA}/check-runs?filter=all&per_page=100&page=1`]:
        {
          check_runs: [
            {
              id: 3,
              name: "check",
              status: "completed",
              conclusion: "success",
              app: actions,
            },
          ],
        },
      [`/repos/${REPO}/issues/7/comments?per_page=100&page=1`]: [
        {
          id: 4,
          body: "hi",
          created_at: T,
          updated_at: T,
          performed_via_github_app: claude,
        },
      ],
      [`/repos/${REPO}/issues/7`]: { performed_via_github_app: codex },
    };
    const f = await gather(
      async (p) => {
        asked.push(p);
        if (!(p in answers)) throw new Error(`unexpected ${p}`);
        return answers[p];
      },
      REPO,
      7,
    );
    expect(f.pull).toMatchObject({
      app: codex,
      labels: ["x"],
      head: { repo: REPO, sha: SHA },
    });
    expect(f.files).toHaveLength(101);
    expect(f.files[100]).toEqual({
      filename: "docs/x.md",
      previous_filename: ".github/old.yml",
    });
    expect(f.filesComplete).toBe(true);
    expect(f.checks).toEqual([
      {
        id: 3,
        name: "check",
        status: "completed",
        conclusion: "success",
        app: actions,
      },
    ]);
    expect(f.comments[0]?.app).toEqual(claude);
    expect(asked).toContain(`/repos/${REPO}/issues/7`);
  });

  it("marks the file list incomplete when GitHub has more pages than it lists", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}` }));
    const f = await gather(
      async (p) => {
        if (p.includes("/files")) return full;
        if (p.includes("/check-runs")) return { check_runs: [] };
        if (p.includes("/comments")) return [];
        return { head: { sha: SHA }, base: {} };
      },
      REPO,
      7,
    );
    expect(f.filesComplete).toBe(false);
    expect(f.pull.head.repo).toBe(null);
  });
});

describe("the auto-merge workflow", () => {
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

  it("names the CI jobs the policy requires", () => {
    const ci = readFileSync(
      path.join(process.cwd(), ".github/workflows/ci.yml"),
      "utf8",
    );
    expect(ci).toMatch(/^name: CI$/m);
    expect(code).toContain("workflows: [CI]");
    for (const job of POLICY.checks)
      expect(ci).toMatch(new RegExp(`^ {2}${job}:$`, "m"));
  });
});
