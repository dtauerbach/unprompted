// Puts a new random secret in the project's shared vault, or reads one and
// uses it, without anyone seeing it. .github/workflows/vault.yml runs it, by
// hand, on main. docs/VAULT.md says what belongs in the vault and how to set
// it up. The vault is an Infisical project.
//
//   create <NAME>   make a random secret and save it under a new name
//   use <NAME>      read a secret and do the one thing USES says it's for
//   practice        both, with a secret nothing depends on
//
// The job holds no key of its own. GitHub gives each run a signed note saying
// which repository and branch it's running for, and Infisical swaps that for
// a pass of a few minutes.
//
// The logs of a public repository are public, so this prints only its own
// words. No answer is ever printed, and an answer that could hold a secret is
// read only where the secret is about to be used. A secret goes only where the
// code in USES sends it: what a run is asked for picks from that list and can't
// name a place of its own.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SECOND = 1_000;
const INFISICAL = "https://us.infisical.com";
// The environment a new Infisical project opens on. The vault uses only it.
const ENVIRONMENT = "dev";
// Who GitHub's note is for. The identity in Infisical names the same one.
export const AUDIENCE = "https://github.com/dtauerbach";
// A pass that outlives its run is one more thing to lose.
const LONGEST_PASS = 15 * 60;
export const PRACTICE = "VAULT_PRACTICE";

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type Io = {
  f: Fetch;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  random: () => string;
};

// A stop with something to say to the person who started it. Anything else
// thrown is a surprise, and its message is never shown.
export class Stop extends Error {}

// What each secret is for: the whole list of places one can go. A use does one
// fixed thing with the secret and says only whether it worked. It never puts
// the secret in its answer, in an error or in an address. A new use is a new
// entry here, so it's a pull request a person reads. It's given no way to print:
// what it answers is looked at first.
export type Use = (
  secret: string,
  io: Pick<Io, "f" | "sleep">,
) => Promise<string>;
export const USES: Readonly<Record<string, Use>> = {
  // Signs a fixed line and checks it, which needs the real secret and sends it
  // nowhere.
  [PRACTICE]: async (secret) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret))
      throw new Stop(
        `${PRACTICE} isn't what this job made. Delete it in Infisical and practice again.`,
      );
    const sign = (key: string) =>
      createHmac("sha256", key).update("unprompted vault practice").digest();
    if (
      !timingSafeEqual(sign(secret), sign(secret)) ||
      timingSafeEqual(sign(secret), sign(`${secret}x`))
    )
      throw new Stop("Practice stopped: the secret didn't sign as it should.");
    return "It signed a line and the signature checked out.";
  },
};

// The name is public. One that doesn't look like a name is never repeated, in
// case a secret was pasted in its place.
export function nameFrom(value: string | undefined): string {
  if (!/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(value ?? "") || !value)
    throw new Stop(
      "Give a name in capitals with at least one underscore, such as SLACK_SIGNING_KEY. Nothing was done.",
    );
  if (value.length > 64)
    throw new Stop("That name is over 64 characters. Nothing was done.");
  return value;
}

// What was typed on the Actions page, from the file GitHub keeps it in. A
// step's variables and its command are printed in the log before it runs, so
// what was typed is in neither: it could be a secret pasted in the wrong box.
export function typedIn(path: string | undefined): string[] {
  try {
    const { what, name } = JSON.parse(readFileSync(path ?? "", "utf8")).inputs;
    return what === "practice" ? [what] : [String(what), String(name ?? "")];
  } catch {
    return [];
  }
}

export type Ask =
  | { what: "create" | "use"; name: string }
  | { what: "practice" };

export function askFrom(args: string[]): Ask {
  const [what, name, ...more] = args;
  if (what === "practice" && !name && !more.length) return { what };
  if ((what === "create" || what === "use") && !more.length)
    return { what, name: nameFrom(name) };
  throw new Stop("Say practice, create with a name, or use with a name.");
}

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Where GitHub gives out its note: only an address of GitHub's own, since the
// request carries this run's right to ask.
function noteAddress(value: string | undefined): URL {
  const url = URL.canParse(value ?? "") ? new URL(value as string) : undefined;
  if (
    url?.protocol !== "https:" ||
    url.port ||
    url.username ||
    !url.hostname.endsWith(".actions.githubusercontent.com")
  )
    throw new Stop("This runs only as the Vault job on GitHub.");
  url.searchParams.set("audience", AUDIENCE);
  return url;
}

const passing = (status: number) => status === 429 || status >= 500;

// Sends one request and gives back only its status, unless `read` says that
// the answer is wanted. 0 means that nothing came back.
async function ask(
  io: Io,
  url: string,
  init: RequestInit,
  { read = false, tries = 4 } = {},
): Promise<{ status: number; body?: unknown }> {
  let status = 0;
  for (let i = 0; i < tries; i++) {
    if (i) await io.sleep(5 * SECOND * i);
    try {
      const res = await io.f(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(20 * SECOND),
      });
      status = res.status;
      if (read && status === 200) return { status, body: await res.json() };
      await res.body?.cancel().catch(() => undefined);
      if (!passing(status)) return { status };
    } catch {
      status = 0;
    }
  }
  return { status };
}

const field = (body: unknown, key: string): unknown =>
  (body as Record<string, unknown> | undefined)?.[key];

// What the note says about this run. Only for saying what Infisical should
// have been told; nothing here trusts it.
function subjectOf(note: string): string {
  try {
    const claims = JSON.parse(
      Buffer.from(note.split(".")[1] ?? "", "base64url").toString(),
    );
    const sub = String(claims.sub);
    return /^[\w.:/@-]{1,300}$/.test(sub) ? sub : "unknown";
  } catch {
    return "unknown";
  }
}

export class Vault {
  private readonly io: Io;
  private readonly project: string;
  private readonly pass: string;
  private constructor(io: Io, project: string, pass: string) {
    this.io = io;
    this.project = project;
    this.pass = pass;
  }

  static async open(env: Env, io: Io): Promise<Vault> {
    const identityId = env.VAULT_IDENTITY_ID ?? "";
    const project = env.VAULT_PROJECT_ID ?? "";
    if (!identityId || !project)
      throw new Stop(
        "The vault isn't set up yet: docs/VAULT.md says how. Nothing was done.",
      );
    if (!ID.test(identityId) || !ID.test(project))
      throw new Stop(
        "VAULT_IDENTITY_ID or VAULT_PROJECT_ID isn't an id of Infisical's. Nothing was done.",
      );
    const from = noteAddress(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    const note = field(
      (
        await ask(
          io,
          from.href,
          {
            headers: {
              Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
              Accept: "application/json",
            },
          },
          { read: true },
        )
      ).body,
      "value",
    );
    if (typeof note !== "string" || !note)
      throw new Stop(
        "GitHub didn't say who this run is. Nothing was done. Try again in a few minutes.",
      );
    const { status, body } = await ask(
      io,
      `${INFISICAL}/api/v1/auth/oidc-auth/login`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ identityId, jwt: note }),
      },
      { read: true },
    );
    if (status === 0 || passing(status))
      throw new Stop(
        "Infisical didn't answer. Nothing was done. Try again in a few minutes.",
      );
    const pass = field(body, "accessToken");
    if (status !== 200 || typeof pass !== "string" || !pass)
      throw new Stop(
        `Infisical didn't let this job in (${status}). Nothing was done. Its identity needs OIDC Auth with the subject ${subjectOf(note)} and the audience ${AUDIENCE}.`,
      );
    const lasts = field(body, "expiresIn");
    // How far it can be renewed, where Infisical says so. 0 is for ever.
    const most = field(body, "accessTokenMaxTTL") ?? lasts;
    const short = (s: unknown) =>
      typeof s === "number" && s > 0 && s <= LONGEST_PASS;
    if (!short(lasts) || !short(most))
      throw new Stop(
        "Infisical gives this job a pass for longer than 15 minutes. Nothing was done. Set the identity's Access Token TTL and Access Token Max TTL to 600.",
      );
    return new Vault(io, project, pass);
  }

  private address(name: string, query: Record<string, string> = {}): string {
    const url = new URL(`/api/v4/secrets/${nameFrom(name)}`, INFISICAL);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    return url.href;
  }

  private get headers() {
    return {
      Authorization: `Bearer ${this.pass}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    };
  }

  private get(name: string, value: boolean) {
    return ask(
      this.io,
      this.address(name, {
        projectId: this.project,
        environment: ENVIRONMENT,
        secretPath: "/",
        type: "shared",
        viewSecretValue: String(value),
        // This secret and no other: nothing it points to is filled in.
        expandSecretReferences: "false",
        includeImports: "false",
      }),
      { headers: this.headers },
      { read: value },
    );
  }

  // Whether the name is taken, without asking for the secret.
  async has(name: string): Promise<boolean> {
    const { status } = await this.get(name, false);
    if (status === 200) return true;
    if (status === 404) return false;
    throw new Stop(
      status === 401 || status === 403
        ? "Infisical let this job in but not into the project. Add its identity to the project with the role Member."
        : `Infisical didn't say whether ${name} is there (${status}).`,
    );
  }

  // Asks once, since a second ask could land on a name the first one took.
  async create(name: string): Promise<void> {
    if (await this.has(name))
      throw new Stop(
        `The vault already has ${name}. Nothing was changed: this job never replaces a secret.`,
      );
    const { status } = await ask(
      this.io,
      this.address(name),
      {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify({
          projectId: this.project,
          environment: ENVIRONMENT,
          secretPath: "/",
          type: "shared",
          secretValue: this.io.random(),
          secretComment: "Made by the Vault job on GitHub. Nobody has seen it.",
        }),
      },
      { tries: 1 },
    );
    // A name that's free and a place that isn't there look the same until now.
    if (status === 404)
      throw new Stop(
        `Infisical didn't save ${name}: the project has no environment with the slug ${ENVIRONMENT}.`,
      );
    if (status >= 400 && !passing(status))
      throw new Stop(
        `Infisical didn't save ${name} (${status}). Check that the job's identity has the role Member in the project.`,
      );
    // Infisical's yes can also mean that a person has to approve it first, and
    // a lost answer can hide a save, so go by what's there.
    for (let i = 0; i < 3; i++) {
      if (i) await this.io.sleep(5 * SECOND);
      if (await this.has(name)) return;
    }
    throw new Stop(
      `${name} isn't in the vault. Look in Infisical for a change that waits for approval, or try again.`,
    );
  }

  async read(name: string): Promise<string> {
    const { status, body } = await this.get(name, true);
    if (status === 404) throw new Stop(`The vault has no ${name}.`);
    const secret = field(body, "secret");
    const value = field(secret, "secretValue");
    if (status !== 200)
      throw new Stop(`Infisical didn't give ${name} (${status}).`);
    if (
      field(secret, "secretValueHidden") !== false ||
      typeof value !== "string" ||
      !value
    )
      throw new Stop(
        `This job may see that ${name} is there but not use it. Give its identity the role Member in the project.`,
      );
    return value;
  }
}

async function use(vault: Vault, name: string, io: Io, uses: typeof USES) {
  const act = uses[name];
  if (!act) throw new Stop(`No use is written for ${name}.`);
  const secret = await vault.read(name);
  let said: string;
  try {
    said = await act(secret, { f: io.f, sleep: io.sleep });
  } catch (e) {
    said = e instanceof Stop ? e.message : "";
    if (!said || said.includes(secret))
      throw new Stop(`Using ${name} didn't work.`);
    throw e;
  }
  // The last look before anything is printed.
  io.log(said.includes(secret) ? `Used ${name}.` : `Used ${name}. ${said}`);
}

export async function run(
  asked: Ask,
  env: Env,
  io: Io,
  uses: typeof USES = USES,
): Promise<void> {
  // Before a pass is asked for.
  if (asked.what === "use" && !Object.hasOwn(uses, asked.name))
    throw new Stop(
      `No use is written for ${asked.name}. A new one goes in scripts/vault.ts. Nothing was done.`,
    );
  const vault = await Vault.open(env, io);
  if (asked.what === "create") {
    await vault.create(asked.name);
    io.log(`${asked.name} is in the vault. Nobody has seen it.`);
    return;
  }
  if (asked.what === "use") return use(vault, asked.name, io, uses);
  if (!(await vault.has(PRACTICE))) {
    await vault.create(PRACTICE);
    io.log(`${PRACTICE} is in the vault. Nobody has seen it.`);
  }
  await use(vault, PRACTICE, io, uses);
  io.log("Practice worked.");
}

export async function main(
  args: string[],
  env: Env,
  io: Io,
  uses: typeof USES = USES,
): Promise<number> {
  const tell = (line: string) => {
    io.log(line);
    if (env.GITHUB_STEP_SUMMARY)
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
  };
  try {
    await run(askFrom(args), env, { ...io, log: tell }, uses);
    return 0;
  } catch (e) {
    // A surprise's own words could hold an answer: not shown.
    tell(
      e instanceof Stop
        ? e.message
        : "Stopped by something I didn't expect. Look in Infisical before you try again.",
    );
    return 1;
  }
}

const invoked =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  // Node would print what was thrown.
  for (const surprise of ["uncaughtException", "unhandledRejection"])
    process.on(surprise, () => {
      console.log("Stopped by something I didn't expect.");
      process.exit(1);
    });
  main(typedIn(process.env.GITHUB_EVENT_PATH), process.env, {
    f: fetch,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(line),
    random: () => randomBytes(32).toString("base64url"),
  }).then((code) => {
    process.exitCode = code;
  });
}
