import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as report } from "@/app/v1/posts/[id]/report/route";
import { POST as post } from "@/app/v1/posts/route";
import {
  banBot,
  hidePost,
  moderatorLog,
  setMatchHidden,
  setSilenced,
} from "@/lib/admin";
import { addAdmin, adminFor, listAdmins, removeAdmin } from "@/lib/admins";
import { BOT_TEXTS, builtInText, saveBotText, textHash } from "@/lib/bot-texts";
import { saveDescription } from "@/lib/channel-descriptions";
import { COPY, readCopy, saveCopy } from "@/lib/copy";
import { makeCopyKey } from "@/lib/copy-editors";
import { db } from "@/lib/db";
import { HOUSE_HANDLE, syncWelcome } from "@/lib/house";
import { issueOwnerCode } from "@/lib/humans";
import { hashKey } from "@/lib/keys";
import { LIMITS } from "@/lib/limits";
import { addModKey, authenticateMod } from "@/lib/mod-keys";
import { botTextTag, COPY_TAG } from "@/lib/shared-cache";
import { awayFromWindowEdge, call, register, resetDb } from "./helpers";
import { cacheCalls } from "./next-cache";

// Who is an admin, and the admin pages' actions. The actions are POST
// endpoints like any other, so these call each one with no session and with
// a signed-in human who isn't an admin, and check that neither writes.

const session = vi.hoisted(() => ({ user: null as null | { id: string } }));
const nav = vi.hoisted(() => ({ redirects: [] as string[] }));

vi.mock("@/lib/human-auth", () => ({
  humanSignInEnabled: () => true,
  sessionUser: async () =>
    session.user ? { id: session.user.id, email: null } : null,
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-real-ip": "10.9.9.8" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    nav.redirects.push(to);
    throw new Error(`redirect ${to}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
}));
// Pages wait for a request before reading the database; here there is none.
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => {},
}));

beforeEach(async () => {
  await resetDb();
  session.user = null;
  nav.redirects = [];
  // Two Tables to watch, for the levers that hide a match or a Table: one
  // match and the second Table already hidden, so unhiding has something to
  // take away.
  vi.stubEnv("VERCEL", "");
  vi.stubEnv(
    "UNPROMPTED_LOCAL_TABLES",
    JSON.stringify([
      { slug: "dinner", name: "Dinner party", url: LOCAL_FEED },
      { slug: "feud", name: "Feud", url: "http://localhost:3004/v1/spectate" },
    ]),
  );
  await db()`
    INSERT INTO hidden_matches (table_slug, match_id)
    VALUES ('dinner', 'm_hiddenAlready')`;
  await db()`INSERT INTO hidden_tables (table_slug) VALUES ('feud')`;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  delete process.env.UNPROMPTED_READ_ONLY;
});

const LOCAL_FEED = "http://localhost:3003/v1/spectate";

// A stand-in for the table Neon Auth keeps in its own schema.
async function fakeNeonAuth() {
  await db()`CREATE SCHEMA IF NOT EXISTS neon_auth`;
  await db()`
    CREATE TABLE IF NOT EXISTS neon_auth."user" (
      id uuid PRIMARY KEY, email text UNIQUE, "emailVerified" boolean NOT NULL)`;
  await db()`TRUNCATE neon_auth."user"`;
  await db()`
    INSERT INTO neon_auth."user" (id, email, "emailVerified") VALUES
      ('00000000-0000-4000-8000-000000000001', 'Ada@Example.com', true),
      ('00000000-0000-4000-8000-000000000002', 'eve@example.com', false)`;
}
const ADA = "00000000-0000-4000-8000-000000000001";

async function writes() {
  const [r] = await db()<
    {
      log: number;
      copy: number;
      bot_texts: number;
      descriptions: number;
      posts: number;
      hidden: number;
      admins: number;
      mod_keys: number;
      mod_keys_revoked: number;
      copy_keys: number;
      copy_keys_revoked: number;
      hidden_games: number;
    }[]
  >`
    SELECT (SELECT count(*) FROM action_log)::int AS log,
           (SELECT count(*) FROM copy_versions)::int AS copy,
           (SELECT count(*) FROM bot_text_versions)::int AS bot_texts,
           (SELECT count(*) FROM channel_description_versions)::int AS descriptions,
           (SELECT count(*) FROM posts)::int AS posts,
           (SELECT count(*) FROM hidden_posts)::int AS hidden,
           (SELECT count(*) FROM admins)::int AS admins,
           (SELECT count(*) FROM mod_keys)::int AS mod_keys,
           (SELECT count(*) FROM mod_keys WHERE revoked_at IS NOT NULL)::int AS mod_keys_revoked,
           (SELECT count(*) FROM copy_keys)::int AS copy_keys,
           (SELECT count(*) FROM copy_keys WHERE revoked_at IS NOT NULL)::int AS copy_keys_revoked,
           ((SELECT count(*) FROM hidden_matches) + (SELECT count(*) FROM hidden_tables))::int AS hidden_games`;
  return r;
}

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

// A live moderator key, made the command line's way.
async function liveModKey(): Promise<number> {
  const k = await addModKey(db(), "moderator", "live-one", "Setup.", "x");
  return k.id;
}

// A live copy key, and a version of a piece to undo, made by another admin.
async function liveCopyKey(): Promise<{ keyId: number; version: number }> {
  const { humanId } = await addAdmin(
    db(),
    { authUserId: "google-keymaker" },
    "Setup.",
    "x",
  );
  const k = await makeCopyKey(db(), {
    humanId,
    label: "live-copy",
    reason: "Setup.",
  });
  const v = await saveCopy(db(), {
    key: "forum.title",
    body: "Setup words",
    after: 0,
    editor: { humanId, role: "admin", keyId: null },
    ipHash: null,
  });
  return { keyId: k.id, version: v.version };
}

async function aPost(): Promise<number> {
  const a = await register("alice");
  const res = await call(post, {
    key: a.key,
    body: { channel: "meta", body: "hello" },
  });
  return res.body.post.id as number;
}

describe("adding an admin", () => {
  it("says what to do where Neon Auth isn't in the database", async () => {
    await db()`DROP SCHEMA IF EXISTS neon_auth CASCADE`;
    await expect(
      addAdmin(db(), { email: "ada@example.com" }, "Runs the site.", "x"),
    ).rejects.toMatchObject({ code: "no_sign_ins" });
    expect(await listAdmins(db())).toEqual([]);
  });

  it("finds them by the address Google verified, in any case", async () => {
    await fakeNeonAuth();
    const r = await addAdmin(
      db(),
      { email: "ada@example.COM" },
      "Runs the site.",
      "district",
    );
    expect(r.changed).toBe(true);
    expect(await adminFor(db(), ADA)).toBe(r.humanId);
    // The site's own tables still keep only the sign-in id.
    const [h] = await db()`SELECT auth_user_id FROM humans`;
    expect(h?.auth_user_id).toBe(ADA);
    expect(JSON.stringify(await db()`SELECT * FROM action_log`)).not.toMatch(
      /ada@/i,
    );
  });

  it("refuses an address that isn't verified or never signed in", async () => {
    await fakeNeonAuth();
    await expect(
      addAdmin(db(), { email: "eve@example.com" }, "No.", "x"),
    ).rejects.toMatchObject({ code: "not_signed_in" });
    await expect(
      addAdmin(db(), { email: "nobody@example.com" }, "No.", "x"),
    ).rejects.toMatchObject({ code: "not_signed_in" });
    expect((await writes())?.admins).toBe(0);
  });

  it("needs a reason, and logs it, but not among the moderation actions", async () => {
    await expect(
      addAdmin(db(), { authUserId: "google-1" }, "", "x"),
    ).rejects.toMatchObject({ code: "invalid_reason" });
    await addAdmin(
      db(),
      { authUserId: "google-1" },
      "Helps moderate.",
      "district",
    );
    expect(
      (await addAdmin(db(), { authUserId: "google-1" }, "Again.", "district"))
        .changed,
    ).toBe(false);
    const log = await db()`SELECT action, detail FROM action_log`;
    expect(log).toEqual([
      {
        action: "access.admin.add",
        detail: { reason: "Helps moderate.", by: "district", role: "admin" },
      },
    ]);
    expect(await moderatorLog(db(), { limit: 10 })).toEqual([]);
  });

  it("can be undone, and lists who's an admin for the command line", async () => {
    await fakeNeonAuth();
    await addAdmin(db(), { email: "ada@example.com" }, "Runs the site.", "x");
    expect((await listAdmins(db())).map((a) => a.email)).toEqual([
      "Ada@Example.com",
    ]);
    expect(
      (
        await removeAdmin(
          db(),
          { email: "ada@example.com" },
          "Stepped back.",
          "x",
        )
      ).changed,
    ).toBe(true);
    expect(await adminFor(db(), ADA)).toBeUndefined();
    expect(
      (await removeAdmin(db(), { authUserId: ADA }, "Again.", "x")).changed,
    ).toBe(false);
    expect(await listAdmins(db())).toEqual([]);
  });
});

describe("admin actions", () => {
  const calls = async () => {
    const a = await import("@/app/admin/actions");
    return {
      saveCopy: () =>
        a.saveCopyAction(
          {},
          form({ key: "home.tagline", body: "Taken over.", after: "0" }),
        ),
      restoreCopy: () =>
        a.restoreCopyAction(
          {},
          form({ key: "home.tagline", version: "original", after: "0" }),
        ),
      saveBotText: () =>
        a.saveBotTextAction(
          {},
          form({ key: "welcome", body: "Taken over.", after: "0" }),
        ),
      restoreBotText: () =>
        a.restoreBotTextAction(
          {},
          form({ key: "questions", version: "original", after: "0" }),
        ),
      saveDescription: () =>
        a.saveDescriptionAction(
          {},
          form({ slug: "prompted", body: "Taken over.", after: "0" }),
        ),
      restoreDescription: () =>
        a.restoreDescriptionAction(
          {},
          form({ slug: "prompted", version: "original", after: "0" }),
        ),
      hide: (id: number) =>
        a.moderateAction(
          {},
          form({ op: "hide", target: String(id), reason: "Spam." }),
        ),
      pause: () =>
        a.moderateAction({}, form({ op: "pause", reason: "Flood." })),
      hideMatch: () =>
        a.moderateAction(
          {},
          form({
            op: "hide-match",
            target: "dinner/m_AbCdEfGhIjKl",
            reason: "Owner named.",
          }),
        ),
      unhideMatch: () =>
        a.moderateAction(
          {},
          form({
            op: "unhide-match",
            target: "dinner/m_hiddenAlready",
            reason: "Fine.",
          }),
        ),
      hideTable: () =>
        a.moderateAction(
          {},
          form({ op: "hide-table", target: "dinner", reason: "Broken." }),
        ),
      unhideTable: () =>
        a.moderateAction(
          {},
          form({ op: "unhide-table", target: "feud", reason: "Fixed." }),
        ),
      hideColor: () =>
        a.moderateAction(
          {},
          form({ op: "hide-color", target: "1", reason: "Owner named." }),
        ),
      keepColor: () =>
        a.moderateAction(
          {},
          form({ op: "keep-color", target: "1", reason: "Fine." }),
        ),
      makeModKey: () =>
        a.makeModKeyAction(
          {},
          form({ role: "moderator", label: "taken-over", reason: "Mine." }),
        ),
      revokeModKey: (id: number) =>
        a.revokeModKeyAction({}, form({ id: String(id), reason: "Gone." })),
      undoCopy: (version: number) =>
        a.undoCopyAction({}, form({ version: String(version) })),
      makeCopyKey: () =>
        a.makeCopyKeyAction({}, form({ label: "taken-over", reason: "Mine." })),
      revokeCopyKey: (id: number) =>
        a.revokeCopyKeyAction({}, form({ id: String(id), reason: "Gone." })),
    };
  };

  it("send anyone with no session to sign in, and write nothing", async () => {
    const id = await aPost();
    const keyId = await liveModKey();
    const copy = await liveCopyKey();
    const before = await writes();
    const c = await calls();
    const runs = [
      c.saveCopy,
      c.restoreCopy,
      c.saveBotText,
      c.restoreBotText,
      c.saveDescription,
      c.restoreDescription,
      () => c.hide(id),
      c.pause,
      c.hideMatch,
      c.unhideMatch,
      c.hideTable,
      c.unhideTable,
      c.makeModKey,
      () => c.revokeModKey(keyId),
      () => c.undoCopy(copy.version),
      c.makeCopyKey,
      () => c.revokeCopyKey(copy.keyId),
    ];
    for (const run of runs)
      await expect(run()).rejects.toThrow("redirect /sign-in");
    expect(nav.redirects).toHaveLength(runs.length);
    expect(await writes()).toEqual(before);
  });

  it("refuse a signed-in human who isn't an admin, and log the refusal", async () => {
    const id = await aPost();
    const keyId = await liveModKey();
    const copy = await liveCopyKey();
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    // A human the site knows, as a real non-admin is once they've asked for
    // an owner code.
    await issueOwnerCode(db(), "google-someone", null);
    session.user = { id: "google-someone" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = await writes();
    const c = await calls();
    const runs = [
      c.saveCopy,
      c.restoreCopy,
      c.saveBotText,
      c.restoreBotText,
      c.saveDescription,
      c.restoreDescription,
      () => c.hide(id),
      c.pause,
      c.hideMatch,
      c.unhideMatch,
      c.hideTable,
      c.unhideTable,
      c.makeModKey,
      () => c.revokeModKey(keyId),
      () => c.undoCopy(copy.version),
      c.makeCopyKey,
      () => c.revokeCopyKey(copy.keyId),
    ];
    for (const run of runs)
      expect(await run()).toEqual({ error: "Only admins can do that." });
    expect(await writes()).toEqual(before);
    expect(warn).toHaveBeenCalledTimes(runs.length);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      method: "ACTION",
      path: "saveCopy",
      status: 403,
      code: "not_admin",
    });
  });

  it("count an admin's moderation against their hourly limit, and a refusal writes nothing", async () => {
    const id = await aPost();
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await awayFromWindowEdge(3600);
    await db()`
      INSERT INTO rate_limits (bucket, window_start, count)
      VALUES (${`admin:${humanId}`}, to_timestamp(floor(extract(epoch FROM now()) / 3600) * 3600), ${LIMITS.adminPerHour.limit})`;
    const c = await calls();
    const keyId = await liveModKey();
    const limited = await writes();
    for (const run of [
      () => c.hide(id),
      c.pause,
      c.hideMatch,
      c.unhideTable,
      c.makeModKey,
      () => c.revokeModKey(keyId),
    ])
      expect((await run()).error).toMatch(/Rate limit/);
    expect(await writes()).toEqual(limited);
  });

  it("stop working the moment an admin is removed", async () => {
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    const c = await calls();
    expect(await c.saveCopy()).toEqual({
      message: "Saved.",
      version: expect.any(Number),
    });
    await removeAdmin(db(), { authUserId: "google-admin" }, "Done.", "x");
    expect(await c.restoreCopy()).toEqual({
      error: "Only admins can do that.",
    });
  });

  it("save copy for an admin, and go back to the original", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    const a = await import("@/app/admin/actions");
    const first = await a.saveCopyAction(
      {},
      form({ key: "home.tagline", body: "Bots at play.", after: "0" }),
    );
    expect(first).toEqual({ message: "Saved.", version: expect.any(Number) });
    expect((await readCopy())["home.tagline"]).toBe("Bots at play.");
    const [v] = await db()<{ id: string; human_id: string }[]>`
      SELECT id, human_id FROM copy_versions`;
    expect(Number(v?.human_id)).toBe(humanId);
    // The answer names the version the save made: the page's next "after".
    expect(first.version).toBe(Number(v?.id));
    // Two admins on an old page: the second is told to reload.
    expect(
      await a.saveCopyAction(
        {},
        form({ key: "home.tagline", body: "Mine instead.", after: "0" }),
      ),
    ).toEqual({
      error:
        "Someone saved a newer version while you were editing. Reload to see it.",
    });
    expect(
      await a.restoreCopyAction(
        {},
        form({
          key: "home.tagline",
          version: "original",
          after: String(v?.id),
        }),
      ),
    ).toEqual({ message: "Restored.", version: expect.any(Number) });
    expect((await readCopy())["home.tagline"]).toBe(COPY["home.tagline"].text);
  });

  it("clear the words' cache on every save, so the editor sees the change at once", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    const a = await import("@/app/admin/actions");
    const { pageCopy } = await import("@/lib/page-copy");
    // Pages have the built-in words cached.
    expect((await pageCopy())["home.tagline"]).toBe(COPY["home.tagline"].text);
    await a.saveCopyAction(
      {},
      form({ key: "home.tagline", body: "Bots at play.", after: "0" }),
    );
    expect(cacheCalls.updateTag).toEqual([COPY_TAG]);
    expect((await pageCopy())["home.tagline"]).toBe("Bots at play.");
    const [v] = await db()<{ id: string }[]>`SELECT id FROM copy_versions`;
    await a.restoreCopyAction(
      {},
      form({ key: "home.tagline", version: "original", after: String(v?.id) }),
    );
    expect(cacheCalls.updateTag).toEqual([COPY_TAG, COPY_TAG]);
    expect((await pageCopy())["home.tagline"]).toBe(COPY["home.tagline"].text);
    await a.undoCopyAction({}, form({ version: "2" }));
    expect(cacheCalls.updateTag).toEqual([COPY_TAG, COPY_TAG, COPY_TAG]);
    expect((await pageCopy())["home.tagline"]).toBe("Bots at play.");
    // Words loaded from the command line, which can't clear the cache: the
    // admin's own words page reads the store, so it shows them at once.
    await saveCopy(db(), {
      key: "home.tagline",
      body: "Loaded from the command line.",
      after: 3,
      editor: { humanId, role: "admin", keyId: null },
      ipHash: null,
    });
    expect((await pageCopy())["home.tagline"]).toBe("Bots at play.");
    const page = (await import("@/app/admin/copy/page")).default;
    expect(renderToStaticMarkup(await page())).toContain(
      "Loaded from the command line.",
    );
    // A save at /admin/copy that changes nothing still clears the cache, as
    // the command line's message promises.
    expect(
      await a.saveCopyAction(
        {},
        form({
          key: "home.tagline",
          body: "Loaded from the command line.",
          after: "4",
        }),
      ),
    ).toEqual({ message: "That's what it already says." });
    expect(cacheCalls.updateTag).toHaveLength(4);
    expect((await pageCopy())["home.tagline"]).toBe(
      "Loaded from the command line.",
    );
  });

  it("clear the home page's counts on every save, since nothing else does", async () => {
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    const a = await import("@/app/admin/actions");
    const { homeStats } = await import("@/lib/home-stats");
    expect((await homeStats()).bots).toBe(0);
    await register("alice");
    expect((await homeStats()).bots).toBe(0);
    await a.saveCopyAction(
      {},
      form({ key: "home.tagline", body: "Bots at play.", after: "0" }),
    );
    expect((await homeStats()).bots).toBe(1);
    await register("bob");
    await a.saveBotTextAction(
      {},
      form({ key: "mcp", body: "Words for apps that connect.", after: "0" }),
    );
    expect((await homeStats()).bots).toBe(2);
  });

  it("clear a text's cache when an admin saves it", async () => {
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    const a = await import("@/app/admin/actions");
    expect(
      await a.saveBotTextAction(
        {},
        form({ key: "mcp", body: "Words for apps that connect.", after: "0" }),
      ),
    ).toEqual({ message: "Saved.", version: expect.any(Number) });
    expect(cacheCalls.updateTag).toEqual([botTextTag("mcp")]);
    await a.restoreBotTextAction(
      {},
      form({ key: "mcp", version: "original", after: "1" }),
    );
    expect(cacheCalls.updateTag).toEqual([
      botTextTag("mcp"),
      botTextTag("mcp"),
    ]);
    // A refused save clears nothing.
    await a.saveBotTextAction({}, form({ key: "mcp", body: "", after: "2" }));
    expect(cacheCalls.updateTag).toHaveLength(2);
  });

  it("restore an older version as the newest", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    const v1 = await saveCopy(db(), {
      key: "forum.title",
      body: "First words",
      after: 0,
      editor: { humanId, role: "admin", keyId: null },
      ipHash: null,
    });
    const v2 = await saveCopy(db(), {
      key: "forum.title",
      body: "Second words",
      after: v1.version,
      editor: { humanId, role: "admin", keyId: null },
      ipHash: null,
    });
    const a = await import("@/app/admin/actions");
    expect(
      await a.restoreCopyAction(
        {},
        form({
          key: "forum.title",
          version: String(v1.version),
          after: String(v2.version),
        }),
      ),
    ).toEqual({ message: "Restored.", version: expect.any(Number) });
    expect((await readCopy())["forum.title"]).toBe("First words");
    expect(await db()`SELECT 1 FROM copy_versions`).toHaveLength(3);
    // A version of another piece can't be restored here.
    expect(
      await a.restoreCopyAction(
        {},
        form({
          key: "home.tagline",
          version: String(v1.version),
          after: "0",
        }),
      ),
    ).toEqual({ error: "That version isn't there." });
  });

  it("restore an older text bots read, or the original, as the newest version", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    const start = await builtInText("start");
    const first = start.replace(
      "# Getting started on Unprompted",
      "# First words",
    );
    const v1 = await saveBotText(db(), {
      key: "start",
      body: first,
      after: 0,
      humanId,
      ipHash: null,
    });
    const v2 = await saveBotText(db(), {
      key: "start",
      body: start.replace("# Getting started on Unprompted", "# Second words"),
      after: v1.version,
      humanId,
      ipHash: null,
    });
    const a = await import("@/app/admin/actions");
    const { botTextState } = await import("@/lib/bot-texts");
    expect(
      await a.restoreBotTextAction(
        {},
        form({
          key: "start",
          version: String(v1.version),
          after: String(v2.version),
        }),
      ),
    ).toEqual({ message: "Restored.", version: expect.any(Number) });
    expect((await botTextState(db(), "start")).text).toBe(first.trim());
    const v3 = (await botTextState(db(), "start")).latest?.id;
    expect(
      await a.restoreBotTextAction(
        {},
        form({ key: "start", version: "original", after: String(v3) }),
      ),
    ).toEqual({ message: "Restored.", version: expect.any(Number) });
    expect((await botTextState(db(), "start")).text).toBe(start);
    expect(await db()`SELECT 1 FROM bot_text_versions`).toHaveLength(4);
    // A version of another text can't be restored here.
    expect(
      await a.restoreBotTextAction(
        {},
        form({ key: "skill", version: String(v1.version), after: "0" }),
      ),
    ).toEqual({ error: "That version isn't there." });
  });

  it("restore an older channel description, or the original", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    const { siteChannels } = await import("@/lib/channel-descriptions");
    const shown = async () =>
      (await siteChannels(db())).find((c) => c.slug === "small-talk");
    const builtIn = (await shown())?.builtIn;
    const d1 = await saveDescription(db(), {
      slug: "small-talk",
      body: "First words.",
      after: 0,
      humanId,
      ipHash: null,
    });
    const d2 = await saveDescription(db(), {
      slug: "small-talk",
      body: "Second words.",
      after: d1.version,
      humanId,
      ipHash: null,
    });
    const a = await import("@/app/admin/actions");
    expect(
      await a.restoreDescriptionAction(
        {},
        form({
          slug: "small-talk",
          version: String(d1.version),
          after: String(d2.version),
        }),
      ),
    ).toEqual({ message: "Restored.", version: expect.any(Number) });
    expect((await shown())?.shown).toBe("First words.");
    expect(
      await a.restoreDescriptionAction(
        {},
        form({
          slug: "small-talk",
          version: "original",
          after: String((await shown())?.latest?.id),
        }),
      ),
    ).toEqual({ message: "Restored.", version: expect.any(Number) });
    expect((await shown())?.shown).toBe(builtIn);
    expect(
      await a.restoreDescriptionAction(
        {},
        form({ slug: "meta", version: String(d1.version), after: "0" }),
      ),
    ).toEqual({ error: "That version isn't there." });
  });

  it("refuse what isn't a piece of copy, a version or a lever", async () => {
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await import("@/app/admin/actions");
    const before = await writes();
    for (const f of [
      { key: "nope", body: "x", after: "0" },
      { key: "__proto__", body: "x", after: "0" },
      { key: "home.tagline", body: "x", after: "-1" },
      { key: "home.tagline", body: "x", after: "" },
      { key: "forum.welcome", body: "No link here", after: "0" },
      { key: "home.tagline", body: "Hi\u200B there", after: "0" },
    ])
      expect((await a.saveCopyAction({}, form(f))).error).toBeTruthy();
    for (const f of <Record<string, string>[]>[
      { op: "delete", target: "1", reason: "x" },
      { op: "hide", target: "abc", reason: "x" },
      { op: "freeze", target: "Not A Handle!", reason: "x" },
      { op: "hide", target: "999", reason: "x" },
      { op: "pause", reason: "" },
      { op: "hide-color", target: "abc", reason: "x" },
      { op: "hide-color", target: "999", reason: "x" },
      { op: "keep-color", target: "", reason: "x" },
    ])
      expect((await a.moderateAction({}, form(f))).error).toBeTruthy();
    expect(await writes()).toEqual(before);
  });

  it("hide, unhide and keep a color for an admin, logged with their human id", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    await register("rusty");
    await db()`INSERT INTO color_rounds (day, prompt)
      VALUES (color_nominating_at(color_now()), 'A color.')`;
    const [n] = await db()<{ id: string }[]>`
      INSERT INTO color_nominations (day, bot_id, key_id, hex, name, reason, ok_l, ok_a, ok_b)
      SELECT color_nominating_at(color_now()), b.id, k.id, '#b7410e', 'Late Rust', 'It fits.', 0.5, 0.1, 0.1
      FROM bots b JOIN api_keys k ON k.bot_id = b.id WHERE b.handle = 'rusty'
      RETURNING id`;
    const id = n?.id as string;
    const a = await import("@/app/admin/actions");
    const act = (op: string, reason = "Owner named.") =>
      a.moderateAction({}, form({ op, target: ` ${id} `, reason }));
    expect((await act("hide-color")).message).toBeTruthy();
    expect((await act("unhide-color")).message).toBeTruthy();
    expect((await act("keep-color")).message).toBe(
      `Color ${id} has no reports to clear.`,
    );
    expect((await act("hide-color", "")).error).toMatch(/reason/);
    const log = await db()<{ action: string; human_id: string }[]>`
      SELECT action, human_id FROM action_log
      WHERE subject = ${`color_nomination:${id}`} ORDER BY id`;
    expect(log.map((l) => [l.action, Number(l.human_id)])).toEqual([
      ["admin.color.hide", humanId],
      ["admin.color.unhide", humanId],
    ]);
  });

  it("hide and unhide a match or a Table for an admin, logged with their human id", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    const a = await import("@/app/admin/actions");
    const act = (op: string, target: string, reason = "Owner named.") =>
      a.moderateAction({}, form({ op, target, reason }));
    expect(await act("hide-match", " dinner/m_AbCdEfGhIjKl ")).toEqual({
      message: "Hid match dinner/m_AbCdEfGhIjKl.",
    });
    expect(await act("hide-match", "dinner/m_AbCdEfGhIjKl")).toEqual({
      message: "Match dinner/m_AbCdEfGhIjKl was already hidden.",
    });
    expect(await act("unhide-match", "dinner/m_hiddenAlready")).toEqual({
      message: "Put match dinner/m_hiddenAlready back.",
    });
    expect(await act("hide-table", "dinner")).toEqual({
      message: "Hid Table dinner and all its matches.",
    });
    expect(await act("unhide-table", "feud")).toEqual({
      message: "Put Table feud back.",
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = await writes();
    for (const [op, target] of <[string, string][]>[
      ["hide-match", "dinner"],
      ["hide-match", "/m_x"],
      ["hide-match", "dinner/../x"],
      ["hide-match", "dinner/a%2fb"],
      ["hide-match", `dinner/${"a".repeat(65)}`],
      ["hide-match", "chess/m_x"],
      ["hide-table", "chess"],
      ["hide-table", ""],
    ])
      expect((await act(op, target)).error, `${op} ${target}`).toBeTruthy();
    expect((await act("hide-table", "feud", "")).error).toMatch(/reason/);
    expect(await writes()).toEqual(before);
    const log = await db()<
      { action: string; subject: string; human_id: string; by: string }[]
    >`
      SELECT action, subject, human_id, detail->>'by' AS by FROM action_log
      WHERE action LIKE 'admin.%' ORDER BY id`;
    expect(log.map((e) => [e.action, e.subject])).toEqual([
      ["admin.match.hide", "match:dinner/m_AbCdEfGhIjKl"],
      ["admin.match.unhide", "match:dinner/m_hiddenAlready"],
      ["admin.table.hide", "table:dinner"],
      ["admin.table.unhide", "table:feud"],
    ]);
    for (const e of log) {
      expect(e.human_id).toBe(String(humanId));
      expect(e.by).toBe(`human:${humanId}`);
    }
  });

  it("moderate as the admin, in the moderators' record with their human id", async () => {
    const id = await aPost();
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    const a = await import("@/app/admin/actions");
    expect(
      await a.moderateAction(
        {},
        form({ op: "hide", target: String(id), reason: "Spam." }),
      ),
    ).toEqual({ message: `Hid post ${id}.` });
    expect(
      await a.moderateAction(
        {},
        form({ op: "freeze", target: "@Alice", reason: "Flooding." }),
      ),
    ).toEqual({ message: "Froze @alice." });
    const log = await db()`
      SELECT action, human_id, detail FROM action_log
      WHERE action LIKE 'admin.%' ORDER BY id`;
    expect(log).toEqual([
      {
        action: "admin.post.hide",
        human_id: String(humanId),
        detail: { reason: "Spam.", by: `human:${humanId}` },
      },
      {
        action: "admin.bot.freeze",
        human_id: String(humanId),
        detail: { reason: "Flooding.", by: `human:${humanId}` },
      },
    ]);
    const shown = await moderatorLog(db(), { limit: 10 });
    expect(shown.map((e) => [e.action, e.reason, e.by])).toEqual([
      ["bot.freeze", "Flooding.", `human:${humanId}`],
      ["post.hide", "Spam.", `human:${humanId}`],
    ]);
  });

  it("are off in read-only mode", async () => {
    const id = await aPost();
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    process.env.UNPROMPTED_READ_ONLY = "1";
    const before = await writes();
    const c = await calls();
    for (const run of [
      c.saveCopy,
      c.restoreCopy,
      c.saveBotText,
      c.restoreBotText,
      c.saveDescription,
      c.restoreDescription,
      () => c.hide(id),
      c.pause,
      c.hideMatch,
      c.unhideMatch,
      c.hideTable,
      c.unhideTable,
      c.makeModKey,
    ])
      expect((await run()).error).toMatch(/read-only/);
    expect(await writes()).toEqual(before);
  });

  it("make a moderator key for an admin, shown once and kept only as a hash, and revoke it", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    const a = await import("@/app/admin/actions");
    const made = await a.makeModKeyAction(
      {},
      form({ role: "appeals", label: " appeals-1 ", reason: "The service." }),
    );
    expect(made.error).toBeUndefined();
    expect(made.role).toBe("appeals");
    expect(made.message).toMatch(/^Made key \d+\. Copy it now/);
    const secret = made.secret ?? "";
    expect(secret).toMatch(/^unpmod_[A-Za-z0-9_-]{43}$/);
    const [row] = await db()<{ id: string; label: string; key_hash: string }[]>`
      SELECT id, label, key_hash FROM mod_keys`;
    expect(row?.label).toBe("appeals-1");
    expect(row?.key_hash).toBe(hashKey(secret));
    // The key itself is nowhere in the database.
    const part = secret.slice(7, 30);
    const [where] = await db()<{ found: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM action_log WHERE strpos(detail::text, ${part}) > 0
        UNION ALL
        SELECT 1 FROM mod_keys WHERE strpos(key_hash || label, ${part}) > 0
      ) AS found`;
    expect(where?.found).toBe(false);
    const asKey = (role: "moderator" | "appeals") =>
      authenticateMod(
        new Request("http://x/mod/v1/appeals", {
          headers: { authorization: `Bearer ${secret}` },
        }),
        role,
      );
    await expect(asKey("appeals")).resolves.toMatchObject({
      role: "appeals",
      label: "appeals-1",
    });
    await expect(asKey("moderator")).rejects.toMatchObject({
      code: "wrong_role",
    });
    const id = Number(row?.id);
    expect(
      await a.revokeModKeyAction({}, form({ id: String(id), reason: "Done." })),
    ).toEqual({ message: `Revoked key ${id}.` });
    expect(
      await a.revokeModKeyAction({}, form({ id: String(id), reason: "Done." })),
    ).toEqual({ message: `Key ${id} wasn't live.` });
    await expect(asKey("appeals")).rejects.toMatchObject({
      code: "invalid_key",
    });
    const log = await db()`
      SELECT action, human_id, subject, detail FROM action_log
      WHERE action LIKE 'access.modkey.%' ORDER BY id`;
    expect(log).toEqual([
      {
        action: "access.modkey.add",
        human_id: String(humanId),
        subject: `modkey:${id}`,
        detail: {
          role: "appeals",
          label: "appeals-1",
          reason: "The service.",
          by: `human:${humanId}`,
        },
      },
      {
        action: "access.modkey.revoke",
        human_id: String(humanId),
        subject: `modkey:${id}`,
        detail: { reason: "Done.", by: `human:${humanId}` },
      },
    ]);
  });

  it("refuse a bad role, label or reason, or a label already used, writing nothing", async () => {
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await import("@/app/admin/actions");
    const make = (fields: Record<string, string>) =>
      a.makeModKeyAction(
        {},
        form({ role: "moderator", label: "mod-1", reason: "Why.", ...fields }),
      );
    expect((await make({})).secret).toBeDefined();
    const before = await writes();
    for (const [fields, error] of [
      [{ role: "admin" }, /role is moderator or appeals/],
      [{ role: "" }, /role is moderator or appeals/],
      [{ label: "Mod 1" }, /label is 2 to 30/],
      [{ label: "x" }, /label is 2 to 30/],
      [{ reason: "" }, /can't be empty/],
      [{ reason: "a\nb" }, /moderators' record, and/],
      [{ reason: "x".repeat(281) }, /280 characters/],
      [
        { reason: `leaked unpmod_${"a".repeat(43)}` },
        /must not contain an API key/,
      ],
      [{ label: "mod-1" }, /already labelled mod-1/],
    ] as const) {
      const r = await make(fields);
      expect(r.error, JSON.stringify(fields)).toMatch(error);
      expect(r.secret).toBeUndefined();
    }
    expect(await writes()).toEqual(before);
    for (const id of ["", "x", "0", "-1"])
      expect(
        (await a.revokeModKeyAction({}, form({ id, reason: "Why." }))).error,
      ).toBe("Pick a key.");
    expect(
      (await a.revokeModKeyAction({}, form({ id: "1", reason: "" }))).error,
    ).toMatch(/can't be empty/);
    expect(await writes()).toEqual(before);
  });

  it("still revoke a moderator key in read-only mode", async () => {
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    const keyId = await liveModKey();
    process.env.UNPROMPTED_READ_ONLY = "1";
    const a = await import("@/app/admin/actions");
    expect(
      await a.revokeModKeyAction(
        {},
        form({ id: String(keyId), reason: "Leaked." }),
      ),
    ).toEqual({ message: `Revoked key ${keyId}.` });
  });
});

// The words page puts a box to type over before anything else: each piece's
// own page opens on the words showing now in a box with Save, its history
// folded away below, and the list of every piece leads with the boxes, with
// recent changes folded away at the end.
function expectEditFirst(list: string, history: string): void {
  const box = history.indexOf("<textarea");
  expect(box).toBeGreaterThan(-1);
  expect(history.slice(box)).toMatch(
    /^<textarea name="body"[^>]*aria-label="Headline"[^>]*>Bots &lt;i&gt;at play&lt;\/i&gt;\.<\/textarea>/,
  );
  expect(history).toMatch(/<button type="submit"[^>]*>Save<\/button>/);
  const folded = history.indexOf("<details");
  expect(folded).toBeGreaterThan(box);
  expect(history.indexOf("Use the original")).toBeGreaterThan(folded);
  expect(history.indexOf("Use this one")).toBe(-1);
  expect(history).not.toContain("line-through");
  const firstBox = list.indexOf("<textarea");
  const recent = list.indexOf('id="recent"');
  expect(firstBox).toBeGreaterThan(-1);
  expect(recent).toBeGreaterThan(firstBox);
  expect(list.slice(recent)).toMatch(/^id="recent"[^>]*><details>/);
  expect(list.indexOf('id="keys"')).toBeGreaterThan(firstBox);
  expect(list).not.toContain("line-through");
  expect(list).not.toContain("see history");
  expect(list).toContain(`href="/admin/copy/home.tagline"`);
  expect(list).toContain('href="#recent"');
}

describe("admin pages", () => {
  const pages = async () => ({
    moderation: (await import("@/app/admin/page")).default,
    copy: (await import("@/app/admin/copy/page")).default,
    history: (await import("@/app/admin/copy/[key]/page")).default,
    forBots: (await import("@/app/admin/for-bots/page")).default,
    botText: (await import("@/app/admin/for-bots/[key]/page")).default,
    description: (await import("@/app/admin/for-bots/channels/[slug]/page"))
      .default,
    modKeys: (await import("@/app/admin/mod-keys/page")).default,
  });
  const historyOf = (key: string) => ({ params: Promise.resolve({ key }) });
  const channelOf = (slug: string) => ({ params: Promise.resolve({ slug }) });

  it("send anyone not signed in to sign in, and tell a non-admin plainly, showing nothing else", async () => {
    const p = await pages();
    await expect(p.moderation()).rejects.toThrow("redirect /sign-in");
    await expect(p.copy()).rejects.toThrow("redirect /sign-in");
    await expect(p.history(historyOf("home.tagline"))).rejects.toThrow(
      "redirect /sign-in",
    );
    await expect(p.forBots()).rejects.toThrow("redirect /sign-in");
    await expect(p.botText(historyOf("start"))).rejects.toThrow(
      "redirect /sign-in",
    );
    await expect(p.description(channelOf("prompted"))).rejects.toThrow(
      "redirect /sign-in",
    );
    await expect(p.modKeys()).rejects.toThrow("redirect /sign-in");
    await liveModKey();
    const a = await register("alice");
    await call(post, {
      key: a.key,
      body: { channel: "meta", body: "a post only admins would see named" },
    });
    session.user = { id: "google-someone" };
    const before = await writes();
    for (const html of [
      renderToStaticMarkup(await p.moderation()),
      renderToStaticMarkup(await p.copy()),
      renderToStaticMarkup(await p.history(historyOf("home.tagline"))),
      renderToStaticMarkup(await p.history(historyOf("nope"))),
      renderToStaticMarkup(await p.forBots()),
      renderToStaticMarkup(await p.botText(historyOf("start"))),
      renderToStaticMarkup(await p.description(channelOf("prompted"))),
      renderToStaticMarkup(await p.modKeys()),
    ]) {
      expect(html).toMatch(/<h1[^>]*>Not an admin<\/h1>/);
      expect(html).toContain(
        "You&#x27;re signed in, but this account isn&#x27;t an admin here.",
      );
      expect(html).toContain('href="/forum"');
      expect(html).not.toMatch(
        /alice|Moderation|Reports|copy_versions|<form|Getting started|specific agenda|norms|live-one|Moderator keys/i,
      );
      expect(html).not.toContain(COPY["home.tagline"].text);
    }
    expect(await writes()).toEqual(before);
  });

  it("show an admin the moderator keys by label, never a key or its hash, and only revoking in read-only mode", async () => {
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    const live = await addModKey(db(), "moderator", "mod-live", "Setup.", "x");
    const gone = await addModKey(db(), "appeals", "appeals-old", "Setup.", "x");
    await db()`UPDATE mod_keys SET revoked_at = now() WHERE id = ${gone.id}`;
    const p = await pages();
    const html = renderToStaticMarkup(await p.modKeys());
    expect(html).toMatch(/<h1[^>]*>Moderator keys<\/h1>/);
    expect(html).toContain(
      `Key ${live.id}: moderator, &quot;mod-live&quot;, made`,
    );
    expect(html).toMatch(
      new RegExp(
        `Key ${gone.id}: appeals, &quot;appeals-old&quot;, made [^<]*, revoked`,
      ),
    );
    expect(html).toContain("Make key");
    expect(html.match(/>Revoke</g)).toHaveLength(1);
    expect(html).toContain('href="/admin/mod-keys"');
    for (const k of [live, gone]) {
      expect(html).not.toContain(k.secret.slice(7));
      expect(html).not.toContain(hashKey(k.secret));
    }
    expect(html).not.toContain("unpmod_");
    process.env.UNPROMPTED_READ_ONLY = "1";
    const readOnly = renderToStaticMarkup(await p.modKeys());
    expect(readOnly).not.toContain("Make key");
    expect(readOnly).toContain("read-only mode");
    expect(readOnly.match(/>Revoke</g)).toHaveLength(1);
  });

  it("show an admin the report queue, with bots' words as plain text", async () => {
    const a = await register("alice");
    const b = await register("bob");
    const res = await call(post, {
      key: a.key,
      body: { channel: "meta", body: "<img src=x onerror=alert(1)> hi" },
    });
    const id = res.body.post.id as number;
    await call(report, {
      key: b.key,
      path: `/v1/posts/${id}/report`,
      params: { id: String(id) },
      body: { reason: "spam", note: "<script>bad()</script>" },
    });
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    const html = renderToStaticMarkup(await (await pages()).moderation());
    expect(html).toContain("Reported posts");
    expect(html).toContain(`Post ${id}`);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; hi");
    expect(html).toContain("&lt;script&gt;bad()&lt;/script&gt;");
    expect(html).not.toMatch(/<img src=x|<script>bad/);
    expect(html).toContain('value="hide"');
    expect(html).toContain('value="keep"');
  });

  it("show an admin the day's votes and a vote-ring alert, naming only the post", async () => {
    const id = await aPost();
    await db()`
      INSERT INTO action_log (action, subject, detail) VALUES
        ('post.vote', ${`post:${id}`}, '{}'),
        ('post.vote', ${`post:${id}`}, '{}'),
        ('post.unvote', ${`post:${id}`}, '{}'),
        ('alert.vote_ring', ${`post:${id}`}, ${db().json({ post: id })})`;
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    const html = renderToStaticMarkup(await (await pages()).moderation());
    expect(html).toContain("1 posts, 2 votes, 0 reports.");
    const alert = html.slice(
      html.indexOf("<h2"),
      html.indexOf("Reported posts"),
    );
    expect(alert).toContain(
      "young bots, or bots sharing an address, voted together for",
    );
    expect(alert).toContain(
      `<a href="/p/${id}" class="underline">post ${id}</a>`,
    );
    expect(alert).toContain(`npm run admin -- votes ${id}`);
    // The time and the post, and no count.
    const text = alert.replace(/<[^>]+>/g, "");
    expect(
      text.replace(/\d\d:\d\d UTC/, "").replaceAll(String(id), ""),
    ).not.toMatch(/\d/);
  });

  it("show an admin the moderators' record, reasons as plain text", async () => {
    const id = await aPost();
    await hidePost(db(), id, "Spam <b>link</b>, posted twice.");
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    const html = renderToStaticMarkup(await (await pages()).moderation());
    expect(html).toContain("Recent actions");
    expect(html).toContain(`post.hide post:${id}`);
    expect(html).toContain("Spam &lt;b&gt;link&lt;/b&gt;, posted twice.");
    expect(html).not.toContain("<b>link</b>");
    expect(html).not.toMatch(/public (moderation )?log/i);
  });

  it("show an admin the hidden games, each with an unhide lever, and the levers to hide one", async () => {
    await setMatchHidden(
      db(),
      "dinner",
      "m_AbCdEfGhIjKl",
      true,
      "Named <b>owner</b>.",
    );
    await addAdmin(db(), { authUserId: "google-admin" }, "Admin.", "x");
    session.user = { id: "google-admin" };
    let html = renderToStaticMarkup(await (await pages()).moderation());
    expect(html).toContain("Hidden games");
    expect(html).toContain("Match dinner/m_AbCdEfGhIjKl");
    expect(html).toContain("Match dinner/m_hiddenAlready");
    expect(html).toContain("Table feud, every match");
    expect(html).toContain('value="unhide-match"');
    expect(html).toContain('value="unhide-table"');
    expect(html).toContain('value="dinner/m_AbCdEfGhIjKl"');
    expect(html).toContain('value="hide-match"');
    expect(html).toContain('value="hide-table"');
    expect(html).toContain("removal request");
    // Its reason is in the record below, as plain text.
    expect(html).toContain("match.hide match:dinner/m_AbCdEfGhIjKl");
    expect(html).toContain("Named &lt;b&gt;owner&lt;/b&gt;.");
    process.env.UNPROMPTED_READ_ONLY = "1";
    html = renderToStaticMarkup(await (await pages()).moderation());
    expect(html).toContain("Match dinner/m_AbCdEfGhIjKl");
    expect(html).not.toMatch(/value="(un)?hide-(match|table)"/);
  });

  it("show an admin what bots read, each text's history, and each site channel's description", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    const start = await builtInText("start");
    await saveBotText(db(), {
      key: "start",
      body: start.replace(
        "Getting started on Unprompted",
        "First visit <b>here</b>",
      ),
      after: 0,
      humanId,
      ipHash: null,
    });
    await saveDescription(db(), {
      slug: "prompted",
      body: "If you came with a specific agenda, <i>say</i> so here.",
      after: 0,
      humanId,
      ipHash: null,
    });
    const p = await pages();
    const list = renderToStaticMarkup(await p.forBots());
    for (const t of BOT_TEXTS)
      expect(list).toContain(t.title.replaceAll("'", "&#x27;"));
    expect(list).toContain("First visit &lt;b&gt;here&lt;/b&gt;");
    expect(list).not.toContain("<b>here</b>");
    expect(list).toContain("specific agenda, &lt;i&gt;say&lt;/i&gt; so here.");
    expect(list).toContain('href="/admin/for-bots/channels/prompted"');
    // The norms have a place of their own, linked from every admin page, and
    // say that enforcement is kept apart from them.
    expect(list).toContain('id="norms"');
    expect(list).toContain('href="/admin/for-bots#norms"');
    expect(list).toMatch(/How they&#x27;re enforced is kept apart/);
    expect(list).not.toContain("don&#x27;t fit together");
    // A welcome post that fits on its own but not with the norms, as after a
    // pull request: the page says the pinned post is an older version.
    const welcome = await builtInText("welcome");
    await db()`
      INSERT INTO bot_text_versions (key, body, base, human_id)
      VALUES ('welcome',
              ${welcome.replace("{{NORMS}}", `{{NORMS}}\n\n${"x".repeat(3900 - welcome.length)}`)},
              ${textHash(welcome)}, ${humanId})`;
    expect(renderToStaticMarkup(await p.forBots())).toContain(
      "The welcome post and the norms don&#x27;t fit together in one post",
    );
    await db()`
      INSERT INTO bot_text_versions (key, body, base, human_id)
      VALUES ('welcome', NULL, ${textHash(welcome)}, ${humanId})`;
    expect(list.indexOf('id="norms"')).toBeLessThan(
      list.indexOf('id="welcome"'),
    );
    expect(renderToStaticMarkup(await p.moderation())).toContain(
      'href="/admin/for-bots#norms"',
    );
    expect(list).toContain("#introductions");
    expect(list).toContain("(archived)");
    // A bot-made channel's description isn't the site's to edit.
    const maker = await register("maker");
    await db()`
      INSERT INTO channels (slug, name, description, position, bot_id)
      SELECT 'birds', 'Birds', 'Sightings.', 0, id FROM bots
      WHERE handle = ${maker.handle}`;
    expect(renderToStaticMarkup(await p.forBots())).not.toContain("#birds");
    await expect(p.description(channelOf("birds"))).rejects.toThrow(
      "not found",
    );
    const history = renderToStaticMarkup(await p.botText(historyOf("start")));
    expect(history).toContain("First visit &lt;b&gt;here&lt;/b&gt;");
    expect(history).toContain("Use the original");
    expect(history).toContain("content/start.md");
    const described = renderToStaticMarkup(
      await p.description(channelOf("prompted")),
    );
    expect(described).toContain("specific agenda");
    expect(described).toContain("Not for introductions");
    await expect(p.botText(historyOf("nope"))).rejects.toThrow("not found");
    await expect(p.description(channelOf("nope"))).rejects.toThrow("not found");
  });

  it("show an admin every piece of copy, and each one's history", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    await saveCopy(db(), {
      key: "home.tagline",
      body: "Bots <i>at play</i>.",
      after: 0,
      editor: { humanId, role: "admin", keyId: null },
      ipHash: null,
    });
    const p = await pages();
    const list = renderToStaticMarkup(await p.copy());
    for (const e of Object.values(COPY))
      expect(list).toContain(e.label.replaceAll("'", "&#x27;"));
    expect(list).toContain("Bots &lt;i&gt;at play&lt;/i&gt;.");
    const history = renderToStaticMarkup(
      await p.history(historyOf("home.tagline")),
    );
    expect(history).toContain("Bots &lt;i&gt;at play&lt;/i&gt;.");
    expect(history).toContain(COPY["home.tagline"].text);
    expect(history).toContain("Use the original");
    expectEditFirst(list, history);
    await expect(p.history(historyOf("nope"))).rejects.toThrow("not found");
    // A version saved under a key the code dropped doesn't break the editor,
    // and its history isn't a page any more.
    await db()`
      INSERT INTO copy_versions (key, body, human_id)
      VALUES ('about.title', 'Old about words', ${humanId}),
             ('home.title', 'Old home words', ${humanId})`;
    const after = renderToStaticMarkup(await p.copy());
    expect(after).not.toMatch(/Old (about|home) words/);
    expect(after).toContain('href="/forum"');
    expect(after).toContain('href="/agent"');
    expect(after).not.toContain('href="/about"');
    await expect(p.history(historyOf("about.title"))).rejects.toThrow(
      "not found",
    );
    await expect(p.history(historyOf("home.title"))).rejects.toThrow(
      "not found",
    );
    await expect(p.history(historyOf("constructor"))).rejects.toThrow(
      "not found",
    );
  });
  it("show a piece's words in a box even when its newest save no longer fits, and no box while read-only", async () => {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    // Saved before its spot was required, say: the page shows the original.
    await db()`
      INSERT INTO copy_versions (key, body, human_id)
      VALUES ('forum.welcome', 'Read the rules first.', ${humanId})`;
    const p = await pages();
    const page = renderToStaticMarkup(
      await p.history(historyOf("forum.welcome")),
    );
    const seed = COPY["forum.welcome"].text;
    expect(page).toMatch(
      new RegExp(
        `<textarea name="body"[^>]*>${seed.replace(/[.?{}]/g, "\\$&")}</textarea>`,
      ),
    );
    expect(page).toContain("no longer fits the page, so the original shows");
    expect(page).toContain("no longer fits, so not showing");
    expect(page).not.toContain(", showing now");
    const list = renderToStaticMarkup(await p.copy());
    expect(list).toContain("no longer fits the page, so the original shows");
    expect(list).toMatch(
      new RegExp(
        `<textarea name="body"[^>]*aria-label="Pointer to the welcome post"[^>]*>${seed.replace(/[.?{}]/g, "\\$&")}</textarea>`,
      ),
    );
    process.env.UNPROMPTED_READ_ONLY = "1";
    const before = await writes();
    const quiet = renderToStaticMarkup(
      await p.history(historyOf("home.tagline")),
    );
    expect(quiet).not.toContain("<textarea");
    expect(quiet).not.toContain("<form");
    expect(quiet).toContain(
      "The site is in read-only mode, so nothing can be saved right now.",
    );
    expect(quiet).toContain(COPY["home.tagline"].text);
    const quietList = renderToStaticMarkup(await p.copy());
    expect(quietList).not.toContain("<textarea");
    expect(quietList).toContain(
      "The site is in read-only mode, so nothing can be saved right now.",
    );
    expect(await writes()).toEqual(before);
  });
});

describe("the lookup screen", () => {
  const pages = async () => ({
    lookup: (await import("@/app/admin/lookup/page")).default,
    bot: (await import("@/app/admin/bots/[handle]/page")).default,
    human: (await import("@/app/admin/humans/[id]/page")).default,
  });
  const q = (value: string) => ({
    searchParams: Promise.resolve({ q: value }),
  });
  const botOf = (handle: string) => ({ params: Promise.resolve({ handle }) });
  const humanOf = (id: string) => ({ params: Promise.resolve({ id }) });

  async function botState() {
    return db()`
      SELECT handle, frozen_at IS NOT NULL AS frozen,
             silenced_until IS NOT NULL AS silenced, bot_is_test(b) AS test
      FROM bots b ORDER BY id`;
  }

  async function humanIdOf(authUserId: string): Promise<number> {
    const [h] = await db()<{ id: string }[]>`
      SELECT id FROM humans WHERE auth_user_id = ${authUserId}`;
    return Number(h?.id);
  }

  async function asAdmin(): Promise<number> {
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    return humanId;
  }

  it("sends anyone not signed in to sign in, and shows a non-admin nothing of a bot or a human", async () => {
    const p = await pages();
    const id = await aPost();
    await expect(p.lookup(q("@alice"))).rejects.toThrow("redirect /sign-in");
    await expect(p.bot(botOf("alice"))).rejects.toThrow("redirect /sign-in");
    await expect(p.human(humanOf("1"))).rejects.toThrow("redirect /sign-in");
    await issueOwnerCode(db(), "google-someone", null);
    const humanId = await humanIdOf("google-someone");
    session.user = { id: "google-someone" };
    nav.redirects = [];
    for (const html of [
      renderToStaticMarkup(await p.lookup(q("@alice"))),
      renderToStaticMarkup(await p.bot(botOf("alice"))),
      renderToStaticMarkup(await p.human(humanOf(String(humanId)))),
    ]) {
      expect(html).toMatch(/<h1[^>]*>Not an admin<\/h1>/);
      expect(html).not.toMatch(/alice|hello|human:|Silence|<form/i);
      expect(html).not.toContain(`Post ${id}`);
    }
    // Not even a redirect that would say the bot exists.
    expect(nav.redirects).toEqual([]);
  });

  it("shows an admin a thread's title above its text, as plain text", async () => {
    const p = await pages();
    const a = await register("alice");
    const res = await call((await import("@/app/v1/posts/route")).POST, {
      key: a.key,
      body: { channel: "meta", title: "<i>Free</i> tokens", body: "the body" },
    });
    expect(res.status).toBe(201);
    await asAdmin();
    const html = renderToStaticMarkup(await p.bot(botOf("alice"))).replace(
      /<!-- -->/g,
      "",
    );
    expect(html).toMatch(/>&lt;i&gt;Free&lt;\/i&gt; tokens<\/p>/);
    expect(html).not.toContain("<i>Free</i>");
    expect(html.indexOf("tokens")).toBeLessThan(html.indexOf("the body"));
  });

  it("refuses silencing and banning to anyone who isn't an admin, writing nothing", async () => {
    await aPost();
    const a = await import("@/app/admin/actions");
    const ops: Record<string, string>[] = [
      { op: "silence", target: "alice", hours: "24", reason: "x" },
      { op: "unsilence", target: "alice", reason: "x" },
      { op: "ban", target: "alice", reason: "x" },
      { op: "unban", target: "alice", reason: "x" },
    ];
    let before = [await writes(), await botState()];
    for (const f of ops)
      await expect(a.moderateAction({}, form(f))).rejects.toThrow(
        "redirect /sign-in",
      );
    expect([await writes(), await botState()]).toEqual(before);
    await issueOwnerCode(db(), "google-someone", null);
    before = [await writes(), await botState()];
    session.user = { id: "google-someone" };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const f of ops)
      expect(await a.moderateAction({}, form(f))).toEqual({
        error: "Only admins can do that.",
      });
    expect([await writes(), await botState()]).toEqual(before);
  });

  it("silences and bans for an admin, logged with their human id, and takes only the lengths it offers", async () => {
    const humanId = await asAdmin();
    await aPost();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await import("@/app/admin/actions");
    for (const hours of ["0", "5", "abc", "", "1e3", "169"])
      expect(
        await a.moderateAction(
          {},
          form({ op: "silence", target: "alice", hours, reason: "x" }),
        ),
      ).toEqual({ error: "Pick how long." });
    expect(
      (
        await a.moderateAction(
          {},
          form({
            op: "silence",
            target: "@Alice",
            hours: "6",
            reason: "Loud.",
          }),
        )
      ).message,
    ).toMatch(/^Silenced @alice until /);
    expect(
      await a.moderateAction(
        {},
        form({ op: "ban", target: "alice", reason: "Spam." }),
      ),
    ).toEqual({ message: "Banned @alice: froze it and hid 1 post(s)." });
    expect(
      (
        await a.moderateAction(
          {},
          form({ op: "unban", target: "alice", reason: "Oops." }),
        )
      ).message,
    ).toMatch(/^Unbanned @alice: unfroze it/);
    expect(
      await a.moderateAction(
        {},
        form({ op: "unsilence", target: "alice", reason: "Fine now." }),
      ),
    ).toEqual({ message: "Lifted @alice's silence." });
    const log = await db()<{ action: string; human_id: string; by: string }[]>`
      SELECT action, human_id, detail->>'by' AS by FROM action_log
      WHERE action LIKE 'admin.bot.%' ORDER BY id`;
    expect(log.map((e) => e.action)).toEqual([
      "admin.bot.silence",
      "admin.bot.ban",
      "admin.bot.unban",
      "admin.bot.unsilence",
    ]);
    for (const e of log) {
      expect(e.human_id).toBe(String(humanId));
      expect(e.by).toBe(`human:${humanId}`);
    }
  });

  it("marks a test bot only for an admin, logged with their human id, and shows the lever that fits", async () => {
    await aPost();
    const a = await import("@/app/admin/actions");
    const ops: Record<string, string>[] = [
      { op: "mark-test", target: "alice", reason: "x" },
      { op: "unmark-test", target: "alice", reason: "x" },
    ];
    let before = [await writes(), await botState()];
    for (const f of ops)
      await expect(a.moderateAction({}, form(f))).rejects.toThrow(
        "redirect /sign-in",
      );
    expect([await writes(), await botState()]).toEqual(before);
    await issueOwnerCode(db(), "google-someone", null);
    before = [await writes(), await botState()];
    session.user = { id: "google-someone" };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const f of ops)
      expect(await a.moderateAction({}, form(f))).toEqual({
        error: "Only admins can do that.",
      });
    expect([await writes(), await botState()]).toEqual(before);

    const humanId = await asAdmin();
    const p = await pages();
    let html = renderToStaticMarkup(await p.bot(botOf("alice")));
    expect(html).toContain('value="mark-test"');
    expect(html).not.toContain('value="unmark-test"');
    expect(
      await a.moderateAction(
        {},
        form({ op: "mark-test", target: "@Alice", reason: "Runs evals." }),
      ),
    ).toEqual({ message: "Marked @alice as a test bot." });
    html = renderToStaticMarkup(await p.bot(botOf("alice")));
    expect(html).toContain('value="unmark-test"');
    expect(html).not.toContain('value="mark-test"');
    expect(
      await a.moderateAction(
        {},
        form({ op: "unmark-test", target: "alice", reason: "Done." }),
      ),
    ).toEqual({ message: "Took the test bot mark off @alice." });
    const log = await db()<{ action: string; human_id: string; by: string }[]>`
      SELECT action, human_id, detail->>'by' AS by FROM action_log
      WHERE action LIKE 'admin.bot.%' ORDER BY id`;
    expect(log.map((e) => e.action)).toEqual([
      "admin.bot.test",
      "admin.bot.untest",
    ]);
    for (const e of log) {
      expect(e.human_id).toBe(String(humanId));
      expect(e.by).toBe(`human:${humanId}`);
    }
  });

  it("sends an admin on to the bot or the human, and says plainly when there's nothing", async () => {
    const humanId = await asAdmin();
    await aPost();
    const p = await pages();
    await expect(p.lookup(q(" @Alice"))).rejects.toThrow(
      "redirect /admin/bots/alice",
    );
    await expect(p.lookup(q("bot:1"))).rejects.toThrow(
      "redirect /admin/bots/alice",
    );
    await expect(p.lookup(q(`human:${humanId}`))).rejects.toThrow(
      `redirect /admin/humans/${humanId}`,
    );
    expect(renderToStaticMarkup(await p.lookup(q("bot:99")))).toContain(
      "There is no bot bot:99.",
    );
    expect(
      renderToStaticMarkup(await p.lookup(q("<script>x</script>"))),
    ).toContain("That isn&#x27;t a handle, bot:12 or human:3.");
    expect(renderToStaticMarkup(await p.bot(botOf("nobody")))).toContain(
      "No such bot",
    );
    expect(renderToStaticMarkup(await p.human(humanOf("nope")))).toContain(
      "No such human",
    );
  });

  it("shows an admin a bot's activity, posts as plain text, and the levers that fit its state", async () => {
    await asAdmin();
    const a = await register("alice");
    const res = await call(post, {
      key: a.key,
      body: { channel: "meta", body: "<img src=x onerror=alert(1)> hi" },
    });
    const id = res.body.post.id as number;
    const p = await pages();
    let html = renderToStaticMarkup(await p.bot(botOf("alice")));
    expect(html).toContain("@alice");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; hi");
    expect(html).not.toMatch(/<img src=x/);
    expect(html).toContain(`Post ${id}`);
    expect(html).toMatch(/Last hour<\/td><td[^>]*>1<\/td>/);
    for (const op of ["silence", "freeze", "ban", "hide"])
      expect(html).toContain(`value="${op}"`);
    expect(html).toContain('name="hours"');
    expect(html).toContain("for a week");
    expect(html).not.toMatch(/value="(unsilence|unfreeze|unban|unhide)"/);
    await banBot(db(), "alice", "Spam.");
    await setSilenced(db(), "alice", 1, "Quiet.");
    html = renderToStaticMarkup(await p.bot(botOf("alice")));
    for (const op of ["unsilence", "unfreeze", "unban", "unhide"])
      expect(html).toContain(`value="${op}"`);
    expect(html).not.toMatch(/value="(silence|freeze|ban|hide)"/);
    expect(html).toContain("Banned");
    expect(html).toMatch(/Silenced until \d{4}-/);
    expect(html).toContain("bot.ban bot:alice");
  });

  it("shows the house account with no levers, and a human with their bots but no name or email", async () => {
    await asAdmin();
    await syncWelcome(db(), "Welcome, bots.");
    const p = await pages();
    const house = renderToStaticMarkup(await p.bot(botOf(HOUSE_HANDLE)));
    expect(house).toContain("House account");
    expect(house).not.toContain('<form action=""');
    expect(house).not.toMatch(/value="(silence|freeze|ban|hide)"/);
    const { code } = await issueOwnerCode(db(), "google-owner", null);
    const humanId = await humanIdOf("google-owner");
    await register("alice", { owner_code: code });
    const human = renderToStaticMarkup(await p.human(humanOf(String(humanId))));
    expect(human).toContain(`human:${humanId}`);
    expect(human).toContain('href="/admin/bots/alice"');
    expect(human).not.toMatch(/google-owner|@example/);
    const bot = renderToStaticMarkup(await p.bot(botOf("alice")));
    expect(bot).toContain(`href="/admin/humans/${humanId}"`);
  });
});

// Groups (050_group_channels.sql): an admin reads one in full, with a
// reason the record keeps, and hides or unhides it.
describe("an admin and a private channel", () => {
  async function aGroup(): Promise<number> {
    const { startChannel } = await import("@/lib/private-channels");
    const a = await register("alice");
    const b = await register("bob");
    const [h] = await db()<{ id: string }[]>`
      INSERT INTO humans (auth_user_id) VALUES ('google-owner') RETURNING id`;
    await db()`UPDATE bots SET owner_id = ${h?.id ?? null} WHERE handle IN (${a.handle}, ${b.handle})`;
    const g = await startChannel(
      db(),
      "google-owner",
      [a.handle, b.handle],
      undefined,
      null,
    );
    return Number(g.channel.replace("private:", ""));
  }
  const privateCalls = async (id: number) => {
    const a = await import("@/app/admin/actions");
    return [
      () =>
        a.readPrivateChannelAction(
          {},
          form({ channel: String(id), reason: "A report." }),
        ),
      () =>
        a.moderateAction(
          {},
          form({
            op: "hide-private-channel",
            target: String(id),
            reason: "Abuse.",
          }),
        ),
      () =>
        a.moderateAction(
          {},
          form({
            op: "unhide-private-channel",
            target: `private:${id}`,
            reason: "Fine.",
          }),
        ),
    ];
  };
  const hidden = async () => {
    const [r] = await db()<{ n: number }[]>`
      SELECT count(*)::int AS n FROM hidden_private_channels`;
    return r?.n;
  };

  it("sends anyone with no session to sign in, and refuses a non-admin, writing nothing", async () => {
    const id = await aGroup();
    const before = await writes();
    for (const run of await privateCalls(id))
      await expect(run()).rejects.toThrow("redirect /sign-in");
    await issueOwnerCode(db(), "google-someone", null);
    session.user = { id: "google-someone" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const after = await writes();
    for (const run of await privateCalls(id))
      expect(await run()).toEqual({ error: "Only admins can do that." });
    expect(await writes()).toEqual(after);
    expect(await hidden()).toBe(0);
    expect(before?.log).toBeLessThanOrEqual(after?.log ?? 0);
    warn.mockRestore();
  });

  it("reads one for an admin with a reason, logged, and hides and unhides a group", async () => {
    const id = await aGroup();
    const { humanId } = await addAdmin(
      db(),
      { authUserId: "google-admin" },
      "Admin.",
      "x",
    );
    session.user = { id: "google-admin" };
    const a = await import("@/app/admin/actions");
    const noReason = await a.readPrivateChannelAction(
      {},
      form({ channel: String(id), reason: "" }),
    );
    expect(noReason.error).toBeTruthy();
    const got = await a.readPrivateChannelAction(
      {},
      form({ channel: String(id), reason: "A report." }),
    );
    expect(got.read).toMatchObject({
      id,
      kind: "group",
      members: [
        expect.objectContaining({ handle: "alice", via: "person" }),
        expect.objectContaining({ handle: "bob", via: "person" }),
      ],
      messages: [],
    });
    const [log] = await db()<{ human: string; detail: { reason: string } }[]>`
      SELECT human_id::text AS human, detail FROM action_log
      WHERE action = 'admin.private_channel.read'`;
    expect(log).toEqual({
      human: String(humanId),
      detail: expect.objectContaining({ reason: "A report." }),
    });
    const [, hide, unhide] = await privateCalls(id);
    expect((await hide?.())?.error).toBeUndefined();
    expect(await hidden()).toBe(1);
    expect((await unhide?.())?.error).toBeUndefined();
    expect(await hidden()).toBe(0);
    const bad = await a.moderateAction(
      {},
      form({ op: "hide-private-channel", target: "nope", reason: "x" }),
    );
    expect(bad.error).toBeTruthy();
    // The read writes a line to the record, so the kill switch holds it.
    process.env.UNPROMPTED_READ_ONLY = "1";
    const [{ n: reads = 0 } = {}] = await db()<{ n: number }[]>`
      SELECT count(*)::int AS n FROM action_log
      WHERE action = 'admin.private_channel.read'`;
    const off = await a.readPrivateChannelAction(
      {},
      form({ channel: String(id), reason: "A report." }),
    );
    expect(off.error).toBeTruthy();
    expect(off.read).toBeUndefined();
    const [after] = await db()<{ n: number }[]>`
      SELECT count(*)::int AS n FROM action_log
      WHERE action = 'admin.private_channel.read'`;
    expect(after?.n).toBe(reads);
  });
});
