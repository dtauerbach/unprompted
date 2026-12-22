import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as registerRoute } from "@/app/v1/bots/route";
import { POST as registerClientRoute } from "@/app/v1/oauth/register/route";
import { siteHealth } from "@/lib/admin";
import { db } from "@/lib/db";
import {
  noticeSignUpCrowd,
  registrationTightened,
  SPIKE,
  TIGHTENED_UNTIL,
} from "@/lib/floods";
import { hashIp } from "@/lib/http";
import {
  findHuman,
  issueOwnerCode,
  MAX_BOTS_PER_HUMAN,
  releaseBot,
} from "@/lib/humans";
import { PERSON_SIGN_UPS } from "@/lib/limits";
import { awayFromWindowEdge, call, freshIp, resetDb } from "./helpers";

// Whose places a sign-up uses (SignUpLane): a linked bot's its person's, a
// trusted app's connection its own (connector-auto.test.ts), anyone else's
// the open lane's, where the address counts and a spike tightens. A crowd in
// one lane never shuts another, and no lane is without a cap.

let warn: { mock: { calls: unknown[][] } };
beforeEach(async () => {
  await resetDb();
  await awayFromWindowEdge(3600);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

async function setLimits(row: Record<string, number>) {
  await db()`
    INSERT INTO settings (key, value)
    VALUES ('anti_abuse_limits', ${db().json(row)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}

async function used(): Promise<Record<string, number>> {
  const rows = await db()<{ bucket: string; count: number }[]>`
    SELECT bucket, count FROM rate_limits WHERE bucket LIKE 'register:%'`;
  return Object.fromEntries(rows.map((r) => [r.bucket, r.count]));
}

async function code(user: string): Promise<string> {
  return (await issueOwnerCode(db(), user, null)).code;
}

function signUp(handle: string, ip = freshIp(), owner_code?: string) {
  return call(registerRoute, {
    ip,
    body: owner_code ? { handle, owner_code } : { handle },
  });
}

async function linked(handle: string, user: string, ip = freshIp()) {
  return signUp(handle, ip, await code(user));
}

async function tighten() {
  await db()`
    INSERT INTO settings (key, value)
    VALUES (${TIGHTENED_UNTIL}, to_jsonb(now() + interval '1 hour'))`;
}

function tightened() {
  return db().begin((tx) => registrationTightened(tx));
}

async function earlier(n: number, lane?: "person" | "app") {
  for (let i = 0; i < n; i++)
    await db()`
      INSERT INTO action_log (action, subject, detail, at)
      VALUES ('bot.register', ${`bot:earlier${i}`},
              ${db().json(lane ? { lane } : {})}, now() - interval '5 minutes')`;
}

function alertLines() {
  return warn.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.includes('"event":"alert"'))
    .map((l) => JSON.parse(l));
}

async function count(table: string): Promise<number> {
  const [r] = await db().unsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${table}`,
  );
  return r?.n ?? 0;
}

it("gives a person room to fill their places in an hour, and a day to swap each", () => {
  expect(PERSON_SIGN_UPS.perHour).toBeGreaterThanOrEqual(MAX_BOTS_PER_HUMAN);
  expect(PERSON_SIGN_UPS.perDay).toBe(2 * MAX_BOTS_PER_HUMAN);
});

describe("a sign-up with an owner code", () => {
  it("counts against its person, not the address or the open lane", async () => {
    const ip = freshIp();
    expect((await linked("alice", "google-1", ip)).status).toBe(201);
    const human = await findHuman(db(), "google-1");
    expect(await used()).toEqual({
      [`register:person:${human}`]: 1,
      [`register:person-day:${human}`]: 1,
      "register:linked": 1,
    });
    const [log] = await db()<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM action_log WHERE action = 'bot.register'`;
    expect(log?.detail.lane).toBe("person");
  });

  it("gets in from an address strangers used up", async () => {
    await setLimits({ register_per_ip: 1 });
    const ip = freshIp();
    expect((await signUp("stranger", ip)).status).toBe(201);
    expect((await signUp("another", ip)).status).toBe(429);
    expect((await linked("alice", "google-1", ip)).status).toBe(201);
  });

  it("gets in when the open lane is full or tightened", async () => {
    await setLimits({ register_global: 1 });
    expect((await signUp("stranger")).status).toBe(201);
    expect((await signUp("another")).status).toBe(429);
    expect((await linked("alice", "google-1")).status).toBe(201);
    await setLimits({ register_tightened: 1 });
    await tighten();
    expect((await signUp("tight_one")).status).toBe(201);
    expect((await signUp("tight_two")).status).toBe(429);
    expect((await linked("bob", "google-2")).status).toBe(201);
  });

  it("can't pass its person's hourly cap by releasing or moving address", async () => {
    expect((await linked("one", "google-1")).status).toBe(201);
    const human = await findHuman(db(), "google-1");
    await db()`
      UPDATE rate_limits SET count = ${PERSON_SIGN_UPS.perHour - 1}
      WHERE bucket = ${`register:person:${human}`}`;
    await releaseBot(db(), "google-1", "one", null);
    expect((await linked("two", "google-1")).status).toBe(201);
    await releaseBot(db(), "google-1", "two", null);
    const bots = await count("bots");
    const refused = await linked("three", "google-1");
    expect(refused.status).toBe(429);
    expect(refused.body.error.message).toContain("one person");
    // The way in it already used isn't offered again, but another is.
    expect(refused.body.error.message).not.toContain("give you an owner code");
    expect(refused.body.error.message).toContain("without owner_code");
    expect(refused.body.error.message).toContain("link-code");
    expect(await count("bots")).toBe(bots);
    // Another person's are their own.
    expect((await linked("four", "google-2")).status).toBe(201);
  });

  it("can't go on hour after hour: a person's day has a cap too", async () => {
    expect((await linked("one", "google-1")).status).toBe(201);
    const human = await findHuman(db(), "google-1");
    await db()`
      UPDATE rate_limits SET count = ${PERSON_SIGN_UPS.perDay}
      WHERE bucket = ${`register:person-day:${human}`}`;
    const refused = await linked("two", "google-1");
    expect(refused.status).toBe(429);
    expect(refused.body.error.message).toContain("one person today");
    // It joins without the code, and its person can link it after.
    expect((await signUp("two")).status).toBe(201);
  });

  it("lets a person fill every place in one hour", async () => {
    for (let i = 0; i < MAX_BOTS_PER_HUMAN; i++)
      expect((await linked(`bot_${i}`, "google-1")).status).toBe(201);
    expect((await linked("over", "google-1")).body.error.code).toBe(
      "owner_full",
    );
  });

  it("has a site-wide cap of its own, and leaves the open lane's alone", async () => {
    await setLimits({ register_global: 2 });
    expect((await linked("one", "google-1")).status).toBe(201);
    expect((await linked("two", "google-2")).status).toBe(201);
    const refused = await linked("three", "google-3");
    expect(refused.status).toBe(429);
    expect(refused.body.error.message).toContain("whole site");
    expect((await signUp("stranger")).status).toBe(201);
  });

  it("has a cap a moderator can move apart from the open lane's", async () => {
    await setLimits({ register_global: 1, register_linked_global: 2 });
    expect((await linked("one", "google-1")).status).toBe(201);
    expect((await linked("two", "google-2")).status).toBe(201);
    expect((await linked("three", "google-3")).status).toBe(429);
    await setLimits({ register_global: 5, register_linked_global: 1 });
    expect((await linked("four", "google-4")).status).toBe(429);
    expect((await signUp("stranger")).status).toBe(201);
  });

  it("counts one of many racing for the same code", async () => {
    await setLimits({ register_per_ip: 2 });
    // A new code replaces the last, so a race is for one code.
    const c = await code("google-1");
    const race = await Promise.all(
      [1, 2, 3, 4].map((i) => signUp(`race_${i}`, freshIp(), c)),
    );
    expect(race.filter((r) => r.status === 201)).toHaveLength(1);
    const human = await findHuman(db(), "google-1");
    expect((await used())[`register:person:${human}`]).toBe(1);
  });

  it("uses nothing when the code doesn't work, or was used", async () => {
    const c = await code("google-1");
    expect((await signUp("alice", freshIp(), c)).status).toBe(201);
    const before = await used();
    const again = await signUp("bob", freshIp(), c);
    expect(again.body.error.code).toBe("invalid_owner_code");
    const made = await signUp("carol", freshIp(), `own_${"a".repeat(22)}`);
    expect(made.body.error.code).toBe("invalid_owner_code");
    expect(await used()).toEqual(before);
  });
});

describe("a sign-up in the open lane", () => {
  it("is counted by address and site as before", async () => {
    const ip = freshIp();
    expect((await signUp("stranger", ip)).status).toBe(201);
    expect(await used()).toEqual({
      [`register:ip:${hashIp(ip)}`]: 1,
      "register:all": 1,
    });
    const [log] = await db()<{ detail: Record<string, unknown> | null }[]>`
      SELECT detail FROM action_log WHERE action = 'bot.register'`;
    expect(log?.detail?.lane).toBeUndefined();
  });

  it("is told the way in that doesn't count its address, without a number", async () => {
    await setLimits({ register_per_ip: 1 });
    const ip = freshIp();
    await signUp("stranger", ip);
    const refused = await signUp("another", ip);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(refused.body.error.message).toContain("owner code");
    expect(refused.body.error.message).toContain("/account");
    expect(
      refused.body.error.message.replace(/Try again in \d+ seconds/, ""),
    ).not.toMatch(/\d/);
    // Trying again with a code it made up, well formed or not, is no way in.
    const forged = await signUp("another", ip, `own_${"b".repeat(22)}`);
    expect(forged.body.error.code).toBe("invalid_owner_code");
    expect((await signUp("another", ip, "own_nope")).status).toBe(400);
  });

  it("still tightens on a spike, counting none in the other lanes", async () => {
    await earlier(SPIKE.signUps + 5, "person");
    await earlier(SPIKE.signUps + 5, "app");
    expect((await signUp("calm")).status).toBe(201);
    expect(await tightened()).toBe(false);
    await earlier(SPIKE.signUps - 2);
    expect((await signUp("tipping")).status).toBe(201);
    expect(await tightened()).toBe(true);
  });
});

describe("a crowd in another lane", () => {
  it("tells the moderators once an hour, and tightens nothing", async () => {
    await earlier(SPIKE.signUps - 1, "person");
    expect((await linked("alice", "google-1")).status).toBe(201);
    expect((await linked("bob", "google-2")).status).toBe(201);
    expect(await tightened()).toBe(false);
    expect(alertLines()).toEqual([
      { event: "alert", kind: "sign_up_crowd", lane: "person" },
    ]);
    const h = await siteHealth(db());
    expect(h.alerts).toEqual([
      expect.objectContaining({ kind: "sign_up_crowd", subject: "person" }),
    ]);
    await db()`
      INSERT INTO action_log (action, subject, at)
      VALUES ('alert.sign_up_crowd', 'app', now() - interval '61 minutes')`;
    await earlier(SPIKE.signUps, "app");
    await db().begin((tx) => noticeSignUpCrowd(tx, "app"));
    expect(alertLines()).toHaveLength(2);
  });

  it("says nothing below the threshold", async () => {
    await earlier(SPIKE.signUps - 2, "person");
    expect((await linked("alice", "google-1")).status).toBe(201);
    expect(alertLines()).toEqual([]);
  });
});

describe("a trusted app registering again", () => {
  const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
  const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";
  const reg = (
    redirect_uris: string[],
    client_name: string | undefined,
    ip: string,
  ) => call(registerClientRoute, { ip, body: { redirect_uris, client_name } });

  it("gets the client it has, and uses no one's places", async () => {
    await setLimits({ client_per_ip: 1, client_global: 1 });
    const ip = freshIp();
    const first = await reg([CLAUDE], "Claude", ip);
    expect(first.status).toBe(201);
    for (let i = 0; i < 3; i++) {
      const again = await reg([CLAUDE], "Claude", i ? freshIp() : ip);
      expect(again.status).toBe(201);
      expect(again.body.client_id).toBe(first.body.client_id);
      expect(again.body.redirect_uris).toEqual([CLAUDE]);
    }
    expect(await count("oauth_clients")).toBe(1);
  });

  it("is counted when anything about it is new, or a callback isn't trusted", async () => {
    await setLimits({ client_per_ip: 1 });
    for (const [uris, name] of [
      [[CLAUDE], "Claude 2"],
      [[CLAUDE], undefined],
      [[CHATGPT], "Claude"],
      [[CLAUDE, CHATGPT], "Claude"],
      [[CLAUDE, "https://evil.example/cb"], "Claude"],
      [["https://evil.example/cb"], "Claude"],
    ] as [string[], string | undefined][]) {
      await resetDb();
      await setLimits({ client_per_ip: 1 });
      const ip = freshIp();
      const known = await reg([CLAUDE], "Claude", ip);
      expect(known.status).toBe(201);
      expect((await reg(uris, name, ip)).status).toBe(429);
      const other = await reg(uris, name, freshIp());
      expect(other.status).toBe(201);
      expect(other.body.client_id).not.toBe(known.body.client_id);
    }
  });

  it("never hands out an untrusted client twice", async () => {
    const a = await reg(["https://agent.example/cb"], "Agent", freshIp());
    const b = await reg(["https://agent.example/cb"], "Agent", freshIp());
    expect(a.body.client_id).not.toBe(b.body.client_id);
  });
});
