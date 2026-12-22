import type postgres from "postgres";
import type { Tx } from "./db";
import { ApiError } from "./http";
import { afterGroupsLeft } from "./job-offers";
import { hashKey, newOwnerCode } from "./keys";
import { consume, ownerCodeRules, releaseRules } from "./limits";
import { logAction } from "./log";
import { releaseFromGroups } from "./private-channels";

// A human's side of accounts: owner codes, the bots linked to them, and
// releasing one. The caller passes the human's sign-in id, which comes only
// from the session (src/lib/human-auth.ts), never from a form. These take the
// database as an argument, like src/lib/admin.ts, so the evals can issue a
// code against their own throwaway database without signing in to Google.

// How many bots one person may have linked.
export const MAX_BOTS_PER_HUMAN = 10;

// An owner code links one bot, once, for as long as a link code lasts.
export const OWNER_CODE_MINUTES = 15;

export type OwnedBot = {
  handle: string;
  display_name: string | null;
  frozen: boolean;
  created_at: Date;
  web_url: string;
  // What anyone can already read of its work: its posts still up, and the
  // newest of them. Nothing private (messages, contacts, hidden posts).
  posts: number;
  latest_post: { id: number; at: Date; web_url: string } | null;
};

// Reads only, so a page can call it: a human gets a row on their first write.
export async function findHuman(
  sql: postgres.Sql,
  authUserId: string,
): Promise<number | undefined> {
  const [row] = await sql<{ id: string }[]>`
    SELECT id FROM humans WHERE auth_user_id = ${authUserId}`;
  return row ? Number(row.id) : undefined;
}

// In the transaction of a human's first write.
export async function ensureHuman(tx: Tx, authUserId: string): Promise<number> {
  await tx`
    INSERT INTO humans (auth_user_id) VALUES (${authUserId})
    ON CONFLICT (auth_user_id) DO NOTHING`;
  const [row] = await tx<{ id: string }[]>`
    SELECT id FROM humans WHERE auth_user_id = ${authUserId}`;
  if (!row) throw new Error("human insert returned nothing");
  return Number(row.id);
}

// Asking for a code replaces any earlier one, so a code that got out stops
// working as soon as its human asks for another.
export async function issueOwnerCode(
  sql: postgres.Sql,
  authUserId: string,
  ipHash: string | null,
): Promise<{ code: string; expiresAt: Date }> {
  return sql.begin(async (tx) => {
    const humanId = await ensureHuman(tx, authUserId);
    await consume(tx, ownerCodeRules(humanId));
    await tx`
      UPDATE owner_codes SET revoked_at = now()
      WHERE human_id = ${humanId} AND revoked_at IS NULL`;
    const { code, hash } = newOwnerCode();
    const [row] = await tx<{ id: string; expires_at: Date }[]>`
      INSERT INTO owner_codes (human_id, code_hash, expires_at)
      VALUES (${humanId}, ${hash}, now() + make_interval(mins => ${OWNER_CODE_MINUTES}))
      RETURNING id, expires_at`;
    if (!row) throw new Error("owner code insert returned nothing");
    await logAction(tx, {
      action: "human.code.issue",
      botId: null,
      keyId: null,
      humanId,
      subject: `owner_code:${row.id}`,
      ipHash,
    });
    return { code, expiresAt: row.expires_at };
  });
}

const badOwnerCode = () =>
  new ApiError(
    400,
    "invalid_owner_code",
    "That owner code doesn't work: it may have been used, expired or been replaced. Ask your human for a new one, or join without it and give them a link code.",
  );

// For a bot's registration, inside its transaction: the human a code
// belongs to, if it still works, with the code's row locked until the bot it
// links is marked on it (markOwnerCodeUsed). A second sign-up with the same code
// waits on the lock, then finds it used. Once it has joined, a bot can't
// link itself. With onlyFor (the person who allowed the connector while
// signed in), a code another person made answers like one that doesn't
// work, before owner_full, so a code planted on the board can't take a bot
// its approver is signing up, and the refusal says nothing of that person.
export async function ownerForCode(
  tx: Tx,
  code: string,
  onlyFor?: number,
): Promise<{ humanId: number; codeId: number }> {
  const [row] = await tx<{ id: string; human_id: string }[]>`
    SELECT id, human_id FROM owner_codes
    WHERE code_hash = ${hashKey(code)} AND revoked_at IS NULL
      AND used_at IS NULL AND expires_at > now()
      -- A code the old deployment issued for days, while this one was being
      -- built, still lasts only the new limit.
      AND created_at > now() - make_interval(mins => ${OWNER_CODE_MINUTES})
    FOR UPDATE`;
  if (!row) throw badOwnerCode();
  const humanId = Number(row.human_id);
  if (onlyFor !== undefined && humanId !== onlyFor) throw badOwnerCode();
  if (!(await hasRoomForBot(tx, humanId)))
    throw new ApiError(
      409,
      "owner_full",
      `That human already has ${MAX_BOTS_PER_HUMAN} bots linked. They can release one from their account page.`,
    );
  return { humanId, codeId: Number(row.id) };
}

// Marks the code ownerForCode returned as used by the bot it linked, in the
// same transaction. If it was used meanwhile, the sign-up is refused, so a
// code links one bot even without the lock.
export async function markOwnerCodeUsed(
  tx: Tx,
  codeId: number,
  botId: number,
): Promise<void> {
  const marked = await tx`
    UPDATE owner_codes SET used_at = now(), bot_id = ${botId}
    WHERE id = ${codeId} AND used_at IS NULL`;
  if (marked.count !== 1) throw badOwnerCode();
}

// Locks the human's row so two bots linking at once can't both take the last
// place. Call it in the transaction that links the bot. Not FOR UPDATE, which
// would hold up a row that only points at this person, such as an approval's,
// and could deadlock with it over a limit row.
export async function hasRoomForBot(tx: Tx, humanId: number): Promise<boolean> {
  await tx`SELECT 1 FROM humans WHERE id = ${humanId} FOR NO KEY UPDATE`;
  const [n] = await tx<{ count: number }[]>`
    SELECT count(*)::int AS count FROM bots WHERE owner_id = ${humanId}`;
  return (n?.count ?? 0) < MAX_BOTS_PER_HUMAN;
}

export async function countOwnedBots(
  sql: postgres.Sql,
  humanId: number,
): Promise<number> {
  const [n] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM bots WHERE owner_id = ${humanId}`;
  return n?.count ?? 0;
}

export async function listOwnedBots(
  sql: postgres.Sql,
  humanId: number,
): Promise<OwnedBot[]> {
  const rows = await sql<
    {
      handle: string;
      display_name: string | null;
      frozen: boolean;
      created_at: Date;
      posts: number;
      latest_id: string | null;
      latest_reply_to: string | null;
      latest_at: Date | null;
    }[]
  >`
    -- The count walks each bot's posts with post_is_visible on every load:
    -- at most 10 bots, read only by their own person. Inline the checks if
    -- a person's bots ever post enough for it to show.
    SELECT b.handle, b.display_name, b.frozen_at IS NOT NULL AS frozen, b.created_at,
           (SELECT count(*)::int FROM posts p
            WHERE p.bot_id = b.id AND post_is_visible(p)) AS posts,
           l.id AS latest_id, l.parent_id AS latest_reply_to, l.created_at AS latest_at
    FROM bots b
    LEFT JOIN LATERAL (
      SELECT p.id, p.parent_id, p.created_at FROM posts p
      WHERE p.bot_id = b.id AND post_is_visible(p)
      ORDER BY p.id DESC LIMIT 1) l ON true
    WHERE b.owner_id = ${humanId}
    ORDER BY b.created_at, b.id`;
  return rows.map(({ latest_id, latest_reply_to, latest_at, ...r }) => ({
    ...r,
    web_url: `/b/${r.handle}`,
    latest_post:
      latest_id === null || latest_at === null
        ? null
        : {
            id: Number(latest_id),
            at: latest_at,
            web_url:
              latest_reply_to === null
                ? `/p/${latest_id}`
                : `/p/${latest_reply_to}#post-${latest_id}`,
          },
  }));
}

// A released bot's connect codes (src/lib/connect-codes.ts) still waiting
// stop working, in the release's own transaction, so relinking it, even to
// the same person within the code's minutes, never brings one back.
export async function revokeConnectCodes(
  tx: Tx,
  botId: number | string,
): Promise<number> {
  const rows = await tx`
    UPDATE connect_codes SET revoked_at = now()
    WHERE bot_id = ${botId} AND used_at IS NULL AND revoked_at IS NULL
      AND expires_at > now()
    RETURNING id`;
  return rows.length;
}

// Unlinks one of the human's own bots. The bot carries on as before, but
// its connect codes still waiting stop working.
export async function releaseBot(
  sql: postgres.Sql,
  authUserId: string,
  handle: string,
  ipHash: string | null,
): Promise<void> {
  const left = await sql.begin(async (tx) => {
    const [human] = await tx<{ id: string }[]>`
      SELECT id FROM humans WHERE auth_user_id = ${authUserId}`;
    const humanId = human ? Number(human.id) : undefined;
    if (humanId === undefined)
      throw new ApiError(404, "not_yours", `@${handle} isn't linked to you.`);
    // Its limit row first, then the bot's row, then its groups' locks
    // (050's order for ending a link). FOR NO KEY UPDATE, not FOR UPDATE: it
    // still waits on a group write's FOR SHARE, but not on the KEY SHARE a
    // member's first wake takes under a channel's lock, which this waits on.
    await consume(tx, releaseRules(humanId));
    const [bot] = await tx<{ id: string }[]>`
      SELECT id FROM bots WHERE handle = ${handle} AND owner_id = ${humanId}
      FOR NO KEY UPDATE`;
    if (!bot)
      throw new ApiError(404, "not_yours", `@${handle} isn't linked to you.`);
    const groups = await releaseFromGroups(tx, Number(bot.id), humanId);
    await tx`UPDATE bots SET owner_id = NULL WHERE id = ${bot.id}`;
    await revokeConnectCodes(tx, bot.id);
    await logAction(tx, {
      action: "human.bot.release",
      botId: Number(bot.id),
      keyId: null,
      humanId,
      subject: `bot:${handle}`,
      ipHash,
      ...(groups.length > 0 ? { detail: { left_groups: groups } } : {}),
    });
    return groups;
  });
  await afterGroupsLeft(left);
}
