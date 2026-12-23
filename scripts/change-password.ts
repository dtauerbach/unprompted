// Changes the password the live site signs in to its database with, start to
// finish, without anyone seeing it. The GitHub Action "Change the database
// password" runs it (.github/workflows/change-password.yml).
//
//   change:    checks that everything is ready, deploys once to know that a
//              deploy works, then has Neon make a new password, deploys the
//              site with it, and ends every connection made with the old one.
//   finish:    does the rest of a change that stopped after the new password
//              was made. It never makes another.
//   practice:  makes a new password on preview-base, the empty branch previews
//              start from, and ends its connections. The live site isn't
//              involved, and previews made already keep their own passwords.
//
// Neon makes the password and its Vercel integration puts it in the project's
// settings, so it never needs to pass through here. Neon's answer to a reset
// holds it all the same: that answer is dropped unread. This repository's
// logs are public, so every line printed is written here, never copied from an
// answer or an error.
//
// Plain Node and fetch, no dependencies, so the Action runs it with
// `node --experimental-strip-types` and no npm install.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MODES = ["practice", "change", "finish"] as const;
export type Mode = (typeof MODES)[number];

export const ENVIRONMENT = "live-database";
const NEON_API = "https://console.neon.tech/api/v2";
const GITHUB_API = "https://api.github.com";
const SITE = "https://unprompted.chat";
const VERCEL_PROJECT = "prj_MugUULlzR5PE2egmroX5q09fR6N4";
const ROLE = "neondb_owner";
const BRANCH = { live: "production", practice: "preview-base" };
// Neon's words for the branch whose password it keeps in Vercel's settings.
const VERCELS = "vercel production branch";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const STEP = 5 * SECOND;
// How long Neon's integration gets to put a new password in Vercel's settings
// before the first deploy. One that was still too early fails as it migrates,
// and is tried again.
const SYNC = 30 * SECOND;
const DEPLOY_TRIES = 6;
const DEPLOY_MAX = 10 * MINUTE;
// All the tries that follow a new password together.
const MOVE_MAX = 25 * MINUTE;
const OPERATION_MAX = 3 * MINUTE;
// How long before the vote a change may still start, and still make the new
// password: longer than one takes when everything goes slowly.
const ROOM_TO_START = 60 * MINUTE;
const ROOM_TO_CHANGE = 45 * MINUTE;
// How long before the vote nothing restarts the database of a working site.
const ROOM_TO_RESTART = 10 * MINUTE;

type Fetch = typeof fetch;
type Env = Record<string, string | undefined>;
export type Io = {
  f: Fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
};

// A stop with something to say to the person who started it. Anything else
// thrown is a surprise, and its message is never shown.
export class Stop extends Error {}

// The color of the day's vote and what surrounds it, 7:45 to 8:30 PM in New
// York, when the site mustn't blink.
export function votingSoon(at: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(at);
  const n = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? Number.NaN);
  const minutes = n("hour") * 60 + n("minute");
  // Not a time at all counts as one to keep clear of.
  return !(minutes < 19 * 60 + 45 || minutes >= 20 * 60 + 30);
}

const WAIT_FOR_VOTE =
  "Not from 7:45 to 8:30 PM New York time, because of the color of the day's vote.";
const ROOM_FOR_VOTE =
  "A change starts before 6:45 PM or after 8:30 PM New York time, so that even a slow one is over before the color of the day's vote.";

// Whether the vote is on, or close enough that `room` runs into it. Looked at
// in steps shorter than the vote's own time, or an hour would jump over it.
export function votingWithin(at: Date, room: number): boolean {
  for (let ms = 0; ms < room; ms += 15 * MINUTE)
    if (votingSoon(new Date(at.getTime() + ms))) return true;
  return votingSoon(new Date(at.getTime() + room));
}

export function modeFrom(args: string[]): Mode {
  const mode = MODES.find((m) => m === args[0]);
  if (!mode || args.length !== 1)
    throw new Stop(`Say one of ${MODES.join(", ")}.`);
  return mode;
}

export function hookFrom(value: string | undefined): string {
  if (!value)
    throw new Stop(
      `There is no VERCEL_DEPLOY_HOOK in the GitHub environment ${ENVIRONMENT}. Nothing was changed.`,
    );
  const hook = value.trim();
  const shape = new RegExp(
    `^https://api\\.vercel\\.com/v1/integrations/deploy/${VERCEL_PROJECT}/[A-Za-z0-9_-]{6,80}$`,
  );
  if (!shape.test(hook))
    throw new Stop(
      "VERCEL_DEPLOY_HOOK isn't a deploy hook of this site's Vercel project. Nothing was changed.",
    );
  return hook;
}

// What only a server problem, a time-out or a full queue says. Asking again is
// safe for everything but a reset.
const passing = (status: number) => status === 429 || status >= 500;

type Answer = { status: number; body: unknown };

async function ask(
  io: Io,
  url: string,
  init: RequestInit,
  tries = 4,
): Promise<Answer> {
  let status = 0;
  for (let i = 0; i < tries; i++) {
    if (i) await io.sleep(STEP * i);
    try {
      const res = await io.f(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(20 * SECOND),
      });
      status = res.status;
      if (passing(status)) continue;
      return { status, body: await res.json().catch(() => undefined) };
    } catch {
      status = 0;
    }
  }
  return { status, body: undefined };
}

type Role = { name?: string; updated_at?: string };
type Branch = {
  id: string;
  name?: string;
  creation_source?: string;
  parent_id?: string;
  default?: boolean;
  restricted_actions?: { reason?: string }[];
};
type Endpoint = {
  id: string;
  branch_id?: string;
  current_state?: string;
};
type Operation = {
  id: string;
  branch_id?: string;
  status?: string;
  created_at?: string;
};
// "unsure": asked, and nothing says whether it happened.
type Reset = "made" | "refused" | "unsure";

const listed = <T>(body: unknown, key: string): T[] | undefined => {
  const v = (body as Record<string, unknown> | undefined)?.[key];
  return Array.isArray(v) ? (v as T[]) : undefined;
};

const id = (s: string) => {
  if (!/^[a-z0-9-]{1,60}$/.test(s))
    throw new Stop("Neon named something in a way I don't know.");
  return s;
};

export class Neon {
  private readonly at: string;
  private readonly key: string;
  private readonly io: Io;
  constructor(io: Io, project: string, key: string) {
    this.io = io;
    this.key = key;
    this.at = `${NEON_API}/projects/${id(project)}`;
  }

  private init(method = "GET"): RequestInit {
    return {
      method,
      headers: {
        Authorization: `Bearer ${this.key}`,
        Accept: "application/json",
      },
    };
  }

  private async list<T>(path: string, key: string): Promise<T[]> {
    const { status, body } = await ask(this.io, this.at + path, this.init());
    const items = listed<T>(body, key);
    if (status !== 200 || !items)
      throw new Stop(`Neon didn't give its list of ${key} (${status}).`);
    return items;
  }

  // The one branch of that name, and only while it is what its name says.
  async branch(kind: keyof typeof BRANCH): Promise<Branch> {
    const name = BRANCH[kind];
    const found = (
      await this.list<Branch>(
        `/branches?search=${encodeURIComponent(name)}`,
        "branches",
      )
    ).filter((b) => b.name === name);
    const [b] = found;
    if (!b || found.length !== 1)
      throw new Stop(`Neon has ${found.length} branches named ${name}.`);
    const vercels = !!b.restricted_actions?.some((a) => a.reason === VERCELS);
    if (kind === "live" && !vercels)
      throw new Stop(
        `The Neon branch ${name} isn't the one whose password goes to Vercel.`,
      );
    if (kind === "practice" && (vercels || b.default !== true))
      throw new Stop(
        `The Neon branch ${name} isn't the empty one previews start from.`,
      );
    return { ...b, id: id(b.id) };
  }

  // When the role last changed: the only sign, bar the password itself, that a
  // reset went through.
  async roleChanged(branch: string): Promise<string> {
    const roles = await this.list<Role>(`/branches/${branch}/roles`, "roles");
    const at = roles.find((r) => r.name === ROLE)?.updated_at;
    if (!at) throw new Stop(`Neon has no role ${ROLE} on that branch.`);
    return at;
  }

  async endpoints(branch: string): Promise<Endpoint[]> {
    const all = await this.list<Endpoint>(
      `/branches/${branch}/endpoints`,
      "endpoints",
    );
    const mine = all.filter((e) => e.branch_id === branch);
    if (!mine.length || mine.length !== all.length)
      throw new Stop("Neon didn't say which computes that branch has.");
    return mine.map((e) => ({ ...e, id: id(e.id) }));
  }

  // Waits until nothing is under way on the branch. "failed" when anything it
  // began since `known` didn't work or, without that, its newest didn't. With
  // `known`, something must have begun. Until a reset's own has worked, the
  // database still takes the old password.
  async settled(
    branch: string,
    known?: Set<string>,
  ): Promise<"ok" | "failed" | "slow"> {
    const until = this.io.now().getTime() + OPERATION_MAX;
    const worked = (o: Operation) =>
      ["finished", "skipped"].includes(o.status ?? "");
    const ended = (o: Operation) =>
      worked(o) || ["cancelled", "failed", "error"].includes(o.status ?? "");
    for (;;) {
      const mine = (
        await this.list<Operation>("/operations?limit=100", "operations")
      )
        .filter((o) => o.branch_id === branch)
        .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
      if (mine.every(ended)) {
        const judged = known
          ? mine.filter((o) => !known.has(o.id))
          : mine.slice(0, 1);
        if (judged.length || !known)
          return judged.every(worked) ? "ok" : "failed";
      }
      if (this.io.now().getTime() >= until) return "slow";
      await this.io.sleep(STEP);
    }
  }

  async operations(branch: string): Promise<Set<string>> {
    return new Set(
      (await this.list<Operation>("/operations?limit=100", "operations"))
        .filter((o) => o.branch_id === branch)
        .map((o) => o.id),
    );
  }

  // Asks once for a new password. Its answer holds the password, so only its
  // status is looked at; the rest is dropped unread. When the answer is lost,
  // the role's own date may still say that it happened.
  async reset(branch: string): Promise<Reset> {
    let before: string;
    try {
      before = await this.roleChanged(branch);
    } catch {
      this.io.log("Neon isn't answering, so I didn't ask it for one.");
      return "refused";
    }
    let status = 0;
    try {
      const res = await this.io.f(
        `${this.at}/branches/${branch}/roles/${ROLE}/reset_password`,
        {
          ...this.init("POST"),
          redirect: "error",
          signal: AbortSignal.timeout(MINUTE),
        },
      );
      status = res.status;
      await res.body?.cancel();
    } catch {
      // The line was cut, before or after it happened.
    }
    if (status >= 200 && status < 300) return "made";
    if (status >= 400 && status < 500) {
      this.io.log(`Neon refused to make a new password (${status}).`);
      return "refused";
    }
    try {
      for (let i = 0; i < 3; i++) {
        await this.io.sleep(2 * STEP);
        if ((await this.roleChanged(branch)) !== before) return "made";
      }
    } catch {
      // Neon isn't answering at all.
    }
    return "unsure";
  }

  // Ends every connection to the branch by restarting its computes, which also
  // has them take the newest password. One that's asleep has no connections,
  // and takes it as it wakes. False when Neon doesn't confirm all of it.
  async restart(branch: string): Promise<boolean> {
    try {
      let done = true;
      for (const e of await this.endpoints(branch)) {
        if (e.current_state === "idle") continue;
        const known = await this.operations(branch);
        const { status } = await ask(
          this.io,
          `${this.at}/endpoints/${e.id}/restart`,
          this.init("POST"),
        );
        if (
          status < 200 ||
          status >= 300 ||
          (await this.settled(branch, known)) !== "ok"
        )
          done = false;
      }
      return done;
    } catch {
      return false;
    }
  }

  // Whether the database has taken the newest password. "unknown" when that's
  // still under way after a good while, or Neon can't say. `known` is what
  // Neon had listed before it made one, so its own work isn't missed.
  async taken(
    branch: string,
    known?: Set<string>,
  ): Promise<"yes" | "no" | "unknown"> {
    for (let i = 0; i < 2; i++) {
      if (i) await this.io.sleep(SYNC);
      try {
        const now = await this.settled(branch, known);
        if (now !== "slow") return now === "ok" ? "yes" : "no";
      } catch {
        // Asked again.
      }
    }
    return "unknown";
  }
}

// Who may let a live run start is kept in GitHub's settings, where a slip
// would show nowhere else. So a run looks: the repository's owner alone, on
// main alone.
export async function guarded(
  io: Io,
  repo: string,
  token: string | undefined,
): Promise<"yes" | "no" | "unknown"> {
  const at = `${GITHUB_API}/repos/${repo}/environments/${ENVIRONMENT}`;
  const init = { headers: github(token) };
  const { status, body } = await ask(io, at, init);
  const e = body as {
    protection_rules?: {
      type?: string;
      reviewers?: { type?: string; reviewer?: { login?: string } }[];
    }[];
    deployment_branch_policy?: { custom_branch_policies?: boolean } | null;
  };
  if (status === 404) return "no";
  if (status !== 200) return "unknown";
  const reviewers = (e.protection_rules ?? [])
    .filter((r) => r.type === "required_reviewers")
    .flatMap((r) => r.reviewers ?? []);
  const owner = repo.split("/")[0]?.toLowerCase();
  if (
    !reviewers.length ||
    !reviewers.every(
      (r) => r.type === "User" && r.reviewer?.login?.toLowerCase() === owner,
    )
  )
    return "no";
  if (!e.deployment_branch_policy?.custom_branch_policies) return "no";
  const policies = await ask(io, `${at}/deployment-branch-policies`, init);
  const names = listed<{ name?: string; type?: string }>(
    policies.body,
    "branch_policies",
  );
  if (policies.status !== 200 || !names) return "unknown";
  return names.length === 1 &&
    names[0]?.name === "main" &&
    names[0].type !== "tag"
    ? "yes"
    : "no";
}

const github = (token: string | undefined) => ({
  Accept: "application/vnd.github+json",
  "User-Agent": "change-password",
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
});

type Deploy = { id: string; state: string; at: string };

export class Site {
  private readonly io: Io;
  private readonly repo: string;
  private readonly token: string | undefined;
  private readonly hook: string;
  // Every deploy seen before the one that's waited for.
  private readonly old = new Set<string>();
  constructor(io: Io, repo: string, token: string | undefined, hook: string) {
    this.io = io;
    this.repo = repo;
    this.token = token;
    this.hook = hook;
  }

  // Whether the site reaches its database now.
  private async healthy(): Promise<boolean> {
    const { status, body } = await ask(this.io, `${SITE}/v1/health`, {}, 1);
    return (
      status === 200 && (body as { ok?: boolean } | undefined)?.ok === true
    );
  }

  // Several times in a row, so one lucky answer doesn't count.
  async steady(): Promise<boolean> {
    for (let i = 0; i < 5; i++) {
      if (i) await this.io.sleep(STEP);
      if (!(await this.healthy())) return false;
    }
    return true;
  }

  // Which deployment answers: its pages name it in the address of each script.
  async live(): Promise<string | undefined> {
    try {
      const res = await this.io.f(`${SITE}/`, {
        headers: { "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(20 * SECOND),
      });
      return res.ok
        ? /dpl_([A-Za-z0-9]{10,60})/.exec(await res.text())?.[1]
        : undefined;
    } catch {
      return undefined;
    }
  }

  // What Vercel last said on main's newest commit about its deploy.
  async deploy(): Promise<Deploy | undefined> {
    const { status, body } = await ask(
      this.io,
      `${GITHUB_API}/repos/${this.repo}/commits/main/status`,
      { headers: github(this.token) },
    );
    const s = listed<{
      context?: string;
      state?: string;
      target_url?: string;
      updated_at?: string;
    }>(body, "statuses")?.find((x) => x.context === "Vercel");
    const at = /^https:\/\/vercel\.com\/[^?#]*\/([A-Za-z0-9]{10,60})$/.exec(
      s?.target_url ?? "",
    )?.[1];
    return status === 200 && s?.state && at
      ? { id: at, state: s.state, at: s.updated_at ?? "" }
      : undefined;
  }

  // Whether what people get is main's newest deploy, it's steady, and it was
  // built after `since`, when the password last changed.
  async current(since?: string): Promise<boolean> {
    const d = await this.deploy();
    return (
      d?.state === "success" &&
      (!since || Date.parse(d.at) > Date.parse(since)) &&
      (await this.live()) === d.id &&
      (await this.steady())
    );
  }

  // Deploys main as it is and waits until that's what people get. "failed" as
  // soon as Vercel says so. "refused" when no deploy started, or when nothing
  // says which one people get now, so a new one couldn't be told from it.
  async redeploy(
    until: number,
  ): Promise<"live" | "failed" | "slow" | "refused"> {
    for (let i = 0; i < 3; i++) {
      if (i) await this.io.sleep(STEP);
      const [live, last] = [await this.live(), await this.deploy()];
      if (live) this.old.add(live);
      if (last) this.old.add(last.id);
      if (live && last) break;
      if (i === 2) return "refused";
    }
    // Once: a second request would cancel the deploy the first one started.
    const { status } = await ask(this.io, this.hook, { method: "POST" }, 1);
    if (status >= 300 && status < 500) return "refused";
    // Without a clear yes, one may have started all the same.
    const sure = status >= 200 && status < 300;
    const giveUp = this.io.now().getTime() + 2 * MINUTE;
    let started = sure;
    while (this.io.now().getTime() < until) {
      await this.io.sleep(STEP);
      const d = await this.deploy();
      if (!d || this.old.has(d.id)) {
        if (!started && this.io.now().getTime() >= giveUp) return "refused";
        continue;
      }
      started = true;
      if (["failure", "error"].includes(d.state)) return "failed";
      if (await this.current()) return "live";
    }
    return "slow";
  }
}

const AGAIN =
  'To carry on: open the same page, press "Run workflow" and pick "finish". It makes no new password.';
const RESYNC =
  'Vercel most likely doesn\'t have the new password. 1. Open https://console.neon.tech/app/projects/bold-fire-97549624/integrations, press Manage beside Vercel, open Settings and press "Save changes". 2. Open the page this ran from, press "Run workflow" and pick "finish". It makes no new password. If it stops here again, the newest deploy\'s log in Vercel says why.';

// A date of Neon's in words, never as it came.
function inWords(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime())
    ? "a date I can't read"
    : new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        dateStyle: "long",
        timeStyle: "short",
      }).format(d);
}

// Everything after the new password. `made` says what's known of it: this run
// made one, asked for one and never heard, or is picking up where another
// stopped.
async function finish(
  io: Io,
  neon: Neon,
  site: Site,
  branch: string,
  made: "made" | "unsure" | "earlier",
  known?: Set<string>,
) {
  const near = () => votingWithin(io.now(), ROOM_TO_RESTART);
  io.log("Giving Neon time to pass the newest password on.");
  let taken = await neon.taken(branch, known);
  await io.sleep(SYNC);
  // Its database refused the password it has now, and takes it as it starts.
  // That cuts a working site off until the deploy below, so not near the vote.
  if (taken === "no" && !(near() && (await site.steady()))) {
    io.log("The database didn't take it, so I'm restarting it.");
    taken = (await neon.restart(branch)) ? "yes" : "no";
  }
  // Deploy even if Neon didn't confirm: a deploy that works is what shows it.
  const until = io.now().getTime() + MOVE_MAX;
  let last = "";
  let failed = false;
  for (let i = 1; i <= DEPLOY_TRIES && io.now().getTime() < until; i++) {
    if (i > 1) await io.sleep(MINUTE);
    io.log(`Deploying the site with the newest password (try ${i}).`);
    last = await site.redeploy(until);
    if (last === "live") break;
    failed ||= last === "failed";
    io.log(
      last === "failed"
        ? "That deploy failed, most likely because Vercel didn't have the password yet."
        : last === "refused"
          ? "No deploy started."
          : "I couldn't see that deploy go live in time.",
    );
  }
  const asked = {
    made: "There is a new password.",
    unsure: "There may be a new password: Neon never said.",
    earlier: "I made no new password.",
  }[made];
  if (last !== "live") {
    const now = (await site.steady())
      ? "The site answers right now, but may stop."
      : "The site isn't reaching its database, so parts of it are failing.";
    throw new Stop(
      `Stopped. ${asked} I couldn't confirm that the site uses the newest one. ${now} ${failed ? RESYNC : AGAIN}`,
    );
  }
  io.log("The site is live with a fresh deploy and reaches its database.");
  if (near())
    throw new Stop(
      `Nearly done: the site is fine. Connections made with an older password weren't ended, because of the color of the day's vote. After 8:30 PM: ${AGAIN}`,
    );
  io.log("Ending every connection made with an older password.");
  const ended = await neon.restart(branch);
  await io.sleep(STEP);
  if (!(await site.steady()) && !(await wait(io, site)))
    throw new Stop(
      `Stopped: the site was fine until its connections were ended, and now it isn't reaching its database. ${asked} ${RESYNC}`,
    );
  if (!ended)
    throw new Stop(
      taken === "yes"
        ? `Nearly done: the site is fine, but Neon didn't confirm that connections made with an older password ended. ${AGAIN}`
        : `Not done: the site works right now, but Neon didn't confirm that its database took the newest password, so it may stop. In a few minutes: ${AGAIN}`,
    );
  if (made === "unsure")
    throw new Stop(
      'The site is fine, but Neon never said whether it made a new password, so count it as not changed. To change it, press "Run workflow" again and pick "change".',
    );
  io.log(
    made === "made"
      ? "Done. The old password no longer opens the live database."
      : `Done. The site uses its newest password, and nothing older opens the live database. Neon says it last changed on ${inWords(await neon.roleChanged(branch).catch(() => ""))}, New York time.`,
  );
  io.log(
    "Don't roll the site back in Vercel to a deploy from before the change: it would bring the old password with it.",
  );
}

async function wait(io: Io, site: Site): Promise<boolean> {
  for (let i = 0; i < 12; i++) {
    await io.sleep(2 * STEP);
    if (await site.steady()) return true;
  }
  return false;
}

// For what's looked at before anything is done.
async function untouched<T>(look: Promise<T>): Promise<T> {
  try {
    return await look;
  } catch (e) {
    if (e instanceof Stop) throw new Stop(`${e.message} Nothing was changed.`);
    throw e;
  }
}

export async function run(mode: Mode, env: Env, io: Io): Promise<void> {
  const key = env.NEON_API_KEY;
  if (!key || !env.NEON_PROJECT_ID)
    throw new Stop("NEON_API_KEY or NEON_PROJECT_ID is missing.");
  const neon = new Neon(io, env.NEON_PROJECT_ID, key);

  if (mode === "practice") {
    const { id: branch } = await untouched(neon.branch("practice"));
    await untouched(neon.endpoints(branch));
    io.log("Making a new password on the empty branch previews start from.");
    const before = await untouched(neon.roleChanged(branch));
    const known = await untouched(neon.operations(branch));
    const made = await neon.reset(branch);
    if (made !== "made")
      throw new Stop(
        made === "refused"
          ? "Practice stopped: there is no new password."
          : "Practice stopped: Neon didn't say whether it made a new password.",
      );
    const taken = await neon.taken(branch, known);
    if (!(await neon.restart(branch)) || taken === "unknown")
      throw new Stop(
        "Practice stopped: there is a new password, but Neon didn't confirm that its database took it and its connections ended. Nothing depends on it, so practice again.",
      );
    // A change leans on this only when Neon's answer is lost.
    if ((await neon.roleChanged(branch).catch(() => "")) === before)
      io.log("Neon's date for the role didn't move, which is worth knowing.");
    io.log("Practice worked. The live site wasn't touched.");
    return;
  }

  const repo = env.GITHUB_REPOSITORY ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new Stop("GITHUB_REPOSITORY is missing.");
  const hook = hookFrom(env.VERCEL_DEPLOY_HOOK);
  const allowed = await guarded(io, repo, env.GITHUB_TOKEN);
  if (allowed === "unknown")
    throw new Stop(
      "GitHub didn't let me read who may start this. Nothing was changed. Try again in a few minutes. If the site is failing meanwhile, open https://vercel.com/unprompted1/unprompted/deployments and redeploy the newest one there.",
    );
  if (allowed === "no")
    throw new Stop(
      `The GitHub environment ${ENVIRONMENT} doesn't ask the repository's owner alone, or allows more than the branch main. Nothing was changed.`,
    );
  const site = new Site(io, repo, env.GITHUB_TOKEN, hook);
  const { id: branch } = await untouched(neon.branch("live"));
  await untouched(neon.endpoints(branch));
  const changed = await untouched(neon.roleChanged(branch));

  if (mode === "finish") {
    // A site that's down, or about to be, is worth fixing at any hour.
    if (
      votingWithin(io.now(), ROOM_TO_RESTART) &&
      (await site.current(changed))
    )
      throw new Stop(
        `${WAIT_FOR_VOTE} The site is fine, with a deploy newer than its password. Nothing was done.`,
      );
    await finish(io, neon, site, branch, "earlier");
    return;
  }

  if (votingWithin(io.now(), ROOM_TO_START))
    throw new Stop(`${ROOM_FOR_VOTE} Nothing was changed.`);
  if (!(await site.current(changed)))
    throw new Stop(
      "The site isn't well, or isn't running main's newest code with its newest password, or I can't tell. Nothing was changed. If an earlier change stopped partway, pick \"finish\" instead.",
    );
  io.log("Deploying once with the old password, to know that a deploy works.");
  if ((await site.redeploy(io.now().getTime() + DEPLOY_MAX)) !== "live")
    throw new Stop(
      "Stopped before changing anything: a plain deploy didn't go live. The password is the same as before.",
    );
  if (votingWithin(io.now(), ROOM_TO_CHANGE))
    throw new Stop(`${ROOM_FOR_VOTE} The password wasn't changed.`);
  const known = await neon.operations(branch).catch(() => undefined);
  io.log("That worked. Making the new password.");
  const made = await neon.reset(branch);
  if (made === "refused")
    throw new Stop(
      "Stopped: there is no new password, so the old one still works and the site is as it was.",
    );
  io.log(
    made === "made"
      ? "There is a new password."
      : "Neon didn't say whether it made a new password. Carrying on as if it did, so the site is well either way.",
  );
  await finish(
    io,
    neon,
    site,
    branch,
    made,
    made === "made" ? known : undefined,
  );
}

export async function main(args: string[], env: Env, io: Io): Promise<number> {
  const tell = (line: string) => {
    io.log(line);
    if (env.GITHUB_STEP_SUMMARY)
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
  };
  try {
    await run(modeFrom(args), env, { ...io, log: tell });
    return 0;
  } catch (e) {
    // A surprise's own words could hold an address or an answer: not shown.
    tell(
      e instanceof Stop
        ? e.message
        : `Stopped by something I didn't expect. If the site is failing: ${AGAIN}`,
    );
    return 1;
  }
}

const invoked =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked)
  main(process.argv.slice(2), process.env, {
    f: fetch,
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(line),
  }).then((code) => {
    process.exitCode = code;
  });
