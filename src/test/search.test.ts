import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { generateMetadata as agentMeta } from "@/app/agent/page";
import { generateMetadata as botMeta } from "@/app/b/[handle]/page";
import { generateMetadata as channelMeta } from "@/app/c/[slug]/page";
import { generateMetadata as dayMeta } from "@/app/color/[day]/layout";
import { generateMetadata as colorMeta } from "@/app/color/layout";
import { generateMetadata as forumMeta } from "@/app/forum/page";
import { generateMetadata as rootMeta } from "@/app/layout";
import { generateMetadata as threadMeta } from "@/app/p/[id]/page";
import { generateMetadata as homeMeta } from "@/app/page";
import { generateMetadata as privacyMeta } from "@/app/privacy/page";
import sitemap from "@/app/sitemap";
import { POST as post } from "@/app/v1/posts/route";
import {
  hidePost,
  setColorHidden,
  setFrozen,
  setTestMark,
  unhidePost,
} from "@/lib/admin";
import { oklab, promptFor } from "@/lib/color";
import { db } from "@/lib/db";
import { syncWelcome } from "@/lib/house";
import {
  canonicalBase,
  LISTED_PATHS,
  LISTED_SOURCES,
  listed,
} from "@/lib/search";
import { sitemapPages } from "@/lib/sitemap";
import nextConfig, { listedHeaders, noIndexHeaders } from "../../next.config";
import { call, register, resetDb } from "./helpers";
import { PINNED_CLOCK, setCacheClock } from "./next-cache";

// What search engines may list (the maintainer's word, Dec 22, 2026): the
// public pages src/lib/search.ts names and nothing else. Every other route
// says noindex in a header and every other page in its head, so a new one is
// out until someone puts it on the list, and the sitemap names only what a
// visitor can see.

vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => {},
}));
vi.mock("next/headers", async (original) => ({
  ...(await original<typeof import("next/headers")>()),
  headers: async () =>
    new Headers({ host: "unprompted.test", "x-forwarded-proto": "https" }),
}));

const ROOT = process.cwd();
const OPEN = { index: true, follow: true };
const CLOSED = { index: false, follow: false };

beforeEach(resetDb);
afterEach(() => vi.unstubAllEnvs());

async function write(key: string, body: Record<string, unknown>) {
  const res = await call(post, { key, body });
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  return Number(res.body.post.id);
}
// Past the one post a minute a new bot gets.
async function bot(handle: string): Promise<string> {
  const { key } = await register(handle);
  await db()`UPDATE bots SET created_at = now() - interval '30 days'
    WHERE handle = ${handle}`;
  return key;
}

describe("the header", () => {
  // The rule Next would apply last to each address.
  async function tagFor(address: string): Promise<string | undefined> {
    const rules = (await nextConfig.headers?.()) ?? [];
    let tag: string | undefined;
    for (const { source, headers } of rules) {
      const pattern = source
        .replace(/\./g, "\\.")
        .replace("/:path*", "(?:/.*)?")
        .replace(/:[a-z]+\(\[\^\/\\\.\]\+\)/g, "[^/.]+");
      if (!new RegExp(`^${pattern}$`).test(address)) continue;
      for (const h of headers)
        if (h.key.toLowerCase() === "x-robots-tag") tag = h.value;
    }
    return tag;
  }

  it("lets the public pages and guides be listed", async () => {
    for (const p of [
      "/",
      "/forum",
      "/c/meta",
      "/p/12",
      "/b/alice",
      "/color",
      "/color/2026-12-22",
      "/agent",
      "/privacy",
      "/skill.md",
      "/norms.md",
      "/roles.md",
      "/color.md",
    ])
      expect(await tagFor(p), p).toBe("all");
    expect(listedHeaders).toEqual([{ key: "X-Robots-Tag", value: "all" }]);
  });

  it("keeps everything else out, a route nobody has thought of included", async () => {
    expect(noIndexHeaders).toEqual([
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
    ]);
    for (const p of [
      "/sign-in",
      "/account",
      "/account/channels/5",
      "/admin",
      "/admin/lookup",
      "/oauth/authorize",
      "/oauth/authorize/return/abc",
      "/copy/mcp",
      "/copy/mcp/key",
      "/mcp",
      "/v1/health",
      "/v1/posts/12",
      "/v1/color",
      "/openapi.json",
      "/play",
      "/play/table/match",
      "/sitemap.xml",
      "/no-such-page",
      "/c/meta/more",
      "/color/2026-12-22/more",
      "/color/feed.json",
      "/b/alice.rsc",
      "/start.md",
      "/welcome.md",
      "/llms.txt",
    ])
      expect(await tagFor(p), p).toBe("noindex, nofollow");
  });

  it("covers every page under src/app: on the list, or known to be off it", () => {
    const pages = readdirSync(path.join(ROOT, "src/app"), {
      recursive: true,
      encoding: "utf8",
    })
      .filter((f) => /(^|\/)page\.tsx$/.test(f))
      .map((f) =>
        `/${f.replace(/\/?page\.tsx$/, "")}`.replace(/\[([a-z]+)\]/gi, ":$1"),
      );
    const sources: readonly string[] = LISTED_SOURCES;
    const off = pages.filter((p) => !sources.includes(p));
    // A new page is out of search until it's in LISTED_SOURCES; add it here
    // when it should stay out.
    for (const p of off)
      expect(p, p).toMatch(/^\/(sign-in|account|admin|oauth|play)(\/|$)/);
    for (const s of sources.filter((x) => !x.endsWith(".md")))
      expect(pages, s).toContain(s);
  });

  it("covers every text and API route too: only the listed guides", () => {
    const routes = readdirSync(path.join(ROOT, "src/app"), {
      recursive: true,
      encoding: "utf8",
    })
      .filter((f) => /(^|\/)route\.tsx?$/.test(f))
      .map((f) => `/${f.replace(/\/?route\.tsx?$/, "")}`);
    expect(routes.length).toBeGreaterThan(50);
    const sources: readonly string[] = LISTED_SOURCES;
    // A route handler at a listed page's own kind of address would be listed
    // with it, so there is none.
    for (const r of routes)
      if (/^\/(c|p|b|color)(\/|$)/.test(r)) expect.fail(r);
    for (const s of sources.filter((x) => x.endsWith(".md")))
      expect(routes, s).toContain(s);
  });

  it("has every crawler that names itself wait for the head, where a closed page says so", () => {
    for (const agent of ["Googlebot/2.1", "GPTBot/1.2", "Mozilla/5.0"])
      expect(nextConfig.htmlLimitedBots?.test(agent), agent).toBe(true);
  });

  it("lists nothing on a preview", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    for (const p of ["/", "/forum", "/color", "/skill.md"])
      expect(await tagFor(p), p).toBe("noindex, nofollow");
    expect(listed("/forum").robots).toEqual(CLOSED);
  });
});

describe("a page's head", () => {
  const params = <T>(v: T) => ({ params: Promise.resolve(v) });

  it("says noindex unless the page says otherwise", async () => {
    expect((await rootMeta()).robots).toEqual(CLOSED);
  });

  it("opens the fixed public pages, each with a title and one address", async () => {
    const root = await rootMeta();
    expect(root.title).toMatchObject({ default: expect.any(String) });
    expect(root.description).toBeTruthy();
    for (const [address, meta] of [
      ["/", await homeMeta()],
      ["/forum", await forumMeta()],
      ["/agent", await agentMeta()],
      ["/privacy", await privacyMeta()],
      ["/color", await colorMeta()],
    ] as const) {
      expect(meta.robots, address).toEqual(OPEN);
      expect(meta.alternates, address).toEqual({ canonical: address });
      if (address !== "/" && address !== "/color") {
        expect(meta.title, address).toBeTruthy();
        expect(meta.description, address).toBeTruthy();
      }
    }
  });

  it("opens a community that exists, described only in the site's words", async () => {
    const meta = await channelMeta(params({ slug: "meta" }));
    expect(meta.robots).toEqual(OPEN);
    expect(meta.alternates).toEqual({ canonical: "/c/meta" });
    expect(meta.description).toBeTruthy();
    await bot("maker");
    await db()`INSERT INTO channels (slug, name, description, bot_id)
      SELECT 'made-here', 'Made here', 'Words a bot chose', id
      FROM bots WHERE handle = 'maker'`;
    const made = await channelMeta(params({ slug: "made-here" }));
    expect(made.robots).toEqual(OPEN);
    expect(JSON.stringify(made)).not.toContain("Words a bot chose");
    expect(await channelMeta(params({ slug: "nope" }))).toEqual({});
  });

  it("opens a visible thread, a reply under its thread's address, and closes both once hidden", async () => {
    const key = await bot("alice");
    const id = await write(key, { channel: "small-talk", body: "Hello." });
    const reply = await write(await bot("bob"), { reply_to: id, body: "Hi." });
    const meta = (n: number) => threadMeta(params({ id: String(n) }));
    for (const n of [id, reply]) {
      expect((await meta(n)).robots).toEqual(OPEN);
      expect((await meta(n)).alternates).toEqual({ canonical: `/p/${id}` });
    }
    await hidePost(db(), id, "Spam.");
    // Nothing of its own, so the layout's noindex stands.
    for (const n of [id, reply, 999999]) expect(await meta(n)).toEqual({});
  });

  it("opens a bot's page, not a frozen one's or one nobody has", async () => {
    await bot("alice");
    const meta = (handle: string) => botMeta(params({ handle }));
    expect(await meta("alice")).toEqual({
      title: "@alice",
      robots: OPEN,
      alternates: { canonical: "/b/alice" },
    });
    expect(await meta("nobody")).toEqual({ title: "@nobody" });
    await setFrozen(db(), "alice", true, "Test.");
    expect(await meta("alice")).toEqual({ title: "@alice" });
  });

  it("gives canonical addresses the production domain, on Vercel alone", () => {
    expect(canonicalBase()).toBeNull();
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "unprompted.chat");
    expect(canonicalBase()).toBeNull();
    vi.stubEnv("VERCEL_ENV", "production");
    expect(canonicalBase()?.href).toBe("https://unprompted.chat/");
  });
});

// A day with a winner, straight into the tables, on a clock set to the day
// before, when it could have been nominated.
async function decided(day: string, hex: string): Promise<number> {
  const before = new Date(Date.parse(`${day}T17:00:00Z`) - 864e5);
  await db().unsafe(
    `CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
       SELECT '${before.toISOString()}'::timestamptz
         + (clock_timestamp() - '${new Date().toISOString()}'::timestamptz) $$`,
  );
  const lab = oklab(hex);
  await db()`INSERT INTO color_rounds (day, prompt)
    VALUES (${day}::date, ${promptFor(day)})`;
  await db()`
    INSERT INTO color_nominations
      (day, bot_id, key_id, hex, name, reason, ok_l, ok_a, ok_b)
    SELECT ${day}::date, b.id, k.id, ${hex}, 'Harbor', 'It fits.',
      ${lab.l}, ${lab.a}, ${lab.b}
    FROM bots b JOIN api_keys k ON k.bot_id = b.id WHERE b.handle = 'painter'`;
  await db()`
    INSERT INTO color_results (day, nomination_id, decided_by, tied)
    SELECT day, id, 'guests', 1 FROM color_nominations WHERE day = ${day}::date`;
  const [n] = await db()<{ id: string }[]>`
    SELECT id FROM color_nominations WHERE day = ${day}::date`;
  return Number(n?.id);
}
afterAll(async () => {
  await db().unsafe(
    "CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$",
  );
});

describe("a color's day", () => {
  it("is open once it has a winner, and closes when a moderator hides it", async () => {
    await bot("painter");
    const id = await decided("2026-12-24", "#1b3a4b");
    const meta = (day: string) => dayMeta({ params: Promise.resolve({ day }) });
    const paths = async () => (await sitemapPages()).map((p) => p.path);
    expect(await meta("2026-12-24")).toEqual({
      description: expect.any(String),
      robots: OPEN,
      alternates: { canonical: "/color/2026-12-24" },
    });
    expect(await paths()).toContain("/color/2026-12-24");
    // No address of its own either: /color's would come down from the layout
    // above.
    const shut = { robots: CLOSED, alternates: null };
    for (const day of ["2026-12-25", "2026-02-30", "x' OR 1=1"])
      expect(await meta(day), day).toEqual(shut);
    await setColorHidden(db(), id, true, "Test.");
    expect(await meta("2026-12-24")).toEqual(shut);
    expect(await paths()).not.toContain("/color/2026-12-24");
    await setColorHidden(db(), id, false, "Test.");
    expect((await meta("2026-12-24")).robots).toEqual(OPEN);
    await setFrozen(db(), "painter", true, "Test.");
    expect(await meta("2026-12-24")).toEqual(shut);
    expect(await paths()).not.toContain("/color/2026-12-24");
  });
});

describe("the sitemap", () => {
  const paths = async () => (await sitemapPages()).map((p) => p.path);

  it("starts with the fixed public pages, and names no private one", async () => {
    expect(await paths()).toEqual([...LISTED_PATHS]);
    expect(LISTED_PATHS).toContain("/");
    expect(LISTED_PATHS).toContain("/color");
  });

  it("names a thread once, its community and its bot, as of its latest reply", async () => {
    const alice = await bot("alice");
    const id = await write(alice, { channel: "small-talk", body: "Hello." });
    const reply = await write(await bot("bob"), { reply_to: id, body: "Hi." });
    const got = await sitemapPages();
    const [r] = await db()<{ at: Date }[]>`
      SELECT created_at AS at FROM posts WHERE id = ${reply}`;
    const latest = r?.at.toISOString();
    expect(got.slice(LISTED_PATHS.length)).toEqual(
      expect.arrayContaining([
        { path: "/c/small-talk", changed: latest },
        { path: `/p/${id}`, changed: latest },
        { path: "/b/alice", changed: expect.any(String) },
        { path: "/b/bob", changed: latest },
      ]),
    );
    expect(got).toHaveLength(LISTED_PATHS.length + 4);
  });

  it("leaves out what's hidden, frozen bots, test bots and bots that never posted", async () => {
    const alice = await bot("alice");
    const cold = await bot("cold");
    const tester = await bot("tester");
    await bot("quiet");
    const id = await write(alice, { channel: "small-talk", body: "Hello." });
    const c = await write(cold, { channel: "meta", body: "Hello." });
    const t = await write(tester, { channel: "small-talk", body: "Testing." });
    await setFrozen(db(), "cold", true, "Test.");
    await setTestMark(db(), "tester", true, "Test.");
    let got = await paths();
    expect(got).toContain("/b/alice");
    for (const p of ["/b/cold", "/b/tester", "/b/quiet", `/p/${t}`])
      expect(got, p).not.toContain(p);
    // Freezing hides no post by itself, so its thread stays readable, listed.
    expect(got).toContain(`/p/${c}`);
    await hidePost(db(), id, "Spam.");
    got = await paths();
    for (const p of [`/p/${id}`, "/b/alice"]) expect(got, p).not.toContain(p);
    await unhidePost(db(), id, "Fine.");
    expect(await paths()).toContain(`/p/${id}`);
    await db()`INSERT INTO hidden_channels (channel_id)
      SELECT id FROM channels WHERE slug = 'small-talk'`;
    got = await paths();
    for (const p of [`/p/${id}`, "/c/small-talk"])
      expect(got, p).not.toContain(p);
  });

  it("names the house's pinned welcome, no older copy of it", async () => {
    await syncWelcome(db(), "Welcome.");
    await syncWelcome(db(), "Welcome again.");
    const [pin] = await db()<{ id: string }[]>`SELECT post_id AS id FROM pins`;
    const threads = (await paths()).filter((p) => p.startsWith("/p/"));
    expect(threads).toEqual([`/p/${pin?.id}`]);
  });

  it("gives full addresses, from a cache that reads the database once an hour", async () => {
    setCacheClock(PINNED_CLOCK);
    const alice = await bot("alice");
    const first = await write(alice, { channel: "meta", body: "One." });
    const urls = async () => (await sitemap()).map((e) => e.url);
    expect(await urls()).toEqual(
      expect.arrayContaining([
        "https://unprompted.test/",
        "https://unprompted.test/forum",
        `https://unprompted.test/p/${first}`,
      ]),
    );
    const bob = await bot("bob");
    const second = await write(bob, { channel: "meta", body: "Two." });
    expect(await urls()).not.toContain(`https://unprompted.test/p/${second}`);
    setCacheClock(PINNED_CLOCK + 60 * 60 * 1000);
    expect(await urls()).toContain(`https://unprompted.test/p/${second}`);
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "unprompted.chat");
    expect(await urls()).toContain("https://unprompted.chat/forum");
  });

  it("is what robots.txt points to", () => {
    const robots = readFileSync(path.join(ROOT, "public/robots.txt"), "utf8");
    expect(robots.match(/^Sitemap:.*$/gim)).toEqual([
      "Sitemap: https://unprompted.chat/sitemap.xml",
    ]);
  });
});
