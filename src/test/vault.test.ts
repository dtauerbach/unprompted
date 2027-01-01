// The Vault job against a made-up GitHub and Infisical. The stand-in puts the
// secret in every answer and every error it gives, so a line that repeats
// anything it was told fails here.

import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AUDIENCE,
  askFrom,
  main,
  nameFrom,
  PRACTICE,
  Stop,
  typedIn,
  USES,
} from "../../scripts/vault";

const IDENTITY = "11111111-2222-3333-4444-555555555555";
const PROJECT = "66666666-7777-8888-9999-aaaaaaaaaaaa";
const SUBJECT = "repo:owner@1/repo@2:ref:refs/heads/main";
const note = `x.${Buffer.from(JSON.stringify({ sub: SUBJECT })).toString("base64url")}.NOTESIGNATURE`;
const PASS = "PASSPASSPASS";
const RIGHT = "RIGHTTOASKFORANOTE";
const MADE = "m4de-Of_r4ndom-bytes-0123456789abcdefghijkl";
const KEPT = "kept-Of_r4ndom-bytes-0123456789abcdefghijkl";
const NOTES =
  "https://run.actions.githubusercontent.com/1//idtoken/2?api-version=2.0";
const VAULT = "https://us.infisical.com";

class World {
  secrets = new Map<string, string>();
  calls: { method: string; url: URL; init: RequestInit }[] = [];
  lines: string[] = [];
  bodiesRead: string[] = [];
  lasts: unknown = 600;
  most: unknown = 600;
  hidden: unknown = false;
  // Says yes to a save and keeps nothing, as when it waits for approval.
  parks = false;
  // Answers by "METHOD path", ahead of the usual ones. null drops the line.
  force = new Map<string, (number | null)[]>();
  // Saves, then drops the line.
  losesAnswer = false;
  // Another run's save lands between the look and this one's.
  racer = "";

  private answer(where: string, status: number, body: unknown): Response {
    const res = new Response(
      JSON.stringify({ body, leak: [...this.secrets.values(), MADE] }),
      { status },
    );
    const real = body as Record<string, unknown>;
    res.json = async () => {
      this.bodiesRead.push(where);
      return real;
    };
    res.text = async () => {
      this.bodiesRead.push(where);
      return JSON.stringify(real);
    };
    return res;
  }

  f = async (address: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(address);
    const method = init.method ?? "GET";
    this.calls.push({ method, url, init });
    const where = `${method} ${url.pathname}`;
    const forced = this.force.get(where)?.shift();
    if (forced === null)
      throw new Error(`lost ${[...this.secrets.values()]} ${PASS}`);
    if (forced !== undefined)
      return this.answer(where, forced, { message: `no: ${MADE} ${PASS}` });
    const auth = new Headers(init.headers).get("authorization");
    if (url.origin === new URL(NOTES).origin)
      return auth === `Bearer ${RIGHT}` &&
        url.searchParams.get("audience") === AUDIENCE
        ? this.answer(where, 200, { value: note })
        : this.answer(where, 401, {});
    if (url.origin !== VAULT) throw new Error(`went to ${url.origin}`);
    if (url.pathname === "/api/v1/auth/oidc-auth/login") {
      const sent = JSON.parse(String(init.body));
      expect(sent).toEqual({ identityId: IDENTITY, jwt: note });
      return this.answer(where, 200, {
        accessToken: PASS,
        expiresIn: this.lasts,
        accessTokenMaxTTL: this.most,
      });
    }
    if (auth !== `Bearer ${PASS}`) return this.answer(where, 401, {});
    const name = url.pathname.split("/").pop() as string;
    if (method === "GET") {
      expect(Object.fromEntries(url.searchParams)).toEqual({
        projectId: PROJECT,
        environment: "dev",
        secretPath: "/",
        type: "shared",
        viewSecretValue: expect.stringMatching(/^(true|false)$/),
        expandSecretReferences: "false",
        includeImports: "false",
      });
      const secretValue = this.secrets.get(name);
      if (!secretValue) return this.answer(where, 404, { message: MADE });
      return this.answer(where, 200, {
        secret: { secretValue, secretValueHidden: this.hidden },
      });
    }
    expect(method).toBe("POST");
    const sent = JSON.parse(String(init.body));
    expect(sent).toEqual({
      projectId: PROJECT,
      environment: "dev",
      secretPath: "/",
      type: "shared",
      secretValue: MADE,
      secretComment: expect.any(String),
    });
    if (this.racer) this.secrets.set(name, this.racer);
    if (this.secrets.has(name)) return this.answer(where, 400, {});
    if (!this.parks) this.secrets.set(name, sent.secretValue);
    if (this.losesAnswer) throw new Error(`lost ${sent.secretValue}`);
    return this.answer(where, 200, { secret: sent });
  };

  env: Record<string, string | undefined> = {
    VAULT_IDENTITY_ID: IDENTITY,
    VAULT_PROJECT_ID: PROJECT,
    ACTIONS_ID_TOKEN_REQUEST_URL: NOTES,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: RIGHT,
  };

  run(args: string[], uses: typeof USES = USES): Promise<number> {
    return main(
      args,
      this.env,
      {
        f: this.f,
        sleep: async () => {},
        log: (l) => this.lines.push(l),
        random: () => MADE,
      },
      uses,
    );
  }

  said = () => this.lines.join("\n");
  sent = () => this.calls.map((c) => `${c.method} ${c.url.pathname}`);
  posts = () => this.sent().filter((c) => c.startsWith("POST /api/v4"));
}

let w: World;
let dir: string;
beforeEach(() => {
  w = new World();
  dir = mkdtempSync(join(tmpdir(), "vault-"));
  w.env.GITHUB_STEP_SUMMARY = join(dir, "summary");
  writeFileSync(w.env.GITHUB_STEP_SUMMARY, "");
});

const hides = (text: string, more: string[] = []) => {
  for (const s of [MADE, KEPT, PASS, RIGHT, note, "NOTESIGNATURE", ...more])
    expect(text).not.toContain(s);
};
// After every test, however it went: nothing secret was printed, and none was
// put in an address.
afterEach(() => {
  hides(w.said());
  hides(readFileSync(join(dir, "summary"), "utf8"));
  for (const c of w.calls) hides(c.url.href);
  rmSync(dir, { recursive: true });
});

const at = (name: string) => `/api/v4/secrets/${name}`;

describe("create", () => {
  it("saves a random secret under a new name, and reads none back", async () => {
    expect(await w.run(["create", "SLACK_KEY"])).toBe(0);
    expect(w.secrets.get("SLACK_KEY")).toBe(MADE);
    expect(w.said()).toBe("SLACK_KEY is in the vault. Nobody has seen it.");
    expect(w.sent().slice(2)).toEqual([
      `GET ${at("SLACK_KEY")}`,
      `POST ${at("SLACK_KEY")}`,
      `GET ${at("SLACK_KEY")}`,
    ]);
    // Each look asks not to be told the secret, and no answer that could hold
    // it is read.
    for (const c of w.calls.filter((c) => c.url.pathname === at("SLACK_KEY")))
      if (c.method === "GET")
        expect(c.url.searchParams.get("viewSecretValue")).toBe("false");
    expect(w.bodiesRead.filter((b) => b.includes("/api/v4"))).toEqual([]);
  });

  it("never replaces a secret", async () => {
    w.secrets.set("SLACK_KEY", KEPT);
    expect(await w.run(["create", "SLACK_KEY"])).toBe(1);
    expect(w.said()).toContain("already has SLACK_KEY");
    expect(w.secrets.get("SLACK_KEY")).toBe(KEPT);
    expect(w.posts()).toEqual([]);
  });

  it("doesn't claim a name someone else took meanwhile", async () => {
    w.racer = KEPT;
    expect(await w.run(["create", "SLACK_KEY"])).toBe(1);
    expect(w.said()).toContain("didn't save SLACK_KEY (400)");
    expect(w.secrets.get("SLACK_KEY")).toBe(KEPT);
  });

  it("stops rather than save when it can't tell whether the name is taken", async () => {
    w.force.set(`GET ${at("SLACK_KEY")}`, [500, 500, 500, 500]);
    expect(await w.run(["create", "SLACK_KEY"])).toBe(1);
    expect(w.posts()).toEqual([]);
  });

  it("says so when the project doesn't know the identity", async () => {
    w.force.set(`GET ${at("SLACK_KEY")}`, [403]);
    expect(await w.run(["create", "SLACK_KEY"])).toBe(1);
    expect(w.said()).toContain("with the role Member");
    expect(w.posts()).toEqual([]);
  });

  it("says so when the project has no such environment", async () => {
    w.force.set(`POST ${at("SLACK_KEY")}`, [404]);
    expect(await w.run(["create", "SLACK_KEY"])).toBe(1);
    expect(w.said()).toContain("no environment with the slug dev");
  });

  it("finds a save whose answer was lost, and asks only once", async () => {
    w.losesAnswer = true;
    expect(await w.run(["create", "SLACK_KEY"])).toBe(0);
    expect(w.posts()).toHaveLength(1);
  });

  it("doesn't say it's saved when Infisical only parked it", async () => {
    w.parks = true;
    expect(await w.run(["create", "SLACK_KEY"])).toBe(1);
    expect(w.said()).toContain("isn't in the vault");
    expect(w.posts()).toHaveLength(1);
  });
});

describe("use", () => {
  it("hands the secret to its use alone and prints only what that says", async () => {
    w.secrets.set("SLACK_KEY", KEPT);
    let got = "";
    expect(
      await w.run(["use", "SLACK_KEY"], {
        SLACK_KEY: async (s) => {
          got = s;
          return "Slack took it.";
        },
      }),
    ).toBe(0);
    expect(got).toBe(KEPT);
    expect(w.said()).toBe("Used SLACK_KEY. Slack took it.");
    expect(w.posts()).toEqual([]);
  });

  it("has no use for a name that isn't on the list, and asks for nothing", async () => {
    for (const name of ["SLACK_KEY", "TO_STRING"]) {
      expect(await w.run(["use", name])).toBe(1);
      expect(w.said()).toContain(`No use is written for ${name}`);
    }
    expect(w.calls).toEqual([]);
  });

  it("keeps the secret in even when a use lets it slip", async () => {
    w.secrets.set("SLACK_KEY", KEPT);
    const slips: (typeof USES)[string][] = [
      async (s) => `It was ${s}.`,
      async (s) => {
        throw new Error(`failed with ${s}`);
      },
      async (s) => {
        throw new Stop(`failed with ${s}`);
      },
    ];
    for (const slip of slips) {
      w.lines = [];
      await w.run(["use", "SLACK_KEY"], { SLACK_KEY: slip });
      expect(w.lines).toHaveLength(1);
      hides(w.said());
    }
  });

  it("gives a use no way to print", async () => {
    w.secrets.set("SLACK_KEY", KEPT);
    let given: string[] = [];
    await w.run(["use", "SLACK_KEY"], {
      SLACK_KEY: async (_, io) => {
        given = Object.keys(io);
        return "ok";
      },
    });
    expect(given).toEqual(["f", "sleep"]);
  });

  it("passes on a use's own reason for stopping", async () => {
    w.secrets.set("SLACK_KEY", KEPT);
    const uses = {
      SLACK_KEY: async () => {
        throw new Stop("Slack says it's an old one.");
      },
    };
    expect(await w.run(["use", "SLACK_KEY"], uses)).toBe(1);
    expect(w.said()).toBe("Slack says it's an old one.");
  });

  it("stops when the secret is missing, hidden or not given", async () => {
    const uses = { SLACK_KEY: async () => "never" };
    expect(await w.run(["use", "SLACK_KEY"], uses)).toBe(1);
    expect(w.said()).toContain("The vault has no SLACK_KEY");
    w.secrets.set("SLACK_KEY", KEPT);
    for (const hidden of [true, undefined, "false"]) {
      w.hidden = hidden;
      w.lines = [];
      expect(await w.run(["use", "SLACK_KEY"], uses)).toBe(1);
      expect(w.said()).toContain("not use it");
    }
    w.lines = [];
    w.force.set(`GET ${at("SLACK_KEY")}`, [403]);
    expect(await w.run(["use", "SLACK_KEY"], uses)).toBe(1);
    expect(w.said()).toContain("(403)");
    expect(w.said()).not.toContain("never");
  });
});

describe("practice", () => {
  it("makes a secret once and uses it each time", async () => {
    expect(await w.run(["practice"])).toBe(0);
    expect(w.secrets.get(PRACTICE)).toBe(MADE);
    expect(w.said()).toContain("the signature checked out");
    expect(w.said()).toContain("Practice worked.");
    expect(await w.run(["practice"])).toBe(0);
    expect(w.posts()).toHaveLength(1);
  });

  it("stops on a secret it didn't make", async () => {
    w.secrets.set(PRACTICE, "someone typed this");
    expect(await w.run(["practice"])).toBe(1);
    expect(w.said()).toContain("isn't what this job made");
    hides(w.said(), ["someone typed this"]);
  });
});

describe("getting in", () => {
  it("does nothing until both ids are there and look like ids", async () => {
    for (const key of ["VAULT_IDENTITY_ID", "VAULT_PROJECT_ID"])
      for (const value of ["", undefined, "KEY-PASTED-BY-MISTAKE"]) {
        w = Object.assign(w, { lines: [] });
        const was = w.env[key];
        w.env[key] = value;
        expect(await w.run(["practice"])).toBe(1);
        expect(w.said()).toContain("Nothing was done.");
        hides(w.said(), ["PASTED"]);
        w.env[key] = was;
      }
    expect(w.calls).toEqual([]);
  });

  it("asks only GitHub for the note", async () => {
    for (const url of [
      undefined,
      "",
      "not an address",
      "http://run.actions.githubusercontent.com/x",
      "https://actions.githubusercontent.com.evil.example/x",
      "https://evilactions.githubusercontent.com/x",
      "https://run.actions.githubusercontent.com:8443/x",
      "https://run.actions.githubusercontent.com@evil.example/x",
    ]) {
      w.env.ACTIONS_ID_TOKEN_REQUEST_URL = url;
      expect(await w.run(["practice"])).toBe(1);
    }
    expect(w.calls).toEqual([]);
  });

  it("follows no redirect, and sends each thing only where it belongs", async () => {
    await w.run(["practice"]);
    for (const { url, init } of w.calls) {
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      const all = JSON.stringify(init);
      if (url.origin === VAULT) expect(all).not.toContain(RIGHT);
      else {
        expect(all).not.toContain(PASS);
        expect(all).not.toContain(MADE);
      }
    }
  });

  it("says what Infisical should be told when it refuses the run", async () => {
    w.force.set("POST /api/v1/auth/oidc-auth/login", [403]);
    expect(await w.run(["practice"])).toBe(1);
    expect(w.said()).toContain(SUBJECT);
    expect(w.said()).toContain(AUDIENCE);
  });

  it("tries again when a service is busy, then gives up in its own words", async () => {
    w.force.set("POST /api/v1/auth/oidc-auth/login", [503, null, 429]);
    expect(await w.run(["practice"])).toBe(0);
    w.lines = [];
    w.force.set("POST /api/v1/auth/oidc-auth/login", [null, null, null, null]);
    expect(await w.run(["practice"])).toBe(1);
    expect(w.said()).toContain("Infisical didn't answer");
    w.lines = [];
    w.force.set(`GET ${new URL(NOTES).pathname}`, [500, 500, 500, 500]);
    expect(await w.run(["practice"])).toBe(1);
    expect(w.said()).toContain("GitHub didn't say who this run is");
  });

  it("won't take a pass that lasts", async () => {
    for (const lasts of [2_592_000, 901, 0, -1, "600", undefined, Number.NaN]) {
      w.lasts = lasts;
      w.lines = [];
      expect(await w.run(["create", "SLACK_KEY"])).toBe(1);
      expect(w.said()).toContain("longer than 15 minutes");
    }
    w.lasts = 600;
    for (const most of [2_592_000, 901, 0, "600"]) {
      w.most = most;
      w.lines = [];
      expect(await w.run(["create", "SLACK_KEY"])).toBe(1);
      expect(w.said()).toContain("longer than 15 minutes");
    }
    expect(w.secrets.size).toBe(0);
    w.most = undefined;
    expect(await w.run(["create", "SLACK_KEY"])).toBe(0);
  });
});

describe("what it's asked", () => {
  it("takes a plain name and repeats nothing else", async () => {
    for (const ok of ["SLACK_KEY", "A_1", "NEON_API_KEY"])
      expect(nameFrom(ok)).toBe(ok);
    for (const bad of [
      undefined,
      "",
      "PLAIN",
      "slack_key",
      "SLACK_KEY\n::set-output",
      "../SLACK_KEY",
      "SLACK_KEY?x=1",
      "sk-live-SECRETVALUE",
      "_A",
      "A__B",
      `A_${"B".repeat(64)}`,
    ]) {
      w.lines = [];
      expect(await w.run(["create", bad as string])).toBe(1);
      if (bad) expect(w.said()).not.toContain(bad);
    }
    expect(w.calls).toEqual([]);
  });

  it("knows three things to do", () => {
    expect(askFrom(["practice"])).toEqual({ what: "practice" });
    expect(askFrom(["use", "A_B"])).toEqual({ what: "use", name: "A_B" });
    for (const bad of [[], ["read", "A_B"], ["practice", "A_B"], ["create"]])
      expect(() => askFrom(bad)).toThrow(Stop);
    expect(() => askFrom(["use", "A_B", "https://evil.example"])).toThrow(Stop);
  });
});

describe("what was typed", () => {
  const typed = (event: string) => {
    const path = join(dir, "event.json");
    writeFileSync(path, event);
    return typedIn(path);
  };

  it("comes from GitHub's file", () => {
    const from = (inputs: unknown) => typed(JSON.stringify({ inputs }));
    expect(from({ what: "create", name: "A_B" })).toEqual(["create", "A_B"]);
    expect(from({ what: "use" })).toEqual(["use", ""]);
    // Practice has no name to give, so one typed with it is left alone.
    expect(from({ what: "practice", name: "A_B" })).toEqual(["practice"]);
  });

  it("is nothing when the file isn't as expected", () => {
    expect(typedIn(undefined)).toEqual([]);
    expect(typedIn(join(dir, "missing"))).toEqual([]);
    for (const event of ["", "null", "{}", '{"inputs":null}', KEPT])
      expect(typed(event)).toEqual([]);
  });
});

// The script itself, as the job runs it, so what Node prints counts too.
describe("run for real", () => {
  const start = (inputs: Record<string, string>, fake: string) => {
    const event = join(dir, "event.json");
    writeFileSync(event, JSON.stringify({ inputs }));
    const pre = join(dir, "fake.mjs");
    writeFileSync(pre, fake);
    return spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--import", pre, "scripts/vault.ts"],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          ...w.env,
          GITHUB_EVENT_PATH: event,
        } as unknown as NodeJS.ProcessEnv,
      },
    );
  };

  it("makes a new secret each time and never prints it", () => {
    const out = join(dir, "sent");
    const fake = `
      import { appendFileSync } from "node:fs";
      const saved = new Map();
      globalThis.fetch = async (url, init = {}) => {
        const u = new URL(url);
        const json = (b, status = 200) => new Response(JSON.stringify(b), { status });
        if (u.hostname.endsWith("githubusercontent.com")) return json({ value: ${JSON.stringify(note)} });
        if (u.pathname.endsWith("/login")) return json({ accessToken: ${JSON.stringify(PASS)}, expiresIn: 600 });
        if (init.method === "POST") {
          const { secretValue } = JSON.parse(init.body);
          saved.set(u.pathname, secretValue);
          appendFileSync(${JSON.stringify(out)}, secretValue + "\\n");
          return json({ secret: { secretValue } });
        }
        const secretValue = saved.get(u.pathname);
        return secretValue ? json({ secret: { secretValue, secretValueHidden: false } }) : json({}, 404);
      };`;
    const practice = { what: "practice", name: "" };
    const runs = [start(practice, fake), start(practice, fake)];
    const made = readFileSync(out, "utf8").trim().split("\n");
    expect(new Set(made).size).toBe(2);
    for (const m of made) expect(m).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const r of runs) {
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("Practice worked.");
      hides(r.stdout + r.stderr, made);
    }
    hides(readFileSync(join(dir, "summary"), "utf8"), made);
  });

  it("says nothing of a surprise", () => {
    const r = start(
      { what: "practice" },
      `globalThis.fetch = async () => ({ status: 200, json: async () => ({ value: ${JSON.stringify(note)} }) });
       JSON.stringify = () => { throw new Error(${JSON.stringify(KEPT)}); };`,
    );
    expect(r.stdout).toContain("something I didn't expect");
    expect(r.status).toBe(1);
    hides(r.stdout + r.stderr);
  });

  it("says nothing of what a lost line said", () => {
    const r = start(
      { what: "practice" },
      `globalThis.setTimeout = (f) => { queueMicrotask(f); return { unref() {} }; };
       globalThis.fetch = async (url) => {
         if (String(url).includes("githubusercontent.com")) return new Response(JSON.stringify({ value: ${JSON.stringify(note)} }));
         throw new Error(${JSON.stringify(`${KEPT} ${PASS}`)}, { cause: ${JSON.stringify(KEPT)} });
       };`,
    );
    expect(r.stdout).toContain("Infisical didn't answer");
    expect(r.status).toBe(1);
    hides(r.stdout + r.stderr);
  });

  it("says nothing of what fails on its own, outside the run", () => {
    for (const how of [
      `Promise.reject(new Error(${JSON.stringify(KEPT)}))`,
      `setImmediate(() => { throw new Error(${JSON.stringify(KEPT)}); })`,
    ]) {
      const r = start(
        { what: "practice" },
        `globalThis.fetch = () => { ${how}; return new Promise((r) => setTimeout(r, 5000)); };`,
      );
      expect(r.stdout).toContain("something I didn't expect");
      expect(r.status).toBe(1);
      hides(r.stdout + r.stderr);
    }
  });

  it("never repeats a secret pasted where the name goes", () => {
    const r = start({ what: "create", name: KEPT }, "");
    expect(r.stdout).toContain("Give a name in capitals");
    expect(r.status).toBe(1);
    hides(r.stdout + r.stderr);
  });
});

describe("the workflow", () => {
  const y = readFileSync(".github/workflows/vault.yml", "utf8");

  it("starts only by hand, by the owner, on main", () => {
    const on = /\non:\n([\s\S]*?)\n\S/.exec(y)?.[1] ?? "";
    expect(on.match(/^ {2}\w+:/gm)).toEqual(["  workflow_dispatch:"]);
    const only = y.match(/\n {4}if: >-\n([\s\S]*?)\n {4}runs-on/)?.[1];
    expect(only?.replace(/\s+/g, " ").trim()).toBe(
      "github.actor == github.repository_owner && github.triggering_actor == github.repository_owner && github.ref == 'refs/heads/main'",
    );
    expect(y.match(/\n {4}runs-on/g)).toHaveLength(1);
  });

  it("holds no secret and no right to change the repository", () => {
    expect(y).not.toContain("secrets.");
    expect(y).toContain("\npermissions: {}\n");
    expect(y.match(/^ +[\w-]+: (read|write)$/gm)?.map((l) => l.trim())).toEqual(
      ["contents: read", "id-token: write"],
    );
    expect(y).toContain("persist-credentials: false");
    expect(y).toContain("cancel-in-progress: false");
  });

  it("installs nothing, and puts what's typed nowhere it would be printed", () => {
    expect(y.match(/uses: .*/g)).toEqual([
      "uses: actions/checkout@v4",
      "uses: actions/setup-node@v4",
    ]);
    expect(y).not.toMatch(/npm |npx /);
    expect(y.match(/ run: .*/g)).toEqual([
      " run: node --experimental-strip-types scripts/vault.ts",
    ]);
    // GitHub prints a step's variables and command, and lists each run's name.
    expect(Array.from(y.matchAll(/\$\{\{(.*?)\}\}/g), (m) => m[1])).toEqual([
      " inputs.what ",
    ]);
    expect(y).not.toMatch(/inputs(\.|\[["'])name|event\.inputs/);
  });

  it("names one identity and one project, each by its own id", () => {
    const ids = ["VAULT_IDENTITY_ID", "VAULT_PROJECT_ID"].map(
      (k) => new RegExp(`^ +${k}: "?([0-9a-f-]{36})"?$`, "m").exec(y)?.[1],
    );
    for (const id of ids)
      expect(id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("is the only one that can ask GitHub who it is", () => {
    for (const f of readdirSync(".github/workflows"))
      if (f !== "vault.yml")
        expect(readFileSync(`.github/workflows/${f}`, "utf8"), f).not.toMatch(
          /id-token|write-all/,
        );
  });
});
