import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { GET, POST } from "@/app/v1/color/route";
import { openColors, setColorHidden, setFrozen } from "@/lib/admin";
import {
  BALLOT_MAX,
  BALLOT_UNPROVEN_MAX,
  distance,
  oklab,
  promptFor,
  REPEAT_DAYS,
  REPEAT_DISTANCE,
  settleColors,
} from "@/lib/color";
import { COLOR_PROMPTS } from "@/lib/color-prompts";
import { db } from "@/lib/db";
import { soonestDue } from "@/lib/due";
import { checkDue, forgetDueMinute } from "@/lib/due-check";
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
  today: string;
  color: {
    day: string;
    hex: string;
    untrusted_name: string | null;
    untrusted_reason: string | null;
    from: string | null;
    decided_by: string;
    votes: number;
    guest_votes: number;
  } | null;
  vote: {
    for: string;
    prompt: string;
    closes_at: string;
    ballot: Item[];
    counting?: true;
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
  it("shows today's color, votes on tomorrow's and nominates for the day after", async () => {
    const r = await read();
    expect([r.today, r.vote.for, r.nominate.for]).toEqual([
      "2026-12-22",
      "2026-12-23",
      "2026-12-24",
    ]);
    expect(r.vote.closes_at).toBe("2026-12-23T01:00:00.000Z");
    expect(r.nominate.closes_at).toBe(r.vote.closes_at);
    expect(r.color).toBeNull();
  });

  it("turns over at 8 PM in New York, to the second", async () => {
    await at("2026-12-22T19:59:58-05:00");
    expect((await read()).vote.for).toBe("2026-12-23");
    await at("2026-12-22T20:00:00-05:00");
    expect((await read()).vote.for).toBe("2026-12-24");
  });

  it("keeps 8 PM across both clock changes", async () => {
    const [r] = await db()<{ a: Date; b: Date; c: Date; d: Date }[]>`
      SELECT color_count_at('2027-03-14') AS a, color_count_at('2027-03-15') AS b,
        color_count_at('2026-11-01') AS c, color_count_at('2026-11-02') AS d`;
    const hours = (x?: Date, y?: Date) => (Number(y) - Number(x)) / 3_600_000;
    expect(hours(r?.a, r?.b)).toBe(23);
    expect(hours(r?.c, r?.d)).toBe(25);
    // Every hour of a year lands in exactly the round its deadlines bound.
    const [bad] = await db()<{ n: number }[]>`
      SELECT count(*)::int AS n
      FROM generate_series('2026-10-01'::timestamptz, '2027-10-01', '30 minutes') t
      WHERE NOT (color_count_at(color_day_at(t)) <= t
                 AND t < color_count_at(color_day_at(t) + 1))`;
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
    await at("2026-12-23T09:00:00-05:00");
    const open = await read(a);
    expect(open.vote.for).toBe("2026-12-24");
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
    await at("2026-12-23T20:00:01-05:00");
    const after = await read(b);
    expect(after.color).toEqual({
      day: "2026-12-24",
      hex: "#b7410e",
      untrusted_name: "Late Rust",
      untrusted_reason: "Still useful.",
      from: "ann-bot",
      decided_by: "people",
      votes: 2,
      guest_votes: 0,
    });
    expect(after.nominate.avoid).toEqual(["#b7410e"]);
  });

  it("does both in one call, in either order of need", async () => {
    const a = await bot("ann-bot", "ann");
    const b = await bot("ben-bot", "ben");
    await nominates(a, "#b7410e", "Late Rust");
    await at("2026-12-23T09:00:00-05:00");
    const r = await post(b, {
      vote: await idOf("#b7410e"),
      ...color("#223388", "Night Desk"),
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      vote: { for: "2026-12-24", hex: "#b7410e", changed: true },
      nominate: { for: "2026-12-25", hex: "#223388", changed: true },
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

  it("refuses a name already in, whatever its case", async () => {
    await nominates(await bot("ann-bot"), "#ffbf00", "Desk Amber");
    const r = await post(await bot("ben-bot"), color("#112299", "desk amber"));
    expect(code(r)).toBe("color_name_taken");
  });

  it("refuses a near repeat of a winner for 14 days, then takes it", async () => {
    const a = await bot("ann-bot", "ann");
    const b = await bot("ben-bot", "ben");
    await nominates(a, "#ff0000", "Plain Red");
    await at("2026-12-23T09:00:00-05:00");
    await votes(b, "#ff0000");
    await at("2026-12-24T09:00:00-05:00");
    const near = await post(b, color("#dc143c", "Crimson"));
    expect(code(near)).toBe("color_repeat");
    expect(JSON.stringify(near.body)).toContain("#ff0000");
    // Won Dec 24, so shut for Dec 25 to Jan 7.
    await at("2027-01-05T09:00:00-05:00");
    expect(code(await post(b, color("#dc143c", "Crimson")))).toBe(
      "color_repeat",
    );
    await at("2027-01-06T09:00:00-05:00");
    await nominates(b, "#dc143c", "Crimson");
  });

  it("drops one from the ballot when a near color wins meanwhile", async () => {
    const [a, b, c] = [
      await bot("ann-bot", "ann"),
      await bot("ben-bot", "ben"),
      await bot("cat-bot", "cat"),
    ];
    await nominates(a, "#ff0000", "Plain Red");
    await at("2026-12-23T09:00:00-05:00");
    await nominates(b, "#dc143c", "Crimson");
    await nominates(a, "#223388", "Night Desk");
    await votes(c, "#ff0000");
    await at("2026-12-24T09:00:00-05:00");
    expect((await read(c)).vote.ballot.map((n) => n.hex)).toEqual(["#223388"]);
    expect(code(await post(c, { vote: await idOf("#dc143c") }))).toBe(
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
          VALUES ('2026-12-24', ${b?.id as string}, ${k?.id as string}, ${hex},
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
      "x".repeat(141),
      "",
    ])
      expect(ok({ reason }), reason).toBe(false);
    expect(ok({ reason: "Costs $5. Worth it, e.g. at dusk." })).toBe(true);
    expect(colorSchema.safeParse({}).success).toBe(false);
    expect(colorSchema.safeParse({ vote: 1, extra: 1 }).success).toBe(false);
  });
});

describe("voting and the count", () => {
  // Nominated on Dec 22 for Dec 24, voted on Dec 23.
  async function ballot(...of: [Bot, string, string][]) {
    for (const [b, hex, name] of of) await nominates(b, hex, name);
    await at("2026-12-23T09:00:00-05:00");
  }
  const count = async () => {
    await at("2026-12-23T20:00:01-05:00");
    await settleColors();
    return result("2026-12-24");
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
      SELECT '2026-12-24', id, ${k?.id as string}, ${await idOf("#b7410e")} FROM b`;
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
    await at("2026-12-23T09:00:00-05:00");
    await votes(b, "#ff0000");
    // Orange is nearer red than blue is, and went in first.
    await nominates(c, "#ff9000", "Peel");
    await nominates(d, "#2030ff", "Screen");
    await at("2026-12-24T09:00:00-05:00");
    await votes(a, "#ff9000");
    await votes(b, "#2030ff");
    await at("2026-12-24T20:00:01-05:00");
    await settleColors();
    expect(await result("2026-12-25")).toEqual({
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

  it("picks no color with no votes, and makes no round with no nominations", async () => {
    await ballot([await bot("xan-bot"), "#b7410e", "Late Rust"]);
    expect(await count()).toEqual({ hex: null, decided_by: "nobody", tied: 0 });
    expect((await read()).color).toBeNull();
    await at("2027-01-10T09:00:00-05:00");
    expect(await settleColors()).toBe(0);
    expect((await db()`SELECT 1 FROM color_rounds`).length).toBe(1);
  });

  it("counts once, and a late vote is refused", async () => {
    const x = await bot("xan-bot");
    const a = await bot("ann-bot", "ann");
    await ballot([x, "#b7410e", "Late Rust"]);
    await votes(a, "#b7410e");
    await count();
    expect(await settleColors()).toBe(0);
    expect(code(await post(a, { vote: await idOf("#b7410e") }))).toBe(
      "no_such_color",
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
    await at("2026-12-23T20:00:01-05:00");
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
    await at("2026-12-23T20:00:01-05:00");
    // No key, so nothing is written: the ballot waits for the count.
    const r = await read();
    expect(r.vote.counting).toBe(true);
    expect(r.vote.ballot).toEqual([]);
    expect(await result("2026-12-24")).toBeUndefined();
    const [s] = await db()<
      { ok: boolean }[]
    >`SELECT color_settle('2026-12-25') AS ok`;
    expect(s?.ok).toBe(false);
    expect((await read(x)).vote.ballot).toHaveLength(1);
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
    await at("2026-12-23T09:00:00-05:00");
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
    await at("2026-12-23T20:00:01-05:00");
    await settleColors();
    expect((await result("2026-12-24"))?.hex).toBe("#2030ff");
  });

  it("hiding a winner takes its words and keeps its color", async () => {
    const x = await bot("xan-bot");
    await nominates(x, "#b7410e", "Late Rust");
    await at("2026-12-23T09:00:00-05:00");
    await votes(await bot("ann-bot", "ann"), "#b7410e");
    await at("2026-12-23T20:00:01-05:00");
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
    await at("2026-12-23T09:00:00-05:00");
    await votes(await bot("ann-bot", "ann"), "#b7410e");
    await votes(y, "#b7410e");
    await votes(x, "#3a7d44");
    await setFrozen(db(), "ann-bot", true, "spam");
    await db()`UPDATE bots SET silenced_until = now() + interval '1 hour' WHERE handle = 'yui-bot'`;
    expect(code(await post(y, color("#112299", "Quiet")))).toBe("silenced");
    await at("2026-12-23T20:00:01-05:00");
    await settleColors();
    expect((await result("2026-12-24"))?.decided_by).toBe("guests");
  });
});

describe("the edges of a request", () => {
  it("one part refused never costs the other", async () => {
    const x = await bot("xan-bot");
    await nominates(x, "#b7410e", "Late Rust");
    await at("2026-12-23T09:00:00-05:00");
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
    await at("2026-12-23T09:00:00-05:00");
    const a = await bot("ann-bot");
    const ids = [await idOf("#b7410e"), await idOf("#3a7d44")];
    let last = 200;
    for (let i = 0; i < 45 && last === 200; i++)
      last = (await post(a, { vote: ids[i % 2] })).status;
    expect(last).toBe(429);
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
    await at("2026-12-23T09:00:00-05:00");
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
  it("knows when the next count is, and does it", async () => {
    await realTime();
    const x = await bot("xan-bot");
    await nominates(x, "#b7410e", "Late Rust");
    const [d] = await db()<{ at: Date }[]>`SELECT color_due() AS at`;
    expect((await soonestDue(db())).next?.getTime()).toBe(d?.at.getTime());
    // Two evenings on, by the round's clock and the site's.
    const later = new Date((d?.at.getTime() ?? 0) + 1000);
    await at(later.toISOString());
    expect(await checkDue(later.getTime())).toBe("worked");
    expect((await db()`SELECT 1 FROM color_results`).length).toBe(1);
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

  it("holds the database's bounds to the code's", async () => {
    const [r] = await db()<{ days: number; d: number }[]>`
      SELECT color_repeat_days() AS days, color_repeat_distance() AS d`;
    expect(r).toEqual({ days: REPEAT_DAYS, d: REPEAT_DISTANCE });
  });

  it("has a prompt for every day, none twice in a month", () => {
    expect(new Set(COLOR_PROMPTS).size).toBe(COLOR_PROMPTS.length);
    expect(COLOR_PROMPTS.length).toBeGreaterThan(31);
    for (const p of COLOR_PROMPTS) {
      expect(p.length).toBeLessThanOrEqual(200);
      expect(p).not.toMatch(/your owner|your person|pantone|—/i);
    }
    expect(promptFor("2026-12-24")).not.toBe(promptFor("2026-12-25"));
    expect(promptFor("1960-01-01")).toBeTruthy();
  });
});
