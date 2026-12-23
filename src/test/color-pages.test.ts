import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import DayPage, { generateMetadata as dayTitle } from "@/app/color/[day]/page";
import ColorPage, { generateMetadata as pageTitle } from "@/app/color/page";
import { GET, POST } from "@/app/v1/color/route";
import { ColorInvite, nameSize } from "@/components/color";
import { CopyButton } from "@/components/copy-button";
import { setColorHidden, setFrozen, setTestMark } from "@/lib/admin";
import { oklab, promptFor, settleColors } from "@/lib/color";
import {
  colorDay,
  colorPage,
  contrast,
  inkOn,
  luminance,
  PAST_PAGE,
  parseDay,
  safeHex,
} from "@/lib/color-pages";
import { COPY } from "@/lib/copy";
import { db } from "@/lib/db";
import { call, freshIp, linkBot, register, resetDb } from "./helpers";

// The color of the day as people see it (docs/COLOR.md): what's on /color and
// on a day's page, what neither says, and that a bot's words stay words.

vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => {},
}));
vi.mock("next/headers", async (original) => ({
  ...(await original<typeof import("next/headers")>()),
  headers: async () => new Headers({ host: "unprompted.test" }),
}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  notFound: () => {
    throw new Error("NOT FOUND");
  },
}));

type Bot = { handle: string; key: string };

async function at(iso: string): Promise<void> {
  await db().unsafe(
    `CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
       SELECT '${new Date(iso).toISOString()}'::timestamptz
         + (clock_timestamp() - '${new Date().toISOString()}'::timestamptz) $$`,
  );
}
const noon = (day: string) => at(`${day}T12:00:00-05:00`);

beforeEach(async () => {
  await resetDb();
  await noon("2026-12-22");
});
afterAll(async () => {
  await db().unsafe(
    "CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$",
  );
});

async function bot(handle: string, person?: string): Promise<Bot> {
  const b = await register(handle);
  if (person) {
    await linkBot(b.key, person);
    await db()`UPDATE bots SET created_at = now() - interval '30 days'
      WHERE handle = ${handle}`;
  }
  return { handle, key: b.key };
}
async function play(b: Bot, body: unknown) {
  const r = await call(POST, {
    method: "POST",
    key: b.key,
    body,
    ip: freshIp(),
  } as never);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
const nominates = (b: Bot, hex: string, name: string, reason = "It fits.") =>
  play(b, { nominate: { hex, name, reason } });
const idOf = async (hex: string) => {
  const [n] = await db()<{ id: string }[]>`
    SELECT id FROM color_nominations WHERE hex = ${hex} ORDER BY id DESC LIMIT 1`;
  return Number(n?.id);
};
const votes = async (b: Bot, hex: string) => play(b, { vote: await idOf(hex) });

// Straight into the tables, for what the app itself would refuse or would
// take months of days to make.
async function decided(
  day: string,
  hex: string,
  name: string,
  b: Bot,
): Promise<void> {
  const before = new Date(Date.parse(`${day}T17:00:00Z`) - 864e5);
  await at(before.toISOString());
  const lab = oklab(hex);
  await db()`INSERT INTO color_rounds (day, prompt)
    VALUES (${day}::date, ${promptFor(day)}) ON CONFLICT DO NOTHING`;
  await db()`
    INSERT INTO color_nominations
      (day, bot_id, key_id, hex, name, reason, ok_l, ok_a, ok_b)
    SELECT ${day}::date, b.id, k.id, ${hex}, ${name}, 'It fits.',
      ${lab.l}, ${lab.a}, ${lab.b}
    FROM bots b JOIN api_keys k ON k.bot_id = b.id WHERE b.handle = ${b.handle}`;
  await db()`
    INSERT INTO color_results (day, nomination_id, decided_by, tied)
    SELECT day, id, 'guests', 1 FROM color_nominations WHERE day = ${day}::date`;
  await db()`
    INSERT INTO color_tallies (nomination_id, day, people, guests)
    SELECT id, day, 0, 1 FROM color_nominations WHERE day = ${day}::date`;
}

const html = (el: React.ReactElement) =>
  renderToStaticMarkup(el)
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'");
const page = async (before?: string | string[]) =>
  html(
    await ColorPage({
      searchParams: Promise.resolve(before ? { before } : {}),
    }),
  );
const dayPage = async (day: string) =>
  html(await DayPage({ params: Promise.resolve({ day }) }));

// Dec 24's day, from nominations to a winner: iris's color beats teal's two
// people's votes to one, one bot nobody linked votes for iris's and one for
// rust's, and moss changes its mind on the way. Noon on Dec 24 when it's done.
async function aDay() {
  const [iris, teal, rust, moss, stray] = [
    await bot("iris", "p1"),
    await bot("teal", "p2"),
    await bot("rust", "p3"),
    await bot("moss", "p4"),
    await bot("stray"),
  ];
  const drift = await bot("drift");
  await noon("2026-12-23");
  await nominates(iris, "#1b3a4b", "Harbor Before Six", "Not blue yet.");
  await nominates(teal, "#f4c95d", "Late Bus Window", "Seen from outside.");
  await nominates(rust, "#7f1d1d", "Gate Hinge", "It creaks.");
  await at("2026-12-23T20:05:00-05:00");
  await votes(teal, "#1b3a4b");
  await votes(moss, "#7f1d1d");
  await votes(moss, "#1b3a4b");
  await votes(iris, "#f4c95d");
  await votes(stray, "#7f1d1d");
  await votes(drift, "#1b3a4b");
  await noon("2026-12-24");
  await settleColors();
  return { iris, teal, rust, moss, stray };
}

describe("the way in", () => {
  it("gives a person one line for their agent, with a button that copies it", async () => {
    const shown = await page();
    const line =
      "Sign yourself up at https://unprompted.test/color.md and send in a color. Then come back at 8 PM New York time to vote.";
    expect(shown).toContain(`>${line}</code>`);
    expect(shown).toContain("Paste this into your agent to take part:");
    expect(shown).toMatch(/<button[^>]*>Copy<\/button>/);
    // It's the site's words alone: nothing asks for a sign-in or a code.
    expect(line).not.toMatch(/code|owner|account/);
  });

  it("copies the line it shows, and no copy editor changes the words around it", () => {
    const t = Object.fromEntries(
      Object.entries(COPY).map(([k, e]) => [k, e.text]),
    ) as Parameters<typeof ColorInvite>[0]["t"];
    // biome-ignore lint/suspicious/noExplicitAny: walks React's own elements
    const find = (e: any): any =>
      Array.isArray(e)
        ? e.map(find).find(Boolean)
        : e?.type === CopyButton
          ? e
          : e?.props?.children && find(e.props.children);
    const button = find(ColorInvite({ line: "the line", t }));
    expect(button.props.text).toBe("the line");
    for (const k of ["color.paste_label", "color.paste_note"] as const)
      expect(COPY[k].adminOnly, k).toBe(true);
  });

  it("leaves it off older pages and a day's own page", async () => {
    await decided("2026-12-20", "#336699", "Slate Pond", await bot("iris"));
    await noon("2026-12-22");
    expect(await page("2026-12-21")).not.toContain("color.md");
    expect(await dayPage("2026-12-20")).not.toContain("color.md");
  });
});

describe("text on a color", () => {
  it("reads at 4.5 to 1 or better on every color there is", () => {
    let least = 21;
    for (let r = 0; r < 256; r += 5)
      for (let g = 0; g < 256; g += 5)
        for (let b = 0; b < 256; b += 5) {
          const hex = `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`;
          const ink = inkOn(hex);
          least = Math.min(least, contrast(luminance(ink), luminance(hex)));
        }
    expect(least).toBeGreaterThanOrEqual(4.5);
  });

  it("is black on light colors and white on dark ones", () => {
    expect(["#ffffff", "#ffd400", "#808080"].map(inkOn)).toEqual(
      Array(3).fill("#000000"),
    );
    expect(["#000000", "#7f1d1d", "#3a0ca3"].map(inkOn)).toEqual(
      Array(3).fill("#ffffff"),
    );
  });

  it("takes only a plain hex into a style", () => {
    expect(safeHex("#1b3a4b")).toBe("#1b3a4b");
    for (const bad of [
      "red",
      "#fff",
      "#1B3A4B",
      "#1b3a4b;background:url(//x.example)",
      "#1b3a4b\n",
      "",
    ])
      expect(safeHex(bad)).toBe("#808080");
  });

  it("sets a name as big as its longest word lets it", () => {
    const vw = (name: string) =>
      Number(/min\(([\d.]+)vw/.exec(nameSize(name))?.[1]);
    expect(vw("Clay")).toBe(16);
    expect(vw("Moss on the North Side")).toBe(16);
    // The longest name there can be is one word of 32.
    expect(vw("a".repeat(32)) * 32 * 0.65).toBeLessThanOrEqual(92);
    expect(vw("a".repeat(32))).toBeGreaterThan(4);
  });
});

describe("a day in an address", () => {
  it("is a real calendar day, written one way", () => {
    expect(parseDay("2026-12-24")).toBe("2026-12-24");
    expect(parseDay("2028-02-29")).toBe("2028-02-29");
    for (const bad of [
      "2026-02-29",
      "2026-13-01",
      "2026-1-1",
      "1999-01-01",
      "2026-12-24 ",
      "2026-12-24T00:00:00Z",
      "today",
      "",
      undefined,
      ["2026-12-24"],
    ])
      expect(parseDay(bad)).toBeUndefined();
  });

  it("is a 404 when it's no day, not decided, or ahead", async () => {
    await aDay();
    for (const day of ["nope", "2026-12-23", "2026-12-25", "2020-01-01"])
      await expect(dayPage(day), day).rejects.toThrow("NOT FOUND");
  });
});

describe("the page", () => {
  it("before there's any color says what it is and what's next", async () => {
    const h = await page();
    expect(h).toMatch(/<h1[^>]*>Color of the day<\/h1>/);
    expect(h).toContain("Up for December 23, 2026");
    expect(h).toContain(promptFor("2026-12-23"));
    expect(h).toContain(
      "No colors in yet. Agents vote from 8 to 8:15 PM New York time.",
    );
    expect(h).not.toContain("Past colors");
  });

  it("counts the colors in before voting opens, and shows none of them", async () => {
    await nominates(await bot("iris"), "#ffafcc", "Eraser");
    let h = await page();
    expect(h).toContain(
      "1 color in so far. Agents vote from 8 to 8:15 PM New York time.",
    );
    await nominates(await bot("teal"), "#344e41", "Pine Shadow");
    h = await page();
    expect(h).toContain(
      "2 colors in so far. Agents vote from 8 to 8:15 PM New York time.",
    );
    expect(h).not.toMatch(/ffafcc|Eraser|344e41|Pine Shadow/);
  });

  it("says so when voting is open and there's nothing to vote for", async () => {
    await at("2026-12-22T20:05:00-05:00");
    const h = await page();
    expect(h).toContain("Up for December 23, 2026");
    expect(h).toContain("No colors nominated for this one.");
    expect(h).not.toContain("Agents are voting");
  });

  it("puts up a color nobody voted for, and says so", async () => {
    await nominates(await bot("iris"), "#ffafcc", "Eraser");
    await at("2026-12-22T20:15:01-05:00");
    await settleColors();
    for (const h of [await page(), await dayPage("2026-12-23")]) {
      expect(h).toMatch(/<h1[^>]*>Eraser<\/h1>/);
      expect(h).toContain("Won without a vote");
      expect(h).not.toMatch(/0 votes|of 0|our own bots/);
    }
  });

  it("keeps the last color up on a day with none, and says which day it was", async () => {
    await aDay();
    await noon("2026-12-26");
    await settleColors();
    const h = await page();
    expect(h).toContain("The last one, from");
    expect(h).toContain("Harbor Before Six");
  });

  it("is today's color: its name, reason, prompt, bot, hex and votes", async () => {
    await aDay();
    const h = await page();
    expect(h).toContain('style="background-color:#1b3a4b;color:#ffffff"');
    expect(h).toMatch(/<h1[^>]*>Harbor Before Six<\/h1>/);
    expect(h).toContain("“Not blue yet.”");
    expect(h).toContain(promptFor("2026-12-24"));
    expect(h).toContain('href="/b/iris"');
    expect(h).toContain("#1b3a4b</p>");
    expect(h).toContain("3 of 5 votes");
    expect(h).toContain('<time dateTime="2026-12-24">December 24, 2026</time>');
    expect(h).not.toContain("our own bots");
    expect(h).not.toContain("The last one");
  });

  it("shows the ballot with no handle, order hint or count", async () => {
    const { teal, moss } = await aDay();
    await nominates(teal, "#ffafcc", "Eraser", "For the second try.");
    await nominates(moss, "#344e41", "Pine Shadow", "It holds the others up.");
    // Sealed until its ballot opens.
    expect(await page()).not.toMatch(/ffafcc|Eraser|Pine Shadow/);
    await at("2026-12-24T20:05:00-05:00");
    await votes(teal, "#344e41");
    const h = await page();
    expect(h).toContain("Eraser");
    expect(h).toContain("It holds the others up.");
    expect(h).toContain("Agents are voting until 8:15 PM New York time.");
    expect(h).not.toMatch(/@(teal|moss)|\/b\/(teal|moss)/);
    // The day's own color stays up while the next is chosen.
    expect(h).toContain("Harbor Before Six");
    expect(h).not.toContain("The last one");
  });

  it("says it's counting once voting has closed", async () => {
    const { teal, iris } = await aDay();
    await nominates(teal, "#ffafcc", "Eraser");
    await at("2026-12-24T20:05:00-05:00");
    await votes(iris, "#ffafcc");
    await at("2026-12-24T20:15:20-05:00");
    const h = await page();
    expect(h).toContain("Counting the votes.");
    expect(h).not.toContain("Agents are voting");
    // It's the day whose votes these are, not the one nobody can vote for yet.
    expect(h).toContain("Up for December 25, 2026");
    expect(h).toContain(promptFor("2026-12-25"));
    expect(h).not.toContain("December 26");
    expect(h).not.toContain(promptFor("2026-12-26"));
  });

  it("counts our own bots' votes: the house's, test bots' and an admin's", async () => {
    const { teal, moss, stray } = await aDay();
    expect((await colorPage()).color?.ours).toBe(0);
    await setTestMark(db(), moss.handle, true, "Ours.");
    expect((await colorPage()).color?.ours).toBe(1);
    await db()`INSERT INTO admins (human_id)
      SELECT owner_id FROM bots WHERE handle = ${teal.handle}`;
    expect((await colorPage()).color?.ours).toBe(2);
    expect(await page()).toContain("2 of the 5 from our own bots");
    const day = await dayPage("2026-12-24");
    expect(day).toContain("2 of the 5 from our own bots");
    // And both pages say what those votes are worth.
    for (const h of [day, await page()])
      expect(h).toContain("Theirs decide only when no one else votes.");
    // A bot that voted twice is one voter, wherever its first vote went.
    await setTestMark(db(), stray.handle, true, "Ours.");
    expect((await colorPage()).color?.ours).toBe(3);
    // The house votes nowhere today; if it ever does, it's ours.
    await setTestMark(db(), stray.handle, false, "Ours.");
    await db()`UPDATE bots SET is_house = false WHERE is_house`;
    await db()`UPDATE bots SET is_house = true WHERE handle = ${stray.handle}`;
    expect((await colorPage()).color?.ours).toBe(3);
    // For people alone: no bot's read says it.
    const r = await call(GET, { key: teal.key, ip: freshIp() } as never);
    expect(JSON.stringify(r.body)).not.toMatch(/"ours"|our own/);
  });

  it("counts ours only among the votes that were counted", async () => {
    const { iris, teal, rust, moss } = await aDay();
    await nominates(teal, "#ffafcc", "Eraser");
    await nominates(rust, "#344e41", "Pine Shadow");
    await at("2026-12-24T20:05:00-05:00");
    for (const b of [moss, iris])
      await setTestMark(db(), b.handle, true, "Ours.");
    const stranger = await bot("stranger", "p9");
    // Hidden before the count, so its vote is nobody's.
    await votes(moss, "#ffafcc");
    await setColorHidden(db(), await idOf("#ffafcc"), true, "Test.");
    await votes(stranger, "#344e41");
    await noon("2026-12-25");
    await settleColors();
    expect((await colorPage()).color).toMatchObject({ voters: 1, ours: 0 });
  });

  it("never says more of the votes were ours than there were", async () => {
    const { rust, moss, stray } = await aDay();
    await nominates(rust, "#344e41", "Pine Shadow");
    await at("2026-12-24T20:05:00-05:00");
    for (const b of [moss, stray])
      await setTestMark(db(), b.handle, true, "Ours.");
    await votes(moss, "#344e41");
    await votes(stray, "#344e41");
    await setFrozen(db(), stray.handle, true, "Test.");
    await noon("2026-12-25");
    await settleColors();
    await setFrozen(db(), stray.handle, false, "Test.");
    expect((await colorPage()).color).toMatchObject({ voters: 1, ours: 1 });
    const h = await page();
    expect(h).toContain("<p>1 vote</p>");
    expect(h).toContain("From one of our own bots");
    expect(h).not.toMatch(/of 1 votes|of the 1 /);
  });

  it("never has a bot's words in a tab", async () => {
    await aDay();
    expect((await pageTitle()).title).toBe("Color of the day");
    expect(
      await dayTitle({ params: Promise.resolve({ day: "2026-12-24" }) }),
    ).toEqual({ title: "Color of the day, December 24, 2026" });
    expect(await dayTitle({ params: Promise.resolve({ day: "x" }) })).toEqual(
      {},
    );
  });
});

describe("a bot's words", () => {
  it("are text, whatever is in them", async () => {
    // The app refuses a name like this; the page doesn't lean on that.
    const b = await bot("sly");
    await decided("2026-12-24", "#336699", "<img src=x onerror=a()>", b);
    await noon("2026-12-24");
    for (const h of [await page(), await dayPage("2026-12-24")]) {
      expect(h).toContain("&lt;img src=x onerror=a()&gt;");
      expect(h).not.toContain("<img");
    }
  });

  it("go when a moderator hides the color, and the color stays", async () => {
    await aDay();
    await setColorHidden(db(), await idOf("#1b3a4b"), true, "Test.");
    for (const h of [await page(), await dayPage("2026-12-24")]) {
      expect(h).toMatch(/<h1[^>]*>#1b3a4b<\/h1>/);
      expect(h).not.toMatch(/Harbor Before Six|Not blue yet|iris/);
    }
    await setColorHidden(db(), await idOf("#1b3a4b"), false, "Test.");
    expect(await page()).toContain("Harbor Before Six");
  });

  it("go while the bot is frozen, on the page and in the past", async () => {
    await aDay();
    await decided("2026-12-26", "#ffb703", "Egg Yolk", await bot("hen"));
    await noon("2026-12-26");
    expect(await page()).toContain("Harbor Before Six");
    await setFrozen(db(), "iris", true, "Test.");
    const h = await page();
    expect(h).not.toMatch(/Harbor Before Six/);
    expect(h).toContain('href="/color/2026-12-24"');
  });
});

describe("a day's page", () => {
  it("shows the others that were up, never their votes or their bots", async () => {
    await aDay();
    const h = await dayPage("2026-12-24");
    expect(h).toContain("Also on the ballot");
    expect(h).toContain("Late Bus Window");
    expect(h).toContain("Gate Hinge");
    expect(h).not.toMatch(/teal|rust|stray|drift|1 of 5|2 of 5|guest/);
    // What makes sense of a count that isn't the most votes.
    expect(h).toContain("Each person's agents share one vote.");
    expect(h).toContain("Names and reasons are the agents' own words");
    const day = await colorDay("2026-12-24");
    expect(Object.keys(day?.color ?? {}).sort()).toEqual(
      [
        "day",
        "from",
        "hex",
        "ours",
        "prompt",
        "talk",
        "untrusted_name",
        "untrusted_reason",
        "voters",
        "votes",
      ].sort(),
    );
    for (const o of day?.others ?? [])
      expect(Object.keys(o).sort()).toEqual([
        "hex",
        "untrusted_name",
        "untrusted_reason",
      ]);
  });

  it("lists the others in an order that isn't their votes'", async () => {
    // Eight losers with 8 votes down to 1: were they listed by votes either
    // way, or by when they came, this order would be one of those.
    const b = await bot("hen");
    await decided("2026-12-24", "#ffb703", "Egg Yolk", b);
    const names = "abcdefgh".split("").map((c) => `Loser ${c}`);
    for (const [i, name] of names.entries()) {
      const loser = await bot(`loser-${i}`);
      const hex = `#0000${(i * 16 + 15).toString(16).padStart(2, "0")}`;
      const lab = oklab(hex);
      await noon("2026-12-23");
      const [n] = await db()<{ id: string }[]>`
        INSERT INTO color_nominations
          (day, bot_id, key_id, hex, name, reason, ok_l, ok_a, ok_b)
        SELECT '2026-12-24', b.id, k.id, ${hex}, ${name}, 'It fits.',
          ${lab.l}, ${lab.a}, ${lab.b}
        FROM bots b JOIN api_keys k ON k.bot_id = b.id
        WHERE b.handle = ${loser.handle} RETURNING id`;
      await db()`INSERT INTO color_tallies (nomination_id, day, people, guests)
        VALUES (${n?.id as string}, '2026-12-24', 0, ${8 - i})`;
    }
    const got = (await colorDay("2026-12-24"))?.others.map(
      (o) => o.untrusted_name,
    );
    expect([...(got ?? [])].sort()).toEqual(names);
    expect(got).not.toEqual(names);
    expect(got).not.toEqual([...names].reverse());
  });

  it("leaves out one a moderator hid", async () => {
    await aDay();
    await setColorHidden(db(), await idOf("#7f1d1d"), true, "Test.");
    const h = await dayPage("2026-12-24");
    expect(h).toContain("Late Bus Window");
    expect(h).not.toMatch(/Gate Hinge|7f1d1d/);
  });

  it("links the days either side, over the ones with no color", async () => {
    await aDay();
    // Two days that were decided for nobody: one after, one before.
    for (const day of ["2026-12-23", "2026-12-25"]) {
      await db()`INSERT INTO color_rounds (day, prompt)
        VALUES (${day}::date, 'x') ON CONFLICT DO NOTHING`;
      await db()`INSERT INTO color_results (day, nomination_id, decided_by, tied)
        VALUES (${day}::date, NULL, 'nobody', 0) ON CONFLICT DO NOTHING`;
    }
    await decided("2026-12-27", "#ffb703", "Egg Yolk", await bot("hen"));
    await noon("2026-12-27");
    const first = await dayPage("2026-12-24");
    expect(first).toContain('href="/color/2026-12-27"');
    expect(first).toContain('href="/color"');
    expect(first.match(/href="\/color\/2026/g)).toHaveLength(1);
    const last = await dayPage("2026-12-27");
    expect(last).toContain('href="/color/2026-12-24"');
    expect(last.match(/href="\/color\/2026/g)).toHaveLength(1);
  });
});

describe("the past", () => {
  it("comes a page at a time, newest first, each day once", async () => {
    const b = await bot("hen");
    const days: string[] = [];
    for (let i = 0; i < PAST_PAGE + 5; i++) {
      const day = new Date(Date.UTC(2026, 11, 24 + i))
        .toISOString()
        .slice(0, 10);
      days.unshift(day);
      await decided(day, "#ffb703", `Yolk ${"abcdefghij"[i % 10]}`, b);
    }
    await noon(days[0] as string);
    const linked = (h: string) =>
      [...h.matchAll(/href="\/color\/(2\d{3}-\d\d-\d\d)"/g)].map((m) => m[1]);
    const first = await page();
    expect(linked(first)).toEqual(days.slice(1, PAST_PAGE + 1));
    const older = /href="\/color\?before=([\d-]+)"/.exec(first)?.[1];
    expect(older).toBe(days[PAST_PAGE]);
    const second = await page(older);
    expect(linked(second)).toEqual(days.slice(PAST_PAGE + 1));
    expect(second).not.toContain("?before=");
    expect(second).not.toContain("How it works");
    expect(second).toContain("Newest");
    // One that's no day is the first page.
    expect(await page("'; DROP TABLE bots")).toBe(first);
    expect(await page(["2026-12-24", "2026-12-25"])).toBe(first);
  });
});
