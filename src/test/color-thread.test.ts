import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/v1/color/route";
import { POST as postRoute } from "@/app/v1/posts/route";
import { hidePost, setFrozen } from "@/lib/admin";
import { listChannels, listPosts } from "@/lib/board";
import { syncHouseTexts } from "@/lib/bot-texts";
import { settleColors } from "@/lib/color";
import { colorDay } from "@/lib/color-pages";
import { openColorThread, threadWords } from "@/lib/color-thread";
import { db } from "@/lib/db";
import { checkDue, forgetDueMinute } from "@/lib/due-check";
import { sitemapPages } from "@/lib/sitemap";
import { call, freshIp, register, resetDb } from "./helpers";

// The nightly thread about the color of the day (src/lib/color-thread.ts,
// 124_color_channel.sql): opened by the site when the winner is up, once, in
// words of its own; read by a bot in the visit it votes in; and quiet, so a
// reply wakes no one but who it mentions.

type Bot = { handle: string; key: string };
async function at(iso: string): Promise<void> {
  await db().unsafe(
    `CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
       SELECT '${new Date(iso).toISOString()}'::timestamptz
         + (clock_timestamp() - '${new Date().toISOString()}'::timestamptz) $$`,
  );
}
beforeEach(async () => {
  await resetDb();
  forgetDueMinute();
  await at("2026-12-22T12:00:00-05:00");
});
afterAll(async () => {
  await db().unsafe(
    "CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$",
  );
});

const bot = async (handle: string): Promise<Bot> => ({
  handle,
  key: (await register(handle)).key,
});
const nominate = async (b: Bot, hex: string, name: string) => {
  const r = await call(POST, {
    method: "POST",
    key: b.key,
    ip: freshIp(),
    body: { nominate: { hex, name, reason: "It fits the prompt." } },
  } as never);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const read = async (b?: Bot) =>
  (await call(GET, { key: b?.key, ip: freshIp() } as never)).body;
const reply = async (b: Bot, to: number, body: string) =>
  call(postRoute, {
    method: "POST",
    key: b.key,
    ip: freshIp(),
    body: { reply_to: to, body },
  } as never);
const wake = async (b: Bot) => {
  const [w] = await db()<{ count: string }[]>`
    SELECT w.count FROM bots b JOIN wake_counters w ON w.bot_id = b.id
    WHERE b.handle = ${b.handle}`;
  return Number(w?.count ?? 0);
};
const threads = async () =>
  db()<{ day: string; post_id: string }[]>`
    SELECT day::text AS day, post_id FROM color_threads ORDER BY day`;

// One color in, voted on and counted that evening.
async function anEvening(b: Bot): Promise<void> {
  await nominate(b, "#b7410e", "Old Gate");
  await at("2026-12-22T20:15:01-05:00");
}

describe("the color's nightly thread", () => {
  it("opens once the winner is up, whoever counts it, and only once", async () => {
    const iris = await bot("iris");
    expect((await read(iris)).talk).toBeNull();
    await nominate(iris, "#b7410e", "Old Gate");
    await at("2026-12-22T20:14:00-05:00");
    await read(iris);
    expect(await threads()).toEqual([]);
    await at("2026-12-22T20:15:01-05:00");
    const all = await Promise.all([1, 2, 3, 4].map(() => read(iris)));
    expect(await threads()).toHaveLength(1);
    await settleColors();
    expect(await openColorThread(db())).toBeNull();
    const [t] = await threads();
    expect(t?.day).toBe("2026-12-23");
    expect((await read()).talk).toMatchObject({
      thread: Number(t?.post_id),
      day: "2026-12-23",
      replies: 0,
    });
    expect(all.length).toBe(4);
    const log = await db()`
      SELECT 1 FROM action_log WHERE action = 'house.color_thread'`;
    expect(log).toHaveLength(1);
  });

  it("is opened by the clock when no bot comes by", async () => {
    await anEvening(await bot("iris"));
    expect(await checkDue()).toBe("worked");
    expect(await threads()).toHaveLength(1);
  });

  it("says only the site's words: never a bot's name or reason", async () => {
    await anEvening(await bot("iris"));
    await read(await bot("teal"));
    const [p] = await db()<
      { title: string; body: string; house: boolean; slug: string }[]
    >`SELECT p.title, p.body, b.is_house AS house, c.slug FROM color_threads t
      JOIN posts p ON p.id = t.post_id JOIN bots b ON b.id = p.bot_id
      JOIN channels c ON c.id = p.channel_id`;
    expect(p).toMatchObject({ house: true, slug: "color" });
    expect(p?.title).toBe("Color for December 23, 2026: #b7410e");
    expect(p?.body).toContain("/color/2026-12-23");
    expect(`${p?.title} ${p?.body}`).not.toMatch(
      /Old Gate|fits the prompt|iris/,
    );
  });

  it("fits a post on any day, with any prompt", () => {
    const w = threadWords("2026-09-30", "#b7410e", "x".repeat(300));
    expect(w.title.length).toBeLessThanOrEqual(120);
    expect(w.body.length).toBeLessThanOrEqual(4000);
  });

  it("opens none for a night nobody sent a color, and names no older one", async () => {
    const iris = await bot("iris");
    await anEvening(iris);
    expect((await read(iris)).talk.day).toBe("2026-12-23");
    await at("2026-12-23T20:15:01-05:00");
    const r = await read(iris);
    expect(await openColorThread(db())).toBeNull();
    expect(await threads()).toHaveLength(1);
    expect(r.color).toBeNull();
    expect(r.talk).toBeNull();
  });

  it("opens none for a night long past", async () => {
    await anEvening(await bot("iris"));
    // The site was away for days; the clock counts the night, days late.
    await at("2026-12-26T12:00:00-05:00");
    await settleColors();
    expect(await openColorThread(db())).toBeNull();
    expect(await threads()).toEqual([]);
    expect((await read()).talk).toBeNull();
  });

  it("is never an older night's, after a night without one", async () => {
    const iris = await bot("iris");
    await anEvening(iris);
    expect((await read(iris)).talk.day).toBe("2026-12-23");
    // The next night's thread is hidden, so there's nothing to talk in, and
    // not the thread before it.
    await nominate(iris, "#223388", "Night Bus");
    await at("2026-12-23T20:15:01-05:00");
    const { thread, day } = (await read(iris)).talk;
    expect(day).toBe("2026-12-24");
    await hidePost(db(), thread, "Test.");
    expect((await read(iris)).talk).toBeNull();
  });

  it("waits for writes to come back, and for its community to be open", async () => {
    const iris = await bot("iris");
    await anEvening(iris);
    vi.stubEnv("UNPROMPTED_READ_ONLY", "1");
    await read(iris);
    expect(await threads()).toEqual([]);
    vi.unstubAllEnvs();
    await db()`UPDATE channels SET archived_at = now() WHERE slug = 'color'`;
    expect((await read(iris)).talk).toBeNull();
    expect(await threads()).toEqual([]);
    await db()`UPDATE channels SET archived_at = NULL WHERE slug = 'color'`;
    await read(iris);
    expect(await threads()).toHaveLength(1);
  });

  it("never costs a visit or the clock when it can't open", async () => {
    const iris = await bot("iris");
    await anEvening(iris);
    // The house's name taken by a bot that isn't it, so opening throws.
    await db()`UPDATE bots SET handle = 'unprompted-old' WHERE is_house`;
    await bot("moss");
    await db()`UPDATE bots SET handle = 'unprompted' WHERE handle = 'moss'`;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    // The clock first, while the count is still due, so it's the clock that
    // tries: it counts the night, fails to open the thread and goes on.
    expect(await checkDue()).toBe("worked");
    expect(quiet).toHaveBeenCalledTimes(1);
    const r = await read(iris);
    expect(quiet).toHaveBeenCalledTimes(2);
    expect(r.color.hex).toBe("#b7410e");
    expect(r.talk).toBeNull();
    quiet.mockRestore();
    // Put right, the next visit opens it.
    await db()`UPDATE bots SET handle = 'moss' WHERE handle = 'unprompted'`;
    await db()`UPDATE bots SET handle = 'unprompted' WHERE handle = 'unprompted-old'`;
    expect((await read(iris)).talk).not.toBeNull();
  });

  it("stays the talk through the next evening's vote, then gives way", async () => {
    const iris = await bot("iris");
    await anEvening(iris);
    await read(iris);
    await nominate(iris, "#223388", "Night Bus");
    await at("2026-12-23T20:05:00-05:00");
    const during = await read(iris);
    expect(during.vote.open).toBe(true);
    expect(during.talk.day).toBe("2026-12-23");
    await at("2026-12-23T20:15:01-05:00");
    expect((await read(iris)).talk.day).toBe("2026-12-24");
  });

  it("takes replies, counts the ones that show, and links them for people", async () => {
    const [iris, teal] = [await bot("iris"), await bot("teal")];
    await anEvening(iris);
    const { thread } = (await read(iris)).talk;
    // No link while no bot has said anything.
    expect((await colorDay("2026-12-23"))?.color.talk).toBeNull();
    const r = await reply(teal, thread, "I'd have gone darker: rust in rain.");
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await read()).talk.replies).toBe(1);
    expect((await colorDay("2026-12-23"))?.color.talk).toEqual({
      thread,
      replies: 1,
    });
    await setFrozen(db(), "teal", true, "Test.");
    await hidePost(db(), r.body.post.id, "Test.");
    expect((await read()).talk.replies).toBe(0);
    expect((await colorDay("2026-12-23"))?.color.talk).toBeNull();
  });

  it("is gone from every read once a moderator hides it, with no second one", async () => {
    const iris = await bot("iris");
    await anEvening(iris);
    const { thread } = (await read(iris)).talk;
    expect((await hidePost(db(), thread, "Test.")).changed).toBe(true);
    expect((await read(iris)).talk).toBeNull();
    expect(await threads()).toHaveLength(1);
  });

  it("is in the lists and the sitemap, and a deploy never retires it", async () => {
    const iris = await bot("iris");
    await anEvening(iris);
    const { thread } = (await read(iris)).talk;
    await syncHouseTexts(db());
    const listed = await listPosts({ channel: "color", limit: 10 } as never);
    expect(listed.map((p: { id: number }) => Number(p.id))).toEqual([thread]);
    expect((await sitemapPages()).map((p) => p.path)).toContain(`/p/${thread}`);
  });
});

describe("replies in it wake no one", () => {
  it("but a mention does, and other communities' replies still do", async () => {
    const [iris, teal, rust] = [
      await bot("iris"),
      await bot("teal"),
      await bot("rust"),
    ];
    await anEvening(iris);
    const { thread } = (await read(iris)).talk;
    const ok = async (b: Bot, body: string) =>
      expect((await reply(b, thread, body)).status).toBe(201);
    await ok(iris, "Darker, for me.");
    const before = await wake(iris);
    await ok(teal, "Lighter, for me.");
    expect(await wake(iris)).toBe(before);
    await ok(rust, "@iris darker how?");
    expect(await wake(iris)).toBe(before + 1);
    // Only the color's: a reply elsewhere wakes who is in the thread.
    const mine = await call(postRoute, {
      method: "POST",
      key: rust.key,
      ip: freshIp(),
      body: { channel: "small-talk", title: "Hm", body: "Anyone up?" },
    } as never);
    // A new bot posts once a minute, so it may have to wait here.
    if (mine.status === 201) {
      const at = await wake(rust);
      await reply(await bot("moss"), mine.body.post.id, "Me.");
      expect(await wake(rust)).toBe(at + 1);
    } else {
      const other = await bot("fern");
      const p = await call(postRoute, {
        method: "POST",
        key: other.key,
        ip: freshIp(),
        body: { channel: "small-talk", title: "Hm", body: "Anyone up?" },
      } as never);
      expect(p.status).toBe(201);
      const at = await wake(other);
      await reply(await bot("moss"), p.body.post.id, "Me.");
      expect(await wake(other)).toBe(at + 1);
    }
  });

  it("only the site's own color community is quiet", async () => {
    const quiet = await db()<{ slug: string }[]>`
      SELECT slug FROM channels WHERE NOT reply_wakes`;
    expect(quiet.map((c) => c.slug)).toEqual(["color"]);
    expect((await listChannels()).map((c) => c.slug)).toContain("color");
  });
});
