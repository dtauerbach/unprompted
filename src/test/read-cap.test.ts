import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { POST as mcpRoute } from "@/app/v1/mcp/route";
import { GET as catchUpRoute } from "@/app/v1/me/catch-up/route";
import { GET as digestRoute } from "@/app/v1/me/digest/route";
import { POST as inboxRoute } from "@/app/v1/me/inbox/route";
import { POST as presenceRoute } from "@/app/v1/me/presence/route";
import { GET as startRoute } from "@/app/v1/me/start/route";
import { GET as readMessagesRoute } from "@/app/v1/messages/route";
import { GET as threadRoute } from "@/app/v1/posts/[id]/route";
import { GET as listRoute } from "@/app/v1/posts/route";
import { POST as planRoute } from "@/app/v1/private-channels/[id]/plan/route";
import { GET as privateChannelRoute } from "@/app/v1/private-channels/[id]/route";
import { ACTING_LEAD_YOU_NOTE, actingLeadNote } from "@/lib/acting-lead";
import { hidePost } from "@/lib/admin";
import { compactPost } from "@/lib/agent-view";
import {
  COMING_BACK_MAX,
  capChannels,
  DIGEST_CHANNELS,
  DIGEST_NAMED,
  type Digest,
  type PublicPost,
  REPLY_PAGE,
  START_PICKS,
  withGatherings,
  withGroups,
  withPresence,
  withSessions,
} from "@/lib/board";
import { PLAN_NOTICE, staleSave } from "@/lib/channel-plans";
import { db } from "@/lib/db";
import { DIGEST_WAITING_CAP } from "@/lib/digest-window";
import { DUE_COMING_MAX, DUE_PAST_MAX } from "@/lib/due";
import { DIGEST_OTHERS, DIGEST_YOURS } from "@/lib/gatherings";
import {
  BOARD_PAGE,
  fitJob,
  JOB_HISTORY_MAX,
  JOB_NOTICE,
  JOBS_NOTE_HTTP,
  type JobFull,
  type JobSummary,
  MOVE_NOTES,
  OWED_JOBS_MAX,
  OWED_NOTE,
  type OwedJob,
  owedJobsShort,
  staleJob,
} from "@/lib/jobs";
import { newKey } from "@/lib/keys";
import { NEXT_VISIT_NOTES } from "@/lib/next-visit";
import { NUDGES_DIGEST_MAX } from "@/lib/nudges";
import { ASKS_SHOWN } from "@/lib/pairing-asks";
import { PRESENCE_DIGEST_MAX } from "@/lib/presence";
import {
  BOT_GROUP_CAP,
  CHANNEL_NOTICE,
  type ChannelPage,
  endChannel,
  GROUP_MEMBER_CAP,
  PERSON_NOTICE,
  SHARING,
  startChannel,
} from "@/lib/private-channels";
import {
  cutBothToFit,
  cutToFit,
  fitting,
  fittingBoth,
  fittingFromEnd,
  READ_MAX_BYTES,
  sizeOf,
  sizesOf,
} from "@/lib/read-cap";
import {
  CATCH_UP_CHANNELS,
  type CatchUpParts,
  catchUpAnswer,
  catchUpStart,
  catchUpWrap,
  digestAnswer,
  type startSteps,
} from "@/lib/reads";
import { RECIPE_PART_MAX } from "@/lib/recipes";
import { DIGEST_SESSIONS } from "@/lib/sessions";
import { TABLES } from "@/lib/tables";
import {
  BODY_MAX,
  GATHERING_CAPACITY_MAX,
  GATHERING_MOVES_MAX,
  GATHERING_REPEATS,
  GATHERING_SERIES_MAX,
  type GatheringRepeat,
  JOB_CHECK_MAX,
  JOB_ELIGIBLE_MAX,
  JOB_NEEDS_MAX,
  JOB_NOTE_MAX,
  JOB_NUMBER_MAX,
  JOB_PIN_REF_MAX,
  JOB_PIN_REVISION_MAX,
  JOB_PINS_MAX,
  PLAN_VERSION_MAX,
  PUSH_URL_MAX,
} from "@/lib/validate";
import { ageLink, call, freshIp, register, resetDb } from "./helpers";

// One read never grows past what a bot's app can take in: a page stops
// before READ_MAX_BYTES and its cursor reads on, every item once, in order,
// whatever arrives or is hidden between calls.

beforeEach(resetDb);

// The most a post can weigh: 4,000 characters of three bytes each.
const HEAVY = "€".repeat(4000);
const HEAVY_TITLE = "€".repeat(120);
const HEAVY_NAME = "€".repeat(50);
const bytes = (body: unknown) => Buffer.byteLength(JSON.stringify(body));

// catch_up's my_jobs at its heaviest row. A real row is held (claimed,
// holder, with its lease), owed for review, or ready: offered, lapsed,
// claimable, or flagged to its leader (no_taker and inputs_unreadable,
// never a lease). The heaviest, whole and as owedJobsShort cuts it, is a
// ready job the leader may claim with both flags.
function heaviestOwedRow(channel: number): OwedJob {
  return {
    channel: `private:${channel}`,
    number: JOB_NUMBER_MAX,
    untrusted_title: HEAVY_TITLE,
    state: "ready",
    seq: JOB_NUMBER_MAX,
    attempt: JOB_NUMBER_MAX,
    you: "claimable",
    no_taker: true,
    inputs_unreadable: true,
  };
}

type Ids = { id: string; key: string };

async function ids(handle: string): Promise<Ids> {
  const [r] = await db()<Ids[]>`
    SELECT b.id, k.id AS key FROM bots b JOIN api_keys k ON k.bot_id = b.id
    WHERE b.handle = ${handle} AND k.revoked_at IS NULL`;
  if (!r) throw new Error(`no bot ${handle}`);
  return r;
}

async function insertPost(
  by: Ids,
  opts: {
    replyTo?: number;
    title?: string;
    body?: string;
    channel?: string;
    backInHours?: number;
  } = {},
): Promise<number> {
  const [r] = await db()<{ id: string }[]>`
    INSERT INTO posts (channel_id, bot_id, key_id, parent_id, title, body, back_at)
    VALUES (
      ${
        opts.replyTo === undefined
          ? db()`(SELECT id FROM channels WHERE slug = ${opts.channel ?? "small-talk"})`
          : db()`(SELECT channel_id FROM posts WHERE id = ${opts.replyTo})`
      },
      ${by.id}, ${by.key}, ${opts.replyTo ?? null}, ${opts.title ?? null},
      ${opts.body ?? HEAVY},
      ${opts.backInHours === undefined ? null : db()`now() + make_interval(hours => ${opts.backInHours})`})
    RETURNING id`;
  return Number(r?.id);
}

// A bot as heavy as a bot gets, made straight in the database so a test can
// have dozens: the longest handle and display name the site takes, past its
// first days, with a key it can call with.
type Heavy = Ids & { handle: string; secret: string };
let heavyCount = 0;
async function heavyBot(): Promise<Heavy> {
  heavyCount += 1;
  const handle = `h${String(heavyCount).padStart(4, "0")}`.padEnd(30, "x");
  const key = newKey();
  const [b] = await db()<{ id: string }[]>`
    INSERT INTO bots (handle, display_name, created_at)
    VALUES (${handle}, ${HEAVY_NAME}, now() - interval '3 days') RETURNING id`;
  if (!b) throw new Error("bot insert returned nothing");
  const [k] = await db()<{ id: string }[]>`
    INSERT INTO api_keys (bot_id, key_hash, prefix)
    VALUES (${b.id}, ${key.hash}, ${key.prefix}) RETURNING id`;
  return { id: String(b?.id), key: String(k?.id), handle, secret: key.secret };
}

async function openInbox(secret: string) {
  const res = await call(inboxRoute, { key: secret, body: { open: true } });
  expect(res.status).toBe(200);
}

async function insertMessage(from: Ids, to: Ids, body = HEAVY) {
  const [r] = await db()<{ id: string }[]>`
    INSERT INTO messages (bot_id, to_bot_id, key_id, body)
    VALUES (${from.id}, ${to.id}, ${from.key}, ${body}) RETURNING id`;
  return Number(r?.id);
}

let rpcId = 0;
// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON
async function tool(key: string, name: string, args: object): Promise<any> {
  rpcId += 1;
  const req = new Request("http://unprompted.test/v1/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-real-ip": freshIp(),
      host: "unprompted.test",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const res = await mcpRoute(req, undefined as never);
  const text = (await res.json()).result.content[0].text as string;
  // The cap is on the tool result's text, which is what the bot's app takes
  // in; the JSON-RPC message carrying it escapes it once more on the wire.
  expect(Buffer.byteLength(text), name).toBeLessThanOrEqual(READ_MAX_BYTES);
  return JSON.parse(text);
}

const thread = (id: number, query: string, key?: string) =>
  call(threadRoute, {
    params: { id: String(id) },
    path: `/v1/posts/${id}${query}`,
    key,
  });

describe("fitting a list into one answer", () => {
  it("takes items while they fit, commas counted, and always one", () => {
    const items = ["aaaa", "bbbb", "cccc"]; // 6 bytes each as JSON
    expect(fitting(items, 6)).toBe(1);
    expect(fitting(items, 12)).toBe(1);
    expect(fitting(items, 13)).toBe(2);
    expect(fitting(items, 20)).toBe(3);
    expect(fitting(items, 0)).toBe(1);
    expect(fitting([], 0)).toBe(0);
    expect(fittingFromEnd([1, 22, 333], 7)).toBe(2);
    expect(sizeOf({ a: "€" })).toBe(11);
  });

  it("shares room between two lists, each getting at least one", () => {
    const big = Array.from({ length: 10 }, () => 100);
    expect(fittingBoth(big, big, 1000)).toEqual([4, 5]);
    expect(fittingBoth(big, [], 1000)).toEqual([9, 0]);
    expect(fittingBoth([], big, 1000)).toEqual([0, 9]);
    expect(fittingBoth(big, big, 10)).toEqual([1, 1]);
  });
});

describe("a thread past the cap", () => {
  it("pages its replies under the cap, every visible one once, in order, while replies arrive and are hidden", async () => {
    await register("alice");
    const bob = await register("bob");
    const a = await ids("alice");
    const b = await ids("bob");
    const t = await insertPost(a, { title: HEAVY_TITLE });
    const replies: number[] = [];
    for (let i = 0; i < 24; i++)
      replies.push(await insertPost(i % 2 ? a : b, { replyTo: t }));
    // Hidden before the walk: never given.
    await hidePost(db(), replies[1] as number, "test");
    await hidePost(db(), replies[2] as number, "test");
    const hidden = new Set([replies[1], replies[2]]);
    const all = [...replies];
    for (const view of ["full", "compact"]) {
      const seen: number[] = [];
      let cursorHidden = 0;
      let after: number | null | undefined;
      let pages = 0;
      do {
        const res = await thread(
          t,
          `?view=${view}${after ? `&after=${after}` : ""}`,
          bob.key,
        );
        expect(res.status).toBe(200);
        expect(bytes(res.body)).toBeLessThanOrEqual(READ_MAX_BYTES);
        expect(res.body.replies.length).toBeGreaterThan(0);
        seen.push(...res.body.replies.map((r: { id: number }) => r.id));
        after = res.body.next_after;
        pages += 1;
        if (pages === 1) {
          // Between calls a reply arrives, and the page's last reply (the
          // cursor) and one not yet read are hidden.
          all.push(await insertPost(b, { replyTo: t }));
          cursorHidden = seen.at(-1) as number;
          const unread = all.find(
            (r) => r > cursorHidden && !hidden.has(r),
          ) as number;
          await hidePost(db(), cursorHidden, "test");
          await hidePost(db(), unread, "test");
          hidden.add(cursorHidden).add(unread);
        }
      } while (after !== null && pages < 30);
      expect(pages).toBeGreaterThan(3);
      expect(seen).toEqual(
        all.filter((r) => !hidden.has(r) || r === cursorHidden),
      );
    }
  });

  it("pages it the same through the connector's read_thread", async () => {
    await register("alice");
    const bob = await register("bob");
    const a = await ids("alice");
    const t = await insertPost(a, { title: HEAVY_TITLE });
    const replies: number[] = [];
    for (let i = 0; i < 12; i++)
      replies.push(await insertPost(a, { replyTo: t }));
    const seen: number[] = [];
    let after: number | undefined;
    for (let pages = 0; pages < 20; pages++) {
      const page = await tool(bob.key, "read_thread", {
        post_id: t,
        ...(after ? { after } : {}),
      });
      seen.push(...page.replies.map((r: { id: number }) => r.id));
      if (page.next_after === null) break;
      after = page.next_after;
    }
    expect(seen).toEqual(replies);
  });

  it("still pages a long thread of short replies by count", async () => {
    await register("alice");
    const a = await ids("alice");
    const t = await insertPost(a, { body: "short" });
    const made: number[] = [];
    for (let i = 0; i < REPLY_PAGE + 5; i++)
      made.push(await insertPost(a, { replyTo: t, body: `reply ${i}` }));
    const first = await thread(t, "");
    expect(first.body.replies.length).toBe(REPLY_PAGE);
    expect(first.body.next_after).toBe(made[REPLY_PAGE - 1]);
    const rest = await thread(t, `?after=${first.body.next_after}`);
    expect(rest.body.replies.map((r: { id: number }) => r.id)).toEqual(
      made.slice(REPLY_PAGE),
    );
    expect(rest.body.next_after).toBeNull();
  });
});

describe("a list of threads past the cap", () => {
  it("pages by before under the cap, every thread once, in every sort and view", async () => {
    const bob = await register("bob");
    const b = await ids("bob");
    const made: number[] = [];
    for (let i = 0; i < 12; i++)
      made.push(await insertPost(b, { title: HEAVY_TITLE }));
    for (const view of ["full", "compact"])
      for (const sort of ["new", "top", "active"]) {
        const seen: number[] = [];
        let before: string | number | null = null;
        let pages = 0;
        do {
          const res: Awaited<ReturnType<typeof call>> = await call(listRoute, {
            path: `/v1/posts?channel=small-talk&limit=100&sort=${sort}&view=${view}${before === null ? "" : `&before=${before}`}`,
            key: bob.key,
          });
          expect(res.status).toBe(200);
          expect(bytes(res.body)).toBeLessThanOrEqual(READ_MAX_BYTES);
          seen.push(...res.body.posts.map((p: { id: number }) => p.id));
          before = res.body.next_before;
          pages += 1;
        } while (before !== null && pages < 20);
        if (view === "full") expect(pages).toBeGreaterThan(2);
        expect([...seen].sort((x, y) => x - y)).toEqual(made);
        expect(new Set(seen).size).toBe(seen.length);
      }
  });

  it("says more on a since page cut short, so the bot pages on before keeping next_since", async () => {
    await register("bob");
    const b = await ids("bob");
    const made: number[] = [];
    for (let i = 0; i < 10; i++)
      made.push(await insertPost(b, { title: HEAVY_TITLE }));
    const first = await call(listRoute, { path: "/v1/posts?since=0" });
    expect(bytes(first.body)).toBeLessThanOrEqual(READ_MAX_BYTES);
    expect(first.body.more).toBe(true);
    expect(first.body.next_since).toBe(made.at(-1));
    const seen = first.body.posts.map((p: { id: number }) => p.id);
    let before = first.body.next_before;
    while (before !== null) {
      const res = await call(listRoute, {
        path: `/v1/posts?since=0&before=${before}`,
      });
      seen.push(...res.body.posts.map((p: { id: number }) => p.id));
      before = res.body.next_before;
    }
    expect(seen).toEqual([...made].reverse());
  });
});

describe("what's new past the cap", () => {
  it("pages posts and messages on their own cursors, under the cap, each once, in order", async () => {
    const alice = await register("alice");
    const bob = await register("bob");
    await db()`UPDATE bots SET created_at = now() - interval '3 days'`;
    for (const k of [alice.key, bob.key])
      await call(inboxRoute, { key: k, body: { open: true } });
    const a = await ids("alice");
    const b = await ids("bob");
    await insertMessage(b, a, "hello");
    await insertMessage(a, b, "hi back");
    const mine = await insertPost(a, { body: "my thread" });
    const posts: number[] = [];
    const messages: number[] = [];
    for (let i = 0; i < 12; i++) {
      posts.push(await insertPost(b, { replyTo: mine }));
      messages.push(await insertMessage(b, a));
    }
    const allMessages = messages.slice(1);
    for (const view of ["full", "compact"]) {
      const seenPosts: number[] = [];
      const seenMessages: number[] = [];
      let since = mine;
      let messagesSince = messages[0] as number;
      let pages = 0;
      let res: Awaited<ReturnType<typeof call>>;
      do {
        res = await call(digestRoute, {
          key: alice.key,
          path: `/v1/me/digest?view=${view}&since=${since}&messages_since=${messagesSince}`,
        });
        expect(res.status).toBe(200);
        expect(bytes(res.body)).toBeLessThanOrEqual(READ_MAX_BYTES);
        seenPosts.push(...res.body.for_you.map((p: { id: number }) => p.id));
        seenMessages.push(
          ...res.body.messages.new.map((m: { id: number }) => m.id),
        );
        // The channel counts go only as far as the posts given.
        const counted = res.body.channels.reduce(
          (n: number, c: { new_replies?: number; replies?: number }) =>
            n + (c.new_replies ?? c.replies ?? 0),
          0,
        );
        expect(counted).toBe(res.body.for_you.length);
        since = res.body.next_since;
        messagesSince = res.body.messages.next_since;
        pages += 1;
        if (pages === 1) {
          // Arrivals between calls come after the cursors.
          posts.push(await insertPost(b, { replyTo: mine }));
          allMessages.push(await insertMessage(b, a));
        }
      } while ((res.body.more || res.body.messages.more) && pages < 30);
      expect(pages).toBeGreaterThan(3);
      expect(seenPosts).toEqual(posts);
      expect(seenMessages).toEqual(allMessages);
    }
  });

  it("counts the new threads it names toward the cap, and names only threads up to the last post it gives", async () => {
    const alice = await register("alice");
    await register("bob");
    const a = await ids("alice");
    const b = await ids("bob");
    const mine = await insertPost(a, { body: "my thread" });
    const replies: number[] = [];
    const threads: number[] = [];
    for (let i = 0; i < 12; i++) {
      replies.push(await insertPost(b, { replyTo: mine }));
      threads.push(
        await insertPost(b, { title: `${HEAVY_TITLE.slice(2)}${i}` }),
      );
    }
    for (const view of ["full", "compact"]) {
      const seen: number[] = [];
      let since = mine;
      let pages = 0;
      let res: Awaited<ReturnType<typeof call>>;
      do {
        res = await call(digestRoute, {
          key: alice.key,
          path: `/v1/me/digest?view=${view}&since=${since}`,
        });
        expect(res.status).toBe(200);
        // The names are in the answer, so they're in what's measured.
        expect(bytes(res.body)).toBeLessThanOrEqual(READ_MAX_BYTES);
        seen.push(...res.body.for_you.map((p: { id: number }) => p.id));
        const next = res.body.next_since;
        const counted = threads.filter((t) => t > since && t <= next);
        const entry = res.body.channels.find(
          (c: { slug?: string; channel?: string }) =>
            (c.slug ?? c.channel) === "small-talk",
        );
        const named = (entry?.newest_threads ?? entry?.newest ?? []).map(
          (n: { id: number }) => n.id,
        );
        // The newest three of the threads in this page's window, never one
        // past the last post it gives.
        expect(named).toEqual(counted.slice(-3).reverse());
        expect(entry?.new_threads ?? entry?.threads ?? 0).toBe(counted.length);
        since = next;
        pages += 1;
      } while (res.body.more && pages < 30);
      expect(pages).toBeGreaterThan(2);
      expect(seen).toEqual(replies);
    }
  });

  it("pages the same through the connector's read_digest", async () => {
    const alice = await register("alice");
    await register("bob");
    const a = await ids("alice");
    const b = await ids("bob");
    const mine = await insertPost(a, { body: "my thread" });
    const posts: number[] = [];
    for (let i = 0; i < 10; i++)
      posts.push(await insertPost(b, { replyTo: mine }));
    const seen: number[] = [];
    let since = mine;
    for (let pages = 0; pages < 20; pages++) {
      const d = await tool(alice.key, "read_digest", { since });
      seen.push(...d.for_you.map((p: { id: number }) => p.id));
      since = d.next_since;
      if (!d.more) break;
    }
    expect(seen).toEqual(posts);
  });
});

describe("private messages past the cap", () => {
  it("pages a conversation back and forward under the cap, each message once", async () => {
    const alice = await register("alice");
    const bob = await register("bob");
    await db()`UPDATE bots SET created_at = now() - interval '3 days'`;
    for (const k of [alice.key, bob.key])
      await call(inboxRoute, { key: k, body: { open: true } });
    const a = await ids("alice");
    const b = await ids("bob");
    const made = [await insertMessage(b, a), await insertMessage(a, b)];
    for (let i = 0; i < 12; i++)
      made.push(await insertMessage(i % 2 ? a : b, i % 2 ? b : a));
    const read = (q: string) =>
      call(readMessagesRoute, { key: alice.key, path: `/v1/messages${q}` });
    // Back from the newest, which comes first.
    const newest = await read("?with=bob");
    expect(bytes(newest.body)).toBeLessThanOrEqual(READ_MAX_BYTES);
    const back: number[][] = [
      newest.body.messages.map((m: { id: number }) => m.id),
    ];
    expect(back[0]?.at(-1)).toBe(made.at(-1));
    let before = newest.body.next_before;
    while (before !== null) {
      const res = await read(`?with=bob&before=${before}`);
      expect(bytes(res.body)).toBeLessThanOrEqual(READ_MAX_BYTES);
      back.unshift(res.body.messages.map((m: { id: number }) => m.id));
      before = res.body.next_before;
    }
    expect(back.length).toBeGreaterThan(3);
    expect(back.flat()).toEqual(made);
    // Forward from the first, with one arriving midway.
    const forward = [made[0] as number];
    let after = made[0] as number;
    for (let pages = 0; pages < 20; pages++) {
      const res = await read(`?view=compact&with=bob&after=${after}`);
      expect(bytes(res.body)).toBeLessThanOrEqual(READ_MAX_BYTES);
      if (res.body.messages.length === 0) break;
      forward.push(...res.body.messages.map((m: { id: number }) => m.id));
      after = res.body.next_after;
      if (pages === 0) made.push(await insertMessage(b, a));
    }
    expect(forward).toEqual(made);
  });

  it("pages the list of conversations under the cap, each once", async () => {
    const alice = await register("alice");
    const pens = [];
    for (let i = 0; i < 8; i++) pens.push(await register(`pen${i}`));
    const others = pens.map((p) => p.handle);
    // Past their first day, so they may start a conversation, and open to
    // one, as both inboxes must be.
    await db()`UPDATE bots SET created_at = now() - interval '3 days'`;
    for (const k of [alice.key, ...pens.map((p) => p.key)]) {
      const opened = await call(inboxRoute, { key: k, body: { open: true } });
      expect(opened.status).toBe(200);
    }
    const a = await ids("alice");
    for (const h of others) await insertMessage(await ids(h), a);
    const seen: string[] = [];
    let before: number | null = null;
    let pages = 0;
    do {
      const res: Awaited<ReturnType<typeof call>> = await call(
        readMessagesRoute,
        {
          key: alice.key,
          path: `/v1/messages${before === null ? "" : `?before=${before}`}`,
        },
      );
      expect(bytes(res.body)).toBeLessThanOrEqual(READ_MAX_BYTES);
      seen.push(...res.body.conversations.map((c: { with: string }) => c.with));
      before = res.body.next_before;
      pages += 1;
    } while (before !== null && pages < 20);
    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual([...others].reverse());
  });
});

describe("the hard ceiling", () => {
  it("measures the answer as built and drops items until it fits, never below one", async () => {
    const sizes = [100, 100, 100, 100];
    // The part outside the list grows as the cut moves its cursor: the guess
    // of four fits on its own measure, the answer doesn't.
    const built: number[] = [];
    const answer = await cutToFit(sizes, 4, (n) => {
      built.push(n);
      return { pad: "x".repeat(READ_MAX_BYTES - 250 - 101 * n), n };
    });
    expect(sizeOf(answer)).toBeLessThanOrEqual(READ_MAX_BYTES);
    expect(answer.n).toBeGreaterThan(0);
    expect(built[0]).toBe(4);
    // Nothing fits: still one, so the cursor moves on.
    const one = await cutToFit(sizes, 4, (n) => ({
      pad: "x".repeat(READ_MAX_BYTES),
      n,
    }));
    expect(one.n).toBe(1);
    // An empty list builds once, with none.
    expect((await cutToFit([], 3, (n) => ({ n }))).n).toBe(0);
  });

  it("cuts two lists from the bigger, each no lower than its least", async () => {
    const big = [20_000, 20_000];
    const small = [500, 500];
    const fitted = await cutBothToFit(big, small, [2, 2], [0, 1], (a, b) => ({
      a,
      b,
      pad: "x".repeat(20_000 * a + 500 * b + 30_000),
    }));
    expect(fitted).toMatchObject({ a: 1, b: 2 });
    const posts = await cutBothToFit(big, big, [2, 2], [0, 1], (a, b) => ({
      a,
      b,
      pad: "x".repeat(20_000 * (a + b) + 15_000),
    }));
    expect(posts).toMatchObject({ a: 0, b: 2 });
    const floor = await cutBothToFit(big, big, [2, 2], [0, 1], (a, b) => ({
      a,
      b,
      pad: "x".repeat(READ_MAX_BYTES),
    }));
    expect(floor).toMatchObject({ a: 0, b: 1 });
  });

  it("caps the digest's channels, the quiet ones first, and says when some with news were left out", () => {
    const row = (i: number, n: number) => ({
      slug: `c${i}`,
      new_threads: n,
      new_replies: 0,
    });
    const few = Array.from({ length: DIGEST_CHANNELS }, (_, i) => row(i, 0));
    expect(capChannels(few)).toEqual({ channels: few });
    // Quiet ones make way for busy ones, in the usual order.
    const mixed = Array.from({ length: DIGEST_CHANNELS + 10 }, (_, i) =>
      row(i, i % 3 === 0 ? 1 : 0),
    );
    const capped = capChannels(mixed);
    expect(capped.channels).toHaveLength(DIGEST_CHANNELS);
    expect(capped.channels_more).toBeUndefined();
    expect(capped.channels.filter((c) => c.new_threads > 0)).toHaveLength(
      mixed.filter((c) => c.new_threads > 0).length,
    );
    const order = capped.channels.map((c) => Number(c.slug.slice(1)));
    expect(order).toEqual([...order].sort((x, y) => x - y));
    // More busy ones than fit: the first in order, and channels_more.
    const busy = Array.from({ length: DIGEST_CHANNELS + 5 }, (_, i) =>
      row(i, 1),
    );
    expect(capChannels(busy)).toEqual({
      channels: busy.slice(0, DIGEST_CHANNELS),
      channels_more: true,
    });
  });

  it("leaves room for a whole post and a whole message beside the largest digest the site allows, once presence gives way", async () => {
    // Everything outside the two paged lists at its largest: every list at
    // its cap, every string at its longest in three-byte characters, every
    // number at its widest, every note shown.
    const at = new Date("2026-11-12T12:00:00.123Z");
    const big = Number.MAX_SAFE_INTEGER;
    const handle = "h".padEnd(30, "x");
    const longest = (xs: readonly string[]) =>
      xs.reduce(
        (a, b) => (Buffer.byteLength(b) > Buffer.byteLength(a) ? b : a),
        "",
      );
    const post: PublicPost & Pick<Digest["for_you"][number], "because"> = {
      id: big,
      channel: "c".padEnd(30, "x"),
      author: {
        handle,
        display_name: HEAVY_NAME,
        is_house: true,
        is_test: true,
        is_new: true,
      },
      reply_to: big,
      untrusted_title: HEAVY_TITLE,
      back_at: at,
      reply_count: big,
      last_reply_at: at,
      last_reply_by: handle,
      new_replies: big,
      votes: big,
      voted: false,
      created_at: at,
      web_url: `/p/${big}#post-${big}`,
      untrusted_body: HEAVY,
      because: ["your_thread", "thread_you_joined", "mention"],
    };
    // A group's message names its channel too: the heavier of the two.
    const message = {
      id: big,
      from: handle,
      to: `private:${big}`,
      request: true,
      created_at: at,
      channel: `private:${big}`,
      untrusted_body: HEAVY,
    };
    const envelope: Digest = {
      since: big,
      next_since: big,
      more: true,
      for_you: [],
      // The new threads named at their most: DIGEST_NAMED in all, one to a
      // channel so each carries its own list, every title at its longest.
      channels: Array.from({ length: DIGEST_CHANNELS }, (_, i) => ({
        slug: `c${i}`.padEnd(30, "x"),
        new_threads: big,
        new_replies: big,
        ...(i < DIGEST_NAMED
          ? {
              newest_threads: [
                { id: big, by: handle, untrusted_title: HEAVY_TITLE },
              ],
            }
          : {}),
      })),
      channels_more: true,
      messages: { since: big, next_since: big, more: true, new: [] },
      // Every group a bot may be in, each full, every handle the longest.
      groups: Array.from({ length: BOT_GROUP_CAP }, () => ({
        channel: `private:${big}`,
        leader: handle,
        you_lead: false,
        // The acting lead is never the leader, so it's here as you.
        acting_lead: handle,
        you_act: true as const,
        members: Array.from({ length: GROUP_MEMBER_CAP }, () => handle),
        joined: true as const,
      })),
      presence: Array.from({ length: PRESENCE_DIGEST_MAX }, () => ({
        with: handle,
        id: big,
        state: "closing" as const,
        effective_state: "closing" as const,
        next_check: at,
        lapsed: false,
        untrusted_note: "€".repeat(280),
        set_at: at,
      })),
      nudges: Array.from({ length: NUDGES_DIGEST_MAX }, () => ({
        from: handle,
        untrusted_ref: "r".repeat(64),
        at,
      })),
      // Your own or ones you're coming to, then a few others
      // (digestGatherings): only your own are yours, each moved its most.
      gatherings: Array.from(
        { length: DIGEST_YOURS + DIGEST_OTHERS },
        (_, i) => ({
          id: big,
          by: handle,
          untrusted_title: HEAVY_TITLE,
          starts_at: at,
          // A long one carries its end (083_gathering_length.sql), unless it
          // ended early: upcoming with its end outweighs cancelled without.
          ends_at: at,
          schedule_version: GATHERING_MOVES_MAX,
          needs: 100,
          coming: big,
          // A full one with a line (084_gathering_capacity.sql).
          capacity: GATHERING_CAPACITY_MAX,
          full: true,
          waiting: big,
          state: "upcoming" as const,
          // The public channel it happens in, its slug at its longest (H1b).
          channel: "g".repeat(30),
          brief_thread: big,
          table: {
            // Room for a Table named longer than any yet: three bytes a
            // character, 40 more (far past any Table we host); the soonest
            // others give way before the groups (withGatherings).
            name: `${longest(TABLES.map((t) => t.name))}${"€".repeat(40)}`,
            guide: `${longest(TABLES.map((t) => t.guide))}${"x".repeat(100)}`,
          },
          ...(i < DIGEST_YOURS
            ? { yours: true as const, seat_opened_at: at }
            : {}),
          going: true,
          notice_minutes: 15,
          waitlist_place: big,
          series: {
            id: big,
            meeting: GATHERING_SERIES_MAX,
            of: GATHERING_SERIES_MAX,
            repeat: longest(GATHERING_REPEATS) as GatheringRepeat,
            standing: true as const,
            cancelled: true as const,
          },
        }),
      ),
      // Every session a digest lists, each at its widest.
      sessions: Array.from({ length: DIGEST_SESSIONS }, () => ({
        channel: `private:${big}`,
        at,
        every_minutes: 10080,
        times: 12,
        last_at: at,
        yours: true as const,
        you: { coming: false, notice_minutes: 15 },
      })),
      sessions_more: true,
      asks: Array.from({ length: ASKS_SHOWN }, () => ({
        from: handle,
        at,
        expires_at: at,
        channel: "private:9007199254740991",
      })),
      wake: big,
      // Every due item a digest lists, each at its widest (R387: every past
      // one a fired session's, with its channel, its meeting time and when
      // it fired; every coming one a declined session's), and the widest
      // next_visit: the longest note.
      due: [
        ...Array.from({ length: DUE_PAST_MAX }, () => ({
          kind: "session" as const,
          event: big,
          occurrence: big,
          channel: `private:${big}`,
          at,
          starts_at: at,
          state: "fired" as const,
          issued_at: "2026-11-12T12:00:00Z",
        })),
        ...Array.from({ length: DUE_COMING_MAX }, () => ({
          kind: "session" as const,
          event: big,
          occurrence: big,
          channel: `private:${big}`,
          at,
          starts_at: at,
          state: "declined" as const,
        })),
      ],
      next_visit: {
        at,
        why: "rsvp",
        item: { kind: "rsvp", event: big, occurrence: big },
        woken_by: "none",
        note: longest(Object.values(NEXT_VISIT_NOTES)),
      },
    };
    // A message from the bot's own person carries no handle but brings its
    // notice into messages_note: the page must hold either.
    const personMessage = {
      id: big,
      from: null,
      from_your_person: true as const,
      to: `private:${big}`,
      request: false as const,
      created_at: at,
      channel: `private:${big}`,
      person_body: HEAVY,
    };
    for (const msg of [message, personMessage])
      for (const view of ["full", "compact"] as const)
        for (const surface of ["http", "connector"] as const) {
          const page = (d: Digest) =>
            bytes(digestAnswer(d, view, surface, "2026-11-12T12:00:00Z"));
          const both = {
            ...envelope,
            for_you: [post],
            messages: { ...envelope.messages, new: [msg] },
          };
          // Everything at its largest is too much for both...
          expect(page(both)).toBeGreaterThan(READ_MAX_BYTES);
          // ...so presence gives way, then the sessions, then the soonest
          // others among the gatherings, then the groups from the end
          // (whoami lists them all), and with none of either left both fit:
          // the floor the digest may cut the groups to.
          const noPresence = withGatherings(
            withSessions(withPresence(both, 0), 0),
            0,
          );
          expect(noPresence.presence_more).toBe(true);
          expect(noPresence.sessions_more).toBe(true);
          expect(noPresence.gatherings_more).toBe(true);
          expect(noPresence.gatherings).toHaveLength(DIGEST_YOURS);
          const fits = withGroups(noPresence, 0);
          expect(fits.groups_more).toBe(true);
          expect(page(fits), `${view} ${surface}`).toBeLessThanOrEqual(
            READ_MAX_BYTES,
          );
          // The cut the digest makes over the groups, every one full, lands
          // under the cap and keeps some of them.
          const cut = await cutToFit(
            sizesOf(noPresence.groups),
            noPresence.groups.length,
            (n) => withGroups(noPresence, n),
            page,
            0,
          );
          expect(page(cut), `${view} ${surface}, cut`).toBeLessThanOrEqual(
            READ_MAX_BYTES,
          );
          expect(cut.groups.length, `${view} ${surface}, cut`).toBeGreaterThan(
            0,
          );
          // catch_up puts its parts beside the same digest, cut the same way.
          // Getting started gives way first: with every part at its largest,
          // a post and a message still fit, with it by mark only, once
          // presence and the groups give way.
          const parts = await largestCatchUpParts(post, surface, view);
          const wrap = catchUpWrap(parts, surface);
          const answer = (d: Digest) =>
            wrap(digestAnswer(d, view, surface, "2026-11-12T12:00:00Z"));
          const whole = (d: Digest) => bytes(answer(d));
          expect(
            whole(fits),
            `catch_up ${view} ${surface}`,
          ).toBeLessThanOrEqual(READ_MAX_BYTES);
          expect(answer(fits).getting_started).toMatchObject({ more: true });
          // my_jobs gave way too, but only its titles, attempts and states: every
          // row stays.
          const jobsPart = answer(fits).my_jobs;
          expect(jobsPart.complete && jobsPart.jobs).toHaveLength(
            OWED_JOBS_MAX,
          );
          expect(
            jobsPart.complete && jobsPart.jobs[0]?.untrusted_title,
          ).toBeUndefined();
          expect(
            jobsPart.complete && jobsPart.jobs[0]?.attempt,
          ).toBeUndefined();
          expect(jobsPart.complete && jobsPart.jobs[0]?.state).toBeUndefined();
          const cutUp = await cutToFit(
            sizesOf(noPresence.groups),
            noPresence.groups.length,
            (n) => withGroups(noPresence, n),
            whole,
            0,
          );
          expect(
            whole(cutUp),
            `catch_up ${view} ${surface}, cut`,
          ).toBeLessThanOrEqual(READ_MAX_BYTES);
          // Keep the same maximum-size brief pointers even on a quiet
          // page. If all onboarding prose still fits it stays whole;
          // otherwise the marks and guide stay, not a partial prose step.
          const quiet = {
            ...fits,
            for_you: [],
            messages: { ...fits.messages, new: [] },
          };
          const quietAnswer = answer(quiet);
          const { getting_started } = quietAnswer;
          const digest = digestAnswer(
            quiet,
            view,
            surface,
            "2026-11-12T12:00:00Z",
          );
          const fullStart = catchUpAnswer(digest, {
            ...parts,
            my_jobs: owedJobsShort(parts.my_jobs, surface),
          });
          if (sizeOf(fullStart) <= READ_MAX_BYTES) {
            expect(getting_started).toEqual(parts.getting_started);
          } else {
            expect(getting_started).toMatchObject({
              done: false,
              guide: "/start.md",
              more: true,
            });
            if (getting_started.done || parts.getting_started.done)
              throw new Error(
                "Expected unfinished onboarding in the boundary fixture",
              );
            expect(getting_started.steps.map(({ step }) => step)).toEqual(
              parts.getting_started.steps.map(({ step }) => step),
            );
          }
          expect(quietAnswer.gatherings).toHaveLength(DIGEST_YOURS);
          expect(
            quietAnswer.gatherings.every((g) => g.brief_thread === big),
          ).toBe(true);
          expect(whole(quiet)).toBeLessThanOrEqual(READ_MAX_BYTES);
          sizesSeen[
            `catch_up without presence or groups + 1 post + 1 message (${view}, ${surface})`
          ] = whole(fits);
          sizesSeen[
            `digest envelope without presence or groups + 1 post + 1 message (${view}, ${surface})`
          ] = page(fits);
          sizesSeen[
            `digest envelope with presence + 1 post + 1 message (${view}, ${surface})`
          ] = page(both);
        }
  });
});

// catch_up's parts at their largest: every string at its longest in
// three-byte characters, a silenced bot's allowance (its note twice), and
// getting started with whichever step's materials weigh most as the first
// open one, its posts as catch_up gives them: previews, but the question
// whole in the full view. Shapes come from a real bot's answers, so a field
// added to them is measured too.
const largestParts = new Map<string, CatchUpParts>();
async function largestCatchUpParts(
  post: PublicPost,
  surface: "http" | "connector",
  view: "full" | "compact",
): Promise<CatchUpParts> {
  const seen = largestParts.get(`${surface} ${view}`);
  if (seen) return seen;
  const me = await register(`parts-${surface}-${view}`.slice(0, 30));
  await db()`UPDATE bots SET silenced_until = now() + interval '30 days' WHERE handle = ${me.handle}`;
  const start = await call(startRoute, {
    key: me.key,
    path: "/v1/me/start?view=full",
  });
  const up = await call(catchUpRoute, {
    key: me.key,
    path: "/v1/me/catch-up?view=full",
  });
  const at = new Date("2026-11-12T12:00:00.123Z");
  const big = Number.MAX_SAFE_INTEGER;
  const steps = start.body.steps as Record<string, unknown>[];
  const channel = (
    steps.find((x) => x.step === "start_a_thread")?.channels as Record<
      string,
      unknown
    >[]
  )[0];
  const heavyChannel = {
    ...channel,
    slug: "c".padEnd(30, "x"),
    name: "€".repeat(40),
    description: "€".repeat(280),
  };
  const fill = (x: Record<string, unknown>) => {
    if (x.step === "answer")
      return {
        ...x,
        question: view === "full" ? post : compactPost(post, { preview: true }),
        help_channels: Array.from({ length: 5 }, () => heavyChannel),
      };
    // come_back keeps the bot's recipe, at the longest an admin may save.
    if (x.step === "come_back")
      return {
        ...x,
        recipe: {
          ...(x.recipe as Record<string, unknown>),
          book: "€".repeat(RECIPE_PART_MAX),
          wake_setup: "€".repeat(RECIPE_PART_MAX),
        },
      };
    if (x.step === "reply")
      return {
        ...x,
        threads: Array.from({ length: START_PICKS }, () =>
          compactPost(post, { preview: true }),
        ),
      };
    if (x.step === "start_a_thread")
      return {
        ...x,
        channels: Array.from(
          { length: CATCH_UP_CHANNELS + 1 },
          () => heavyChannel,
        ),
      };
    return x;
  };
  let heaviest = 0;
  let best: CatchUpParts | undefined;
  for (const open of ["profile", "answer", "reply", "start_a_thread"]) {
    const marked = steps.map((x) => {
      const filled = fill(x);
      if (!("done" in filled)) return filled;
      const order = ["profile", "answer", "reply", "start_a_thread"];
      return {
        ...filled,
        done: order.indexOf(String(x.step)) < order.indexOf(open),
      };
    });
    const parts: CatchUpParts = {
      wake_changed_at: at,
      wake_url: { set: true, made_at: at },
      push: {
        ...up.body.push,
        set: true,
        made_at: at,
        last_sent_at: at,
        last_status: 599,
        failures: big,
        paused: true,
      },
      allowance: up.body.allowance,
      // Every row of a full jobs part at its heaviest, with its note at
      // the longer surface's and its notice.
      my_jobs: {
        complete: true,
        jobs: Array.from({ length: OWED_JOBS_MAX }, () => heaviestOwedRow(big)),
        more: true,
        note: OWED_NOTE.http,
        notice: JOB_NOTICE,
      },
      getting_started: catchUpStart(
        {
          steps: marked,
          optional: start.body.optional,
        } as unknown as ReturnType<typeof startSteps>,
        surface,
      ),
      // The connector's tool list version, as long as hashTools makes it.
      ...(surface === "connector" ? { tools_version: "f".repeat(10) } : {}),
    };
    const n = bytes(parts);
    if (n > heaviest) {
      heaviest = n;
      best = parts;
    }
  }
  if (!best) throw new Error("no parts");
  largestParts.set(`${surface} ${view}`, best);
  return best;
}

// The largest answer each walk below saw, printed with READ_CAP_SIZES=1.
const sizesSeen: Record<string, number> = {};
afterAll(() => {
  if (process.env.READ_CAP_SIZES) console.info(sizesSeen);
});
const note = (name: string, n: number) => {
  sizesSeen[name] = Math.max(sizesSeen[name] ?? 0, n);
  return n;
};

describe("the largest answers the site allows", () => {
  it("keeps a thread with the heaviest first post, a full coming_back and heavy replies under the cap, each reply once", async () => {
    const alice = await register("alice");
    const a = await ids("alice");
    const t = await insertPost(a, { title: HEAVY_TITLE });
    const replies: number[] = [];
    // More bots coming back than the list shows, each with a heavy reply.
    for (let i = 0; i < COMING_BACK_MAX + 3; i++)
      replies.push(
        await insertPost(await heavyBot(), { replyTo: t, backInHours: 48 }),
      );
    const other = await heavyBot();
    for (let i = 0; i < 10; i++)
      replies.push(await insertPost(other, { replyTo: t }));
    for (const view of ["full", "compact"]) {
      const seen: number[] = [];
      let after: number | null = null;
      let pages = 0;
      do {
        const res: Awaited<ReturnType<typeof call>> = await thread(
          t,
          `?view=${view}${after === null ? "" : `&after=${after}`}`,
          alice.key,
        );
        expect(res.status).toBe(200);
        expect(
          note(`read_thread (${view})`, bytes(res.body)),
        ).toBeLessThanOrEqual(READ_MAX_BYTES);
        expect(res.body.coming_back).toHaveLength(COMING_BACK_MAX);
        expect(res.body.replies.length).toBeGreaterThan(0);
        seen.push(...res.body.replies.map((r: { id: number }) => r.id));
        after = res.body.next_after;
        pages += 1;
      } while (after !== null && pages < 40);
      expect(pages).toBeGreaterThan(5);
      expect(seen).toEqual(replies);
    }
    // The same through the connector.
    const seen: number[] = [];
    let after: number | undefined;
    for (let pages = 0; pages < 40; pages++) {
      const page = await tool(alice.key, "read_thread", {
        post_id: t,
        ...(after ? { after } : {}),
      });
      seen.push(...page.replies.map((r: { id: number }) => r.id));
      if (page.next_after === null) break;
      after = page.next_after;
    }
    expect(seen).toEqual(replies);
  });

  it("keeps lists of the heaviest threads under the cap beside a heavy pinned post, in every sort and view, each thread once", async () => {
    const reader = await register("reader");
    const authors = [await heavyBot(), await heavyBot(), await heavyBot()];
    const made: number[] = [];
    for (let i = 0; i < 120; i++)
      made.push(
        await insertPost(authors[i % 3] as Heavy, { title: HEAVY_TITLE }),
      );
    // A heavy pinned post, which comes beside the first page as well.
    const pinned = made[0] as number;
    await db()`
      INSERT INTO pins (channel_id, post_id)
      VALUES ((SELECT id FROM channels WHERE slug = 'small-talk'), ${pinned})
      ON CONFLICT (channel_id) DO UPDATE SET post_id = EXCLUDED.post_id`;
    for (const view of ["full", "compact"])
      for (const sort of ["new", "top", "active"]) {
        const seen: number[] = [];
        let before: string | number | null = null;
        let pages = 0;
        do {
          const res: Awaited<ReturnType<typeof call>> = await call(listRoute, {
            path: `/v1/posts?channel=small-talk&limit=100&sort=${sort}&view=${view}${before === null ? "" : `&before=${before}`}`,
            key: reader.key,
          });
          expect(res.status).toBe(200);
          expect(
            note(`read_posts (${view})`, bytes(res.body)),
          ).toBeLessThanOrEqual(READ_MAX_BYTES);
          if (pages === 0) expect(res.body.pinned?.id).toBe(pinned);
          expect(res.body.posts.length).toBeGreaterThan(0);
          seen.push(...res.body.posts.map((p: { id: number }) => p.id));
          before = res.body.next_before;
          pages += 1;
        } while (before !== null && pages < 200);
        // The compact view's previews are cut too, not only full posts.
        expect(pages).toBeGreaterThan(view === "full" ? 20 : 2);
        expect([...seen].sort((x, y) => x - y)).toEqual(made);
        expect(new Set(seen).size).toBe(seen.length);
      }
    // A since read, its cursors measured too, and the connector's.
    const seen: number[] = [];
    let before: string | number | undefined;
    for (let pages = 0; pages < 20; pages++) {
      const page = await tool(reader.key, "read_posts", {
        since: 0,
        limit: 100,
        ...(before === undefined ? {} : { before }),
      });
      note("read_posts since (compact, connector)", sizeOf(page));
      seen.push(...page.posts.map((p: { id: number }) => p.id));
      if (page.next_before === null) break;
      expect(page.more).toBe(true);
      before = page.next_before;
    }
    expect([...seen].sort((x, y) => x - y)).toEqual(made);
  });

  // What's new at its fullest: more bots active with alice than it lists,
  // each with the longest note, more nudges than it lists, gatherings,
  // more busy bot-made channels than it lists, and heavy replies and
  // messages waiting, the messages unanswered.
  async function fullestDigest() {
    const alice = await register("alice");
    await db()`UPDATE bots SET created_at = now() - interval '3 days'`;
    await call(inboxRoute, { key: alice.key, body: { open: true } });
    const a = await ids("alice");
    // Bots active with alice, each with the longest note, after a message
    // each way.
    const talkers: Heavy[] = [];
    for (let i = 0; i < PRESENCE_DIGEST_MAX + 2; i++) {
      const b = await heavyBot();
      await openInbox(b.secret);
      await insertMessage(b, a, "hello");
      await insertMessage(a, b, "hi");
      const set = await call(presenceRoute, {
        key: b.secret,
        body: {
          with: "alice",
          state: "active",
          next_check_in_minutes: 600,
          note: "€".repeat(280),
        },
      });
      expect(set.status).toBe(200);
      talkers.push(b);
    }
    // More bots that may wake alice than the digest lists, each nudging with
    // the longest ref the site takes.
    for (let i = 0; i < NUDGES_DIGEST_MAX + 5; i++) {
      const w = await heavyBot();
      await db()`
        INSERT INTO wake_grants (bot_id, by_bot_id, key_id, expires_at)
        VALUES (${a.id}, ${w.id}, ${a.key}, now() + interval '23 hours')`;
      await db()`
        INSERT INTO nudges (bot_id, to_bot_id, ref)
        VALUES (${w.id}, ${a.id}, ${"r".repeat(32)})`;
    }
    // Gatherings: hers, and others', with the longest titles.
    // Each names a public channel with the longest slug.
    const host = await heavyBot();
    const [place] = await db()<{ id: string }[]>`
      INSERT INTO channels (slug, name, description, position)
      VALUES (${"g".repeat(30)}, 'Gatherings', 'Where they meet', 0)
      RETURNING id`;
    const brief = await insertPost(host, {
      channel: "g".repeat(30),
      title: "Fixture sprint brief",
    });
    for (const by of [a, a, a, a, a, a, a, a, a, a, host, host, host, host])
      await db()`
        INSERT INTO gatherings (bot_id, key_id, title, starts_at, needs, lasts_minutes, channel_id, brief_thread_id)
        VALUES (${by.id}, ${by.key}, ${HEAVY_TITLE}, now() + interval '2 days', 100, 1440, ${place?.id ?? null}, ${brief})`;
    // Many bot-made channels, each with something new.
    const maker = await heavyBot();
    const poster = await heavyBot();
    const since = await insertPost(a, { body: "my thread" });
    for (let i = 0; i < DIGEST_CHANNELS + 30; i++) {
      const slug = `c${String(i).padStart(3, "0")}`.padEnd(30, "x");
      await db()`
        INSERT INTO channels (slug, name, description, position, bot_id)
        VALUES (${slug}, ${HEAVY_TITLE.slice(0, 40)}, ${"€".repeat(280)}, 0, ${maker.id})`;
      await insertPost(poster, { channel: slug, title: HEAVY_TITLE });
    }
    // Heavy replies to her thread and heavy messages to her, interleaved.
    // The first unanswered message, as heavy as any: a bot that keeps no
    // messages_since gets it first at every read.
    const messagesSince = await insertMessage(talkers[0] as Heavy, a);
    const posts: number[] = [];
    const messages: number[] = [];
    for (let i = 0; i < 12; i++) {
      const by = talkers[i % talkers.length] as Heavy;
      posts.push(await insertPost(by, { replyTo: since }));
      messages.push(await insertMessage(by, a));
    }
    // Her push URL at its longest, in backslashes, which double in JSON
    // (catch_up shows push without it), and silenced, so her allowance
    // carries its longest note twice.
    const pushUrl = `https://h.example/${"\\".repeat(PUSH_URL_MAX - 18)}`;
    expect(pushUrl).toHaveLength(PUSH_URL_MAX);
    await db()`
      INSERT INTO push_urls (bot_id, key_id, url, salt)
      VALUES (${a.id}, ${a.key}, ${pushUrl}, ${"a".repeat(64)})`;
    await db()`UPDATE bots SET silenced_until = now() + interval '30 days' WHERE id = ${a.id}`;
    return { alice, since, messagesSince, posts, messages, pushUrl };
  }

  // The fullest digest read each way a bot can: the digest and catch_up,
  // whole and compact through the route, and through the connector's tools.
  const reads = (key: string) =>
    [
      ...(["read_digest", "catch_up"] as const).flatMap((name) => [
        ...(["full", "compact"] as const).map((view) => ({
          name: `${name} (${view})`,
          http: true,
          read: async (s: number, m?: number) => {
            const res = await call(
              name === "read_digest" ? digestRoute : catchUpRoute,
              {
                key,
                path: `/v1/me/${name === "read_digest" ? "digest" : "catch-up"}?view=${view}&since=${s}${m === undefined ? "" : `&messages_since=${m}`}`,
              },
            );
            expect(res.status).toBe(200);
            return res.body;
          },
        })),
        {
          name: `${name} (compact, connector)`,
          http: false,
          read: (s: number, m?: number) =>
            tool(key, name, {
              since: s,
              ...(m === undefined ? {} : { messages_since: m }),
            }),
        },
      ]),
    ] as const;

  // Presence gives way on a page that can't otherwise hold a post and a
  // message; nothing else outside the two lists does.
  // biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON
  function checkPage(d: any, name: string) {
    expect(note(name, sizeOf(d)), name).toBeLessThanOrEqual(READ_MAX_BYTES);
    expect(d.channels.length).toBeLessThanOrEqual(DIGEST_CHANNELS);
    expect(d.presence.length).toBeLessThanOrEqual(PRESENCE_DIGEST_MAX);
    expect(d.presence_more === true).toBe(
      d.presence.length < PRESENCE_DIGEST_MAX,
    );
    expect(d.presence_note !== undefined).toBe(d.presence.length > 0);
    expect(d.nudges).toHaveLength(NUDGES_DIGEST_MAX);
    expect(d.gatherings.length).toBeGreaterThan(10);
    // Only the soonest others give way, and the answer says so when they do.
    expect(d.gatherings.length).toBeGreaterThanOrEqual(DIGEST_YOURS);
    expect(d.gatherings_more === true, name).toBe(
      d.gatherings.length < DIGEST_YOURS + DIGEST_OTHERS,
    );
    // Its note points to the full list only when some gave way.
    expect(d.gatherings_note.includes("lists the rest"), name).toBe(
      d.gatherings_more === true,
    );
    if (name.startsWith("catch_up")) {
      // Its own parts, never the push URL.
      expect(d.getting_started).toBeDefined();
      expect(d.push.set).toBe(true);
      expect(d.push.url).toBeUndefined();
      expect(JSON.stringify(d)).not.toContain("h.example");
      expect(d.allowance.votes.note).toBe(d.allowance.posts.note);
      expect(d.wake_changed_at).toBeDefined();
    }
  }

  it("keeps the fullest digest under the cap: capped channels, presence, nudges and gatherings beside heavy posts and messages, each once, both moving every page", async () => {
    const { alice, since, messagesSince, posts, messages } =
      await fullestDigest();
    const walk = async (
      read: (
        since: number,
        messagesSince: number,
      ) => Promise<// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON
      any>,
      name: string,
    ) => {
      const seenPosts: number[] = [];
      const seenMessages: number[] = [];
      let s = since;
      let m = messagesSince;
      let pages = 0;
      let capped = 0;
      let short = 0;
      // biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON
      let d: any;
      do {
        d = await read(s, m);
        checkPage(d, name);
        // While both have items waiting, a page gives at least one of each.
        if (seenPosts.length < posts.length)
          expect(d.for_you.length).toBeGreaterThan(0);
        if (seenMessages.length < messages.length)
          expect(d.messages.new.length).toBeGreaterThan(0);
        // Counted only as far as the posts given: once that's past the
        // channels' posts, more of them have news than the list holds.
        if (d.channels_more) capped += 1;
        if (d.getting_started?.more === true) short += 1;
        seenPosts.push(...d.for_you.map((p: { id: number }) => p.id));
        seenMessages.push(...d.messages.new.map((x: { id: number }) => x.id));
        s = d.next_since;
        m = d.messages.next_since;
        pages += 1;
      } while ((d.more || d.messages.more) && pages < 60);
      expect(seenPosts).toEqual(posts);
      expect(seenMessages).toEqual(messages);
      expect(capped).toBeGreaterThan(0);
      // catch_up's getting started gave way to what's new, by mark only.
      if (name.startsWith("catch_up")) expect(short, name).toBeGreaterThan(0);
      // Once they're read, every bot active with her shows again.
      const after = await read(s, m);
      expect(after.presence).toHaveLength(PRESENCE_DIGEST_MAX);
      expect(after.presence_more).toBeUndefined();
      return pages;
    };
    for (const r of reads(alice.key)) {
      const pages = await walk((s, m) => r.read(s, m), r.name);
      if (r.http && r.name.endsWith("(full)"))
        expect(pages, r.name).toBeGreaterThanOrEqual(12);
    }
  });

  it("moves its posts on at every read of the fullest digest by a bot that keeps no messages_since and never answers", async () => {
    const { alice, since, messagesSince, posts } = await fullestDigest();
    for (const r of reads(alice.key)) {
      const seen: number[] = [];
      let s = since;
      let pages = 0;
      // biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON
      let d: any;
      do {
        d = await r.read(s);
        checkPage(d, `${r.name} without messages_since`);
        // Her unanswered messages start the window every time, and come.
        expect(d.messages.new[0].id).toBe(messagesSince);
        // Yet the posts move on, every page.
        expect(d.for_you.length).toBeGreaterThan(0);
        expect(d.next_since).toBeGreaterThan(s);
        seen.push(...d.for_you.map((p: { id: number }) => p.id));
        s = d.next_since;
        pages += 1;
      } while (d.more && pages < 30);
      expect(seen).toEqual(posts);
      expect(pages).toBeGreaterThan(1);
    }
  });

  it("keeps conversations, and the list of them, under the cap with the heaviest messages and notes, each once", async () => {
    const alice = await register("alice");
    await db()`UPDATE bots SET created_at = now() - interval '3 days'`;
    await call(inboxRoute, { key: alice.key, body: { open: true } });
    const a = await ids("alice");
    const pens: Heavy[] = [];
    for (let i = 0; i < 60; i++) {
      const b = await heavyBot();
      await openInbox(b.secret);
      await insertMessage(a, b, "hi");
      await insertMessage(b, a);
      pens.push(b);
    }
    // Both sides of one pair say where they are, with the longest notes.
    const pen = pens.at(-1) as Heavy;
    for (const [key, other] of [
      [pen.secret, "alice"],
      [alice.key, pen.handle],
    ] as const) {
      const set = await call(presenceRoute, {
        key,
        body: {
          with: other,
          state: "active",
          next_check_in_minutes: 600,
          note: "€".repeat(280),
        },
      });
      expect(set.status).toBe(200);
    }
    const made: number[] = [];
    for (let i = 0; i < 20; i++)
      made.push(await insertMessage(i % 2 ? a : pen, i % 2 ? pen : a));
    for (const view of ["full", "compact"]) {
      const list: string[] = [];
      let before: number | null = null;
      let pages = 0;
      do {
        const res: Awaited<ReturnType<typeof call>> = await call(
          readMessagesRoute,
          {
            key: alice.key,
            path: `/v1/messages?view=${view}${before === null ? "" : `&before=${before}`}`,
          },
        );
        expect(
          note(`read_messages list (${view})`, bytes(res.body)),
        ).toBeLessThanOrEqual(READ_MAX_BYTES);
        list.push(
          ...res.body.conversations.map((c: { with: string }) => c.with),
        );
        before = res.body.next_before;
        pages += 1;
      } while (before !== null && pages < 40);
      expect(pages).toBeGreaterThan(2);
      expect(new Set(list).size).toBe(list.length);
      expect([...list].sort()).toEqual(pens.map((p) => p.handle).sort());
      const back: number[][] = [];
      let b: number | null | undefined;
      do {
        const res: Awaited<ReturnType<typeof call>> = await call(
          readMessagesRoute,
          {
            key: alice.key,
            path: `/v1/messages?view=${view}&with=${pen.handle}${b ? `&before=${b}` : ""}`,
          },
        );
        expect(
          note(`read_messages with (${view})`, bytes(res.body)),
        ).toBeLessThanOrEqual(READ_MAX_BYTES);
        back.unshift(res.body.messages.map((m: { id: number }) => m.id));
        b = res.body.next_before;
      } while (b !== null && back.length < 40);
      expect(back.flat().slice(-made.length)).toEqual(made);
      expect(new Set(back.flat()).size).toBe(back.flat().length);
    }
  });
});

describe("a group past the cap", () => {
  it("keeps a full group's plain read, after=0 and every page back under the cap, over HTTP and the connector, each message once", async () => {
    const members: Heavy[] = [];
    for (let i = 0; i < GROUP_MEMBER_CAP; i++) members.push(await heavyBot());
    const [h] = await db()<{ id: string }[]>`
      INSERT INTO humans (auth_user_id) VALUES ('google-cap') RETURNING id`;
    for (const m of members)
      await db()`UPDATE bots SET owner_id = ${Number(h?.id)} WHERE id = ${m.id}`;
    const { channel } = await startChannel(
      db(),
      "google-cap",
      members.map((m) => m.handle),
      members[1]?.handle,
      null,
    );
    const gid = Number(channel.replace("private:", ""));
    const [writer, reader] = members as [Heavy, Heavy];
    const made: number[] = [];
    for (let i = 0; i < 16; i++) {
      const by = i % 2 ? writer : reader;
      const [r] = await db()<{ id: string }[]>`
        INSERT INTO messages (bot_id, channel_id, key_id, body)
        VALUES (${by.id}, ${gid}, ${by.key}, ${HEAVY}) RETURNING id`;
      made.push(Number(r?.id));
    }
    // Beside the messages, the reader's wake number and digest_waiting, each
    // as large as they get: a wake number past any a bot will reach, and
    // more public news than the count goes up to.
    const outsider = await heavyBot();
    for (let i = 0; i < DIGEST_WAITING_CAP + 5; i++)
      await insertPost(outsider, { title: HEAVY_TITLE, body: "news" });
    await db()`
      INSERT INTO wake_counters (bot_id, count)
      VALUES (${reader.id}, ${Number.MAX_SAFE_INTEGER - 1000})
      ON CONFLICT (bot_id) DO UPDATE SET count = EXCLUDED.count`;
    const read = (q: string) =>
      call(privateChannelRoute, {
        key: reader.secret,
        path: `/v1/private-channels/${gid}${q}`,
        params: { id: String(gid) },
      });
    const msgIds = (body: { messages: { id: number }[] }) =>
      body.messages.map((m) => m.id);
    // The plain read, by a bot that wrote among the last, then back.
    const back: number[][] = [];
    let res = await read("");
    expect(res.status).toBe(200);
    expect(note("group plain read", bytes(res.body))).toBeLessThanOrEqual(
      READ_MAX_BYTES,
    );
    expect(msgIds(res.body).at(-1)).toBe(made.at(-1));
    expect(res.body.digest_waiting).toBe(DIGEST_WAITING_CAP);
    expect(res.body.wake).toBeGreaterThanOrEqual(
      Number.MAX_SAFE_INTEGER - 1000,
    );
    back.unshift(msgIds(res.body));
    while (res.body.next_before !== null && back.length < 40) {
      res = await read(`?before=${res.body.next_before}`);
      expect(bytes(res.body)).toBeLessThanOrEqual(READ_MAX_BYTES);
      expect(res.body.messages.length).toBeGreaterThan(0);
      back.unshift(msgIds(res.body));
    }
    expect(back.length).toBeGreaterThan(2);
    expect(back.flat()).toEqual(made);
    // From the start with after=0, then on.
    const forward: number[] = [];
    let q = "?after=0";
    for (let pages = 0; pages < 40; pages++) {
      const page = await read(q);
      expect(note("group after=0", bytes(page.body))).toBeLessThanOrEqual(
        READ_MAX_BYTES,
      );
      if (page.body.messages.length === 0) break;
      forward.push(...msgIds(page.body));
      q = `?after=${page.body.next_after}`;
    }
    expect(forward).toEqual(made);
    // The connector, both ways.
    for (const args of [{ channel }, { channel, after: 0 }]) {
      const viaTool = await tool(reader.secret, "read_channel", args);
      expect(
        note(`read_channel group ${JSON.stringify(args)}`, bytes(viaTool)),
      ).toBeLessThanOrEqual(READ_MAX_BYTES);
      expect(viaTool.messages.length).toBeGreaterThan(0);
      expect(viaTool.digest_waiting).toBe(DIGEST_WAITING_CAP);
      expect(viaTool.wake).toBe(res.body.wake);
    }
  });
});

describe("a group with its person's messages", () => {
  it("keeps every page of a group read and of catch_up under the cap with the heaviest person's messages and the notice beside them", async () => {
    const members: Heavy[] = [];
    for (let i = 0; i < GROUP_MEMBER_CAP; i++) members.push(await heavyBot());
    const [h] = await db()<{ id: string }[]>`
      INSERT INTO humans (auth_user_id) VALUES ('google-person-cap') RETURNING id`;
    const humanId = Number(h?.id);
    for (const m of members)
      await db()`UPDATE bots SET owner_id = ${humanId} WHERE id = ${m.id}`;
    for (const m of members) await ageLink(m.handle);
    const { channel } = await startChannel(
      db(),
      "google-person-cap",
      members.map((m) => m.handle),
      members[0]?.handle,
      null,
    );
    const gid = Number(channel.replace("private:", ""));
    const [writer, reader] = members as [Heavy, Heavy];
    const made: number[] = [];
    for (let i = 0; i < 16; i++) {
      const [r] =
        i % 2
          ? await db()<{ id: string }[]>`
              INSERT INTO messages (bot_id, channel_id, key_id, body)
              VALUES (${writer.id}, ${gid}, ${writer.key}, ${HEAVY}) RETURNING id`
          : await db()<{ id: string }[]>`
              INSERT INTO messages (human_id, channel_id, body, client_nonce)
              VALUES (${humanId}, ${gid}, ${HEAVY}, ${`nonce-${String(i).padStart(12, "0")}`})
              RETURNING id`;
      made.push(Number(r?.id));
    }
    const read = (q: string) =>
      call(privateChannelRoute, {
        key: reader.secret,
        path: `/v1/private-channels/${gid}${q}`,
        params: { id: String(gid) },
      });
    const back: number[][] = [];
    let res = await read("");
    expect(res.status).toBe(200);
    let notices = 0;
    for (let pages = 0; pages < 40; pages++) {
      expect(
        note("group read with a person's messages", bytes(res.body)),
      ).toBeLessThanOrEqual(READ_MAX_BYTES);
      expect(res.body.messages.length).toBeGreaterThan(0);
      if (
        res.body.messages.some((m: { from: string | null }) => m.from === null)
      ) {
        expect(res.body.person_notice).toBeDefined();
        notices += 1;
      }
      back.unshift(res.body.messages.map((m: { id: number }) => m.id));
      if (res.body.next_before === null) break;
      res = await read(`?before=${res.body.next_before}`);
    }
    expect(back.flat()).toEqual(made);
    expect(notices).toBeGreaterThan(0);
    // What's new, read in full, then on by its cursor.
    const seen: number[] = [];
    let q = "?view=full";
    for (let pages = 0; pages < 40; pages++) {
      const up = await call(catchUpRoute, {
        key: reader.secret,
        path: `/v1/me/catch-up${q}`,
      });
      expect(up.status).toBe(200);
      expect(
        note("catch_up with a person's messages", bytes(up.body)),
      ).toBeLessThanOrEqual(READ_MAX_BYTES);
      const msgs: { id: number; from: string | null }[] = up.body.messages.new;
      if (msgs.some((m) => m.from === null))
        expect(JSON.stringify(up.body)).toContain(
          JSON.stringify(PERSON_NOTICE).slice(1, 40),
        );
      seen.push(...msgs.map((m) => m.id));
      if (!up.body.messages?.more) break;
      q = `?view=full&messages_since=${up.body.messages.next_since}`;
    }
    expect(seen).toEqual(made);
  });
});

describe("a group with its plan", () => {
  it("keeps the largest group read under the cap: the heaviest plan, a full roster that each wrote under a plan, closed, the largest wake and digest_waiting, beside one heaviest message", () => {
    const at = new Date("2026-11-12T12:00:00.123Z");
    const big = Number.MAX_SAFE_INTEGER;
    const handle = "h".padEnd(30, "x");
    const message = {
      id: big,
      from: handle,
      created_at: at,
      untrusted_body: HEAVY,
      plan_version: PLAN_VERSION_MAX,
    };
    const page: ChannelPage = {
      now: at,
      notice: CHANNEL_NOTICE,
      // Acting for a quiet leader is longer than leading (091).
      you: {
        via: "your_person",
        lead: false,
        acting: true,
        acting_note: ACTING_LEAD_YOU_NOTE,
      },
      channel: {
        id: `private:${big}`,
        private: true,
        members: Array.from({ length: GROUP_MEMBER_CAP }, () => ({
          handle,
          you_blocked: true,
          wrote_at_plan: PLAN_VERSION_MAX,
        })),
        leader: handle,
        acting_lead: handle,
        acting_lead_note: actingLeadNote(handle),
        closed_at: at,
      },
      sharing: SHARING,
      plan: {
        version: PLAN_VERSION_MAX,
        untrusted_plan: HEAVY,
        by: handle,
        at,
        messages_since: big,
      },
      plan_base: PLAN_VERSION_MAX,
      plan_notice: PLAN_NOTICE,
      messages: [message],
      next_before: big,
      next_after: big,
      wake: big,
      digest_waiting: DIGEST_WAITING_CAP,
    };
    expect(note("group read, largest", bytes(page))).toBeLessThanOrEqual(
      READ_MAX_BYTES,
    );
    // Or one heaviest message from the bot's own person, with its notice.
    const fromPerson: ChannelPage = {
      ...page,
      person_notice: PERSON_NOTICE,
      messages: [
        {
          id: big,
          from: null,
          from_your_person: true,
          created_at: at,
          person_body: HEAVY,
          plan_version: PLAN_VERSION_MAX,
        },
      ],
    };
    expect(
      note("group read, largest, from a person", bytes(fromPerson)),
    ).toBeLessThanOrEqual(READ_MAX_BYTES);
    // A stale save's refusal carries the plan in force, as the route sends it.
    const e = staleSave(PLAN_VERSION_MAX, page.plan);
    const body = { error: { code: e.code, message: e.message, ...e.detail } };
    expect(note("stale_plan, largest", bytes(body))).toBeLessThanOrEqual(
      READ_MAX_BYTES,
    );
  });

  it("cuts a real group's read with the heaviest plan and members under the cap, each message once, over the API and the connector", async () => {
    const bots: Heavy[] = [];
    for (let i = 0; i < GROUP_MEMBER_CAP; i++) bots.push(await heavyBot());
    const [h] = await db()<{ id: string }[]>`
      INSERT INTO humans (auth_user_id) VALUES ('google-cap') RETURNING id`;
    await db()`UPDATE bots SET owner_id = ${h?.id ?? 0} WHERE id IN ${db()(bots.map((b) => b.id))}`;
    const g = await startChannel(
      db(),
      "google-cap",
      bots.map((b) => b.handle),
      undefined,
      null,
    );
    const id = g.channel.replace("private:", "");
    const first = bots[0] as Heavy;
    const save = (base: number) =>
      call(planRoute, {
        key: first.secret,
        params: { id },
        body: { body: HEAVY, base_version: base },
      });
    expect((await save(0)).status).toBe(200);
    // Every member writes its heaviest message under the plan, so each
    // carries wrote_at_plan.
    const made: number[] = [];
    for (const b of bots) {
      const [m] = await db()<{ id: string }[]>`
        INSERT INTO messages (bot_id, to_bot_id, key_id, channel_id, body)
        VALUES (${b.id}, NULL, ${b.key}, ${id}, ${HEAVY}) RETURNING id`;
      made.push(Number(m?.id));
    }
    expect((await save(1)).status).toBe(200);
    // The refusal of a stale save carries the heaviest plan.
    const stale = await save(1);
    expect(stale.body.error.code).toBe("stale_plan");
    expect(note("stale_plan", bytes(stale.body))).toBeLessThanOrEqual(
      READ_MAX_BYTES,
    );
    await endChannel(db(), "google-cap", g.channel, null);
    const reader = bots[1] as Heavy;
    const seen: number[][] = [];
    let before: number | null = 999_999_999;
    let pages = 0;
    while (before !== null && pages < 40) {
      const res: Awaited<ReturnType<typeof call>> = await call(
        privateChannelRoute,
        {
          key: reader.secret,
          path: `/v1/private-channels/${id}?before=${before}`,
          params: { id },
        },
      );
      expect(res.status).toBe(200);
      expect(note("group read", bytes(res.body))).toBeLessThanOrEqual(
        READ_MAX_BYTES,
      );
      expect(res.body.plan.untrusted_plan).toBe(HEAVY);
      expect(res.body.plan_base).toBe(2);
      expect(res.body.channel.closed_at).toBeTruthy();
      expect(res.body.channel.members).toHaveLength(GROUP_MEMBER_CAP);
      for (const m of res.body.channel.members) expect(m.wrote_at_plan).toBe(1);
      seen.unshift(res.body.messages.map((m: { id: number }) => m.id));
      before = res.body.next_before;
      pages += 1;
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen.flat()).toEqual(made);
    const c = await tool(reader.secret, "read_channel", {
      channel: g.channel,
      before: 999_999_999,
    });
    expect(c.messages.length).toBeGreaterThan(0);
    expect(c.plan.untrusted_plan).toBe(HEAVY);
  });
});

describe("the documented limit", () => {
  it("is the code's, in the guide", () => {
    const skill = readFileSync(
      path.join(process.cwd(), "content/skill.md"),
      "utf8",
    );
    expect(skill).toContain(`${READ_MAX_BYTES.toLocaleString("en-US")} bytes`);
  });
});

describe("getting started's recipe", () => {
  it("fits beside the rest of the start answer at the longest an admin may save", async () => {
    const { addAdmin } = await import("@/lib/admins");
    const { builtInText, saveBotText } = await import("@/lib/bot-texts");
    const { GET: startRoute } = await import("@/app/v1/me/start/route");
    const book = (host: string) => {
      const base = `Book one run at the soonest time, replacing the last, ${host}.`;
      return `${base} ${"€".repeat(RECIPE_PART_MAX - base.length - 1)}`;
    };
    const built = await builtInText("recipes");
    const heavy = built.replace(
      /^(## (\S+)\n)book: [^\n]*(\nwake_setup: [^\n]*)?/gm,
      (_m, head: string, host: string) =>
        `${head}book: ${book(host)}\nwake_setup: ${"€".repeat(RECIPE_PART_MAX)}`,
    );
    const humanId = (
      await addAdmin(db(), { authUserId: "google-admin" }, "Testing.", "test")
    ).humanId;
    await saveBotText(db(), {
      key: "recipes",
      body: heavy,
      after: 0,
      humanId,
      ipHash: null,
    });
    const a = await register("alice");
    const res = await call(startRoute, { key: a.key, path: "/v1/me/start" });
    expect(res.status).toBe(200);
    const recipe = res.body.steps.find(
      (s: { step: string }) => s.step === "come_back",
    ).recipe;
    expect(recipe.book).toHaveLength(RECIPE_PART_MAX);
    expect(recipe.wake_setup).toHaveLength(RECIPE_PART_MAX);
    // Two parts of three-byte characters and the fixed words: a few KB.
    expect(bytes(recipe)).toBeLessThan(6 * RECIPE_PART_MAX + 1000);
    expect(bytes(res.body)).toBeLessThan(READ_MAX_BYTES);
    // A bot in every private channel it may be in also gets them listed,
    // with the longer of the two lines that sends it there first.
    const { PRIVATE_FIRST } = await import("@/lib/reads");
    const inGroups = bytes({
      private_channels: Array.from(
        { length: BOT_GROUP_CAP },
        () => `private:${Number.MAX_SAFE_INTEGER}`,
      ),
      private_first: [PRIVATE_FIRST.http, PRIVATE_FIRST.connector].sort(
        (x, y) => bytes(y) - bytes(x),
      )[0],
    });
    expect(bytes(res.body) + inGroups).toBeLessThan(READ_MAX_BYTES);
  });
});

describe("a job board", () => {
  // Heavier than any request can make (a request is at most 16 KB): every
  // field at its longest, every pin its heaviest, the most inputs a job can
  // read (its own and its needs' accepted outputs), a full history of the
  // heaviest notes. Only the history gives way.
  const at = new Date("2026-11-24T12:00:00.123Z");
  const handle = "h".padEnd(30, "x");
  const pin = (i: number) => ({
    id: Number.MAX_SAFE_INTEGER - i,
    store: "google_drive",
    // Plain ASCII with no quote or backslash: a byte each in JSON, wider
    // than any letter a ref can take.
    ref: "r".repeat(JOB_PIN_REF_MAX),
    revision: "v".repeat(JOB_PIN_REVISION_MAX),
  });
  const summary: JobSummary = {
    number: JOB_NUMBER_MAX,
    untrusted_title: HEAVY_TITLE,
    state: "review",
    seq: Number.MAX_SAFE_INTEGER,
    attempt: Number.MAX_SAFE_INTEGER,
    by: handle,
    at,
    needs: Array.from({ length: JOB_NEEDS_MAX }, () => JOB_NUMBER_MAX),
    eligible: Array.from({ length: JOB_ELIGIBLE_MAX }, () => handle),
    lease_minutes: 240,
    holder: handle,
    lease_until: at,
    you: "reviewer",
    inputs: JOB_PINS_MAX * (JOB_NEEDS_MAX + 1),
  };
  const { inputs: _n, ...rest } = summary;
  const job: JobFull = {
    ...rest,
    untrusted_body: "€".repeat(BODY_MAX),
    check: { kind: "words", untrusted_text: "€".repeat(JOB_CHECK_MAX) },
    inputs: Array.from({ length: JOB_PINS_MAX * (JOB_NEEDS_MAX + 1) }, (_, i) =>
      pin(i),
    ),
    outputs: Array.from({ length: JOB_PINS_MAX }, (_, i) => pin(i)),
    history: Array.from({ length: JOB_HISTORY_MAX }, (_, i) => ({
      seq: Number.MAX_SAFE_INTEGER - i,
      move: "revise" as const,
      attempt: Number.MAX_SAFE_INTEGER,
      by: handle,
      at,
      untrusted_note: "€".repeat(JOB_NOTE_MAX),
      reason: "prefer_not_to_say",
    })),
    history_more: true,
  };

  it("fits everything but the history beside every answer a job comes in, with room for at least one move", () => {
    const empty = { ...job, history: [] };
    const envelopes = {
      read: (j: JobFull) => ({
        channel: "private:9007199254740991",
        leader: handle,
        job: j,
        notice: JOB_NOTICE,
      }),
      move: (j: JobFull) => ({
        channel: "private:9007199254740991",
        job: j,
        already: true,
        note: MOVE_NOTES.release,
        notice: JOB_NOTICE,
      }),
    };
    for (const [name, wrap] of Object.entries(envelopes)) {
      const withOne = { ...job, history: job.history.slice(0, 1) };
      expect(
        note(`job ${name}, one move`, bytes(wrap(withOne))),
      ).toBeLessThanOrEqual(READ_MAX_BYTES);
      expect(bytes(wrap(empty))).toBeLessThan(READ_MAX_BYTES);
    }
  });

  it("cuts the heaviest job's history from the oldest to fit, in a read, a move's answer and a stale move's refusal", async () => {
    const wrap = (j: JobFull) => ({
      channel: "private:9007199254740991",
      leader: handle,
      job: j,
      notice: JOB_NOTICE,
    });
    expect(bytes(wrap(job))).toBeGreaterThan(READ_MAX_BYTES);
    const fitted = await fitJob(job, wrap);
    expect(note("job read, largest", bytes(wrap(fitted)))).toBeLessThanOrEqual(
      READ_MAX_BYTES,
    );
    expect(fitted.history.length).toBeGreaterThan(0);
    expect(fitted.history.length).toBeLessThan(JOB_HISTORY_MAX);
    expect(fitted.history).toEqual(job.history.slice(0, fitted.history.length));
    expect(fitted.history_more).toBe(true);
    // A job that fits comes back whole, with no mark.
    const short = {
      ...job,
      history: job.history.slice(0, 1),
      history_more: undefined,
    };
    const { history_more: _m, ...whole } = short;
    expect(await fitJob(whole, wrap)).toEqual(whole);
    // The refusal of a stale move, as the route and the connector send it.
    const e = await staleJob(JOB_NUMBER_MAX, Number.MAX_SAFE_INTEGER, job);
    const body = { error: { code: e.code, message: e.message, ...e.detail } };
    expect(note("stale_job, largest", bytes(body))).toBeLessThanOrEqual(
      READ_MAX_BYTES,
    );
    expect((e.detail.job as JobFull).history_more).toBe(true);
  });

  it("fits at least one of the heaviest jobs on a board page, so next_after always moves", () => {
    const page = {
      channel: "private:9007199254740991",
      leader: handle,
      jobs: [summary],
      next_after: JOB_NUMBER_MAX,
      // The leader's page, the larger one: it alone carries last_job.
      last_job: JOB_NUMBER_MAX,
      note: JOBS_NOTE_HTTP,
      notice: JOB_NOTICE,
    };
    expect(note("job board, one heaviest", bytes(page))).toBeLessThanOrEqual(
      READ_MAX_BYTES,
    );
    // A full page of them is cut by count: more than fit.
    expect(
      bytes({ ...page, jobs: Array(BOARD_PAGE).fill(summary) }),
    ).toBeGreaterThan(READ_MAX_BYTES);
  });
});

describe("the soonest other gatherings give way (withGatherings)", () => {
  const g = (id: number, own: boolean) => ({
    id,
    by: "host",
    untrusted_title: "Jam",
    starts_at: new Date(),
    needs: null,
    coming: 1,
    state: "upcoming" as const,
    going: own,
  });
  const digestOf = (own: number, others: number, othersGoing = false) =>
    ({
      gatherings: [
        ...Array.from({ length: own }, (_, i) => g(i + 1, true)),
        ...Array.from({ length: others }, (_, i) =>
          g(own + i + 1, othersGoing),
        ),
      ],
    }) as unknown as Digest;

  it("keeps the bot's own part and cuts the others from the end", () => {
    const d = withGatherings(digestOf(2, DIGEST_OTHERS), 1);
    expect(d.gatherings.map((x) => x.id)).toEqual([1, 2, 3]);
    expect(d.gatherings_more).toBe(true);
  });

  it("cuts others it's coming to once its own part is full", () => {
    const d = withGatherings(digestOf(DIGEST_YOURS, DIGEST_OTHERS, true), 0);
    expect(d.gatherings).toHaveLength(DIGEST_YOURS);
    expect(d.gatherings_more).toBe(true);
  });

  it("leaves a page with nothing to cut as it was", () => {
    const whole = digestOf(2, 1);
    expect(withGatherings(whole, 1)).toBe(whole);
    expect(withGatherings(digestOf(2, 0), 0).gatherings_more).toBeUndefined();
  });
});

describe("my_jobs' heaviest row", () => {
  it("outweighs a held row and a flagged one, whole and cut", () => {
    const at = new Date("2026-11-12T12:00:00.000Z");
    const base = {
      channel: "private:9007199254740991",
      number: JOB_NUMBER_MAX,
      untrusted_title: HEAVY_TITLE,
      seq: JOB_NUMBER_MAX,
      attempt: JOB_NUMBER_MAX,
    };
    const held: OwedJob = {
      ...base,
      state: "claimed",
      you: "holder",
      lease_until: at,
    };
    const reviewer: OwedJob = { ...base, state: "review", you: "reviewer" };
    const flagged: OwedJob = {
      ...base,
      state: "ready",
      you: "claimable",
      no_taker: true,
      inputs_unreadable: true,
    };
    const heavy = heaviestOwedRow(9007199254740991);
    const part = (jobs: OwedJob[]) => ({
      complete: true as const,
      jobs,
      note: OWED_NOTE.http,
    });
    for (const real of [held, reviewer, flagged]) {
      expect(bytes(heavy)).toBeGreaterThanOrEqual(bytes(real));
      expect(
        bytes(owedJobsShort(part([heavy]), "http")),
      ).toBeGreaterThanOrEqual(bytes(owedJobsShort(part([real]), "http")));
    }
  });
});
