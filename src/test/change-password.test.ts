import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ENVIRONMENT,
  guarded,
  hookFrom,
  type Io,
  MODES,
  main,
  modeFrom,
  votingSoon,
} from "../../scripts/change-password";

const PROJECT = "bold-fire-97549624";
const REPO = "dtauerbach/unprompted";
const HOOK =
  "https://api.vercel.com/v1/integrations/deploy/prj_MugUULlzR5PE2egmroX5q09fR6N4/hookSecret1";
const NEON = `https://console.neon.tech/api/v2/projects/${PROJECT}`;
const LIVE = "br-live-1";
const EMPTY = "br-empty-1";
const PAGE = "https://unprompted.chat";
const OWNER_ONLY = {
  protection_rules: [
    {
      type: "required_reviewers",
      reviewers: [{ type: "User", reviewer: { login: "dtauerbach" } }],
    },
    { type: "branch_policy" },
  ],
  deployment_branch_policy: {
    protected_branches: false,
    custom_branch_policies: true,
  },
};

const past = (id: string, branch_id: string, how: string, at: string) => ({
  id,
  branch_id,
  status: how,
  how,
  created_at: at,
  ends: Number.POSITIVE_INFINITY,
});

// A made-up Neon, Vercel, GitHub and site, on a clock that only moves when
// the script waits. The site works while it holds an open connection or the
// password it was built with is the one its database takes, which is the
// newest only once Neon has applied it.
class World {
  now = new Date("2026-12-29T15:00:00Z").getTime();
  password: Record<string, number> = { [LIVE]: 1, [EMPTY]: 1 };
  takes: Record<string, number> = { [LIVE]: 1, [EMPTY]: 1 };
  changedAt: Record<string, string> = {
    [LIVE]: "2026-11-04T01:40:57Z",
    [EMPTY]: "2026-12-23T01:21:08Z",
  };
  vercelHas = 1;
  syncTakes = 25_000;
  syncAt = Number.POSITIVE_INFINITY;
  built = 1;
  connected = true;
  deployment = 1;
  status = "success";
  statusAt = "2026-12-29T14:00:00Z";
  deploying: { ends: number; password: number; n: number } | undefined;
  // Builds that Vercel throws out or that go wrong for reasons of their own.
  failNext = 0;
  // A deploy that works but whose site can't reach the database.
  liveButSick = false;
  // The page that names the deployment doesn't load, this many times.
  pageFails = 0;
  // GitHub stops answering, this many times or once a deploy is under way.
  statusFails = 0;
  statusSoon = false;
  rolesDown = false;
  deployTakes = 90_000;
  // After Vercel says a deploy worked, how long people still get the last one.
  swapTakes = 12_000;
  swap: { at: number; go: () => void } | undefined;
  broken = false;
  siteDown = false;
  hookStatus: number | "cut" | "lost" = 201;
  environment: unknown = OWNER_ONLY;
  environmentStatus = 200;
  policies: unknown = { branch_policies: [{ name: "main", type: "branch" }] };
  liveName = "production";
  more: { id: string; name: string }[] = [];
  strayCompute = false;
  liveReasons = ["vercel production branch"];
  emptyDefault = true;
  emptyReasons: string[] = [];
  // "cut": it happens, but its answer never arrives.
  resetAnswer: number | "cut" | "lost" = 200;
  dateMoves = true;
  restartStatus = 200;
  restartBreaks = false;
  state = "active";
  // How the next thing Neon does ends, and how long it takes.
  opEnds: "finished" | "failed" = "finished";
  opTakes = 8_000;
  opsDown = false;
  listTakes = 1_000;
  ops: {
    id: string;
    branch_id: string;
    status: string;
    created_at: string;
    ends: number;
    how: string;
    then?: () => void;
  }[] = [
    // An old failure of its own, and other branches' business.
    past("op-a", LIVE, "failed", "2026-11-04T01:00:00Z"),
    past("op-b", LIVE, "finished", "2026-12-01T01:00:00Z"),
    past("op-c", EMPTY, "failed", "2026-11-04T01:00:00Z"),
    past("op-d", EMPTY, "finished", "2026-12-01T01:00:00Z"),
    past("op-e", "br-x-1", "running", "2026-12-29T14:59:00Z"),
    past("op-f", "br-x-1", "failed", "2026-12-29T14:59:30Z"),
  ];
  calls: string[] = [];
  lines: string[] = [];
  bodyRead = false;
  onRestart: (() => void) | undefined;

  secret(branch: string) {
    return `npg_made-up-${branch}-${this.password[branch]}`;
  }

  tick() {
    if (this.now >= this.syncAt) {
      this.vercelHas = this.password[LIVE] ?? 0;
      this.syncAt = Number.POSITIVE_INFINITY;
    }
    if (this.swap && this.now >= this.swap.at) {
      this.swap.go();
      this.swap = undefined;
    }
    const d = this.deploying;
    if (d && this.now >= d.ends) {
      this.deploying = undefined;
      // A build migrates first, so it fails with a password that's gone.
      const bad = this.broken || this.failNext-- > 0;
      if (d.password === this.takes[LIVE] && !bad) {
        this.status = "success";
        this.statusAt = new Date(this.now).toISOString();
        this.swap = {
          at: this.now + this.swapTakes,
          go: () => {
            this.deployment = d.n;
            this.built = d.password;
            this.connected = true;
            this.siteDown ||= this.liveButSick;
          },
        };
      } else this.status = "failure";
    }
    for (const o of this.ops)
      if (this.now >= o.ends && o.status === "running") {
        o.status = o.how;
        if (o.how === "finished") o.then?.();
      }
  }

  healthy() {
    return (
      !this.siteDown && (this.connected || this.built === this.takes[LIVE])
    );
  }

  op(branch: string, then?: () => void) {
    // Listed in no particular order.
    this.ops.push({
      id: `op-${this.ops.length}`,
      branch_id: branch,
      status: "running",
      created_at: new Date(this.now + this.ops.length).toISOString(),
      ends: this.now + this.opTakes,
      how: this.opEnds,
      then,
    });
    this.opEnds = "finished";
    this.opTakes = 8_000;
  }

  newest = 1;

  io: Io = {
    now: () => new Date(this.now),
    sleep: async (ms) => {
      this.now += ms;
      this.tick();
    },
    log: (l) => this.lines.push(l),
    f: (async (input: string | URL, init?: RequestInit) => {
      this.tick();
      const url = String(input);
      const method = init?.method ?? "GET";
      this.calls.push(`${method} ${url}`);
      const auth = new Headers(init?.headers).get("authorization");
      const ok = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), { status });
      if (url.startsWith(NEON)) {
        expect(auth).toBe("Bearer neon-key");
        return this.neon(method, url.slice(NEON.length), ok);
      }
      // Neon's key goes to Neon alone.
      expect(auth ?? "").not.toContain("neon-key");
      if (url.startsWith(`https://api.github.com/repos/${REPO}/`)) {
        expect(auth).toBe("Bearer gh-token");
        expect(method).toBe("GET");
        if (url.endsWith(`/environments/${ENVIRONMENT}`))
          return ok(this.environment, this.environmentStatus);
        if (url.endsWith("/deployment-branch-policies"))
          return ok(this.policies);
        if (url.endsWith("/commits/main/status")) {
          if (this.statusFails-- > 0) return ok({}, 503);
          if (this.statusSoon && this.deploying) this.statusFails = 1e6;
        }
        if (url.endsWith("/commits/main/status"))
          return ok({
            statuses: [
              { context: "other", state: "failure", target_url: "x" },
              {
                context: "Vercel",
                state: this.status,
                updated_at: this.statusAt,
                target_url: `https://vercel.com/team/unprompted/${name(this.newest)}`,
              },
            ],
          });
      }
      expect(auth).toBeNull();
      if (url === HOOK) {
        expect(method).toBe("POST");
        const h = this.hookStatus;
        if (h === "lost") throw new TypeError(`fetch failed ${HOOK}`);
        if (h !== "cut" && h >= 300) return ok({ hook: HOOK }, h);
        this.newest++;
        this.status = "pending";
        this.deploying = {
          ends: this.now + this.deployTakes,
          password: this.vercelHas,
          n: this.newest,
        };
        if (h === "cut") throw new TypeError(`cut ${HOOK}`);
        return ok({ job: { id: "j", state: "PENDING" } }, h);
      }
      if (url === `${PAGE}/v1/health`)
        return this.healthy() ? ok({ ok: true }) : ok({ ok: false }, 503);
      if (url === `${PAGE}/` && this.pageFails-- > 0) return ok({}, 500);
      if (url === `${PAGE}/`)
        return new Response(
          `<script src="/a.js?dpl=dpl_${name(this.deployment)}"></script>`,
        );
      throw new Error(`unexpected ${method} ${url}`);
    }) as typeof fetch,
  };

  neon(
    method: string,
    path: string,
    ok: (b: unknown, status?: number) => Response,
  ): Response {
    if (method === "GET" && path.startsWith("/branches?search="))
      return ok({
        branches: [
          {
            id: LIVE,
            name: this.liveName,
            default: false,
            restricted_actions: this.liveReasons.map((reason) => ({ reason })),
          },
          {
            id: EMPTY,
            name: "preview-base",
            default: this.emptyDefault,
            restricted_actions: this.emptyReasons.map((reason) => ({ reason })),
          },
          ...this.more,
          { id: "br-x-1", name: "preview/production" },
        ],
      });
    const m = /^\/branches\/([^/]+)\/(.+)$/.exec(path);
    const branch = m?.[1] ?? "";
    if (method === "GET" && m?.[2] === "roles" && this.rolesDown)
      return ok({ message: "npg_x" }, 503);
    if (method === "GET" && m?.[2] === "roles")
      return ok({
        roles: [
          { name: "other", updated_at: "2020-01-01T00:00:00Z" },
          { name: "neondb_owner", updated_at: this.changedAt[branch] },
        ],
      });
    if (method === "GET" && m?.[2] === "endpoints")
      return ok({
        endpoints: [
          { id: `ep-${branch}`, branch_id: branch, current_state: this.state },
          ...(this.strayCompute
            ? [{ id: `ep-${EMPTY}`, branch_id: EMPTY, current_state: "active" }]
            : []),
        ],
      });
    if (method === "GET" && path === "/operations?limit=100")
      return this.opsDown
        ? ok({ message: "npg_x" }, 500)
        : // What it has only just begun isn't listed yet.
          ok({
            operations: this.ops.filter(
              (o) => this.now - Date.parse(o.created_at) >= this.listTakes,
            ),
          });
    if (method === "POST" && m?.[2] === "roles/neondb_owner/reset_password") {
      const a = this.resetAnswer;
      if (a === "lost") throw new TypeError(`fetch failed ${NEON}`);
      if (typeof a === "number" && a >= 300) return ok({ message: "no" }, a);
      const made = (this.password[branch] ?? 0) + 1;
      this.password[branch] = made;
      if (this.dateMoves)
        this.changedAt[branch] = new Date(this.now).toISOString();
      this.op(branch, () => {
        this.takes[branch] = made;
      });
      if (branch === LIVE) this.syncAt = this.now + this.syncTakes;
      if (a === "cut") throw new TypeError(`cut ${this.secret(branch)}`);
      const res = ok({ role: { password: this.secret(branch) } }, a);
      for (const k of ["json", "text", "arrayBuffer", "blob"] as const)
        Object.defineProperty(res, k, {
          value: async () => {
            this.bodyRead = true;
            return "";
          },
        });
      return res;
    }
    const e = /^\/endpoints\/ep-(.+)\/restart$/.exec(path)?.[1];
    if (method === "POST" && e) {
      if (this.restartStatus < 300) {
        // A compute takes the newest password as it starts.
        this.takes[e] = this.password[e] ?? 0;
        if (e === LIVE) {
          this.connected = this.built === this.takes[LIVE];
          if (this.restartBreaks) this.siteDown = true;
        }
        this.op(e);
        this.onRestart?.();
      }
      return ok({}, this.restartStatus);
    }
    throw new Error(`unexpected ${method} ${path}`);
  }

  run(mode: string, env: Record<string, string | undefined> = {}) {
    return main(
      [mode],
      {
        NEON_API_KEY: "neon-key",
        NEON_PROJECT_ID: PROJECT,
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: "gh-token",
        VERCEL_DEPLOY_HOOK: HOOK,
        ...env,
      },
      this.io,
    );
  }

  resets() {
    return this.calls.filter((c) => c.includes("reset_password"));
  }
  restarts() {
    return this.calls.filter((c) => c.endsWith("/restart"));
  }
  deploys() {
    return this.calls.filter((c) => c === `POST ${HOOK}`);
  }
  said() {
    return this.lines.join("\n");
  }
}

const name = (n: number) => `Deployment${String(n).padStart(6, "0")}`;

let w: World;
beforeEach(() => {
  w = new World();
});

// Whatever happened, nothing secret was printed or read.
const quiet = () => {
  expect(w.said()).not.toMatch(/npg_|hookSecret|neon-key|gh-token/);
  expect(w.bodyRead).toBe(false);
};

describe("changing the live password", () => {
  it("deploys once first, changes it, moves the site to it and ends old connections", async () => {
    expect(await w.run("change")).toBe(0);
    expect(w.password[LIVE]).toBe(2);
    expect(w.password[EMPTY]).toBe(1);
    expect(w.built).toBe(2);
    expect(w.healthy()).toBe(true);
    const order = w.calls.filter((c) => c.startsWith("POST"));
    expect(order).toEqual([
      `POST ${HOOK}`,
      `POST ${NEON}/branches/${LIVE}/roles/neondb_owner/reset_password`,
      `POST ${HOOK}`,
      `POST ${NEON}/endpoints/ep-${LIVE}/restart`,
    ]);
    expect(w.said()).toContain("Done.");
    quiet();
  });

  it("waits until people get the new deploy before it ends connections", async () => {
    w.swapTakes = 60_000;
    let built = 0;
    w.onRestart = () => {
      built = w.built;
    };
    expect(await w.run("change")).toBe(0);
    expect(built).toBe(2);
  });

  it("tries again when Vercel gets the password late", async () => {
    w.syncTakes = 100_000;
    expect(await w.run("change")).toBe(0);
    expect(w.resets()).toHaveLength(1);
    expect(w.deploys()).toHaveLength(3);
    expect(w.built).toBe(2);
  });

  it("says how to carry on when Vercel never gets it, and finishing then works", async () => {
    w.syncTakes = Number.POSITIVE_INFINITY;
    expect(await w.run("change")).toBe(1);
    expect(w.restarts()).toEqual([]);
    expect(w.said()).toMatch(
      /There is a new password\. I couldn't confirm[\s\S]*Save changes[\s\S]*finish/,
    );
    quiet();
    // The person presses Save changes, then runs finish.
    w.vercelHas = 2;
    w.lines = [];
    expect(await w.run("finish")).toBe(0);
    expect(w.resets()).toHaveLength(1);
    expect(w.password[LIVE]).toBe(2);
    expect(w.healthy()).toBe(true);
    expect(w.restarts()).toHaveLength(1);
  });

  it("changes nothing when the first, plain deploy doesn't go live", async () => {
    w.broken = true;
    expect(await w.run("change")).toBe(1);
    expect(w.resets()).toEqual([]);
    expect(w.said()).toContain("The password is the same as before");
    w = new World();
    w.hookStatus = 404;
    expect(await w.run("change")).toBe(1);
    expect(w.resets()).toEqual([]);
    w = new World();
    w.deployTakes = 3_600_000;
    expect(await w.run("change")).toBe(1);
    expect(w.resets()).toEqual([]);
  });

  it("changes nothing while the site is unwell or behind main", async () => {
    w.siteDown = true;
    expect(await w.run("change")).toBe(1);
    w.siteDown = false;
    w.newest = 2;
    expect(await w.run("change")).toBe(1);
    w.newest = 1;
    w.status = "pending";
    expect(await w.run("change")).toBe(1);
    expect(w.calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  });

  it("asks for a new password once, whatever comes back", async () => {
    for (const a of [401, 403, 404, 423] as const) {
      w = new World();
      w.resetAnswer = a;
      expect(await w.run("change")).toBe(1);
      expect(w.resets()).toHaveLength(1);
      expect(w.deploys()).toHaveLength(1);
      expect(w.said()).toContain("the old one still works");
      quiet();
    }
    // Nothing says whether it happened: going on is right for the site either
    // way, but it only says done when Neon's date shows that it did.
    for (const a of ["cut", "lost", 500, 503] as const)
      for (const dateMoves of [true, false]) {
        w = new World();
        w.resetAnswer = a;
        w.dateMoves = dateMoves;
        const known = a === "cut" && dateMoves;
        expect(await w.run("change")).toBe(known ? 0 : 1);
        expect(w.resets()).toHaveLength(1);
        expect(w.built).toBe(w.password[LIVE]);
        expect(w.healthy()).toBe(true);
        expect(w.said()).not.toContain("still works");
        if (known) expect(w.said()).toContain("Done. The old password");
        else {
          expect(w.said()).not.toMatch(/Done\.|no longer opens/);
          expect(w.said()).toContain("count it as not changed");
        }
        quiet();
      }
  });

  it("isn't fooled by a list that doesn't have Neon's newest work yet", async () => {
    w.listTakes = 6_000;
    w.io.log = (l) => {
      w.lines.push(l);
      if (l.startsWith("That worked.")) w.opEnds = "failed";
    };
    expect(await w.run("change")).toBe(0);
    expect(w.said()).toContain("I'm restarting it");
    expect(w.takes[LIVE]).toBe(2);
    // Nor when it never shows that the restart began.
    w = new World();
    w.onRestart = () => {
      w.listTakes = 1e12;
    };
    expect(await w.run("change")).toBe(1);
    expect(w.said()).toContain("didn't confirm that connections");
  });

  it("goes by Neon's yes, even if the role's date didn't move", async () => {
    w.dateMoves = false;
    expect(await w.run("change")).toBe(0);
    expect(w.built).toBe(2);
  });

  it("has the database take a password that Neon failed to apply", async () => {
    for (const how of ["failed", "slow"]) {
      w = new World();
      w.io.log = (l) => {
        w.lines.push(l);
        // Just before the reset, so it's the reset's own that goes wrong.
        if (!l.startsWith("That worked.")) return;
        if (how === "failed") w.opEnds = "failed";
        else w.opTakes = 600_000;
      };
      const code = await w.run("change");
      expect(w.takes[LIVE]).toBe(2);
      expect(w.built).toBe(2);
      expect(w.healthy()).toBe(true);
      if (how === "failed") {
        expect(code).toBe(0);
        expect(w.said()).toContain("I'm restarting it");
        expect(w.said()).toContain("Done.");
      } else {
        // Still under way after a good while: nothing is cut off for it.
        expect(w.said()).not.toContain("I'm restarting it");
      }
    }
  });

  it("never says done when Neon stops answering, and still checks the site", async () => {
    w.io.log = (l) => {
      w.lines.push(l);
      if (l.startsWith("There is a new password")) w.opsDown = true;
    };
    expect(await w.run("change")).toBe(1);
    expect(w.said()).toMatch(/Not done: the site works right now[\s\S]*finish/);
    expect(w.healthy()).toBe(true);
    quiet();
    // And when that starts with the restart, which also takes the site down.
    w = new World();
    w.restartBreaks = true;
    w.onRestart = () => {
      w.opsDown = true;
    };
    expect(await w.run("change")).toBe(1);
    expect(w.said()).toContain("now it isn't reaching its database");
    expect(w.said()).toContain("finish");
  });

  it("isn't fooled by the old deployment still answering", async () => {
    // The page fails once as the deploy starts, and the newest status is a
    // failed deploy's, so nothing names the one that serves.
    w.syncTakes = 60_000;
    w.io.log = (l) => {
      w.lines.push(l);
      if (l.includes("(try 2)")) w.pageFails = 1;
    };
    expect(await w.run("change")).toBe(0);
    expect(w.built).toBe(2);
    expect(w.said()).toContain("(try 2)");
  });

  it("doesn't take a deploy that can't reach the database for a working one", async () => {
    w.liveButSick = true;
    expect(await w.run("change")).toBe(1);
    expect(w.resets()).toEqual([]);
  });

  it("waits for a slow deploy rather than cancelling it with another", async () => {
    w.io.log = (l) => {
      w.lines.push(l);
      if (l.startsWith("There is a new password")) w.deployTakes = 720_000;
    };
    expect(await w.run("change")).toBe(0);
    expect(w.deploys()).toHaveLength(2);
  });

  it("asks for a deploy once, and looks for it when the answer is lost", async () => {
    w.hookStatus = "cut";
    expect(await w.run("change")).toBe(0);
    expect(w.deploys()).toHaveLength(2);
    quiet();
    w = new World();
    w.hookStatus = "lost";
    expect(await w.run("change")).toBe(1);
    expect(w.deploys()).toHaveLength(1);
    expect(w.resets()).toEqual([]);
    quiet();
  });

  it("shows nothing of Vercel's when it won't deploy after the change", async () => {
    w.io.log = (l) => {
      w.lines.push(l);
      if (l.startsWith("There is a new password")) w.hookStatus = 429;
    };
    expect(await w.run("change")).toBe(1);
    expect(w.said()).toMatch(/I couldn't confirm[\s\S]*finish/);
    // Nothing points at Vercel's password, so it doesn't say so.
    expect(w.said()).not.toContain("Save changes");
    quiet();
  });

  it("gives up in time when nothing works, well before the vote", async () => {
    w.now = new Date("2026-12-29T23:44:00Z").getTime();
    w.syncTakes = Number.POSITIVE_INFINITY;
    w.deployTakes = 540_000;
    expect(await w.run("change")).toBe(1);
    expect(w.resets()).toHaveLength(1);
    expect(votingSoon(new Date(w.now))).toBe(false);
    // The last try was cut short, but an earlier one had failed.
    expect(w.said()).toContain("Save changes");
  });

  it("asks for nothing when Neon goes quiet just before", async () => {
    w.io.log = (l) => {
      w.lines.push(l);
      if (l.startsWith("That worked.")) w.rolesDown = true;
    };
    expect(await w.run("change")).toBe(1);
    expect(w.resets()).toEqual([]);
    expect(w.said()).toContain("the old one still works");
    expect(w.said()).not.toContain("finish");
    // And from the start.
    w = new World();
    w.rolesDown = true;
    expect(await w.run("change")).toBe(1);
    expect(w.said()).toContain("Nothing was changed");
  });

  it("doesn't call the site unwell, or fine, when it can't see the deploy", async () => {
    w.io.log = (l) => {
      w.lines.push(l);
      if (l.startsWith("Deploying the site")) w.statusSoon = true;
    };
    expect(await w.run("change")).toBe(1);
    expect(w.built).toBe(2);
    expect(w.said()).toContain("The site answers right now, but may stop");
    expect(w.said()).not.toMatch(/failing|Done\./);
    expect(w.restarts()).toEqual([]);
  });

  it("doesn't start a deploy it couldn't tell from the old one", async () => {
    w.io.log = (l) => {
      w.lines.push(l);
      if (l.includes("(try 1)")) {
        w.pageFails = 3;
        w.statusFails = 12;
      }
    };
    expect(await w.run("change")).toBe(0);
    expect(w.said()).toContain("No deploy started.");
    expect(w.deploys()).toHaveLength(2);
    expect(w.built).toBe(2);
  });

  it("points to finish when change is run again after one that stopped", async () => {
    w.syncTakes = Number.POSITIVE_INFINITY;
    expect(await w.run("change")).toBe(1);
    w.lines = [];
    expect(await w.run("change")).toBe(1);
    expect(w.resets()).toHaveLength(1);
    expect(w.said()).toContain('pick "finish" instead');
  });

  it("says what finish knows, and never that it changed a password", async () => {
    expect(await w.run("finish")).toBe(0);
    expect(w.resets()).toEqual([]);
    expect(w.password[LIVE]).toBe(1);
    expect(w.said()).toContain(
      "nothing older opens the live database. Neon says it last changed on November 3, 2026",
    );
    expect(w.said()).not.toMatch(/The old password no longer|There is a new/);
    // A date that isn't one is never printed as it came.
    w = new World();
    w.changedAt[LIVE] = "npg_x";
    expect(await w.run("finish")).toBe(0);
    expect(w.said()).toContain("a date I can't read");
    quiet();
  });

  it("only touches the branch whose password goes to Vercel", async () => {
    w.liveReasons = [];
    expect(await w.run("change")).toBe(1);
    w.liveReasons = ["vercel production branch read-write endpoint"];
    expect(await w.run("change")).toBe(1);
    w.liveReasons = ["vercel production branch"];
    w.liveName = "main";
    expect(await w.run("change")).toBe(1);
    w.liveName = "production";
    w.more = [{ id: "br-other-1", name: "production" }];
    expect(await w.run("change")).toBe(1);
    w.more = [];
    w.strayCompute = true;
    expect(await w.run("change")).toBe(1);
    expect(w.calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  });

  it("says so when the old connections may still be open", async () => {
    w.restartStatus = 409;
    expect(await w.run("change")).toBe(1);
    expect(w.said()).toMatch(/Nearly done[\s\S]*didn't confirm/);
    expect(w.healthy()).toBe(true);
    // Asleep, so there are none to end.
    w = new World();
    w.state = "idle";
    expect(await w.run("change")).toBe(0);
    expect(w.restarts()).toEqual([]);
  });

  it("says so when the site doesn't come back after its connections end", async () => {
    w.restartBreaks = true;
    expect(await w.run("change")).toBe(1);
    expect(w.said()).toContain("was fine until its connections were ended");
  });

  it("never prints a surprise's own words", async () => {
    w.io.f = (async () => {
      throw new Error(`boom ${HOOK} neon-key npg_x`);
    }) as unknown as typeof fetch;
    expect(await w.run("change")).toBe(1);
    quiet();
    w = new World();
    w.io.now = () => {
      throw new Error("neon-key");
    };
    expect(await w.run("change")).toBe(1);
    expect(w.said()).toContain("something I didn't expect");
    quiet();
  });
});

describe("the hours around the vote", () => {
  it("are 7:45 to 8:30 PM in New York, winter and summer", () => {
    const at = (s: string) => votingSoon(new Date(s));
    expect(at("2026-12-30T00:44:59Z")).toBe(false);
    expect(at("2026-12-30T00:45:00Z")).toBe(true);
    expect(at("2026-12-30T01:29:59Z")).toBe(true);
    expect(at("2026-12-30T01:30:00Z")).toBe(false);
    expect(at("2027-07-01T23:44:59Z")).toBe(false);
    expect(at("2027-07-01T23:45:00Z")).toBe(true);
    expect(at("2027-07-02T00:30:00Z")).toBe(false);
    expect(at("2026-12-30T05:00:00Z")).toBe(false);
  });

  it("refuse a change, and so does the hour before them", async () => {
    for (const at of [
      "2026-12-29T23:46:00Z",
      "2026-12-30T00:44:00Z",
      "2026-12-30T01:00:00Z",
    ]) {
      w = new World();
      w.now = new Date(at).getTime();
      expect(await w.run("change")).toBe(1);
      expect(w.calls.filter((c) => c.startsWith("POST"))).toEqual([]);
      expect(w.said()).toContain("before 6:45 PM or after 8:30 PM");
    }
    for (const at of ["2026-12-29T23:44:00Z", "2026-12-30T01:30:00Z"]) {
      w = new World();
      w.now = new Date(at).getTime();
      expect(await w.run("change")).toBe(0);
    }
  });

  it("stop one whose first deploy took too long, before the password changes", async () => {
    w.now = new Date("2026-12-29T23:44:50Z").getTime();
    const f = w.io.f;
    w.io.f = (async (...a: Parameters<typeof fetch>) => {
      if (w.deployment === 2)
        w.now = Math.max(w.now, Date.UTC(2026, 11, 30, 0, 5));
      return f(...a);
    }) as typeof fetch;
    expect(await w.run("change")).toBe(1);
    expect(w.deploys()).toHaveLength(1);
    expect(w.resets()).toEqual([]);
    expect(w.said()).toContain("The password wasn't changed");
  });

  it("leave old connections open for a finish that reaches them", async () => {
    w.now = new Date("2026-12-30T00:34:00Z").getTime();
    expect(await w.run("finish")).toBe(1);
    expect(w.deploys()).toHaveLength(1);
    expect(w.restarts()).toEqual([]);
    expect(w.said()).toContain("After 8:30 PM");
  });

  it("aren't told that a site is fine when only an old connection is", async () => {
    // A change stopped before any deploy: the last one was made with the old
    // password, and still answers.
    w.now = new Date("2026-12-30T00:50:00Z").getTime();
    w.password[LIVE] = 2;
    w.takes[LIVE] = 2;
    w.vercelHas = 2;
    w.changedAt[LIVE] = "2026-12-30T00:20:00Z";
    expect(w.healthy()).toBe(true);
    await w.run("finish");
    expect(w.said()).not.toContain("Nothing was done");
    expect(w.built).toBe(2);
    expect(w.restarts()).toEqual([]);
  });

  it("are kept clear of a restart that a working site can wait for", async () => {
    for (const at of ["2026-12-30T00:36:00Z", "2026-12-30T00:40:00Z"]) {
      w = new World();
      w.now = new Date(at).getTime();
      expect(await w.run("finish")).toBe(1);
      expect(w.restarts()).toEqual([]);
      expect(w.said()).toMatch(/Nothing was done/);
    }
    // One that starts in time but runs into them, with a database that
    // didn't take its newest password.
    w = new World();
    w.now = new Date("2026-12-30T00:34:30Z").getTime();
    w.ops.push(past("op-z", LIVE, "failed", "2026-12-29T23:00:00Z"));
    expect(await w.run("finish")).toBe(1);
    expect(w.restarts()).toEqual([]);
    expect(w.said()).toContain("After 8:30 PM");
  });

  it("let finish mend a site that's down, and only then", async () => {
    w.now = new Date("2026-12-30T00:50:00Z").getTime();
    expect(await w.run("finish")).toBe(1);
    expect(w.deploys()).toEqual([]);
    w.password[LIVE] = 2;
    w.takes[LIVE] = 2;
    w.vercelHas = 2;
    w.connected = false;
    expect(await w.run("finish")).toBe(1);
    expect(w.healthy()).toBe(true);
    expect(w.restarts()).toEqual([]);
  });
});

describe("who may run it", () => {
  const none = () =>
    expect(w.calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  const rules = (reviewers: unknown[]) => ({
    ...OWNER_ONLY,
    protection_rules: [{ type: "required_reviewers", reviewers }],
  });
  const user = (login: string) => ({ type: "User", reviewer: { login } });

  it("is the owner alone, on main alone, as GitHub's settings say", async () => {
    expect(await guarded(w.io, REPO, "gh-token")).toBe("yes");
    for (const environment of [
      {},
      { ...OWNER_ONLY, protection_rules: [] },
      rules([]),
      rules([user("someone")]),
      rules([user("dtauerbach"), user("someone")]),
      rules([{ type: "Team", reviewer: { login: "dtauerbach" } }]),
      { ...OWNER_ONLY, deployment_branch_policy: null },
      {
        ...OWNER_ONLY,
        deployment_branch_policy: { custom_branch_policies: false },
      },
    ]) {
      w = new World();
      w.environment = environment;
      for (const mode of ["change", "finish"])
        expect(await w.run(mode)).toBe(1);
      none();
      expect(w.said()).toContain("doesn't ask the repository's owner alone");
    }
    for (const branch_policies of [
      [],
      [{ name: "*" }],
      [{ name: "main" }, { name: "claude/*" }],
      [{ name: "main", type: "tag" }],
    ]) {
      w = new World();
      w.policies = { branch_policies };
      expect(await w.run("change")).toBe(1);
      none();
    }
  });

  it("isn't known while GitHub can't be read, and it says that instead", async () => {
    w.environmentStatus = 404;
    expect(await guarded(w.io, REPO, "gh-token")).toBe("no");
    for (const down of ["environment", "policies"]) {
      w = new World();
      if (down === "environment") w.environmentStatus = 503;
      else w.policies = {};
      expect(await guarded(w.io, REPO, "gh-token")).toBe("unknown");
      expect(await w.run("finish")).toBe(1);
      none();
      expect(w.said()).toContain("GitHub didn't let me read");
    }
  });

  it("needs the hook, and only this project's", async () => {
    expect(hookFrom(`${HOOK}\n`)).toBe(HOOK);
    for (const bad of [
      undefined,
      "",
      "https://example.com/x",
      HOOK.replace("prj_Mug", "prj_Xug"),
      HOOK.replace("https", "http"),
      `${HOOK}/../../x`,
      `${HOOK}?buildCache=false`,
    ]) {
      w = new World();
      expect(await w.run("change", { VERCEL_DEPLOY_HOOK: bad })).toBe(1);
      none();
      quiet();
    }
    expect(await w.run("change", { NEON_API_KEY: "" })).toBe(1);
  });

  it("takes one of its three words and nothing else", () => {
    for (const m of MODES) expect(modeFrom([m])).toBe(m);
    for (const a of [[], ["live"], ["change", "x"], [""]])
      expect(() => modeFrom(a)).toThrow(/Say one of/);
  });

  it("is written into the workflow too", () => {
    const y = readFileSync(".github/workflows/change-password.yml", "utf8");
    const [head, live] = y.split("\n  live:\n");
    // Only by hand: no push, clock or pull request starts it.
    const on = /\non:\n([\s\S]*?)\n\S/.exec(y)?.[1] ?? "";
    expect(on.match(/^ {2}\w+:/gm)).toEqual(["  workflow_dispatch:"]);
    const only = (job: string | undefined) =>
      /\n? {4}if: (?:>-\n)?([\s\S]*?)\n {4}runs-on/
        .exec(job ?? "")?.[1]
        ?.replace(/\s+/g, " ")
        .trim();
    expect(only(head)).toBe(
      "inputs.what == 'practice' && github.actor == github.repository_owner",
    );
    expect(only(live)).toBe(
      "(inputs.what == 'change' || inputs.what == 'finish') && github.actor == github.repository_owner && github.triggering_actor == github.repository_owner && github.ref == 'refs/heads/main'",
    );
    expect(live).toContain("\n    environment: live-database\n");
    expect(live).toMatch(/actions: read\n {6}statuses: read\n/);
    expect(y).toContain("\n  group: change-password\n");
    expect(y).toContain(`NEON_PROJECT_ID: ${PROJECT}\n`);
    // Longer than the script gives itself, and shorter than the job.
    expect(live).toMatch(/\n {4}timeout-minutes: 90\n/);
    expect(live).toMatch(/ {6}- timeout-minutes: 80\n/);
    expect(live).toContain("if: failure() || cancelled()");
    // The practice job never holds the hook, and runs only practice.
    expect(head).not.toContain("secrets.VERCEL_DEPLOY_HOOK");
    expect(head).toContain("change-password.ts practice\n");
    // A live run is the commit that was approved.
    expect(live).not.toContain("ref: main");
    expect(y).toContain("permissions: {}");
    expect(y).not.toMatch(/: write/);
    expect(y).toContain("cancel-in-progress: false");
    // A choice reaches the shell as a variable, never pasted into the line.
    expect(y).not.toMatch(/run:.*\$\{\{/);
  });
});

describe("practice", () => {
  it("changes the empty branch's password and nothing about the live site", async () => {
    expect(
      await w.run("practice", {
        VERCEL_DEPLOY_HOOK: undefined,
        GITHUB_TOKEN: undefined,
      }),
    ).toBe(0);
    expect(w.password).toEqual({ [LIVE]: 1, [EMPTY]: 2 });
    expect(w.calls.filter((c) => c.startsWith("POST"))).toEqual([
      `POST ${NEON}/branches/${EMPTY}/roles/neondb_owner/reset_password`,
      `POST ${NEON}/endpoints/ep-${EMPTY}/restart`,
    ]);
    expect(w.calls.some((c) => !c.includes(NEON))).toBe(false);
    quiet();
  });

  it("only touches the branch previews start from", async () => {
    w.emptyDefault = false;
    expect(await w.run("practice")).toBe(1);
    w.emptyDefault = true;
    w.emptyReasons = ["vercel production branch"];
    expect(await w.run("practice")).toBe(1);
    expect(w.calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  });

  it("says when Neon didn't confirm, or its date didn't move", async () => {
    w.restartStatus = 500;
    expect(await w.run("practice")).toBe(1);
    expect(w.said()).toContain("didn't confirm");
    w = new World();
    w.dateMoves = false;
    expect(await w.run("practice")).toBe(0);
    expect(w.said()).toContain("date for the role didn't move");
    w = new World();
    const f = w.io.f;
    w.io.f = (async (...a: Parameters<typeof fetch>) => {
      const res = await f(...a);
      if (w.resets().length) w.opsDown = true;
      return res;
    }) as typeof fetch;
    expect(await w.run("practice")).toBe(1);
    expect(w.said()).toContain("there is a new password");
  });

  it("fails when the key may not make passwords", async () => {
    w.resetAnswer = 403;
    expect(await w.run("practice")).toBe(1);
    expect(w.said()).toContain("(403)");
  });
});
