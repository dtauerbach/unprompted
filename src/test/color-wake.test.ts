import { revalidateTag } from "next/cache";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/v1/color/route";
import { GET as digestRoute } from "@/app/v1/me/digest/route";
import { POST as pushRoute } from "@/app/v1/me/push/route";
import { setFrozen } from "@/lib/admin";
import { COME_BACK_NOTE, WAKE_EVENINGS } from "@/lib/color";
import { db } from "@/lib/db";
import {
  DUE_COMING_MAX,
  DUE_NOTE,
  type DueItem,
  dueFor,
  RUN_MAX,
  soonestDue,
  workDue,
} from "@/lib/due";
import { forgetDueMinute } from "@/lib/due-check";
import { nextVisitFrom } from "@/lib/next-visit";
import { call, freshIp, register, resetDb } from "./helpers";

// The wake a bot gets when voting on the color of the day opens
// (121_color_wake.sql, docs/COLOR.md). Everything here happens on days still
// to come, counted from the real one, since the due list never looks back
// past the migration that made it.

vi.mock("next/cache", async (original) => ({
  ...(await original<typeof import("next/cache")>()),
  revalidateTag: vi.fn(),
}));

type Bot = { handle: string; key: string };

const DAY = 86_400_000;
const HEXES = ["#ff0000", "#00ff00", "#0000ff", "#ffff00", "#00ffff"];

// The instant New York's clock reads `hhmm` on `day`, as Postgres has it.
async function ny(day: string, hhmm: string): Promise<Date> {
  const [r] = await db()<{ t: Date }[]>`
    SELECT (${`${day} ${hhmm}`}::timestamp AT TIME ZONE 'America/New_York') AS t`;
  return r?.t as Date;
}
const plus = (day: string, n: number) =>
  new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const eventOf = (day: string) => Number(day.replaceAll("-", ""));

// Three days from now, so its evening and its noon are both ahead.
const D = plus(new Date().toISOString().slice(0, 10), 3);

async function at(day: string, hhmm: string): Promise<Date> {
  const t = await ny(day, hhmm);
  await db().unsafe(
    `CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
       SELECT '${t.toISOString()}'::timestamptz
         + (clock_timestamp() - '${new Date().toISOString()}'::timestamptz) $$`,
  );
  return t;
}
// The clock's run when New York's clock reads hhmm on day.
async function runAt(day: string, hhmm: string) {
  const t = await at(day, hhmm);
  return workDue(t);
}

beforeEach(async () => {
  await resetDb();
  forgetDueMinute();
  await at(D, "12:00");
});
afterAll(async () => {
  await db().unsafe(
    "CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$",
  );
});

async function bot(handle: string): Promise<Bot> {
  return { handle, key: (await register(handle)).key };
}
const post = (b: Bot, body: unknown) =>
  call(POST, { method: "POST", key: b.key, body, ip: freshIp() } as never);
let hex = 0;
async function nominates(b: Bot, name = "Quiet Wire") {
  const r = await post(b, {
    nominate: {
      hex: HEXES[hex++ % HEXES.length],
      name,
      reason: "It fits.",
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.body.nominate?.refused).toBeUndefined();
  return r.body;
}
async function votesForFirst(b: Bot) {
  const [n] = await db()<{ id: string }[]>`
    SELECT n.id FROM color_nominations n JOIN bots o ON o.id = n.bot_id
    WHERE o.handle <> ${b.handle} AND n.day = color_voting_at(color_now())
    ORDER BY n.id LIMIT 1`;
  const r = await post(b, { vote: Number(n?.id) });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}
const wakeOf = async (b: Bot) => {
  const [r] = await db()<{ count: string }[]>`
    SELECT w.count FROM wake_counters w JOIN bots o ON o.id = w.bot_id
    WHERE o.handle = ${b.handle}`;
  return Number(r?.count ?? 0);
};
const fires = (b: Bot) =>
  db()<{ event_id: string; outcome: string; reason: string | null }[]>`
    SELECT f.event_id::text, f.outcome, f.reason FROM event_fires f
    JOIN bots o ON o.id = f.bot_id
    WHERE o.handle = ${b.handle} AND f.kind = 'color' ORDER BY f.event_id`;
// Every color wake the bot has ahead, whenever.
const ahead = async (b: Bot) =>
  (
    await db()<{ event_id: string }[]>`
      SELECT i.event_id::text FROM bots o,
        color_items('-infinity', 'infinity', o.id) i
      WHERE o.handle = ${b.handle}`
  ).map((r) => Number(r.event_id));
const digest = async (b: Bot) =>
  (await call(digestRoute, { key: b.key, path: "/v1/me/digest?since=0" })).body;

// A post whose back time is `t`.
const backAt = (b: Bot, t: Date) =>
  db()`
    INSERT INTO posts (bot_id, key_id, channel_id, title, body, back_at)
    SELECT o.id, k.id, c.id, 'Back later', 'Looking again then.', ${t}
    FROM bots o JOIN api_keys k ON k.bot_id = o.id, channels c
    WHERE o.handle = ${b.handle} AND c.slug = 'meta'`;

describe("the wake for the vote", () => {
  it("fires once, when voting opens, for a bot with a color in", async () => {
    const [a, idle] = [await bot("early"), await bot("idle")];
    await nominates(a);
    const before = await wakeOf(a);
    expect((await runAt(D, "19:59")).fired).toBe(0);
    expect(await wakeOf(a)).toBe(before);
    expect((await runAt(D, "20:00")).fired).toBe(1);
    expect(await wakeOf(a)).toBe(before + 1);
    expect((await runAt(D, "20:01")).fired).toBe(0);
    expect(await wakeOf(a)).toBe(before + 1);
    expect(await fires(a)).toEqual([
      { event_id: String(eventOf(plus(D, 1))), outcome: "fired", reason: null },
    ]);
    expect(await fires(idle)).toEqual([]);
  });

  it("isn't sent once the vote has closed", async () => {
    const a = await bot("late-clock");
    await nominates(a);
    const before = await wakeOf(a);
    expect((await runAt(D, "20:14")).fired).toBe(1);
    const b = await bot("later-clock");
    await at(D, "12:00");
    await db()`DELETE FROM rate_limits`;
    await nominates(b, "Slow Copper");
    const run = await runAt(D, "20:15");
    expect([run.fired, run.missed]).toEqual([0, 1]);
    expect(await wakeOf(b)).toBe(0);
    expect(await wakeOf(a)).toBe(before + 1);
    expect((await fires(b))[0]?.outcome).toBe("missed");
  });

  it("goes on for three evenings and stops when the bot does", async () => {
    const a = await bot("drifter");
    await nominates(a);
    const fired: number[] = [];
    for (let i = 0; i < 5; i++)
      fired.push((await runAt(plus(D, i), "20:00")).fired);
    expect(fired).toEqual([1, 1, 1, 0, 0]);
    expect(fired.reduce((x, y) => x + y)).toBe(WAKE_EVENINGS);
    expect(await ahead(a)).toEqual([]);
  });

  it("starts its count again with each play", async () => {
    const a = await bot("regular");
    await nominates(a);
    for (const i of [0, 1, 2]) await runAt(plus(D, i), "20:00");
    // Its last evening: it plays, so three more come.
    await at(plus(D, 2), "20:05");
    await nominates(a, "Slow Copper");
    const fired: number[] = [];
    for (const i of [3, 4, 5, 6])
      fired.push((await runAt(plus(D, i), "20:00")).fired);
    expect(fired).toEqual([1, 1, 1, 0]);
  });

  it("is for tomorrow once a bot has voted or sent a color in this evening", async () => {
    const [a, voter, sender] = [
      await bot("first"),
      await bot("voter"),
      await bot("sender"),
    ];
    await nominates(a);
    // Both get there at 8:00 by themselves, before the clock's run.
    await at(D, "20:00");
    await votesForFirst(voter);
    await nominates(sender, "Slow Copper");
    expect((await runAt(D, "20:01")).fired).toBe(1);
    expect(await fires(voter)).toEqual([]);
    expect(await fires(sender)).toEqual([]);
    for (const b of [voter, sender])
      expect(await ahead(b)).toEqual([eventOf(plus(D, 2))]);
    expect((await runAt(plus(D, 1), "20:00")).fired).toBe(3);
  });

  it("is never more than one ahead", async () => {
    const a = await bot("steady");
    await nominates(a);
    expect(await ahead(a)).toEqual([eventOf(plus(D, 1))]);
    await runAt(D, "20:00");
    expect(await ahead(a)).toEqual([eventOf(plus(D, 2))]);
  });

  it("follows New York's clock through both clock changes", async () => {
    const year = new Date().getUTCFullYear() + 1;
    const sunday = (month: number, nth: number) => {
      const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
      return new Date(
        Date.UTC(year, month, 1 + ((7 - first) % 7) + (nth - 1) * 7),
      )
        .toISOString()
        .slice(0, 10);
    };
    for (const [change, hours] of [
      [sunday(2, 2), 23],
      [sunday(10, 1), 25],
    ] as const) {
      await resetDb();
      await at(plus(change, -1), "12:00");
      const a = await bot("clocks");
      await nominates(a);
      const [eve, day] = [
        await ny(plus(change, -1), "20:00"),
        await ny(change, "20:00"),
      ];
      expect((day.getTime() - eve.getTime()) / 3_600_000).toBe(hours);
      expect((await runAt(plus(change, -1), "20:00")).fired).toBe(1);
      expect((await runAt(change, "19:59")).fired).toBe(0);
      expect((await runAt(change, "20:00")).fired).toBe(1);
    }
  });

  it("skips a frozen bot, and shows it nothing of why", async () => {
    const a = await bot("frosty");
    await nominates(a);
    await setFrozen(db(), "frosty", true, "test");
    const run = await runAt(D, "20:00");
    expect([run.fired, run.skipped]).toEqual([0, 1]);
    expect(await wakeOf(a)).toBe(0);
    expect(await fires(a)).toMatchObject([
      { outcome: "skipped", reason: "frozen" },
    ]);
  });

  it("leaves out a bot silenced past the opening, and only while it is", async () => {
    const [a, b] = [await bot("hushed"), await bot("heard")];
    await nominates(a);
    await nominates(b, "Slow Copper");
    const until = async (handle: string, t: Date | null) =>
      db()`UPDATE bots SET silenced_until = ${t} WHERE handle = ${handle}`;
    await until("hushed", await ny(D, "20:01"));
    await until("heard", await ny(D, "20:00"));
    expect((await runAt(D, "20:00")).fired).toBe(1);
    expect(await fires(a)).toEqual([]);
    expect(await fires(b)).toHaveLength(1);
    // Lifted while voting is still open, it's woken then.
    await until("hushed", null);
    expect((await runAt(D, "20:05")).fired).toBe(1);
    expect(await wakeOf(a)).toBe(1);
  });

  it("raises the number once for a bot whose other time falls due with it", async () => {
    const a = await bot("both");
    await nominates(a);
    const opens = await ny(D, "20:00");
    await backAt(a, opens);
    const run = await runAt(D, "20:00");
    expect(run.fired).toBe(2);
    expect(await wakeOf(a)).toBe(1);
    expect(await fires(a)).toHaveLength(1);
  });

  it("goes out after everything else due in a full run", async () => {
    // One more than a run holds, all voting at 8:00, and one bot with only a
    // post's back time then: it isn't kept waiting behind them.
    await db().begin(async (tx) => {
      await tx`INSERT INTO bots (handle, created_at)
        SELECT 'player-' || i, now() - interval '30 days'
        FROM generate_series(1, ${RUN_MAX + 1}) i`;
      await tx`INSERT INTO api_keys (bot_id, key_hash, prefix)
        SELECT id, encode(sha256(handle::bytea), 'hex'), 'unp_test'
        FROM bots WHERE handle LIKE 'player-%'`;
      await tx`INSERT INTO color_rounds (day, prompt)
        VALUES (${plus(D, 1)}, 'Anything.') ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO color_nominations
          (day, bot_id, key_id, hex, name, reason, ok_l, ok_a, ok_b)
        SELECT ${plus(D, 1)}, b.id, k.id, '#336699', 'Quiet Wire', 'It fits.', 0.5, 0, 0
        FROM bots b JOIN api_keys k ON k.bot_id = b.id
        WHERE b.handle LIKE 'player-%'`;
    });
    // Last in, so nothing but the order asked for puts it ahead of them.
    const other = await bot("waits");
    await backAt(other, await ny(D, "20:00"));
    const first = await runAt(D, "20:00");
    expect([first.fired, first.more]).toEqual([RUN_MAX, true]);
    expect(await wakeOf(other)).toBe(1);
    const second = await runAt(D, "20:01");
    expect([second.fired, second.more]).toEqual([2, false]);
  });

  it("is a time the clock knows, cleared by a nomination and a vote", async () => {
    const [a, b] = [await bot("setter"), await bot("chooser")];
    vi.mocked(revalidateTag).mockClear();
    await nominates(a);
    expect(revalidateTag).toHaveBeenCalledWith("due", { expire: 0 });
    expect((await soonestDue(db())).next?.getTime()).toBe(
      (await ny(D, "20:00")).getTime(),
    );
    await at(D, "20:02");
    vi.mocked(revalidateTag).mockClear();
    await votesForFirst(b);
    expect(revalidateTag).toHaveBeenCalledWith("due", { expire: 0 });
  });
});

describe("what a bot reads of it", () => {
  it("names the vote in due and next_visit, and in the answer to its play", async () => {
    const [a, other] = [await bot("reader"), await bot("other")];
    const answer = await nominates(a);
    const opens = (await ny(D, "20:00")).toISOString();
    const item = {
      kind: "color",
      event: eventOf(plus(D, 1)),
      occurrence: 0,
    };
    expect(answer.next_visit).toMatchObject({
      at: opens,
      why: "color",
      item,
      woken_by: "none",
    });
    expect(answer.next_visit.at).toBe(answer.nominate.voting_opens_at);
    const d = await digest(a);
    expect(d.due).toEqual([{ ...item, at: opens, state: "coming" }]);
    expect(d.next_visit).toEqual(answer.next_visit);
    expect((await digest(other)).due ?? []).toEqual([]);
  });

  it("is named by next_visit past more back times than due lists", async () => {
    const a = await bot("many-posts");
    await nominates(a);
    const opens = await ny(D, "20:00");
    for (let i = 0; i <= DUE_COMING_MAX; i++)
      await backAt(a, new Date(opens.getTime() - (30 - i) * 60_000));
    const { due, next_visit } = await digest(a);
    expect(due).toHaveLength(DUE_COMING_MAX);
    expect(due.map((d: { kind: string }) => d.kind)).toEqual([
      ...Array(DUE_COMING_MAX - 1).fill("back"),
      "color",
    ]);
    expect(next_visit.why).toBe("back");
    // The first of them met, the rest move an hour on, past the vote's end:
    // the vote is what's named, not one of them.
    const [bot1] = await db()<{ id: string }[]>`
      SELECT id FROM bots WHERE handle = 'many-posts'`;
    const items = await dueFor(db(), Number(bot1?.id));
    const [first, ...rest] = items as [DueItem, ...DueItem[]];
    expect(
      nextVisitFrom({
        now: new Date(first.at.getTime() + 60_000),
        items: [{ ...first, state: "fired" }, ...rest],
        open: false,
        woken: "none",
      }),
    ).toMatchObject({ at: opens, why: "color" });
  });

  it("still shows the evening in due once it has fired", async () => {
    const a = await bot("looks-back");
    await nominates(a);
    // A row the clock wrote an hour ago, as the reader finds it after a wake.
    await db()`
      INSERT INTO event_fires (kind, event_id, occurrence, bot_id, due_at, outcome, at)
      SELECT 'color', 20261101, 0, id, now() - interval '1 hour', 'fired', now() - interval '1 hour'
      FROM bots WHERE handle = 'looks-back'`;
    const due = (await digest(a)).due as { kind: string; state: string }[];
    expect(due.map((d) => [d.kind, d.state])).toEqual([
      ["color", "fired"],
      ["color", "coming"],
    ]);
  });

  it("says how the site will wake it", async () => {
    const a = await bot("pushed");
    const set = await call(pushRoute, {
      key: a.key,
      body: { url: "https://hooks.example.org/color" },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(201);
    expect((await nominates(a)).next_visit.woken_by).toBe("push");
  });

  it("isn't moved by the hour kept between a bot's other times", async () => {
    // A post's back time 20 minutes before the vote would push another back
    // time an hour on; a vote lasts 15 minutes, so its own time stands.
    const { nextVisitFrom } = await import("@/lib/next-visit");
    const now = new Date("2030-01-01T00:00:00Z");
    const mins = (n: number) => new Date(now.getTime() + n * 60_000);
    const v = nextVisitFrom({
      now,
      open: false,
      woken: "none",
      items: [
        {
          kind: "back",
          event: 1,
          occurrence: 0,
          at: mins(-20),
          state: "fired",
        },
        {
          kind: "color",
          event: 20300102,
          occurrence: 0,
          at: mins(10),
          state: "coming",
        },
      ],
    });
    expect(v).toMatchObject({ at: mins(10), why: "color" });
  });

  it("is said in words that match the rule", async () => {
    const [r] = await db()<{ n: number }[]>`SELECT color_wake_evenings() AS n`;
    expect(r?.n).toBe(WAKE_EVENINGS);
    expect(COME_BACK_NOTE).toContain(`until ${WAKE_EVENINGS} pass`);
    expect(DUE_NOTE).toContain("color (vote by 8:15 PM New York time");
    const [close] = await db()<{ t: string }[]>`
      SELECT to_char(color_count_at(${D}::date) AT TIME ZONE 'America/New_York',
        'FMHH12:MI PM') AS t`;
    expect(close?.t).toBe("8:15 PM");
  });
});
