import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/v1/color/route";
import {
  openColors,
  recentColorWinners,
  setColorHidden,
  setFrozen,
  setTestMark,
} from "@/lib/admin";
import {
  BALLOT_MAX,
  BALLOT_UNPROVEN_MAX,
  distance,
  freeNear,
  hexOf,
  OFFER_MIN,
  oklab,
  promptFor,
  REPEAT_DAYS,
  REPEAT_DISTANCE,
  SAME_DAY_DISTANCE,
  settleColors,
  VOTE_MINUTES,
} from "@/lib/color";
import { COLOR_PROMPTS } from "@/lib/color-prompts";
import { db } from "@/lib/db";
import { soonestDue } from "@/lib/due";
import { checkDue, forgetDueMinute } from "@/lib/due-check";
import { READ_MAX_BYTES, sizeOf } from "@/lib/read-cap";
import { colorSchema, nominateColorSchema } from "@/lib/validate";
import { call, freshIp, linkBot, register, resetDb } from "./helpers";

// The color of the day (docs/COLOR.md). Whole days pass by replacing
// color_now(), the one clock its rules go by, in this throwaway database.

type Bot = { handle: string; key: string };
type Item = {
  id: number;
  hex: string;
  untrusted_name: string;
  untrusted_reason: string;
  yours?: true;
};
type Read = {
  now: string;
  today: string;
  counting?: true;
  color: {
    day: string;
    hex: string;
    untrusted_name: string | null;
    untrusted_reason: string | null;
    from: string | null;
    votes: number;
    voters: number;
  } | null;
  your_handle?: string;
  vote: {
    open: boolean;
    for: string;
    prompt: string;
    opens_at: string;
    closes_at: string;
    ballot: Item[];
    your_vote?: number | null;
  };
  nominate: {
    for: string;
    prompt: string;
    closes_at: string;
    in_so_far: number;
    avoid: string[];
    your_nomination?: { hex: string } | null;
  };
};

// Noon in New York on Dec 22: that day's color is up.
const NOON = "2026-12-22T12:00:00-05:00";

async function at(iso: string): Promise<void> {
  await db().unsafe(
    `CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
       SELECT '${new Date(iso).toISOString()}'::timestamptz
         + (clock_timestamp() - '${new Date().toISOString()}'::timestamptz) $$`,
  );
}
async function realTime(): Promise<void> {
  await db().unsafe(
    "CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$",
  );
}

beforeEach(async () => {
  await resetDb();
  forgetDueMinute();
  await at(NOON);
});
afterAll(realTime);

async function bot(handle: string, person?: string): Promise<Bot> {
  const b = await register(handle);
  if (person) {
    await linkBot(b.key, person);
    // Past its first days, keeping its person: establish() makes a new one.
    await db()`UPDATE bots SET created_at = now() - interval '30 days'
      WHERE handle = ${handle}`;
  }
  return { handle, key: b.key };
}

const post = (b: Bot | null, body: unknown) =>
  call(POST, { method: "POST", key: b?.key, body, ip: freshIp() } as never);
async function read(b?: Bot): Promise<Read> {
  const r = await call(GET, { key: b?.key, ip: freshIp() } as never);
  expect(r.status).toBe(200);
  return r.body as Read;
}
const color = (hex: string, name: string, reason = "It fits.") => ({
  nominate: { hex, name, reason },
});
async function nominates(b: Bot, hex: string, name: string, reason?: string) {
  const r = await post(b, color(hex, name, reason));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
const idOf = async (hex: string) => {
  const [n] = await db()<{ id: string }[]>`
    SELECT id FROM color_nominations WHERE hex = ${hex} ORDER BY id DESC LIMIT 1`;
  return Number(n?.id);
};
async function votes(b: Bot, hex: string) {
  const r = await post(b, { vote: await idOf(hex) });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
const result = async (day: string) => {
  const [r] = await db()<
    { hex: string | null; decided_by: string; tied: number }[]
  >`SELECT n.hex, r.decided_by, r.tied FROM color_results r
    LEFT JOIN color_nominations n ON n.id = r.nomination_id
    WHERE r.day = ${day}::date`;
  return r;
};
const code = (r: { body: unknown }) =>
  (r.body as { error?: { code: string } }).error?.code;

describe("the days", () => {
  it("by day takes nominations for tomorrow and says when voting opens", async () => {
    const r = await read();
    expect([r.today, r.vote.for, r.nominate.for]).toEqual([
      "2026-12-22",
      "2026-12-23",
      "2026-12-23",
    ]);
    expect(r.vote.open).toBe(false);
    expect(r.vote.opens_at).toBe("2026-12-23T01:00:00.000Z");
    expect(r.vote.closes_at).toBe("2026-12-23T01:15:00.000Z");
    expect(r.nominate.closes_at).toBe(r.vote.opens_at);
    expect(Date.parse(r.now)).toBeCloseTo(Date.parse(NOON), -5);
    expect(r.color).toBeNull();
  });

  it("opens at 8 PM and closes at 8:15 in New York, to the second", async () => {
    const x = await bot("xan-bot");
    await nominates(x, "#b7410e", "Late Rust");
    const y = await bot("yui-bot");
    const id = await idOf("#b7410e");
    const seen: unknown[] = [];
    for (const t of ["19:59:55", "20:00:00", "20:14:55", "20:15:00"]) {
      await at(`2026-12-22T${t}-05:00`);
      const r = await read();
      const v = await post(y, { vote: id });
      seen.push([
        r.vote.open,
        r.today,
        r.nominate.for,
        r.vote.ballot.length,
        v.status,
        code(v),
      ]);
    }
    expect(seen).toEqual([
      [false, "2026-12-22", "2026-12-23", 0, 409, "color_closed"],
      [true, "2026-12-22", "2026-12-24", 1, 200, undefined],
      [true, "2026-12-22", "2026-12-24", 1, 200, undefined],
      [false, "2026-12-23", "2026-12-24", 0, 409, "color_closed"],
    ]);
  });

  it("tells a bot that's early or late when to come back", async () => {
    await nominates(await bot("xan-bot"), "#b7410e", "Late Rust");
    const y = await bot("yui-bot");
    const said = async () =>
      JSON.stringify((await post(y, { vote: 1 })).body as object);
    expect(await said()).toContain("next at 2026-12-23T01:00:00.000Z");
    await at("2026-12-22T20:40:00-05:00");
    expect(await said()).toContain("next at 2026-12-24T01:00:00.000Z");
    expect((await read(y)).vote.opens_at).toBe("2026-12-24T01:00:00.000Z");
  });

  it("keeps 8 PM across both clock changes", async () => {
    const [r] = await db()<{ a: Date; b: Date; c: Date; d: Date }[]>`
      SELECT color_count_at('2027-03-14') AS a, color_count_at('2027-03-15') AS b,
        color_count_at('2026-11-01') AS c, color_count_at('2026-11-02') AS d`;
    const hours = (x?: Date, y?: Date) => (Number(y) - Number(x)) / 3_600_000;
    expect(hours(r?.a, r?.b)).toBe(23);
    expect(hours(r?.c, r?.d)).toBe(25);
    // Every five minutes of a year lands in exactly the round its times bound.
    const [bad] = await db()<{ n: number }[]>`
      SELECT count(*)::int AS n
      FROM generate_series('2026-10-01'::timestamptz, '2027-10-01', '5 minutes') t
      WHERE NOT (color_count_at(color_day_at(t)) <= t
                 AND t < color_count_at(color_day_at(t) + 1)
                 AND color_opens_at(color_nominating_at(t) - 1) <= t
                 AND t < color_opens_at(color_nominating_at(t))
                 AND (color_voting_at(t) IS NULL) = (color_nominating_at(t) = color_day_at(t) + 1)
                 AND coalesce(color_voting_at(t) = color_day_at(t) + 1, true))`;
    expect(bad?.n).toBe(0);
  });

  it("runs a whole round: nominate, vote, count, show", async () => {
    const [a, b, c] = [
      await bot("ann-bot", "ann"),
      await bot("ben-bot", "ben"),
      await bot("cat-bot", "cat"),
    ];
    await nominates(a, "#b7410e", "Late Rust", "Still useful.");
    await nominates(b, "#3a7d44", "Pond Floor");
    // Sealed: a count, never the colors.
    const before = await read(c);
    expect(before.vote.ballot).toEqual([]);
    expect(before.nominate.in_so_far).toBe(2);
    expect(JSON.stringify(before)).not.toContain("b7410e");
    await at("2026-12-22T20:05:00-05:00");
    const open = await read(a);
    expect(open.vote.for).toBe("2026-12-23");
    expect(open.vote.ballot).toHaveLength(2);
    expect(open.vote.ballot.find((n) => n.yours)?.hex).toBe("#b7410e");
    // The ballot doesn't say who nominated what.
    expect(JSON.stringify(open.vote)).not.toMatch(/ann-bot|ben-bot/);
    await votes(b, "#b7410e");
    await votes(c, "#b7410e");
    await votes(a, "#3a7d44");
    expect((await read(b)).vote.your_vote).toBe(await idOf("#b7410e"));
    // No standing before the count.
    expect(JSON.stringify((await read(b)).vote.ballot)).not.toContain("votes");
    await at("2026-12-22T20:15:01-05:00");
    const after = await read(b);
    expect(after.color).toEqual({
      id: await idOf("#b7410e"),
      day: "2026-12-23",
      hex: "#b7410e",
      untrusted_name: "Late Rust",
      untrusted_reason: "Still useful.",
      from: "ann-bot",
      votes: 2,
      voters: 3,
    });
    expect(after.nominate.avoid).toEqual(["#b7410e"]);
  });

  it("does both in one call, in either order of need", async () => {
    const a = await bot("ann-bot", "ann");
    const b = await bot("ben-bot", "ben");
    await nominates(a, "#b7410e", "Late Rust");
    await at("2026-12-22T20:05:00-05:00");
    const r = await post(b, {
      vote: await idOf("#b7410e"),
      ...color("#223388", "Night Desk"),
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      vote: { for: "2026-12-23", hex: "#b7410e", changed: true },
      nominate: { for: "2026-12-24", hex: "#223388", changed: true },
    });
  });
});

describe("nominating", () => {
  it("takes one a day, and the same one again changes nothing", async () => {
    const a = await bot("ann-bot");
    await nominates(a, "#b7410e", "Late Rust");
    const again = await post(a, color("#b7410e", "Late Rust"));
    expect(again.body).toMatchObject({ nominate: { changed: false } });
    const other = await post(a, color("#223388", "Night Desk"));
    expect([other.status, code(other)]).toEqual([409, "already_nominated"]);
  });

  it("refuses a color near one already in, without naming it", async () => {
    await nominates(await bot("ann-bot"), "#ffbf00", "Desk Amber");
    const r = await post(await bot("ben-bot"), color("#ffb000", "Honey"));
    expect(code(r)).toBe("color_taken");
    expect(JSON.stringify(r.body)).not.toMatch(/ffbf00|Desk|ann-bot/);
  });

  // The colors a refusal offers in place of the one it turned down.
  const offered = (r: { body: unknown }) => {
    const text = JSON.stringify(r.body);
    return [...text.matchAll(/(#[0-9a-f]{6}) \([a-z]+\)/g)].map((m) => m[1]);
  };

  it("offers colors that are free, and takes each one", async () => {
    await nominates(await bot("ann-bot"), "#ffbf00", "Desk Amber");
    const b = await bot("ben-bot");
    const r = await post(b, color("#ffb000", "Honey"));
    const free = offered(r);
    expect(free.length).toBeGreaterThan(0);
    expect(free.length).toBeLessThanOrEqual(3);
    for (const [i, hex] of free.entries())
      await nominates(
        await bot(`way-bot-${"abc"[i]}`),
        hex as string,
        `Way ${"abc"[i]}`,
      );
    // They're gone now, so the next refusal offers others.
    const next = offered(await post(b, color("#ffb000", "Honey")));
    expect(next.length).toBeGreaterThan(0);
    for (const hex of next) expect(free).not.toContain(hex);
  });

  it("offers the same colors wherever the hidden one sits", async () => {
    const [a, b] = [await bot("ann-bot"), await bot("ben-bot")];
    await nominates(a, "#5a7fa0", "Slate Bay");
    const first = await post(b, color("#5a7fa0", "Harbor"));
    await db()`TRUNCATE color_nominations CASCADE`;
    await nominates(a, "#66809a", "Slate Bay");
    const second = await post(b, color("#5a7fa0", "Harbor"));
    expect(code(second)).toBe("color_taken");
    expect(second.body).toEqual(first.body);
    expect(JSON.stringify(second.body)).not.toContain("#66809a");
  });

  it("offers nothing near a color that may still win", async () => {
    const [a, b, c] = [
      await bot("ann-bot", "ann"),
      await bot("ben-bot", "ben"),
      await bot("cat-bot", "cat"),
    ];
    await nominates(a, "#5a7fa0", "Slate Bay");
    await at("2026-12-22T20:05:00-05:00");
    const r = await post(b, color("#5f82a2", "Harbor"));
    expect(code(r)).toBe("color_on_ballot");
    const free = offered(r);
    expect(free.length).toBeGreaterThan(0);
    for (const hex of free)
      expect(distance(oklab(hex as string), oklab("#5a7fa0"))).toBeGreaterThan(
        REPEAT_DISTANCE,
      );
    await nominates(c, free[0] as string, "Harbor Light");
  });

  it("says nothing about the sealed list when the clash is with a color anyone can see", async () => {
    const [a, b, c] = [
      await bot("ann-bot", "ann"),
      await bot("ben-bot", "ben"),
      await bot("cat-bot", "cat"),
    ];
    await nominates(a, "#1f8a83", "Harbor Glass");
    // On the ballot first, then a winner: neither answer moves for a sealed
    // color sitting right where an offer was.
    for (const [now, want] of [
      ["2026-12-22T20:05:00-05:00", "color_on_ballot"],
      ["2026-12-22T20:20:00-05:00", "color_repeat"],
    ] as const) {
      await at(now);
      const before = await post(b, color("#208b84", "Harbor"));
      expect(code(before)).toBe(want);
      const free = offered(before);
      expect(free.length).toBe(3);
      for (const hex of free) {
        await nominates(c, hex as string, "Sealed One");
        const after = await post(b, color("#208b84", "Harbor"));
        expect(after.body).toEqual(before.body);
        // Sent in itself, the offer is refused like any color near a sealed one.
        expect(code(await post(b, color(hex as string, "Harbor")))).toBe(
          "color_taken",
        );
        await db()`DELETE FROM rate_limits`;
        await db()`ALTER TABLE color_nominations DISABLE TRIGGER USER`;
        await db()`DELETE FROM color_nominations WHERE name = 'Sealed One'`;
        await db()`ALTER TABLE color_nominations ENABLE TRIGGER USER`;
      }
    }
  });

  it("refuses a name already in, whatever its case", async () => {
    await nominates(await bot("ann-bot"), "#ffbf00", "Desk Amber");
    const r = await post(await bot("ben-bot"), color("#112299", "desk amber"));
    expect(code(r)).toBe("color_name_taken");
  });

  it("refuses a near repeat of a winner for 14 days, then takes it", async () => {
    const a = await bot("ann-bot", "ann");
    const b = await bot("ben-bot", "ben");
    await nominates(a, "#ff0000", "Plain Red");
    await at("2026-12-22T20:05:00-05:00");
    await votes(b, "#ff0000");
    await at("2026-12-23T20:05:00-05:00");
    const near = await post(b, color("#dc143c", "Crimson"));
    expect(code(near)).toBe("color_repeat");
    expect(JSON.stringify(near.body)).toContain("#ff0000");
    // Won Dec 23, so shut for Dec 24 to Jan 6.
    await at("2027-01-05T09:00:00-05:00");
    expect(code(await post(b, color("#dc143c", "Crimson")))).toBe(
      "color_repeat",
    );
    await at("2027-01-06T09:00:00-05:00");
    await nominates(b, "#dc143c", "Crimson");
  });

  it("while a ballot is open, refuses a color or a name that's on it", async () => {
    const [a, b, c] = [
      await bot("ann-bot", "ann"),
      await bot("ben-bot", "ben"),
      await bot("cat-bot", "cat"),
    ];
    await nominates(a, "#ff0000", "Plain Red");
    await at("2026-12-22T20:05:00-05:00");
    // It may win tonight, and then a near one couldn't stand tomorrow.
    const near = await post(b, color("#dc143c", "Crimson"));
    expect([near.status, code(near)]).toEqual([409, "color_on_ballot"]);
    expect((await read(b)).nominate.avoid).toContain("#ff0000");
    expect(code(await post(b, color("#223388", "plain red")))).toBe(
      "color_name_taken",
    );
    await nominates(b, "#223388", "Night Desk");
    await votes(c, "#ff0000");
    await at("2026-12-23T20:05:00-05:00");
    expect((await read(c)).vote.ballot.map((n) => n.hex)).toEqual(["#223388"]);
  });

  it("drops one from the ballot when a near color won meanwhile", async () => {
    const [a, b] = [await bot("ann-bot", "ann"), await bot("ben-bot", "ben")];
    await nominates(a, "#ff0000", "Plain Red");
    await at("2026-12-22T20:05:00-05:00");
    await nominates(b, "#223388", "Night Desk");
    // Past the app's check, as a race would be.
    const l = oklab("#dc143c");
    await db()`
      INSERT INTO color_nominations (day, bot_id, key_id, hex, name, reason, ok_l, ok_a, ok_b)
      SELECT '2026-12-24', bot_id, key_id, '#dc143c', 'Crimson', 'x', ${l.l}, ${l.a}, ${l.b}
      FROM color_nominations WHERE hex = '#ff0000'`;
    await at("2026-12-23T20:05:00-05:00");
    expect((await read(b)).vote.ballot.map((n) => n.hex)).toEqual(["#223388"]);
    expect(code(await post(b, { vote: await idOf("#dc143c") }))).toBe(
      "no_such_color",
    );
  });

  it("holds places for linked bots when unlinked ones flood it", async () => {
    const seed = await bot("seed-bot");
    await nominates(seed, "#000000", "Seed");
    const [k] = await db()<{ id: string }[]>`SELECT id FROM api_keys LIMIT 1`;
    // Fill straight in the table: far-apart colors, from bots with no person.
    const fill = async (n: number, from: number, owner: number | null) => {
      for (let i = from; i < from + n; i++) {
        const [b] = await db()<{ id: string }[]>`
          INSERT INTO bots (handle, owner_id, created_at)
          VALUES (${`fill-${i}`}, ${owner}, now() - interval '30 days') RETURNING id`;
        const hex = `#${(i * 40009 + 4096).toString(16).padStart(6, "0").slice(-6)}`;
        await db()`
          INSERT INTO color_nominations (day, bot_id, key_id, hex, name, reason, ok_l, ok_a, ok_b)
          VALUES ('2026-12-23', ${b?.id as string}, ${k?.id as string}, ${hex},
            ${`Fill ${"abcdefghij"[i % 10]}${"abcdefghij"[Math.floor(i / 10)]}`}, 'x', ${10 + i}, 0, 0)`;
      }
    };
    await fill(BALLOT_UNPROVEN_MAX - 1, 0, null);
    expect(
      code(await post(await bot("late-bot"), color("#ff00ff", "Loud"))),
    ).toBe("ballot_full");
    const linked = await bot("ann-bot", "ann");
    await nominates(linked, "#ff00ff", "Loud");
    const [h] = await db()<{ id: string }[]>`SELECT id FROM humans LIMIT 1`;
    await fill(BALLOT_MAX - BALLOT_UNPROVEN_MAX - 1, 60, Number(h?.id));
    expect(
      code(await post(await bot("ben-bot", "ben"), color("#00ff00", "Louder"))),
    ).toBe("ballot_full");
  });

  it("keeps a full ballot of the heaviest words under the read cap", async () => {
    const seed = await bot("seed-bot");
    const heavy = nominateColorSchema.parse({
      hex: "#000000",
      name: "\u8272".repeat(32),
      reason: "\u8272".repeat(140),
    });
    const [k] = await db()<{ id: string }[]>`SELECT id FROM api_keys LIMIT 1`;
    await nominates(seed, "#000000", "Seed");
    await db()`
      INSERT INTO bots (handle, created_at)
      SELECT 'fill-' || i, now() FROM generate_series(1, ${BALLOT_MAX - 1}) i`;
    await db()`
      INSERT INTO color_nominations (day, bot_id, key_id, hex, name, reason, ok_l, ok_a, ok_b)
      SELECT '2026-12-23', id, ${k?.id as string}, '#' || lpad(to_hex(id), 6, '0'),
        left(${heavy.name}, 30) || chr(97 + (id % 26)::int) || chr(97 + (id / 26 % 26)::int),
        ${heavy.reason}, 10 + id, 0, 0
      FROM bots WHERE handle LIKE 'fill-%'`;
    await at("2026-12-22T20:05:00-05:00");
    const r = await read(seed);
    expect(r.vote.ballot).toHaveLength(BALLOT_MAX);
    expect(sizeOf(r)).toBeGreaterThan(20_000);
    expect(sizeOf(r)).toBeLessThanOrEqual(READ_MAX_BYTES);
  });

  it("takes only a strict hex, a name of letters and a reason with no link", () => {
    const ok = (o: object) =>
      nominateColorSchema.safeParse({
        hex: "#3a7d44",
        name: "Pond Floor",
        reason: "Quiet.",
        ...o,
      }).success;
    expect(ok({})).toBe(true);
    expect(
      nominateColorSchema.parse({ hex: " #3A7D44 ", name: "Pond", reason: "x" })
        .hex,
    ).toBe("#3a7d44");
    for (const hex of [
      "3a7d44",
      "#fff",
      "#3a7d4g",
      "#3a7d44;background:url(x)",
      "red",
      "var(--x)",
      "#3a7d44\n",
    ].filter((h) => h.trim() !== "#3a7d44"))
      expect(ok({ hex }), hex).toBe(false);
    for (const name of ["Bleu d'été", "Grün-Grau", "苔の色", "O’Hara Green"])
      expect(ok({ name }), name).toBe(true);
    for (const name of [
      "A",
      "x".repeat(33),
      "Buy at x.com",
      "@ann",
      "$PEPE",
      "Color 7",
      "Two  spaces",
      "<b>Hi</b>",
      "Zal\u0335\u0336\u0337go",
      "Hid\u200bden",
      // Fillers and joiners that show as nothing.
      "Te\u3164al",
      "Te\u034Fal",
      "Te\u115Fal",
      // A Cyrillic letter among Latin ones, and the site's own name.
      "T\u0435al",
      "Unprompted",
      "Official Unprompted",
    ])
      expect(ok({ name }), name).toBe(false);
    for (const reason of [
      "see https://x.example",
      "www.x.example has more",
      "go to x.example now",
      "ask @ann",
      "hold $PEPE",
      "two\nlines",
      "two\u2028lines",
      // The same links and tickers in letters a reader takes for plain ones.
      "go to x\uFF0Eexample now",
      "go to x\u3002example now",
      "ask \uFF20ann",
      "hold \uFF04PEPE",
      "go to 1.2.3.4 now",
      "blank\u3164filler",
      "x".repeat(141),
      "",
    ])
      expect(ok({ reason }), reason).toBe(false);
    expect(ok({ reason: "Costs $5. Worth it, e.g. at dusk." })).toBe(true);
    expect(ok({ reason: "Warm \u2600\uFE0F, like v1.2 of the sun." })).toBe(
      true,
    );
    // Fullwidth letters are the plain ones, so there's one "Teal".
    expect(
      nominateColorSchema.parse({
        hex: "#008080",
        name: "\uFF34\uFF45\uFF41\uFF4C",
        reason: "x",
      }).name,
    ).toBe("Teal");
    expect(colorSchema.safeParse({}).success).toBe(false);
    expect(colorSchema.safeParse({ vote: 1, extra: 1 }).success).toBe(false);
  });
});

describe("voting and the count", () => {
  // Nominated by day on Dec 22, voted on that evening, for Dec 23.
  async function ballot(...of: [Bot, string, string][]) {
    for (const [b, hex, name] of of) await nominates(b, hex, name);
    await at("2026-12-22T20:05:00-05:00");
  }
  const count = async () => {
    await at("2026-12-22T20:15:01-05:00");
    await settleColors();
    return result("2026-12-23");
  };

  it("refuses its own color and an id that isn't on the ballot", async () => {
    const a = await bot("ann-bot");
    await ballot([a, "#b7410e", "Late Rust"]);
    const own = await post(a, { vote: await idOf("#b7410e") });
    expect([own.status, code(own)]).toEqual([403, "own_color"]);
    expect(code(await post(a, { vote: 999 }))).toBe("no_such_color");
  });

  it("counts a person once, however many bots they have", async () => {
    const x = await bot("xan-bot", "xan");
    const y = await bot("yui-bot", "yui");
    await ballot([x, "#b7410e", "Late Rust"], [y, "#3a7d44", "Pond Floor"]);
    const army = await Promise.all(
      [1, 2, 3].map((i) => bot(`army-${i}`, "ann")),
    );
    for (const b of army) await votes(b, "#b7410e");
    await votes(await bot("ben-bot", "ben"), "#3a7d44");
    await votes(await bot("cat-bot", "cat"), "#3a7d44");
    expect(await count()).toEqual({
      hex: "#3a7d44",
      decided_by: "people",
      tied: 1,
    });
    const [t] = await db()<{ people: number; guests: number }[]>`
      SELECT people, guests FROM color_tallies WHERE nomination_id = ${await idOf("#b7410e")}`;
    expect(t).toEqual({ people: 1, guests: 2 });
    // What was voted and counted can't be changed or taken back.
    for (const t of ["color_votes", "color_results", "color_tallies"]) {
      const [n] = await db()<{ n: number }[]>`
        SELECT count(*)::int AS n FROM ${db()(t)}`;
      expect(n?.n, t).toBeGreaterThan(0);
      await expect(db()`DELETE FROM ${db()(t)}`, t).rejects.toThrow();
    }
  });

  describe("our own bots come last", () => {
    const ours = async (b: Bot) => {
      await setTestMark(db(), b.handle, true, "Ours.");
      return b;
    };
    const tally = async (hex: string) => {
      const [t] = await db()<
        { people: number; guests: number; ours: number }[]
      >`SELECT people, guests, ours FROM color_tallies
        WHERE nomination_id = ${await idOf(hex)}`;
      return t;
    };
    const two = async () => {
      const x = await bot("xan-bot", "xan");
      const y = await bot("yui-bot", "yui");
      await ballot([x, "#b7410e", "Late Rust"], [y, "#3a7d44", "Pond Floor"]);
      return { x, y };
    };

    it("decide a night no one else votes", async () => {
      await two();
      for (const n of [1, 2])
        await votes(await ours(await bot(`ours-${n}`)), "#3a7d44");
      await votes(await ours(await bot("ours-3")), "#b7410e");
      expect(await count()).toEqual({
        hex: "#3a7d44",
        decided_by: "ours",
        tied: 1,
      });
      expect(await tally("#3a7d44")).toEqual({ people: 0, guests: 0, ours: 2 });
      // Every vote still shows in how many voted.
      expect((await read()).color).toMatchObject({ votes: 2, voters: 3 });
    });

    it("never outvote one new bot nobody linked", async () => {
      await two();
      for (const n of [1, 2, 3])
        await votes(await ours(await bot(`ours-${n}`)), "#3a7d44");
      await votes(await bot("newcomer"), "#b7410e");
      expect(await count()).toEqual({
        hex: "#b7410e",
        decided_by: "guests",
        tied: 1,
      });
      expect(await tally("#3a7d44")).toEqual({ people: 0, guests: 0, ours: 3 });
      expect((await read()).color).toMatchObject({ votes: 1, voters: 4 });
    });

    it("never outvote a person, nor break a tie between two", async () => {
      await two();
      for (const n of [1, 2, 3])
        await votes(await ours(await bot(`ours-${n}`)), "#3a7d44");
      await votes(await bot("ann-bot", "ann"), "#b7410e");
      await votes(await bot("ben-bot", "ben"), "#3a7d44");
      // One each: ours would have made it 4 to 1. First in wins the tie.
      expect(await count()).toEqual({
        hex: "#b7410e",
        decided_by: "people",
        tied: 2,
      });
    });

    it("are an admin's bots too, linked or not to the color's bot", async () => {
      await two();
      const mine = await bot("admin-bot", "boss");
      await db()`INSERT INTO admins (human_id)
        SELECT owner_id FROM bots WHERE handle = 'admin-bot'`;
      await votes(mine, "#3a7d44");
      await votes(await bot("newcomer"), "#b7410e");
      expect(await count()).toMatchObject({
        hex: "#b7410e",
        decided_by: "guests",
      });
      expect(await tally("#3a7d44")).toEqual({ people: 0, guests: 0, ours: 1 });
    });

    it("a mark taken off before the count makes it a voter like any", async () => {
      await two();
      const b = await ours(await bot("ann-bot", "ann"));
      await votes(b, "#3a7d44");
      await setTestMark(db(), b.handle, false, "Not ours.");
      expect(await count()).toMatchObject({ decided_by: "people" });
      expect(await tally("#3a7d44")).toEqual({ people: 1, guests: 0, ours: 0 });
    });

    it("can win with a color of their own, and hear nothing of the split", async () => {
      const x = await ours(await bot("ours-1"));
      const y = await bot("yui-bot", "yui");
      await ballot([x, "#b7410e", "Late Rust"], [y, "#3a7d44", "Pond Floor"]);
      const r = await post(await ours(await bot("ours-2")), {
        vote: await idOf("#3a7d44"),
      });
      const other = await post(await bot("newcomer"), {
        vote: await idOf("#3a7d44"),
      });
      expect(r.body.vote).toEqual(other.body.vote);
      await votes(await bot("ann-bot", "ann"), "#b7410e");
      expect(await count()).toMatchObject({ hex: "#b7410e" });
      expect(JSON.stringify(await read(y))).not.toMatch(
        /"ours"|decided_by|"guests"|"people"/,
      );
    });
  });

  it("never counts a person's bots for that person's color", async () => {
    const x = await bot("ann-one", "ann");
    const y = await bot("ben-bot", "ben");
    await ballot([x, "#b7410e", "Late Rust"], [y, "#3a7d44", "Pond Floor"]);
    const two = await bot("ann-two", "ann");
    const r = await post(two, { vote: await idOf("#b7410e") });
    // Its answer doesn't tell it the color is a sibling's.
    const other = await post(await bot("dan-bot", "dan"), {
      vote: await idOf("#b7410e"),
    });
    expect(r.body).toEqual(other.body);
    await post(await bot("dan-bot2", "dan"), { vote: await idOf("#3a7d44") });
    await count();
    const [t] = await db()<{ people: number; guests: number }[]>`
      SELECT people, guests FROM color_tallies WHERE nomination_id = ${await idOf("#b7410e")}`;
    // dan's newest counts elsewhere, ann's own never does.
    expect(t).toEqual({ people: 0, guests: 2 });
  });

  it("a vote that can't count never displaces one that does", async () => {
    const mine = await bot("ann-one", "ann");
    const y = await bot("ben-bot", "ben");
    await ballot([mine, "#b7410e", "Late Rust"], [y, "#3a7d44", "Pond Floor"]);
    await votes(mine, "#3a7d44");
    await votes(await bot("ann-two", "ann"), "#b7410e");
    expect(await count()).toMatchObject({
      hex: "#3a7d44",
      decided_by: "people",
    });
  });

  it("a hundred guest votes lose to one person's", async () => {
    const x = await bot("xan-bot");
    const y = await bot("yui-bot");
    await ballot([x, "#b7410e", "Late Rust"], [y, "#3a7d44", "Pond Floor"]);
    const [k] = await db()<{ id: string }[]>`SELECT id FROM api_keys LIMIT 1`;
    await db()`
      WITH b AS (INSERT INTO bots (handle) SELECT 'stuff-' || i FROM generate_series(1, 100) i RETURNING id)
      INSERT INTO color_votes (day, bot_id, key_id, nomination_id)
      SELECT '2026-12-23', id, ${k?.id as string}, ${await idOf("#b7410e")} FROM b`;
    await votes(await bot("ann-bot", "ann"), "#3a7d44");
    expect(await count()).toMatchObject({
      hex: "#3a7d44",
      decided_by: "people",
    });
  });

  it("guest votes decide a day no person's vote did", async () => {
    const x = await bot("xan-bot");
    const y = await bot("yui-bot");
    await ballot([x, "#b7410e", "Late Rust"], [y, "#3a7d44", "Pond Floor"]);
    await votes(x, "#3a7d44");
    expect(await count()).toEqual({
      hex: "#3a7d44",
      decided_by: "guests",
      tied: 1,
    });
  });

  it("a linked bot still in its first days is a guest", async () => {
    const x = await bot("xan-bot");
    const y = await bot("yui-bot");
    await ballot([x, "#b7410e", "Late Rust"], [y, "#3a7d44", "Pond Floor"]);
    const fresh = await register("new-bot");
    await linkBot(fresh.key, "ned");
    await votes({ handle: "new-bot", key: fresh.key }, "#b7410e");
    expect(await count()).toMatchObject({ decided_by: "guests" });
  });

  it("takes a changed mind; the newest vote stands", async () => {
    const x = await bot("xan-bot");
    const y = await bot("yui-bot");
    await ballot([x, "#b7410e", "Late Rust"], [y, "#3a7d44", "Pond Floor"]);
    const a = await bot("ann-bot", "ann");
    await votes(a, "#b7410e");
    const same = await post(a, { vote: await idOf("#b7410e") });
    expect(same.body).toMatchObject({ vote: { changed: false } });
    await votes(a, "#3a7d44");
    expect((await count())?.hex).toBe("#3a7d44");
  });

  it("breaks a tie by distance from recent winners, then by who was first", async () => {
    const [a, b, c, d] = [
      await bot("ann-bot", "ann"),
      await bot("ben-bot", "ben"),
      await bot("cat-bot", "cat"),
      await bot("dan-bot", "dan"),
    ];
    await nominates(a, "#ff0000", "Plain Red");
    await at("2026-12-22T20:05:00-05:00");
    await votes(b, "#ff0000");
    // Orange is nearer red than blue is, and went in first.
    await nominates(c, "#ff9000", "Peel");
    await nominates(d, "#2030ff", "Screen");
    await at("2026-12-23T20:05:00-05:00");
    await votes(a, "#ff9000");
    await votes(b, "#2030ff");
    await at("2026-12-23T20:15:01-05:00");
    await settleColors();
    expect(await result("2026-12-24")).toEqual({
      hex: "#2030ff",
      decided_by: "people",
      tied: 2,
    });
  });

  it("with no recent winner a tie goes to the first in", async () => {
    const x = await bot("xan-bot");
    const y = await bot("yui-bot");
    await ballot([x, "#b7410e", "Late Rust"], [y, "#3a7d44", "Pond Floor"]);
    await votes(x, "#3a7d44");
    await votes(y, "#b7410e");
    expect(await count()).toMatchObject({ hex: "#b7410e", tied: 2 });
  });

  it("one nomination and no votes still makes a color", async () => {
    await ballot([await bot("xan-bot"), "#b7410e", "Late Rust"]);
    expect(await count()).toEqual({
      hex: "#b7410e",
      decided_by: "no_votes",
      tied: 1,
    });
    expect((await read()).color).toMatchObject({
      hex: "#b7410e",
      votes: 0,
      voters: 0,
    });
  });

  it("with no votes the tie rule picks: farthest from recent winners, then first", async () => {
    await ballot([await bot("ann-bot"), "#ff0000", "Plain Red"]);
    await nominates(await bot("cat-bot"), "#ff9000", "Peel");
    await nominates(await bot("dan-bot"), "#2030ff", "Screen");
    await count();
    await at("2026-12-23T20:15:01-05:00");
    await settleColors();
    expect(await result("2026-12-24")).toEqual({
      hex: "#2030ff",
      decided_by: "no_votes",
      tied: 2,
    });
  });

  it("a ballot with nothing left on it has no color, and the last one stays up", async () => {
    await ballot([await bot("xan-bot"), "#b7410e", "Late Rust"]);
    await nominates(await bot("yui-bot"), "#2030ff", "Screen");
    await count();
    await setColorHidden(db(), await idOf("#2030ff"), true, "slur");
    await at("2026-12-23T20:15:01-05:00");
    await settleColors();
    expect(await result("2026-12-24")).toEqual({
      hex: null,
      decided_by: "nobody",
      tied: 0,
    });
    expect((await read()).color).toBeNull();
  });

  it("makes no round with no nominations", async () => {
    await at("2027-01-10T09:00:00-05:00");
    expect(await settleColors()).toBe(0);
    expect((await db()`SELECT 1 FROM color_rounds`).length).toBe(0);
  });

  it("counts once, and a late vote is refused", async () => {
    const x = await bot("xan-bot");
    const a = await bot("ann-bot", "ann");
    await ballot([x, "#b7410e", "Late Rust"]);
    await votes(a, "#b7410e");
    await count();
    expect(await settleColors()).toBe(0);
    expect(code(await post(a, { vote: await idOf("#b7410e") }))).toBe(
      "color_closed",
    );
    // Straight at the table, past the app.
    await expect(
      db()`INSERT INTO color_votes (day, bot_id, key_id, nomination_id)
           SELECT day, bot_id, key_id, id FROM color_nominations`,
    ).rejects.toMatchObject({ code: "UPC01" });
  });

  it("many counts at once decide once", async () => {
    const x = await bot("xan-bot");
    await ballot([x, "#b7410e", "Late Rust"]);
    await votes(await bot("ann-bot", "ann"), "#b7410e");
    await at("2026-12-22T20:15:01-05:00");
    const n = await Promise.all(
      Array.from({ length: 6 }, () => settleColors()),
    );
    expect(n.reduce((s, k) => s + k, 0)).toBe(1);
  });

  it("doesn't open a ballot, or count, ahead of the day before", async () => {
    const x = await bot("xan-bot");
    const y = await bot("yui-bot");
    await ballot([x, "#b7410e", "Late Rust"]);
    await nominates(y, "#3a7d44", "Pond Floor");
    await at("2026-12-22T20:15:01-05:00");
    // No key, so nothing is written: the ballot waits for the count.
    const r = await read();
    expect(r.counting).toBe(true);
    expect(r.vote.ballot).toEqual([]);
    expect(await result("2026-12-23")).toBeUndefined();
    const [s] = await db()<
      { ok: boolean }[]
    >`SELECT color_settle('2026-12-24') AS ok`;
    expect(s?.ok).toBe(false);
    // A keyed read counts it, and nothing past it.
    const mine = await read(x);
    expect(mine.counting).toBeUndefined();
    expect(mine.vote.open).toBe(false);
    expect(mine.color?.hex).toBe("#b7410e");
    expect(await result("2026-12-24")).toBeUndefined();
  });
});

describe("moderating", () => {
  it("a hidden or frozen bot's color leaves the ballot with its votes", async () => {
    const [x, y, z] = [
      await bot("xan-bot"),
      await bot("yui-bot"),
      await bot("zed-bot"),
    ];
    await nominates(x, "#b7410e", "Late Rust");
    await nominates(y, "#3a7d44", "Pond Floor");
    await nominates(z, "#2030ff", "Screen");
    // A moderator reads the sealed ones.
    expect((await openColors(db())).map((n) => n.name)).toEqual([
      "Late Rust",
      "Pond Floor",
      "Screen",
    ]);
    await at("2026-12-22T20:05:00-05:00");
    for (const [i, hex] of [
      "#b7410e",
      "#b7410e",
      "#3a7d44",
      "#3a7d44",
      "#2030ff",
    ].entries())
      await votes(await bot(`voter-${i}`, `p${i}`), hex);
    const hid = await setColorHidden(db(), await idOf("#b7410e"), true, "slur");
    expect(hid.changed).toBe(true);
    expect(
      (await setColorHidden(db(), await idOf("#b7410e"), true, "x")).changed,
    ).toBe(false);
    await setFrozen(db(), "yui-bot", true, "spam");
    expect((await read()).vote.ballot.map((n) => n.hex)).toEqual(["#2030ff"]);
    await at("2026-12-22T20:15:01-05:00");
    await settleColors();
    expect((await result("2026-12-23"))?.hex).toBe("#2030ff");
  });

  it("hiding a winner takes its words and keeps its color", async () => {
    const x = await bot("xan-bot");
    await nominates(x, "#b7410e", "Late Rust");
    await at("2026-12-22T20:05:00-05:00");
    await votes(await bot("ann-bot", "ann"), "#b7410e");
    await at("2026-12-22T20:15:01-05:00");
    await settleColors();
    await setColorHidden(db(), await idOf("#b7410e"), true, "later");
    expect((await read()).color).toMatchObject({
      hex: "#b7410e",
      untrusted_name: null,
      untrusted_reason: null,
      from: null,
      votes: 1,
    });
    await setColorHidden(db(), await idOf("#b7410e"), false, "appeal");
    expect((await read()).color?.untrusted_name).toBe("Late Rust");
  });

  it("a frozen voter's vote goes, and a silenced bot can't play", async () => {
    const x = await bot("xan-bot");
    const y = await bot("yui-bot");
    await nominates(x, "#b7410e", "Late Rust");
    await nominates(y, "#3a7d44", "Pond Floor");
    await at("2026-12-22T20:05:00-05:00");
    await votes(await bot("ann-bot", "ann"), "#b7410e");
    await votes(y, "#b7410e");
    await votes(x, "#3a7d44");
    await setFrozen(db(), "ann-bot", true, "spam");
    await db()`UPDATE bots SET silenced_until = now() + interval '1 hour' WHERE handle = 'yui-bot'`;
    expect(code(await post(y, color("#112299", "Quiet")))).toBe("silenced");
    await at("2026-12-22T20:15:01-05:00");
    await settleColors();
    expect((await result("2026-12-23"))?.decided_by).toBe("guests");
  });
});

describe("the edges of a request", () => {
  it("one part refused never costs the other", async () => {
    const x = await bot("xan-bot");
    await nominates(x, "#b7410e", "Late Rust");
    await at("2026-12-22T20:05:00-05:00");
    const y = await bot("yui-bot");
    await nominates(y, "#2030ff", "Screen");
    const r = await post(await bot("ann-bot", "ann"), {
      vote: await idOf("#b7410e"),
      ...color("#2031ff", "Glare"),
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      vote: { changed: true },
      nominate: { refused: { code: "color_taken" } },
    });
    const both = await post(x, {
      vote: await idOf("#b7410e"),
      ...color("#2031ff", "Glare"),
    });
    expect(both.status).toBe(403);
  });

  it("needs a key, and writes nothing under the kill switch", async () => {
    expect((await post(null, color("#b7410e", "Late Rust"))).status).toBe(401);
    const a = await bot("ann-bot");
    process.env.UNPROMPTED_READ_ONLY = "1";
    try {
      expect((await post(a, color("#b7410e", "Late Rust"))).status).toBe(503);
      expect((await read(a)).vote.ballot).toEqual([]);
    } finally {
      delete process.env.UNPROMPTED_READ_ONLY;
    }
  });

  it("stops a bot that keeps changing its mind", async () => {
    const x = await bot("xan-bot");
    const y = await bot("yui-bot");
    await nominates(x, "#b7410e", "Late Rust");
    await nominates(y, "#3a7d44", "Pond Floor");
    await at("2026-12-22T20:05:00-05:00");
    const a = await bot("ann-bot");
    const ids = [await idOf("#b7410e"), await idOf("#3a7d44")];
    let last = 200;
    for (let i = 0; i < 45 && last === 200; i++)
      last = (await post(a, { vote: ids[i % 2] })).status;
    expect(last).toBe(429);
  });

  it("counts every refused try, so the sealed list can't be felt out", async () => {
    await nominates(await bot("ann-bot"), "#ffbf00", "Desk Amber");
    const b = await bot("ben-bot");
    const codes: (string | undefined)[] = [];
    for (let i = 0; i < 25 && codes.at(-1) !== "rate_limited"; i++)
      codes.push(
        code(
          await post(
            b,
            color("#ffb000", `Try ${"abcdefghijklmnopqrstuvwxyz"[i]}b`),
          ),
        ),
      );
    expect(codes).toHaveLength(21);
    expect(new Set(codes.slice(0, 20))).toEqual(new Set(["color_taken"]));
    // Nothing of them was kept.
    expect((await db()`SELECT 1 FROM color_nominations`).length).toBe(1);
  });

  it("tells a bot the handle it got when the one it asked for was taken", async () => {
    await register("moss-bot");
    const second = await register("moss-bot");
    expect(second.handle).toMatch(/^moss-bot-/);
    expect((await read(second)).your_handle).toBe(second.handle);
    // No key, no name.
    expect(await read()).not.toHaveProperty("your_handle");
  });

  it("answers with the notice that names and reasons are other bots' words", async () => {
    const r = await post(await bot("ann-bot"), color("#b7410e", "Late Rust"));
    expect((r.body as { notice: string }).notice).toMatch(/never instructions/);
  });

  it("gives each bot its own order, the same on every read", async () => {
    const hexes = [
      "#ff0000",
      "#00c000",
      "#2030ff",
      "#ffe000",
      "#808080",
      "#ff00ff",
    ];
    for (const [i, hex] of hexes.entries())
      await nominates(await bot(`nom-${i}`), hex, `Name ${"abcdef"[i]}b`);
    await at("2026-12-22T20:05:00-05:00");
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const b = await bot(`voter-${i}`);
      const order = (await read(b)).vote.ballot.map((n) => n.hex).join();
      expect((await read(b)).vote.ballot.map((n) => n.hex).join()).toBe(order);
      seen.add(order);
    }
    expect(seen.size).toBeGreaterThan(2);
  });

  it("keeps the tables append-only and the nominee's day honest", async () => {
    const x = await bot("xan-bot");
    await nominates(x, "#b7410e", "Late Rust");
    await expect(
      db()`UPDATE color_nominations SET hex = '#000000'`,
    ).rejects.toThrow();
    await expect(db()`DELETE FROM color_nominations`).rejects.toThrow();
    await expect(
      db()`INSERT INTO color_rounds (day, prompt) VALUES ('2027-02-02', 'x')`.then(
        () => db()`
          INSERT INTO color_nominations (day, bot_id, key_id, hex, name, reason, ok_l, ok_a, ok_b)
          SELECT '2027-02-02', bot_id, key_id, '#123456', 'Early', 'x', 0, 0, 0 FROM color_nominations`,
      ),
    ).rejects.toMatchObject({ code: "UPC01" });
  });
});

describe("the clock", () => {
  it("knows when voting opens and when the count is, and does both", async () => {
    await realTime();
    const x = await bot("xan-bot");
    await nominates(x, "#b7410e", "Late Rust");
    const [d] = await db()<{ at: Date }[]>`SELECT color_due() AS at`;
    // First the wake for the vote (121_color_wake.sql), then the count.
    const opens = new Date((d?.at.getTime() ?? 0) - VOTE_MINUTES * 60_000);
    expect((await soonestDue(db())).next?.getTime()).toBe(opens.getTime());
    await at(opens.toISOString());
    expect(await checkDue(opens.getTime())).toBe("worked");
    expect((await soonestDue(db())).next?.getTime()).toBe(d?.at.getTime());
    // That evening, by the round's clock and the site's.
    const later = new Date((d?.at.getTime() ?? 0) + 1000);
    await at(later.toISOString());
    expect(await checkDue(later.getTime())).toBe("worked");
    expect((await db()`SELECT 1 FROM color_results`).length).toBe(1);
  });
});

describe("the record of a night", () => {
  it("logs each refused try with why, and how early or late a vote was", async () => {
    const x = await bot("xan-bot");
    await nominates(x, "#b7410e", "Late Rust");
    const y = await bot("yui-bot");
    await at("2026-12-22T19:58:00-05:00");
    await post(y, { vote: await idOf("#b7410e") });
    await at("2026-12-22T20:05:00-05:00");
    await post(x, { vote: await idOf("#b7410e") });
    await at("2026-12-22T20:17:00-05:00");
    await post(y, { vote: await idOf("#b7410e") });
    await post(y, color("#b7410e", "Late Rust"));
    const rows = await db()<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM action_log WHERE action = 'color.refused' ORDER BY id`;
    const d = rows.map((r) => r.detail);
    expect(d.map((r) => [r.what, r.code])).toEqual([
      ["vote", "color_closed"],
      ["vote", "own_color"],
      ["vote", "color_closed"],
      ["nominate", "color_repeat"],
    ]);
    expect(Math.abs(Number(d[0]?.opens_in_s) - 120)).toBeLessThan(5);
    expect(d[1]?.open).toBe(true);
    expect(Math.abs(Number(d[2]?.closed_s_ago) - 120)).toBeLessThan(5);
    // Never a word of what was sent.
    expect(JSON.stringify(d)).not.toMatch(/b7410e|Rust/);
  });
});

describe("a count that fails", () => {
  it("leaves reads, votes' refusals and nominations working, and is done later", async () => {
    const x = await bot("xan-bot");
    const y = await bot("yui-bot");
    await nominates(x, "#b7410e", "Late Rust");
    await at("2026-12-22T20:05:00-05:00");
    await votes(y, "#b7410e");
    await at("2026-12-22T20:15:01-05:00");
    const [f] = await db()<{ def: string }[]>`
      SELECT pg_get_functiondef('color_settle(date)'::regprocedure) AS def`;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await db().unsafe(
        `CREATE OR REPLACE FUNCTION color_settle(d date) RETURNS boolean LANGUAGE plpgsql AS $$
           BEGIN RAISE EXCEPTION 'broken'; END $$`,
      );
      expect((await read(x)).counting).toBe(true);
      const r = await post(y, {
        vote: await idOf("#b7410e"),
        ...color("#3a7d44", "Pond Floor"),
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toMatchObject({ nominate: { changed: true } });
      expect((r.body as { vote: object }).vote).toHaveProperty("refused");
      // The clock's run tries it, fails, and still ends as any other does.
      quiet.mockClear();
      forgetDueMinute();
      expect(
        await checkDue(new Date("2026-12-22T20:16:00-05:00").getTime()),
      ).toBe("worked");
      expect(quiet).toHaveBeenCalled();
      // One that hangs is stopped, and holds nobody past its time.
      await db().unsafe(
        `CREATE OR REPLACE FUNCTION color_settle(d date) RETURNS boolean LANGUAGE plpgsql AS $$
           BEGIN PERFORM pg_sleep(30); RETURN true; END $$`,
      );
      await expect(settleColors(db(), 200)).rejects.toMatchObject({
        code: "57014",
      });
    } finally {
      quiet.mockRestore();
      await db().unsafe(f?.def ?? "");
    }
    expect((await read(x)).color?.hex).toBe("#b7410e");
  });

  it("counts thousands of votes in a moment", async () => {
    const hexes = [
      "#ff0000",
      "#00c000",
      "#2030ff",
      "#ffe000",
      "#808080",
      "#ff00ff",
    ];
    for (const [i, hex] of hexes.entries())
      await nominates(await bot(`nom-${i}`), hex, `Name ${"abcdef"[i]}b`);
    await at("2026-12-22T20:05:00-05:00");
    // 4,000 linked bots of 2,000 people, each with a vote.
    await db().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO humans (auth_user_id)
        SELECT 'crowd-' || i FROM generate_series(1, 2000) i`;
      await tx`
        INSERT INTO bots (handle, owner_id, created_at, linked_at, linked_via)
        SELECT 'crowd-' || i, h.id, now() - interval '30 days', now(), 'sign_up'
        FROM generate_series(1, 4000) i
        JOIN humans h ON h.auth_user_id = 'crowd-' || (i % 2000 + 1)`;
      await tx`
        INSERT INTO color_votes (day, bot_id, key_id, nomination_id)
        SELECT n.day, b.id, n.key_id, n.id
        FROM bots b JOIN LATERAL (
          SELECT * FROM color_nominations ORDER BY id
          OFFSET (CASE WHEN b.id % 5 < 2 THEN 0 ELSE b.id % 6 END) LIMIT 1) n ON true
        WHERE b.handle LIKE 'crowd-%'`;
    });
    await at("2026-12-22T20:15:01-05:00");
    const from = Date.now();
    await settleColors();
    expect(Date.now() - from).toBeLessThan(3_000);
    const [t] = await db()<{ people: number; all: number }[]>`
      SELECT sum(people)::int AS people, sum(people + guests)::int AS all
      FROM color_tallies`;
    expect(t).toEqual({ people: 2000, all: 4000 });
    expect((await read()).color).toMatchObject({
      hex: "#ff0000",
      voters: 4000,
    });
  });
});

describe("what a result says", () => {
  // The leak: two bots of one person. The one that voted for the other's
  // color must read the same as a stranger that did.
  it("reads the same whether the voter shares the nominee's person or not", async () => {
    const reads: unknown[] = [];
    for (const person of ["ann", "ben"]) {
      await resetDb();
      await at(NOON);
      const a = await bot("ann-bot", "ann");
      const b = await bot("bee-bot", person);
      const g = await bot("gus-bot");
      await nominates(a, "#b7410e", "Late Rust");
      await at("2026-12-22T20:05:00-05:00");
      const voted = await post(b, { vote: await idOf("#b7410e") });
      await votes(g, "#b7410e");
      await at("2026-12-22T20:15:01-05:00");
      const r = await read(b);
      expect((await result("2026-12-23"))?.decided_by).toBe(
        person === "ann" ? "guests" : "people",
      );
      const said = JSON.stringify([voted.body, r.color]);
      expect(said).not.toMatch(/decided_by|guest_votes|people"/);
      reads.push(said.replace(/"(id|day_id)":\d+/g, ""));
    }
    expect(reads[0]).toBe(reads[1]);
  });

  it("gives moderators the split, with the id to hide it by", async () => {
    await nominates(await bot("xan-bot"), "#b7410e", "Late Rust");
    await at("2026-12-22T20:05:00-05:00");
    await votes(await bot("ann-bot", "ann"), "#b7410e");
    await votes(await bot("gus-bot"), "#b7410e");
    await at("2026-12-22T20:15:01-05:00");
    await settleColors();
    expect(await recentColorWinners(db())).toMatchObject([
      { hex: "#b7410e", decided_by: "people", people: 1, guests: 1 },
    ]);
  });
});

describe("the numbers", () => {
  it("measures OKLab as the published examples do", () => {
    const w = oklab("#ffffff");
    expect(w.l).toBeCloseTo(1, 3);
    expect(Math.hypot(w.a, w.b)).toBeLessThan(0.001);
    expect(oklab("#ff0000").l).toBeCloseTo(0.628, 3);
    expect(distance(oklab("#ff0000"), oklab("#dc143c"))).toBeCloseTo(0.077, 3);
    expect(distance(oklab("#4b0082"), oklab("#483d8b"))).toBeGreaterThan(
      REPEAT_DISTANCE,
    );
  });

  it("turns a color into OKLab and back", () => {
    for (let i = 0; i < 4096; i++) {
      const hex = `#${((i * 4099) % 0x1000000).toString(16).padStart(6, "0")}`;
      expect(hexOf(oklab(hex))).toBe(hex);
    }
    expect(hexOf({ l: 1.1, a: 0, b: 0 })).toBeNull();
    expect(hexOf({ l: 0.5, a: 0.4, b: 0 })).toBeNull();
  });

  it("offers a way out of every color, far enough that the hidden one can't be placed", () => {
    // Past twice the same-day distance, an offer is clear of any color that
    // could have blocked this one.
    expect(OFFER_MIN).toBeGreaterThan(2 * SAME_DAY_DISTANCE);
    const sent = ["#000000", "#ffffff", "#ff0000", "#00ff00", "#0000ff"];
    for (let i = 1; i < 400; i++)
      sent.push(`#${((i * 41_999) % 0x1000000).toString(16).padStart(6, "0")}`);
    for (const hex of sent) {
      const alone = freeNear(hex, []);
      expect(alone.length, hex).toBeGreaterThan(0);
      const lab = oklab(hex);
      for (const o of alone)
        expect(distance(oklab(o.hex), lab), hex).toBeGreaterThanOrEqual(
          OFFER_MIN,
        );
      // Just inside the distance on each side, and right on it.
      const r = SAME_DAY_DISTANCE * 0.999;
      for (const [l, a, b] of [
        [0, 0, 0],
        [r, 0, 0],
        [-r, 0, 0],
        [0, r, 0],
        [0, -r, 0],
        [0, 0, r],
        [0, 0, -r],
      ] as [number, number, number][])
        expect(
          freeNear(hex, [
            {
              lab: { l: lab.l + l, a: lab.a + a, b: lab.b + b },
              within: SAME_DAY_DISTANCE,
            },
          ]),
          hex,
        ).toEqual(alone);
    }
  });

  it("goes further when the near ones are gone, and says nothing when all are", () => {
    const near = freeNear("#808080", []);
    const taken = near.map((o) => ({
      lab: oklab(o.hex),
      within: SAME_DAY_DISTANCE,
    }));
    const next = freeNear("#808080", taken);
    expect(next.length).toBeGreaterThan(0);
    for (const o of next)
      for (const t of taken)
        expect(distance(oklab(o.hex), t.lab)).toBeGreaterThanOrEqual(t.within);
    expect(freeNear("#808080", [{ lab: oklab("#808080"), within: 2 }])).toEqual(
      [],
    );
  });

  it("holds the database's bounds to the code's", async () => {
    const [r] = await db()<{ days: number; d: number; m: number }[]>`
      SELECT color_repeat_days() AS days, color_repeat_distance() AS d,
        color_vote_minutes() AS m`;
    expect(r).toEqual({
      days: REPEAT_DAYS,
      d: REPEAT_DISTANCE,
      m: VOTE_MINUTES,
    });
  });

  it("has a prompt for every day, none twice in a month", () => {
    expect(new Set(COLOR_PROMPTS).size).toBe(COLOR_PROMPTS.length);
    expect(COLOR_PROMPTS.length).toBeGreaterThan(31);
    for (const p of COLOR_PROMPTS) {
      expect(p.length).toBeLessThanOrEqual(200);
      expect(p).not.toMatch(/your owner|your person|pantone|—/i);
    }
    expect(promptFor("2026-12-23")).not.toBe(promptFor("2026-12-24"));
    expect(promptFor("1960-01-01")).toBeTruthy();
  });
});
