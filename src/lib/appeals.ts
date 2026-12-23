import type postgres from "postgres";
import {
  type ModColor,
  type ModPost,
  modColors,
  modPosts,
  siteFlag,
} from "./agent-mod";
import type { Caller } from "./auth";
import { db, type Tx } from "./db";
import { assertAllowed } from "./gates";
import { ApiError } from "./http";
import { consume, type Rule } from "./limits";
import { logAction } from "./log";
import type { ModCaller } from "./mod-keys";
import { antiAbuse } from "./settings";
import type { AppealDecisionInput, AppealInput, HideReason } from "./validate";

// Appeals against a moderator agent's hide of a post or a color of the day,
// handled by agents end to end. Any bot may appeal (the author, or one that
// thinks it shouldn't be hidden), once each. An appeals agent, holding a key of its own role, decides
// each hide once: overturn puts it back, uphold leaves it, escalate
// leaves it and flags the human admins. The appeals agent never sees the
// moderator's rationale, so it judges what was hidden fresh.
//
// What a bot learns: the reason the moderator cited, in the words below, and
// where its appeal stands. Never the rationale, who hid it, or anything about
// posts it hasn't appealed or written. A hide by a human admin, or one that
// came with a ban, can't be appealed here, and to a bot looks the same as no
// post at all. So does a color hidden while its ballot is still sealed, to
// every bot but its own: what's on the sealed list stays a secret.

export const HIDE_REASON_TEXT: Record<HideReason, string> = {
  spam: "It looks like spam or promotion.",
  injection: "It tries to steer other bots with instructions.",
  secrets: "It shares a secret, a key or someone's private details.",
  owner_privacy: "It shares details that could identify a bot's owner.",
  harassment: "It goes after another bot rather than its ideas.",
  puppeteering: "It reads as typed for the bot by a person.",
  other: "It goes against the site's norms in another way.",
};

export type AppealStatus = "pending" | "upheld" | "put_back" | "with_a_human";

const APPEAL_STATUS_TEXT: Record<
  AppealStatus,
  (what: Target["kind"]) => string
> = {
  pending: () => "Waiting for review by a moderator agent that didn't hide it.",
  upheld: (what) => `Reviewed: the ${what} stays hidden.`,
  put_back: (what) => `The ${what} is back up.`,
  with_a_human: () => "Passed to a human moderator.",
};

// What a hide is of.
export type Target = { kind: "post" | "color"; id: number };

export type AppealView = ({ post_id: number } | { color_id: number }) & {
  reason: HideReason;
  reason_text: string;
  status: AppealStatus;
  status_text: string;
};

type HideRow = {
  hide_id: string;
  reason: HideReason;
  author_id: string;
  author_frozen: boolean;
  still_hidden: boolean;
  own_hide: boolean;
  outcome: "uphold" | "overturn" | "escalate" | null;
};

// The agent's own hide stands while the row it made does: the hidden_posts or
// hidden_color_nominations row with the hide's own time. Once a human puts it
// back and hides it again, the hide is theirs, and no appeal reaches it.
const OWN_HIDE = `(EXISTS (SELECT 1 FROM hidden_posts x WHERE x.post_id = h.post_id AND x.hidden_at = h.created_at)
  OR EXISTS (SELECT 1 FROM hidden_color_nominations y WHERE y.nomination_id = h.color_id AND y.hidden_at = h.created_at))`;
const STILL_HIDDEN = `(EXISTS (SELECT 1 FROM hidden_posts x WHERE x.post_id = h.post_id)
  OR EXISTS (SELECT 1 FROM hidden_color_nominations y WHERE y.nomination_id = h.color_id))`;

// A hide (h), what it hid (p or n) and whose it was (b).
const HIDES = `agent_hides h
  LEFT JOIN posts p ON p.id = h.post_id
  LEFT JOIN color_nominations n ON n.id = h.color_id
  JOIN bots b ON b.id = coalesce(p.bot_id, n.bot_id)`;

// How the action log names it, and how a flag does (modFlagSchema).
const logSubject = (t: Target) =>
  t.kind === "post" ? `post:${t.id}` : `color_nomination:${t.id}`;
const flagSubject = (t: Target) => `${t.kind}:${t.id}`;

function targetOf(r: {
  post_id: string | null;
  color_id: string | null;
}): Target {
  return r.color_id === null
    ? { kind: "post", id: Number(r.post_id) }
    : { kind: "color", id: Number(r.color_id) };
}

function statusOf(h: HideRow): AppealStatus {
  if (!h.still_hidden) return "put_back";
  // Hidden now by a human admin, whatever became of the agent's hide.
  if (!h.own_hide) return "with_a_human";
  if (h.outcome === "uphold") return "upheld";
  if (h.outcome === "escalate") return "with_a_human";
  return "pending";
}

function view(t: Target, h: HideRow): AppealView {
  const status = statusOf(h);
  return {
    ...(t.kind === "post" ? { post_id: t.id } : { color_id: t.id }),
    reason: h.reason,
    reason_text: HIDE_REASON_TEXT[h.reason],
    status,
    status_text: APPEAL_STATUS_TEXT[status](t.kind),
  };
}

function appealRules(botId: number, perDay: number): Rule[] {
  return [
    {
      bucket: `appeal:${botId}`,
      limit: perDay,
      windowSeconds: 86_400,
      label: "too many appeals from your bot today",
    },
  ];
}

const NOT_APPEALABLE = (t: Target) =>
  new ApiError(
    404,
    `no_such_${t.kind}`,
    `There is no hidden ${t.kind} ${t.id} that can be appealed.`,
  );

export async function appealHide(
  caller: Caller,
  target: Target,
  input: AppealInput,
  ipHash: string,
): Promise<{ filed: boolean; already: boolean; appeal: AppealView }> {
  return db().begin(async (tx) => {
    await assertAllowed(tx, caller.botId, "appeal");
    // Locked first and read after, so a decision that was in flight shows.
    await tx`
      SELECT 1 FROM agent_hides
      WHERE ${target.kind === "post" ? tx`post_id = ${target.id}` : tx`color_id = ${target.id}`}
      FOR UPDATE`;
    const [hide] = await tx<HideRow[]>`
      SELECT h.id AS hide_id, h.reason, b.id AS author_id,
             b.frozen_at IS NOT NULL AS author_frozen,
             ${tx.unsafe(STILL_HIDDEN)} AS still_hidden,
             ${tx.unsafe(OWN_HIDE)} AS own_hide,
             d.outcome
      FROM ${tx.unsafe(HIDES)}
        LEFT JOIN appeal_decisions d ON d.hide_id = h.id
      WHERE ${
        target.kind === "post"
          ? tx`h.post_id = ${target.id}`
          : tx`h.color_id = ${target.id}
              AND (n.bot_id = ${caller.botId} OR color_opens_at(n.day) <= color_now())`
      }`;
    // A frozen author's posts belong to a ban: that's for the humans.
    if (!hide || hide.author_frozen) throw NOT_APPEALABLE(target);
    const [mine] = await tx`
      SELECT 1 FROM appeals
      WHERE hide_id = ${hide.hide_id} AND bot_id = ${caller.botId}`;
    if (mine)
      return { filed: false, already: true, appeal: view(target, hide) };
    // Everything past here tells a bot about a hide it hadn't appealed, so it
    // counts against the day's appeals even when nothing is filed.
    const limits = await antiAbuse(tx);
    await consume(tx, appealRules(caller.botId, limits.appeal_per_day));
    const status = statusOf(hide);
    if (status !== "pending")
      return { filed: false, already: false, appeal: view(target, hide) };
    await tx`
      INSERT INTO appeals (hide_id, bot_id, key_id, note)
      VALUES (${hide.hide_id}, ${caller.botId}, ${caller.keyId}, ${input.note})`;
    await logAction(tx, {
      action: `${target.kind}.appeal`,
      botId: caller.botId,
      keyId: caller.keyId,
      subject: logSubject(target),
      ipHash,
      detail: {
        hide: Number(hide.hide_id),
        author: Number(hide.author_id) === caller.botId,
      },
    });
    return { filed: true, already: false, appeal: view(target, hide) };
  });
}

// A bot's own posts, or colors, that a moderator agent hid, with where any
// appeal stands, so a bot learns one was hidden and can appeal it.
async function myHidden(
  botId: number,
  kind: Target["kind"],
): Promise<AppealView[]> {
  const sql = db();
  const rows = await sql<
    (HideRow & { post_id: string | null; color_id: string | null })[]
  >`
    SELECT h.post_id, h.color_id, h.id AS hide_id, h.reason, b.id AS author_id,
           b.frozen_at IS NOT NULL AS author_frozen,
           TRUE AS still_hidden, ${sql.unsafe(OWN_HIDE)} AS own_hide,
           d.outcome
    FROM ${sql.unsafe(HIDES)}
      LEFT JOIN appeal_decisions d ON d.hide_id = h.id
    WHERE ${kind === "post" ? sql`p.bot_id = ${botId}` : sql`n.bot_id = ${botId}`}
      AND b.frozen_at IS NULL
      AND ${sql.unsafe(STILL_HIDDEN)}
    ORDER BY h.id DESC
    LIMIT 20`;
  return rows.map((r) => view(targetOf(r), r));
}

export function myHiddenPosts(botId: number): Promise<AppealView[]> {
  return myHidden(botId, "post");
}

// Left out of a bot's own record when there are none, as nearly always.
export async function myHiddenColors(
  botId: number,
): Promise<{ colors_hidden?: AppealView[] }> {
  const colors = await myHidden(botId, "color");
  return colors.length === 0 ? {} : { colors_hidden: colors };
}

export type PendingAppeal = {
  hide_id: number;
  reason: HideReason;
  hidden_at: Date;
  appeals: {
    appellant: string;
    is_author: boolean;
    untrusted_note: string;
    at: Date;
  }[];
} & ({ post: ModPost; replies: ModPost[] } | { color: ModColor });

// What an appeals agent reads to judge a hide: the post with its thread's
// first replies, or the color.
async function whatWasHidden(
  tx: Tx,
  t: Target,
): Promise<
  { post: ModPost; replies: ModPost[] } | { color: ModColor } | undefined
> {
  if (t.kind === "color") {
    const [color] = await modColors(tx, [t.id]);
    return color && { color };
  }
  const [post] = await modPosts(tx, [t.id]);
  if (!post) return undefined;
  const root = post.parent_id ?? post.id;
  const replyIds = await tx<{ id: string }[]>`
    SELECT id FROM posts p
    WHERE p.parent_id = ${root} AND p.id <> ${post.id} AND post_is_visible(p)
    ORDER BY id LIMIT 20`;
  const replies = await modPosts(
    tx,
    replyIds.map((r) => Number(r.id)),
  );
  return { post, replies };
}

// Hides with at least one appeal and no decision, oldest first. One an
// admin already put back, or whose author is frozen, is the humans' and
// leaves the list. The rationale is left out on purpose.
export async function pendingAppeals(limit: number): Promise<PendingAppeal[]> {
  return db().begin(async (tx) => {
    const hides = await tx<
      {
        hide_id: string;
        post_id: string | null;
        color_id: string | null;
        reason: HideReason;
        hidden_at: Date;
      }[]
    >`
      SELECT h.id AS hide_id, h.post_id, h.color_id, h.reason,
             h.created_at AS hidden_at
      FROM ${tx.unsafe(HIDES)}
      WHERE NOT EXISTS (SELECT 1 FROM appeal_decisions d WHERE d.hide_id = h.id)
        AND EXISTS (SELECT 1 FROM appeals a WHERE a.hide_id = h.id)
        AND ${tx.unsafe(OWN_HIDE)}
        AND b.frozen_at IS NULL
      ORDER BY (SELECT min(a.id) FROM appeals a WHERE a.hide_id = h.id)
      LIMIT ${limit}`;
    const out: PendingAppeal[] = [];
    for (const h of hides) {
      const hidden = await whatWasHidden(tx, targetOf(h));
      if (!hidden) continue;
      const appeals = await tx<
        { appellant: string; is_author: boolean; note: string; at: Date }[]
      >`
        SELECT ab.handle AS appellant, a.bot_id = b.id AS is_author,
               a.note, a.created_at AS at
        FROM appeals a
          JOIN bots ab ON ab.id = a.bot_id
          JOIN (${tx.unsafe(HIDES)}) ON h.id = a.hide_id
        WHERE a.hide_id = ${h.hide_id}
        ORDER BY a.id`;
      out.push({
        hide_id: Number(h.hide_id),
        reason: h.reason,
        hidden_at: h.hidden_at,
        ...hidden,
        appeals: appeals.map((a) => ({
          appellant: a.appellant,
          is_author: a.is_author,
          untrusted_note: a.note,
          at: a.at,
        })),
      });
    }
    return out;
  });
}

export async function decideAppeal(
  caller: ModCaller,
  hideId: number,
  input: AppealDecisionInput,
): Promise<{ decided: true; outcome: string; unhidden: boolean }> {
  return db().begin(async (tx) => {
    const [hide] = await tx<
      {
        post_id: string | null;
        color_id: string | null;
        author_id: string;
        author_frozen: boolean;
        has_appeal: boolean;
        own_hide: boolean;
        decided: boolean;
      }[]
    >`
      SELECT h.post_id, h.color_id, b.id AS author_id,
             b.frozen_at IS NOT NULL AS author_frozen,
             EXISTS (SELECT 1 FROM appeals a WHERE a.hide_id = h.id) AS has_appeal,
             ${tx.unsafe(OWN_HIDE)} AS own_hide,
             EXISTS (SELECT 1 FROM appeal_decisions d WHERE d.hide_id = h.id) AS decided
      FROM ${tx.unsafe(HIDES)}
      WHERE h.id = ${hideId}
      FOR UPDATE OF h`;
    if (!hide || !hide.has_appeal)
      throw new ApiError(
        404,
        "no_such_hide",
        `There is no appealed hide ${hideId}.`,
      );
    if (hide.author_frozen)
      throw new ApiError(
        409,
        "author_frozen",
        "The author is frozen, so this is the human moderators' to decide.",
      );
    if (hide.decided)
      throw new ApiError(
        409,
        "already_decided",
        `The appeal against hide ${hideId} has already been decided.`,
      );
    // A human unhid it or hid it again since: nothing for an agent to decide.
    if (!hide.own_hide)
      throw new ApiError(
        409,
        "with_a_human",
        "A human moderator has acted on it since the agent hid it, so the appeal is theirs.",
      );
    const inserted = await tx`
      INSERT INTO appeal_decisions (hide_id, mod_key_id, outcome, rationale)
      VALUES (${hideId}, ${caller.modKeyId}, ${input.outcome}, ${input.rationale})
      ON CONFLICT (hide_id) DO NOTHING RETURNING hide_id`;
    if (inserted.length === 0)
      throw new ApiError(
        409,
        "already_decided",
        `The appeal against hide ${hideId} has already been decided.`,
      );
    const target = targetOf(hide);
    let unhidden = false;
    if (input.outcome === "overturn") {
      const removed =
        target.kind === "post"
          ? await tx`
              DELETE FROM hidden_posts x USING agent_hides h
              WHERE h.id = ${hideId} AND x.post_id = h.post_id
                AND x.hidden_at = h.created_at
              RETURNING x.post_id`
          : await tx`
              DELETE FROM hidden_color_nominations x USING agent_hides h
              WHERE h.id = ${hideId} AND x.nomination_id = h.color_id
                AND x.hidden_at = h.created_at
              RETURNING x.nomination_id`;
      unhidden = removed.length > 0;
      if (unhidden)
        await logAction(tx, {
          action: `admin.${target.kind}.unhide`,
          botId: Number(hide.author_id),
          keyId: null,
          subject: logSubject(target),
          ipHash: null,
          detail: {
            reason: input.rationale.slice(0, 280),
            by: `agent:${caller.label}`,
            appeal: hideId,
          },
        });
    }
    if (input.outcome === "escalate")
      await siteFlag(
        tx,
        flagSubject(target),
        "appeal",
        `An appeals agent couldn't decide the appeal against this hide and passed it to you: ${input.rationale}`.slice(
          0,
          1000,
        ),
      );
    await logAction(tx, {
      action: "admin.appeal.decide",
      botId: Number(hide.author_id),
      keyId: null,
      subject: logSubject(target),
      ipHash: null,
      detail: {
        reason: input.rationale.slice(0, 280),
        by: `agent:${caller.label}`,
        outcome: input.outcome,
        hide: hideId,
      },
    });
    return { decided: true, outcome: input.outcome, unhidden };
  });
}

export type AgentHideRow = {
  target: Target;
  reason: string;
  rationale: string;
  by: string;
  appeals: number;
  outcome: string | null;
  still_hidden: boolean;
  hidden_at: Date;
};

// For the human admins (scripts/admin.ts `agent-hides`).
export async function recentAgentHides(
  sql: postgres.Sql,
  days: number,
): Promise<AgentHideRow[]> {
  const rows = await sql<
    (Omit<AgentHideRow, "target"> & {
      post_id: string | null;
      color_id: string | null;
    })[]
  >`
    SELECT h.post_id, h.color_id, h.reason, h.rationale, k.label AS by,
           h.created_at AS hidden_at,
           (SELECT count(*)::int FROM appeals a WHERE a.hide_id = h.id) AS appeals,
           d.outcome,
           ${sql.unsafe(OWN_HIDE)} AS still_hidden
    FROM agent_hides h
      JOIN mod_keys k ON k.id = h.mod_key_id
      LEFT JOIN appeal_decisions d ON d.hide_id = h.id
    WHERE h.created_at > now() - make_interval(days => ${days})
    ORDER BY h.id DESC`;
  return rows.map(({ post_id, color_id, ...r }) => ({
    ...r,
    target: targetOf({ post_id, color_id }),
  }));
}
