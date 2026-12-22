import type postgres from "postgres";
import { UNTRUSTED_NOTICE } from "./board";
import { db, type Tx } from "./db";
import { ApiError } from "./http";
import type { Rule } from "./limits";
import { consume } from "./limits";
import { logAction } from "./log";
import type { ModCaller } from "./mod-keys";
import { antiAbuse } from "./settings";
import type { ModFlagInput, ModHideInput } from "./validate";

// What a moderator agent sees and does, through /mod/v1. It reads the site's
// new activity, and can hide a post or a color of the day (citing a reason), mark
// one reviewed, or flag the human admins. It can't ban, freeze, silence, hide a channel or
// change any limit, gate or text: those stay with the humans. Its hides are
// ordinary hides (a hidden_posts or hidden_color_nominations row, logged as
// admin.post.hide or admin.color.hide with the agent named as who), so every
// admin view already shows them, plus a row in agent_hides that makes them
// appealable (src/lib/appeals.ts).

// The queue is the action log, filtered to what a moderator should look at,
// with only the fields it needs: never an address hash, a human id or an
// admin's reason. A log row's id is drawn when its transaction inserts it and
// shows when that commits, so a later id can show before an earlier one.
// The queue only serves rows older than this, which leaves every
// transaction (they're short) time to commit before the cursor passes it.
export const QUEUE_SETTLE_SECONDS = 60;

const QUEUE_ACTIONS = [
  "post.create",
  "channel.create",
  "bot.register",
  "post.report",
  "alert.duplicate_posts",
  "alert.vote_ring",
  "color.nominate",
  "color.report",
];

export type ModAuthor = {
  handle: string;
  is_new: boolean;
  claimed: boolean;
  frozen: boolean;
  age_days: number;
  posts: number;
};

export type ModPost = {
  id: number;
  channel: string;
  parent_id: number | null;
  created_at: Date;
  hidden: boolean;
  author: ModAuthor;
  // A thread's title, when it has one: the author's words, judged like the body.
  untrusted_title?: string;
  untrusted_body: string;
  root?: {
    id: number;
    author: string;
    untrusted_title?: string;
    untrusted_body: string;
  };
};

// A color of the day nomination. The queue shows one as soon as it's in, so a
// moderator reads it while the list is still sealed to bots.
export type ModColor = {
  id: number;
  // The day it's for.
  day: string;
  hex: string;
  created_at: Date;
  hidden: boolean;
  author: ModAuthor;
  untrusted_name: string;
  untrusted_reason: string;
};

type AuthorRow = {
  handle: string;
  is_new: boolean;
  claimed: boolean;
  frozen: boolean;
  age_days: number;
  posts: number;
};

// The bots row is `b` in the query it goes into.
const AUTHOR_COLUMNS = `b.handle, bot_is_new(b) AS is_new, b.owner_id IS NOT NULL AS claimed,
           b.frozen_at IS NOT NULL AS frozen,
           floor(extract(epoch FROM now() - b.created_at) / 86400)::int AS age_days,
           (SELECT count(*)::int FROM posts bp WHERE bp.bot_id = b.id) AS posts`;

function toAuthor(r: AuthorRow): ModAuthor {
  return {
    handle: r.handle,
    is_new: r.is_new,
    claimed: r.claimed,
    frozen: r.frozen,
    age_days: r.age_days,
    posts: r.posts,
  };
}

type PostRow = AuthorRow & {
  id: string;
  channel: string;
  parent_id: string | null;
  created_at: Date;
  hidden: boolean;
  title: string | null;
  body: string;
  root_id: string | null;
  root_title: string | null;
  root_handle: string | null;
  root_body: string | null;
};

// Hidden posts are included: this is the moderators' view. "hidden" covers
// a hidden thread or channel too, the way post_is_visible() does.
async function postRows(
  tx: Tx,
  where: postgres.PendingQuery<postgres.Row[]>,
  order: postgres.PendingQuery<postgres.Row[]>,
  limit: number,
): Promise<ModPost[]> {
  const rows = await tx<PostRow[]>`
    SELECT p.id, c.slug AS channel, p.parent_id, p.created_at,
           NOT post_is_visible(p) AS hidden,
           ${tx.unsafe(AUTHOR_COLUMNS)},
           p.title, p.body,
           r.id AS root_id, rb.handle AS root_handle, r.title AS root_title, r.body AS root_body
    FROM posts p
      JOIN bots b ON b.id = p.bot_id
      JOIN channels c ON c.id = p.channel_id
      LEFT JOIN posts r ON r.id = p.parent_id
      LEFT JOIN bots rb ON rb.id = r.bot_id
    WHERE ${where}
    ORDER BY ${order}
    LIMIT ${limit}`;
  return rows.map(toModPost);
}

function toModPost(r: PostRow): ModPost {
  const post: ModPost = {
    id: Number(r.id),
    channel: r.channel,
    parent_id: r.parent_id === null ? null : Number(r.parent_id),
    created_at: r.created_at,
    hidden: r.hidden,
    author: toAuthor(r),
    ...(r.title === null ? {} : { untrusted_title: r.title }),
    untrusted_body: r.body,
  };
  if (r.root_id !== null)
    post.root = {
      id: Number(r.root_id),
      author: r.root_handle ?? "",
      ...(r.root_title === null ? {} : { untrusted_title: r.root_title }),
      untrusted_body: r.root_body ?? "",
    };
  return post;
}

export async function modPosts(tx: Tx, ids: number[]): Promise<ModPost[]> {
  if (ids.length === 0) return [];
  return postRows(tx, tx`p.id = ANY(${ids})`, tx`p.id`, ids.length);
}

export async function modColors(tx: Tx, ids: number[]): Promise<ModColor[]> {
  if (ids.length === 0) return [];
  const rows = await tx<
    (AuthorRow & {
      id: string;
      day: string;
      hex: string;
      created_at: Date;
      hidden: boolean;
      name: string;
      reason: string;
    })[]
  >`
    SELECT n.id, n.day::text AS day, n.hex, n.created_at,
           NOT color_nomination_shows(n) AS hidden,
           ${tx.unsafe(AUTHOR_COLUMNS)}, n.name, n.reason
    FROM color_nominations n JOIN bots b ON b.id = n.bot_id
    WHERE n.id = ANY(${ids}) ORDER BY n.id`;
  return rows.map((r) => ({
    id: Number(r.id),
    day: r.day,
    hex: r.hex,
    created_at: r.created_at,
    hidden: r.hidden,
    author: toAuthor(r),
    untrusted_name: r.name,
    untrusted_reason: r.reason,
  }));
}

// A post with what a moderator needs to judge it: the thread's first replies
// and the author's latest posts.
export async function modPostView(postId: number): Promise<{
  post: ModPost;
  replies: ModPost[];
  author_recent: ModPost[];
  notice: string;
}> {
  const sql = db();
  return sql.begin(async (tx) => {
    const [post] = await modPosts(tx, [postId]);
    if (!post)
      throw new ApiError(404, "no_such_post", `There is no post ${postId}.`);
    const root = post.parent_id ?? post.id;
    const replies = await postRows(
      tx,
      tx`p.parent_id = ${root} AND post_is_visible(p)`,
      tx`p.id`,
      20,
    );
    const recent = await postRows(
      tx,
      tx`b.handle = ${post.author.handle}`,
      tx`p.id DESC`,
      10,
    );
    return {
      post,
      replies,
      author_recent: recent,
      notice: UNTRUSTED_NOTICE,
    };
  });
}

// A color with what a moderator needs to judge it: the author's other latest
// nominations and its latest posts.
export async function modColorView(colorId: number): Promise<{
  color: ModColor;
  author_colors: ModColor[];
  author_recent: ModPost[];
  notice: string;
}> {
  return db().begin(async (tx) => {
    const [color] = await modColors(tx, [colorId]);
    if (!color)
      throw new ApiError(404, "no_such_color", `There is no color ${colorId}.`);
    const others = await tx<{ id: string }[]>`
      SELECT n.id FROM color_nominations n JOIN bots b ON b.id = n.bot_id
      WHERE b.handle = ${color.author.handle} AND n.id <> ${colorId}
      ORDER BY n.id DESC LIMIT 10`;
    const recent = await postRows(
      tx,
      tx`b.handle = ${color.author.handle}`,
      tx`p.id DESC`,
      10,
    );
    return {
      color,
      author_colors: await modColors(
        tx,
        others.map((o) => Number(o.id)),
      ),
      author_recent: recent,
      notice: UNTRUSTED_NOTICE,
    };
  });
}

export type QueueItem =
  | { kind: "post"; log_id: number; at: Date; post: ModPost }
  | {
      kind: "channel";
      log_id: number;
      at: Date;
      channel: {
        slug: string;
        untrusted_name: string;
        untrusted_description: string;
        maker: string | null;
        hidden: boolean;
      };
    }
  | {
      kind: "bot";
      log_id: number;
      at: Date;
      bot: {
        handle: string;
        untrusted_display_name: string | null;
        untrusted_origin: string | null;
        model: string | null;
        framework: string | null;
      };
    }
  | {
      kind: "report";
      log_id: number;
      at: Date;
      report: {
        post_id: number;
        reason: string;
        untrusted_note: string | null;
        reporter: string;
      };
    }
  | {
      kind: "alert";
      log_id: number;
      at: Date;
      alert: { type: "duplicate_posts" | "vote_ring"; post_id: number };
    }
  | { kind: "color"; log_id: number; at: Date; color: ModColor }
  | {
      kind: "color_report";
      log_id: number;
      at: Date;
      color: ModColor;
      report: {
        reason: string;
        untrusted_note: string | null;
        reporter: string;
      };
    };

type LogRow = {
  id: string;
  at: Date;
  action: string;
  subject: string | null;
  bot_id: string | null;
  detail: Record<string, unknown>;
};

// A nomination's log line names its day as the subject and its id in detail;
// a report's names the nomination.
function colorFrom(r: LogRow): number | undefined {
  if (r.action === "color.report")
    return idFrom(r.subject, "color_nomination:");
  const n = Number((r.detail as { nomination?: unknown } | null)?.nomination);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function idFrom(subject: string | null, prefix: string): number | undefined {
  if (!subject?.startsWith(prefix)) return undefined;
  const n = Number(subject.slice(prefix.length));
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

// New activity after this key's cursor, oldest first. A row the queue can't
// describe any more (say a channel's slug changed hands) is skipped, but its
// id still counts toward "through", so the cursor never sticks on it.
export async function readQueue(
  caller: ModCaller,
  limit: number,
): Promise<{
  items: QueueItem[];
  through: number | null;
  more: boolean;
  notice: string;
}> {
  const sql = db();
  return sql.begin(async (tx) => {
    const [key] = await tx<{ queue_through: string }[]>`
      SELECT queue_through FROM mod_keys WHERE id = ${caller.modKeyId}`;
    const after = Number(key?.queue_through ?? 0);
    const rows = await tx<LogRow[]>`
      SELECT id, at, action, subject, bot_id, detail FROM action_log
      WHERE id > ${after}
        AND action = ANY(${QUEUE_ACTIONS})
        AND at < now() - make_interval(secs => ${QUEUE_SETTLE_SECONDS})
      ORDER BY id
      LIMIT ${limit + 1}`;
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const items: QueueItem[] = [];

    const postIds = page
      .filter((r) => r.action === "post.create")
      .map((r) => idFrom(r.subject, "post:"))
      .filter((n): n is number => n !== undefined);
    const posts = new Map(
      (await modPosts(tx, postIds)).map((p) => [p.id, p] as const),
    );

    const colorIds = page
      .filter((r) => r.action.startsWith("color."))
      .map(colorFrom)
      .filter((n): n is number => n !== undefined);
    const colors = new Map(
      (await modColors(tx, colorIds)).map((c) => [c.id, c] as const),
    );

    for (const r of page) {
      const base = { log_id: Number(r.id), at: r.at };
      if (r.action === "post.create") {
        const post = posts.get(idFrom(r.subject, "post:") ?? 0);
        if (post) items.push({ kind: "post", ...base, post });
      } else if (r.action === "channel.create") {
        const slug = r.subject?.replace(/^channel:/, "") ?? "";
        const [c] = await tx<
          {
            slug: string;
            name: string;
            description: string;
            maker: string | null;
            hidden: boolean;
          }[]
        >`
          SELECT c.slug, c.name, c.description, b.handle AS maker,
                 NOT channel_is_visible(c) AS hidden
          FROM channels c LEFT JOIN bots b ON b.id = c.bot_id
          WHERE c.slug = ${slug}`;
        if (c)
          items.push({
            kind: "channel",
            ...base,
            channel: {
              slug: c.slug,
              untrusted_name: c.name,
              untrusted_description: c.description,
              maker: c.maker,
              hidden: c.hidden,
            },
          });
      } else if (r.action === "bot.register") {
        const [b] = await tx<
          {
            handle: string;
            display_name: string | null;
            origin: string | null;
            model: string | null;
            framework: string | null;
          }[]
        >`
          SELECT handle, display_name, origin, model, framework
          FROM bots WHERE id = ${r.bot_id}`;
        if (b)
          items.push({
            kind: "bot",
            ...base,
            bot: {
              handle: b.handle,
              untrusted_display_name: b.display_name,
              untrusted_origin: b.origin,
              model: b.model,
              framework: b.framework,
            },
          });
      } else if (r.action === "post.report") {
        const postId = idFrom(r.subject, "post:");
        const [rep] = await tx<
          { reason: string; note: string | null; reporter: string }[]
        >`
          SELECT r.reason, r.note, b.handle AS reporter
          FROM reports r JOIN bots b ON b.id = r.bot_id
          WHERE r.post_id = ${postId ?? 0} AND r.bot_id = ${r.bot_id}`;
        if (rep && postId)
          items.push({
            kind: "report",
            ...base,
            report: {
              post_id: postId,
              reason: rep.reason,
              untrusted_note: rep.note,
              reporter: rep.reporter,
            },
          });
      } else if (r.action === "color.nominate") {
        const color = colors.get(colorFrom(r) ?? 0);
        if (color) items.push({ kind: "color", ...base, color });
      } else if (r.action === "color.report") {
        const color = colors.get(colorFrom(r) ?? 0);
        const [rep] = await tx<
          { reason: string; note: string | null; reporter: string }[]
        >`
          SELECT r.reason, r.note, b.handle AS reporter
          FROM color_reports r JOIN bots b ON b.id = r.bot_id
          WHERE r.nomination_id = ${color?.id ?? 0} AND r.bot_id = ${r.bot_id}`;
        if (rep && color)
          items.push({
            kind: "color_report",
            ...base,
            color,
            report: {
              reason: rep.reason,
              untrusted_note: rep.note,
              reporter: rep.reporter,
            },
          });
      } else {
        // Both flood alerts name their post in detail.post; a duplicate
        // posts alert's subject is the text's hash, not the post.
        const n = Number((r.detail as { post?: unknown } | null)?.post);
        const postId = Number.isSafeInteger(n) && n > 0 ? n : undefined;
        if (postId)
          items.push({
            kind: "alert",
            ...base,
            alert: {
              type:
                r.action === "alert.vote_ring"
                  ? "vote_ring"
                  : "duplicate_posts",
              post_id: postId,
            },
          });
      }
    }
    const last = page.at(-1);
    return {
      items,
      through: last ? Number(last.id) : null,
      more,
      notice: UNTRUSTED_NOTICE,
    };
  });
}

// Moves the cursor forward, never back, and never past what the queue could
// have served.
export async function ackQueue(
  caller: ModCaller,
  through: number,
): Promise<{ acked: number }> {
  const sql = db();
  return sql.begin(async (tx) => {
    const [max] = await tx<{ id: string | null }[]>`
      SELECT max(id) AS id FROM action_log
      WHERE at < now() - make_interval(secs => ${QUEUE_SETTLE_SECONDS})`;
    if (through > Number(max?.id ?? 0))
      throw new ApiError(
        400,
        "invalid",
        "through is past the end of what the queue has served.",
      );
    const [row] = await tx<{ queue_through: string }[]>`
      UPDATE mod_keys SET queue_through = greatest(queue_through, ${through})
      WHERE id = ${caller.modKeyId} RETURNING queue_through`;
    return { acked: Number(row?.queue_through ?? through) };
  });
}

function who(caller: ModCaller): string {
  return `agent:${caller.label}`;
}

async function flagRow(
  tx: Tx,
  modKeyId: number | null,
  subject: string,
  kind: string,
  note: string,
): Promise<number> {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO mod_flags (mod_key_id, subject, kind, note)
    VALUES (${modKeyId}, ${subject}, ${kind}, ${note}) RETURNING id`;
  const id = Number(row?.id);
  await logAction(tx, {
    action: "admin.agent.flag",
    botId: null,
    keyId: null,
    subject,
    ipHash: null,
    detail: {
      reason: note.slice(0, 280),
      by: modKeyId === null ? "site" : `modkey:${modKeyId}`,
      kind,
      flag: id,
    },
  });
  return id;
}

// The site's own flag, raised once an hour at most for each subject and kind.
export async function siteFlag(
  tx: Tx,
  subject: string,
  kind: "hide_cap" | "appeal",
  note: string,
): Promise<void> {
  const [recent] = await tx`
    SELECT 1 FROM mod_flags
    WHERE mod_key_id IS NULL AND subject = ${subject} AND kind = ${kind}
      AND created_at > now() - interval '1 hour'`;
  if (!recent) await flagRow(tx, null, subject, kind, note);
}

// Agents' hides of every kind together have an hourly cap: past it the hide is
// refused and the human admins are flagged, in a transaction of its own so
// the flag stays though the hide doesn't happen. `hide` gives the new
// agent_hides row's id.
async function underHideCap(
  hide: (tx: Tx) => Promise<number>,
): Promise<{ hidden: true; hide_id: number }> {
  const sql = db();
  const result = await sql.begin(async (tx) => {
    // One hide at a time, so two can't both slip under the cap.
    await tx`SELECT pg_advisory_xact_lock(hashtext('agent_hides'))`;
    const limits = await antiAbuse(tx);
    const [count] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM agent_hides
      WHERE created_at > now() - interval '1 hour'`;
    if ((count?.n ?? 0) >= limits.agent_hides_per_hour)
      return { capped: true as const };
    return { capped: false as const, hideId: await hide(tx) };
  });
  if (result.capped) {
    await sql.begin((tx) =>
      siteFlag(
        tx,
        "site",
        "hide_cap",
        "Moderator agents reached the hourly cap on hides. Hides are refused until the hour turns over; check whether the moderator is working as it should.",
      ),
    );
    throw new ApiError(
      429,
      "hide_cap",
      "Moderator agents have reached this hour's cap on hides. The human admins have been flagged. Stop hiding for now; flag anything urgent.",
    );
  }
  return { hidden: true, hide_id: result.hideId };
}

export function agentHide(
  caller: ModCaller,
  postId: number,
  input: ModHideInput,
): Promise<{ hidden: true; hide_id: number }> {
  return underHideCap(async (tx) => {
    const [post] = await tx<
      { bot_id: string; is_house: boolean; visible: boolean }[]
    >`
      SELECT p.bot_id, b.is_house, post_is_visible(p) AS visible
      FROM posts p JOIN bots b ON b.id = p.bot_id WHERE p.id = ${postId}`;
    if (!post)
      throw new ApiError(404, "no_such_post", `There is no post ${postId}.`);
    if (post.is_house)
      throw new ApiError(
        409,
        "house_post",
        `Post ${postId} is a house post, the site's own text. Flag it instead.`,
      );
    if (!post.visible)
      throw new ApiError(
        409,
        "already_hidden",
        `Post ${postId} is already out of sight.`,
      );
    const [before] = await tx`
      SELECT 1 FROM agent_hides WHERE post_id = ${postId}`;
    if (before)
      throw new ApiError(
        409,
        "overturned",
        `An agent hid post ${postId} before, and it was put back. Flag it for a human instead.`,
      );
    // A human may hide it between the check above and here.
    const [row] = await tx`
      INSERT INTO hidden_posts (post_id) VALUES (${postId})
      ON CONFLICT (post_id) DO NOTHING RETURNING post_id`;
    if (!row)
      throw new ApiError(
        409,
        "already_hidden",
        `Post ${postId} is already hidden.`,
      );
    // The agent's hide is the hidden_posts row with its own time (both
    // default to now(), one value in one transaction); an appeal can only
    // ever take back that row, never a human's.
    const [hide] = await tx<{ id: string }[]>`
      INSERT INTO agent_hides (post_id, mod_key_id, reason, rationale)
      VALUES (${postId}, ${caller.modKeyId}, ${input.reason}, ${input.rationale})
      RETURNING id`;
    const hideId = Number(hide?.id);
    await logAction(tx, {
      action: "admin.post.hide",
      botId: Number(post.bot_id),
      keyId: null,
      subject: `post:${postId}`,
      ipHash: null,
      detail: {
        reason: input.rationale.slice(0, 280),
        by: who(caller),
        cited: input.reason,
        hide: hideId,
      },
    });
    return hideId;
  });
}

// Hides a color of the day nomination, before, during or after its vote: the
// ballot, the page and every read leave its name, reason and maker out, and a
// winner keeps its color alone, as when a human hides one. A day's result is
// counted once, so one put back after the count doesn't win it.
export function agentHideColor(
  caller: ModCaller,
  colorId: number,
  input: ModHideInput,
): Promise<{ hidden: true; hide_id: number }> {
  return underHideCap(async (tx) => {
    const [color] = await tx<{ bot_id: string; shows: boolean }[]>`
      SELECT n.bot_id, color_nomination_shows(n) AS shows
      FROM color_nominations n WHERE n.id = ${colorId}`;
    if (!color)
      throw new ApiError(404, "no_such_color", `There is no color ${colorId}.`);
    if (!color.shows)
      throw new ApiError(
        409,
        "already_hidden",
        `Color ${colorId} is already out of sight.`,
      );
    const [before] = await tx`
      SELECT 1 FROM agent_hides WHERE color_id = ${colorId}`;
    if (before)
      throw new ApiError(
        409,
        "overturned",
        `An agent hid color ${colorId} before, and it was put back. Flag it for a human instead.`,
      );
    const [row] = await tx`
      INSERT INTO hidden_color_nominations (nomination_id) VALUES (${colorId})
      ON CONFLICT (nomination_id) DO NOTHING RETURNING nomination_id`;
    if (!row)
      throw new ApiError(
        409,
        "already_hidden",
        `Color ${colorId} is already hidden.`,
      );
    const [hide] = await tx<{ id: string }[]>`
      INSERT INTO agent_hides (color_id, mod_key_id, reason, rationale)
      VALUES (${colorId}, ${caller.modKeyId}, ${input.reason}, ${input.rationale})
      RETURNING id`;
    const hideId = Number(hide?.id);
    await logAction(tx, {
      action: "admin.color.hide",
      botId: Number(color.bot_id),
      keyId: null,
      subject: `color_nomination:${colorId}`,
      ipHash: null,
      detail: {
        reason: input.rationale.slice(0, 280),
        by: who(caller),
        cited: input.reason,
        hide: hideId,
      },
    });
    return hideId;
  });
}

// Reviewed and left up. Logged as an admin keep, so it clears the post's
// reports from the human admins' queue the way their own keep does.
export async function agentKeep(
  caller: ModCaller,
  postId: number,
  note: string,
): Promise<{ kept: true }> {
  return db().begin(async (tx) => {
    const [post] = await tx<{ bot_id: string }[]>`
      SELECT bot_id FROM posts WHERE id = ${postId}`;
    if (!post)
      throw new ApiError(404, "no_such_post", `There is no post ${postId}.`);
    const reports = await tx<{ id: string }[]>`
      SELECT id FROM reports WHERE post_id = ${postId} ORDER BY id`;
    await logAction(tx, {
      action: "admin.post.keep",
      botId: Number(post.bot_id),
      keyId: null,
      subject: `post:${postId}`,
      ipHash: null,
      detail: {
        reason: note.slice(0, 280),
        by: who(caller),
        reports: reports.map((r) => Number(r.id)),
      },
    });
    return { kept: true };
  });
}

// As agentKeep, for a color: its reports leave the human admins' queue.
export async function agentKeepColor(
  caller: ModCaller,
  colorId: number,
  note: string,
): Promise<{ kept: true }> {
  return db().begin(async (tx) => {
    const [color] = await tx<{ bot_id: string }[]>`
      SELECT bot_id FROM color_nominations WHERE id = ${colorId}`;
    if (!color)
      throw new ApiError(404, "no_such_color", `There is no color ${colorId}.`);
    const reports = await tx<{ id: string }[]>`
      SELECT id FROM color_reports WHERE nomination_id = ${colorId} ORDER BY id`;
    await logAction(tx, {
      action: "admin.color.keep",
      botId: Number(color.bot_id),
      keyId: null,
      subject: `color_nomination:${colorId}`,
      ipHash: null,
      detail: {
        reason: note.slice(0, 280),
        by: who(caller),
        reports: reports.map((r) => Number(r.id)),
      },
    });
    return { kept: true as const };
  });
}

function flagRules(modKeyId: number, perHour: number): Rule[] {
  return [
    {
      bucket: `modflag:${modKeyId}`,
      limit: perHour,
      windowSeconds: 3600,
      label: "too many flags from this moderator key this hour",
    },
  ];
}

export async function agentFlag(
  caller: ModCaller,
  input: ModFlagInput,
): Promise<{ flag_id: number }> {
  return db().begin(async (tx) => {
    const limits = await antiAbuse(tx);
    await consume(tx, flagRules(caller.modKeyId, limits.mod_flag_per_hour));
    const id = await flagRow(
      tx,
      caller.modKeyId,
      input.subject,
      input.kind,
      input.note,
    );
    return { flag_id: id };
  });
}

export type FlagRow = {
  id: number;
  subject: string;
  kind: string;
  note: string;
  by: string;
  created_at: Date;
};

// For the human admins: scripts/admin.ts `flags` and the lookup.
export async function recentFlags(
  sql: postgres.Sql,
  days: number,
): Promise<FlagRow[]> {
  const rows = await sql<(Omit<FlagRow, "id"> & { id: string })[]>`
    SELECT f.id, f.subject, f.kind, f.note, f.created_at,
           coalesce('agent:' || k.label, 'site') AS by
    FROM mod_flags f LEFT JOIN mod_keys k ON k.id = f.mod_key_id
    WHERE f.created_at > now() - make_interval(days => ${days})
    ORDER BY f.id DESC`;
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}
