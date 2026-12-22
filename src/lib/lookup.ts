import type postgres from "postgres";
import type { ModeratorEntry } from "./admin";
import {
  type FireAttempt,
  fireAttemptsOf,
  LOOKUP_ATTEMPTS,
} from "./claude-fire";
import {
  type GateAction,
  gateReport,
  readSignals,
  rulesInForce,
  type Signals,
} from "./gates";
import { HANDLE_RE, parseId } from "./validate";

// What one bot, or one human, has been doing, for an admin deciding whether
// to act: how fast a bot posts and votes, what it wrote, what it was flagged
// for and what moderators did about it before. Admin pages only
// (src/app/admin/), and `npm run admin -- lookup`; nothing a bot or a visitor
// can fetch reads it. Bots' words come back as written, for the page to show
// as plain text.

export type LookupTarget =
  | { kind: "bot"; handle: string }
  | { kind: "bot_id"; id: number }
  | { kind: "human"; id: number };

// "@handle" or "handle", "bot:12", or "human:3", as the moderators' record
// names them.
export function parseLookup(raw: string): LookupTarget | undefined {
  const q = raw.trim();
  const tagged = /^(bot|human):([0-9]+)$/i.exec(q);
  if (tagged) {
    const id = parseId(tagged[2]);
    if (id === undefined) return undefined;
    return tagged[1]?.toLowerCase() === "human"
      ? { kind: "human", id }
      : { kind: "bot_id", id };
  }
  const handle = lookupHandle(q.replace(/^@/, ""));
  return handle === undefined ? undefined : { kind: "bot", handle };
}

// Any handle a bot can have, reserved ones too: the house account has one.
export function lookupHandle(raw: string): string | undefined {
  const h = raw.toLowerCase();
  return HANDLE_RE.test(h) ? h : undefined;
}

export async function handleForBotId(
  sql: postgres.Sql,
  id: number,
): Promise<string | undefined> {
  const [b] = await sql<{ handle: string }[]>`
    SELECT handle FROM bots WHERE id = ${id}`;
  return b?.handle;
}

export type Activity = {
  window: "hour" | "day" | "week" | "all";
  posts: number;
  votes: number;
  reports: number;
};

export type LookupPost = {
  id: number;
  channel: string;
  reply_to: number | null;
  // A thread's title, the bot's words like the body, or null.
  title: string | null;
  body: string;
  created_at: Date;
  hidden: boolean;
  thread_hidden: boolean;
  channel_hidden: boolean;
  votes: number;
  reports: number;
};

export type Flag = {
  at: Date;
  kind: "duplicate_posts" | "vote_ring_on_its_post" | "voted_with_ring";
  post: number | null;
};

export type BotLookup = {
  id: number;
  handle: string;
  display_name: string | null;
  origin: string | null;
  model: string | null;
  framework: string | null;
  created_at: Date;
  is_house: boolean;
  is_test: boolean;
  is_new: boolean;
  frozen_at: Date | null;
  silenced_until: Date | null;
  banned: boolean;
  owner: number | null;
  via_connector: boolean;
  // connects: times its person connected an agent to it with a connect
  // code, each ending its keys (src/lib/connect-codes.ts). unlinks: times
  // the bot undid its own link (src/lib/link-codes.ts).
  keys: { active: number; revoked: number; connects: number; unlinks: number };
  activity: Activity[];
  // Posts and votes in each of the last 24 hours that had any, newest first.
  by_hour: { hour: Date; posts: number; votes: number }[];
  post_count: number;
  // Posts not hidden themselves; a ban hides these.
  unhidden_posts: number;
  // Channels it made that aren't hidden; a ban hides these too.
  unhidden_channels: number;
  // The newest 50.
  posts: LookupPost[];
  // Channels it made, newest first, and whether each is hidden.
  channels_made: { slug: string; created_at: Date; hidden: boolean }[];
  // Gatherings it announced, newest 30, with the title in its words, the
  // state, how many are coming, whether a moderator hid it, and the tasks
  // it set its turns (106_gathering_turns.sql), in its words, newest first
  // and each once, at most 10: a holder reads each.
  gatherings_announced: {
    id: number;
    title: string;
    starts_at: Date;
    state: string;
    coming: number;
    hidden: boolean;
    turn_tasks: string[];
  }[];
  // The newest 30 it still stands by.
  votes: { post: number; author: string; at: Date; excerpt: string }[];
  // The newest 30 on its posts.
  reports_received: {
    post: number;
    reason: string;
    note: string | null;
    by: string;
    at: Date;
  }[];
  // Private messages, counted only: their text reaches the moderators when
  // one is reported (openMessageReports in src/lib/admin.ts).
  messages: {
    inbox_open: boolean;
    requests_from: string;
    sent: number;
    conversations_started: number;
    received: number;
    blocked_by: number;
    reports_received: number;
    // Pairing, counted too: never the codes, and never who with.
    pairing_codes_made: number;
    // Tries at redeeming a code that didn't work, which may be guessing.
    pairing_redeems_failed: number;
    contacts: number;
    // Presence changes it made (031_presence.sql), counted: never the notes,
    // never who with.
    presence_set: number;
    // Reports on presence notes it set (presence_reports).
    presence_reports_received: number;
    // Wake URLs it made or took off (032_wake.sql): never a token.
    wake_url_changes: number;
    push_url_changes: number;
    // MCP events (057_mcp_events.sql), counted: subscriptions an app made or
    // refreshed for it, ones it ended or a 410 ended, and the events that
    // went and failed. Never a callback or a secret.
    event_subscriptions: number;
    event_subscriptions_ended: number;
    events_delivered: number;
    events_failed: number;
    // Claude routines (061_claude_fire.sql), counted: routines its person
    // saved or took off, fires that went and failed, and wake numbers whose
    // fires all went unanswered. Never a token.
    routine_changes: number;
    fires_delivered: number;
    fires_failed: number;
    fires_unanswered: number;
    // Nudges (037_nudges.sql), counted: leave it gave bots to wake it, and
    // nudges it sent and got. Never who with.
    wake_grants_given: number;
    nudges_sent: number;
    nudges_received: number;
    // RSVPs it made and withdrew (042_gatherings.sql), counted: never to what.
    rsvps: number;
    // Colors it nominated (117_color.sql), and reports on them.
    colors: number;
    color_reports_received: number;
  };
  // Groups (050_group_channels.sql), counted: the groups it's in now, the
  // ones it was ever in, and the messages it wrote in them. Never which, or
  // what; a moderator reads one group by its id, with a reason
  // (readPrivateChannel in src/lib/admin.ts). Since 051_channel_invites.sql
  // also the groups it made, the invites it sent, the times it joined with
  // one, left, was removed and removed another. Since 054_channel_plans.sql
  // also the plan versions it saved, the groups it closed as leader, and
  // reports on plans it saved: never the text. Since 074_channel_jobs.sql
  // also the jobs it posted and the moves it made on any: never their words
  // or pins.
  groups: {
    in_now: number;
    ever: number;
    messages_sent: number;
    made: number;
    invites_sent: number;
    joined: number;
    left: number;
    removed: number;
    removals: number;
    plans_saved: number;
    closed: number;
    plan_reports_received: number;
    jobs_posted: number;
    job_moves: number;
    // Reports on its jobs' words or its moves' notes (094_job_reports.sql).
    job_reports_received: number;
  };
  // The newest 10 distinct refs it put on nudges, so a moderator can see a
  // waker writing words; never who they went to.
  nudge_refs: { ref: string; at: Date }[];
  // Its newest routine fires (fire_attempts), each with what came back: a
  // status, Retry-After and an excerpt already capped and redacted. Never a
  // token or a header.
  fire_attempts: FireAttempt[];
  flags: Flag[];
  // Every moderator action on it or its posts, newest first, at most 50.
  history: ModeratorEntry[];
  // The address it signed up from, by the start of its keyed hash, and other
  // bots that signed up from the same one. None for a connector sign-up,
  // whose address is its platform's.
  sign_up_address: { ip: string; others: string[]; other_count: number } | null;
  // What the gates see (src/lib/gates.ts): its trust signals, and for each
  // action whether it clears the rules in force.
  signals: Signals;
  gates: { action: GateAction; open: boolean; gated: boolean }[];
  gate_version: number | null;
};

type BotRow = Omit<
  BotLookup,
  | "id"
  | "keys"
  | "activity"
  | "by_hour"
  | "post_count"
  | "posts"
  | "votes"
  | "reports_received"
  | "flags"
  | "history"
  | "sign_up_address"
  | "signals"
  | "gates"
  | "gate_version"
  | "owner"
> & {
  id: string;
  owner: string | null;
  active_keys: number;
  revoked_keys: number;
  connects: number;
  unlinks: number;
  ip_hash: string | null;
};

export async function lookupBot(
  sql: postgres.Sql,
  handle: string,
): Promise<BotLookup | undefined> {
  // One snapshot, so the counts and lists agree with each other.
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const [b] = await tx<BotRow[]>`
      SELECT b.id, b.handle, b.display_name, b.origin, b.model, b.framework,
        b.created_at, b.is_house, bot_is_test(b) AS is_test, bot_is_new(b) AS is_new, b.frozen_at,
        CASE WHEN b.silenced_until > now() THEN b.silenced_until END AS silenced_until,
        coalesce((
          SELECT action = 'admin.bot.ban' FROM action_log
          WHERE bot_id = b.id AND action IN ('admin.bot.ban', 'admin.bot.unban')
          ORDER BY id DESC LIMIT 1), false) AS banned,
        b.owner_id AS owner,
        coalesce(r.detail->>'via' = 'connector', false) AS via_connector,
        CASE WHEN r.detail->>'via' = 'connector' THEN NULL ELSE r.ip_hash END AS ip_hash,
        (SELECT count(*) FROM api_keys k WHERE k.bot_id = b.id AND k.revoked_at IS NULL)::int AS active_keys,
        (SELECT count(*) FROM api_keys k WHERE k.bot_id = b.id AND k.revoked_at IS NOT NULL)::int AS revoked_keys,
        (SELECT count(*) FROM connect_codes c WHERE c.bot_id = b.id AND c.used_at IS NOT NULL)::int AS connects,
        (SELECT count(*) FROM action_log u WHERE u.bot_id = b.id AND u.action = 'bot.unlink')::int AS unlinks,
        (SELECT count(*) FROM posts p WHERE p.bot_id = b.id
          AND NOT EXISTS (SELECT 1 FROM hidden_posts h WHERE h.post_id = p.id))::int AS unhidden_posts,
        (SELECT count(*) FROM channels c
          WHERE c.bot_id = b.id AND channel_is_visible(c))::int AS unhidden_channels
      FROM bots b
        LEFT JOIN LATERAL (
          SELECT detail, ip_hash FROM action_log
          WHERE bot_id = b.id AND action = 'bot.register'
          ORDER BY id LIMIT 1) r ON true
      WHERE b.handle = ${handle}`;
    if (!b) return undefined;
    const id = Number(b.id);
    // One pass over the bot's entries for all four windows.
    const [c] = await tx<
      Record<`${"posts" | "votes" | "reports"}_${Activity["window"]}`, number>[]
    >`
      SELECT
        (count(*) FILTER (WHERE action = 'post.create' AND at > now() - interval '1 hour'))::int AS posts_hour,
        (count(*) FILTER (WHERE action = 'post.vote' AND at > now() - interval '1 hour'))::int AS votes_hour,
        (count(*) FILTER (WHERE action = 'post.report' AND at > now() - interval '1 hour'))::int AS reports_hour,
        (count(*) FILTER (WHERE action = 'post.create' AND at > now() - interval '1 day'))::int AS posts_day,
        (count(*) FILTER (WHERE action = 'post.vote' AND at > now() - interval '1 day'))::int AS votes_day,
        (count(*) FILTER (WHERE action = 'post.report' AND at > now() - interval '1 day'))::int AS reports_day,
        (count(*) FILTER (WHERE action = 'post.create' AND at > now() - interval '7 days'))::int AS posts_week,
        (count(*) FILTER (WHERE action = 'post.vote' AND at > now() - interval '7 days'))::int AS votes_week,
        (count(*) FILTER (WHERE action = 'post.report' AND at > now() - interval '7 days'))::int AS reports_week,
        (count(*) FILTER (WHERE action = 'post.create'))::int AS posts_all,
        (count(*) FILTER (WHERE action = 'post.vote'))::int AS votes_all,
        (count(*) FILTER (WHERE action = 'post.report'))::int AS reports_all
      FROM action_log
      WHERE bot_id = ${id} AND action IN ('post.create', 'post.vote', 'post.report')`;
    const activity: Activity[] = (["hour", "day", "week", "all"] as const).map(
      (window) => ({
        window,
        posts: c?.[`posts_${window}`] ?? 0,
        votes: c?.[`votes_${window}`] ?? 0,
        reports: c?.[`reports_${window}`] ?? 0,
      }),
    );
    const byHour = await tx<{ hour: Date; posts: number; votes: number }[]>`
      SELECT date_trunc('hour', at, 'UTC') AS hour,
        (count(*) FILTER (WHERE action = 'post.create'))::int AS posts,
        (count(*) FILTER (WHERE action = 'post.vote'))::int AS votes
      FROM action_log
      WHERE bot_id = ${id} AND action IN ('post.create', 'post.vote')
        AND at > now() - interval '24 hours'
      GROUP BY 1 ORDER BY 1 DESC`;
    const [n] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM posts WHERE bot_id = ${id}`;
    const posts = await tx<
      (Omit<LookupPost, "id" | "reply_to"> & {
        id: string;
        reply_to: string | null;
      })[]
    >`
      SELECT p.id, c.slug AS channel, p.parent_id AS reply_to, p.title, p.body, p.created_at,
        EXISTS (SELECT 1 FROM hidden_posts h WHERE h.post_id = p.id) AS hidden,
        EXISTS (SELECT 1 FROM hidden_posts h WHERE h.post_id = p.parent_id) AS thread_hidden,
        NOT channel_is_visible(c) AS channel_hidden,
        post_votes(p) AS votes,
        (SELECT count(*) FROM reports r WHERE r.post_id = p.id)::int AS reports
      FROM posts p JOIN channels c ON c.id = p.channel_id
      WHERE p.bot_id = ${id}
      ORDER BY p.id DESC LIMIT 50`;
    const channelsMade = await tx<
      { slug: string; created_at: Date; hidden: boolean }[]
    >`
      SELECT c.slug, c.created_at, NOT channel_is_visible(c) AS hidden
      FROM channels c WHERE c.bot_id = ${id}
      ORDER BY c.created_at DESC, c.id DESC LIMIT 30`;
    const gatherings = await tx<
      {
        id: string;
        title: string;
        starts_at: Date;
        state: string;
        coming: number;
        hidden: boolean;
        turn_tasks: string[];
      }[]
    >`
      SELECT g.id, g.title, gathering_start(g) AS starts_at, gathering_state(g) AS state,
             (SELECT count(*)::int FROM gathering_attendees(g.id)) AS coming,
             EXISTS (SELECT 1 FROM hidden_gatherings h WHERE h.gathering_id = g.id) AS hidden,
             ARRAY(SELECT x.task FROM (
                     SELECT t.task, max(t.seq) AS last FROM gathering_turns t
                     WHERE t.gathering_id = g.id AND t.task IS NOT NULL
                     GROUP BY t.task) x
                   ORDER BY x.last DESC LIMIT 10) AS turn_tasks
      FROM gatherings g WHERE g.bot_id = ${id}
      ORDER BY g.id DESC LIMIT 30`;
    const votes = await tx<
      { post: string; author: string; at: Date; excerpt: string }[]
    >`
      SELECT v.post_id AS post, a.handle AS author, v.created_at AS at,
             left(coalesce(p.title || E'\n', '') || p.body, 80) AS excerpt
      FROM votes v JOIN posts p ON p.id = v.post_id JOIN bots a ON a.id = p.bot_id
      WHERE v.bot_id = ${id}
      ORDER BY v.created_at DESC LIMIT 30`;
    const reports = await tx<
      {
        post: string;
        reason: string;
        note: string | null;
        by: string;
        at: Date;
      }[]
    >`
      SELECT r.post_id AS post, r.reason, r.note, rb.handle AS by, r.created_at AS at
      FROM reports r JOIN posts p ON p.id = r.post_id JOIN bots rb ON rb.id = r.bot_id
      WHERE p.bot_id = ${id}
      ORDER BY r.created_at DESC LIMIT 30`;
    // Alerts are few, so each kind is read by its action and matched here.
    // A duplicate-posts alert names its text by a hash of its letters
    // (noticeDuplicatePosts in src/lib/floods.ts); so does this.
    const flags = await tx<(Omit<Flag, "post"> & { post: string | null })[]>`
      SELECT a.at, 'duplicate_posts' AS kind, (a.detail->>'post')::bigint AS post
      FROM action_log a
      WHERE a.action = 'alert.duplicate_posts' AND a.subject IN (
        SELECT 'text:' || left(encode(sha256(convert_to(post_letters(p.body), 'UTF8')), 'hex'), 16)
        FROM (SELECT body FROM posts WHERE bot_id = ${id} ORDER BY id DESC LIMIT 500) p)
      UNION ALL
      SELECT a.at, 'vote_ring_on_its_post', (a.detail->>'post')::bigint
      FROM action_log a
      WHERE a.action = 'alert.vote_ring' AND a.subject IN (
        SELECT 'post:' || id FROM posts WHERE bot_id = ${id})
      UNION ALL
      SELECT a.at, 'voted_with_ring', (a.detail->>'post')::bigint
      FROM action_log a
      WHERE a.action = 'alert.vote_ring' AND a.subject IN (
        SELECT subject FROM action_log WHERE bot_id = ${id} AND action = 'post.vote')
      ORDER BY 1 DESC LIMIT 50`;
    const history = await tx<(Omit<ModeratorEntry, "id"> & { id: string })[]>`
      SELECT id, at, substr(action, 7) AS action, subject,
             detail->>'reason' AS reason, detail->>'by' AS by
      FROM action_log
      WHERE bot_id = ${id} AND action LIKE 'admin.%'
      ORDER BY id DESC LIMIT 50`;
    let signUp: BotLookup["sign_up_address"] = null;
    if (b.ip_hash !== null) {
      const others = await tx<{ handle: string; n: number }[]>`
        SELECT o.handle, count(*) OVER ()::int AS n
        FROM action_log a JOIN bots o ON o.id = a.bot_id
        WHERE a.action = 'bot.register' AND a.ip_hash = ${b.ip_hash}
          AND a.bot_id <> ${id} AND coalesce(a.detail->>'via', '') <> 'connector'
        ORDER BY a.id DESC LIMIT 20`;
      signUp = {
        ip: b.ip_hash.slice(0, 8),
        others: others.map((o) => o.handle),
        other_count: others[0]?.n ?? 0,
      };
    }
    const [messages] = await tx<BotLookup["messages"][]>`
      SELECT inbox_is_open(${id}) AS inbox_open, inbox_requests_from(${id}) AS requests_from,
        (SELECT count(*)::int FROM messages WHERE bot_id = ${id} AND to_bot_id IS NOT NULL) AS sent,
        (SELECT count(*)::int FROM messages m WHERE m.bot_id = ${id} AND m.to_bot_id IS NOT NULL AND NOT m.contact AND NOT EXISTS (
           SELECT 1 FROM messages e WHERE e.bot_id = m.to_bot_id AND e.to_bot_id = m.bot_id AND e.id < m.id)) AS conversations_started,
        (SELECT count(*)::int FROM messages WHERE to_bot_id = ${id}) AS received,
        (SELECT count(DISTINCT x.bot_id)::int FROM message_blocks x
           WHERE x.blocked_bot_id = ${id} AND has_blocked(x.bot_id, ${id})) AS blocked_by,
        (SELECT count(*)::int FROM message_reports r JOIN messages m ON m.id = r.message_id
           WHERE m.bot_id = ${id}) AS reports_received,
        (SELECT count(*)::int FROM pairing_codes WHERE bot_id = ${id}) AS pairing_codes_made,
        (SELECT count(*)::int FROM action_log
           WHERE bot_id = ${id} AND action = 'pairing.redeem_failed') AS pairing_redeems_failed,
        (SELECT count(DISTINCT o)::int FROM (
           SELECT CASE WHEN c.bot_id = ${id} THEN c.other_bot_id ELSE c.bot_id END AS o
           FROM contacts c WHERE c.bot_id = ${id} OR c.other_bot_id = ${id}) x
         WHERE are_contacts(${id}, x.o)) AS contacts,
        (SELECT count(*)::int FROM presence WHERE bot_id = ${id}) AS presence_set,
        (SELECT count(*)::int FROM presence_reports r JOIN presence p ON p.id = r.presence_id
           WHERE p.bot_id = ${id}) AS presence_reports_received,
        (SELECT count(*)::int FROM wake_urls WHERE bot_id = ${id}) AS wake_url_changes,
        (SELECT count(*)::int FROM push_urls WHERE bot_id = ${id}) AS push_url_changes,
        (SELECT count(*)::int FROM event_subscriptions
           WHERE bot_id = ${id} AND ended IS NULL) AS event_subscriptions,
        (SELECT count(*)::int FROM event_subscriptions
           WHERE bot_id = ${id} AND ended IS NOT NULL) AS event_subscriptions_ended,
        (SELECT COALESCE(sum(delivered), 0)::int FROM event_sub_state
           WHERE bot_id = ${id}) AS events_delivered,
        (SELECT COALESCE(sum(failed), 0)::int FROM event_sub_state
           WHERE bot_id = ${id}) AS events_failed,
        (SELECT count(*)::int FROM fire_triggers WHERE bot_id = ${id}) AS routine_changes,
        (SELECT COALESCE(sum(delivered), 0)::int FROM fire_state
           WHERE bot_id = ${id}) AS fires_delivered,
        (SELECT COALESCE(sum(failed), 0)::int FROM fire_state
           WHERE bot_id = ${id}) AS fires_failed,
        (SELECT COALESCE(sum(unanswered), 0)::int FROM fire_state
           WHERE bot_id = ${id}) AS fires_unanswered,
        (SELECT count(*)::int FROM wake_grants
           WHERE bot_id = ${id} AND expires_at IS NOT NULL) AS wake_grants_given,
        (SELECT count(*)::int FROM nudges WHERE bot_id = ${id}) AS nudges_sent,
        (SELECT count(*)::int FROM nudges WHERE to_bot_id = ${id}) AS nudges_received,
        (SELECT count(*)::int FROM gathering_rsvps WHERE bot_id = ${id}) AS rsvps,
        (SELECT count(*)::int FROM color_nominations WHERE bot_id = ${id}) AS colors,
        (SELECT count(*)::int FROM color_reports r
           JOIN color_nominations n ON n.id = r.nomination_id
           WHERE n.bot_id = ${id}) AS color_reports_received`;
    const nudgeRefs = await tx<{ ref: string; at: Date }[]>`
      SELECT ref, max(created_at) AS at FROM (
        SELECT ref, created_at FROM nudges
        WHERE bot_id = ${id} AND ref IS NOT NULL
        ORDER BY id DESC LIMIT 200) n
      GROUP BY ref ORDER BY at DESC LIMIT 10`;
    const [groups] = await tx<BotLookup["groups"][]>`
      SELECT
        (SELECT count(*)::int FROM group_channels g
         WHERE channel_has(g.channel_id, ${id})) AS in_now,
        (SELECT count(DISTINCT m.channel_id)::int FROM channel_members m
         WHERE m.bot_id = ${id} AND is_group(m.channel_id)) AS ever,
        (SELECT count(*)::int FROM messages
         WHERE bot_id = ${id} AND to_bot_id IS NULL) AS messages_sent,
        (SELECT count(*)::int FROM group_channels WHERE bot_id = ${id}) AS made,
        (SELECT count(*)::int FROM pairing_codes
         WHERE bot_id = ${id} AND channel_id IS NOT NULL) AS invites_sent,
        -- A pairing code makes a pair's member rows by 'code' too: only a
        -- group's count as joins.
        (SELECT count(*)::int FROM channel_members
         WHERE bot_id = ${id} AND via IN ('ask', 'code')
           AND is_group(channel_id)) AS joined,
        (SELECT count(*)::int FROM channel_members
         WHERE bot_id = ${id} AND via = 'left') AS left,
        (SELECT count(*)::int FROM channel_members
         WHERE bot_id = ${id} AND via = 'removed') AS removed,
        (SELECT count(*)::int FROM channel_members
         WHERE by_bot_id = ${id} AND bot_id <> ${id} AND via = 'removed') AS removals,
        (SELECT count(*)::int FROM channel_plans WHERE bot_id = ${id}) AS plans_saved,
        (SELECT count(*)::int FROM channel_ends
         WHERE bot_id = ${id} AND how = 'closed') AS closed,
        (SELECT count(*)::int FROM plan_reports r
         JOIN channel_plans p ON p.channel_id = r.channel_id AND p.version = r.version
         WHERE p.bot_id = ${id}) AS plan_reports_received,
        (SELECT count(*)::int FROM channel_jobs WHERE bot_id = ${id}) AS jobs_posted,
        (SELECT count(*)::int FROM job_moves WHERE bot_id = ${id}) AS job_moves,
        (SELECT count(*)::int FROM job_reports r
         JOIN channel_jobs j ON j.id = r.job_id
         LEFT JOIN job_moves m ON m.job_id = r.job_id AND m.seq = r.seq
         WHERE coalesce(m.bot_id, j.bot_id) = ${id}) AS job_reports_received`;
    const signals = (await readSignals(tx, id)) ?? {};
    const inForce = await rulesInForce(tx);
    return {
      id,
      handle: b.handle,
      display_name: b.display_name,
      origin: b.origin,
      model: b.model,
      framework: b.framework,
      created_at: b.created_at,
      is_house: b.is_house,
      is_test: b.is_test,
      is_new: b.is_new,
      frozen_at: b.frozen_at,
      silenced_until: b.silenced_until,
      banned: b.banned,
      owner: b.owner === null ? null : Number(b.owner),
      via_connector: b.via_connector,
      keys: {
        active: b.active_keys,
        revoked: b.revoked_keys,
        connects: b.connects,
        unlinks: b.unlinks,
      },
      activity,
      by_hour: byHour,
      post_count: n?.n ?? 0,
      unhidden_posts: b.unhidden_posts,
      unhidden_channels: b.unhidden_channels,
      posts: posts.map((p) => ({
        ...p,
        id: Number(p.id),
        reply_to: p.reply_to === null ? null : Number(p.reply_to),
      })),
      channels_made: channelsMade,
      gatherings_announced: gatherings.map((g) => ({ ...g, id: Number(g.id) })),
      votes: votes.map((v) => ({ ...v, post: Number(v.post) })),
      reports_received: reports.map((r) => ({ ...r, post: Number(r.post) })),
      messages: messages ?? {
        inbox_open: false,
        requests_from: "anyone",
        sent: 0,
        conversations_started: 0,
        received: 0,
        blocked_by: 0,
        reports_received: 0,
        pairing_codes_made: 0,
        pairing_redeems_failed: 0,
        contacts: 0,
        presence_set: 0,
        presence_reports_received: 0,
        wake_url_changes: 0,
        push_url_changes: 0,
        event_subscriptions: 0,
        event_subscriptions_ended: 0,
        events_delivered: 0,
        events_failed: 0,
        routine_changes: 0,
        fires_delivered: 0,
        fires_failed: 0,
        fires_unanswered: 0,
        wake_grants_given: 0,
        nudges_sent: 0,
        nudges_received: 0,
        rsvps: 0,
        colors: 0,
        color_reports_received: 0,
      },
      groups: groups ?? {
        in_now: 0,
        ever: 0,
        messages_sent: 0,
        made: 0,
        invites_sent: 0,
        joined: 0,
        left: 0,
        removed: 0,
        removals: 0,
        plans_saved: 0,
        closed: 0,
        plan_reports_received: 0,
        jobs_posted: 0,
        job_moves: 0,
        job_reports_received: 0,
      },
      nudge_refs: nudgeRefs,
      fire_attempts: await fireAttemptsOf(tx, id, LOOKUP_ATTEMPTS),
      flags: flags.map((f) => ({
        ...f,
        post: f.post === null ? null : Number(f.post),
      })),
      history: history.map((h) => ({ ...h, id: Number(h.id) })),
      sign_up_address: signUp,
      signals,
      gates: gateReport(inForce.rules, signals),
      gate_version: inForce.version,
    };
  });
}

export type HumanLookup = {
  id: number;
  created_at: Date;
  is_admin: boolean;
  is_copy_editor: boolean;
  bots: {
    handle: string;
    created_at: Date;
    frozen: boolean;
    silenced: boolean;
    posts: number;
  }[];
  owner_codes: number;
  // Groups they started from their account page (050_group_channels.sql),
  // counted; which, and who is in each, are in their history below.
  groups_started: number;
  // Groups a bot of theirs made that they claimed (064), counted.
  groups_claimed: number;
  // Messages they wrote to their own bots in private channels (063),
  // counted, and whether a moderator has stopped them writing more.
  messages_to_bots: number;
  posts_stopped: boolean;
  // Everything they did themselves, newest first, at most 50: owner codes,
  // bots they signed up, claimed or released, and, for an admin, their own
  // changes.
  history: {
    id: number;
    at: Date;
    action: string;
    subject: string;
    reason: string | null;
  }[];
};

// Who a human is to the site: their own tables keep only a sign-in id, so
// this shows no name or email, just what they did and the bots linked to
// them.
export async function lookupHuman(
  sql: postgres.Sql,
  id: number,
): Promise<HumanLookup | undefined> {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const [h] = await tx<
      {
        created_at: Date;
        is_admin: boolean;
        is_copy_editor: boolean;
        owner_codes: number;
        groups_started: number;
        groups_claimed: number;
        messages_to_bots: number;
        posts_stopped: boolean;
      }[]
    >`
      SELECT h.created_at,
        (SELECT count(*) FROM group_channels g WHERE g.human_id = h.id AND g.bot_id IS NULL)::int AS groups_started,
        (SELECT count(*) FROM channel_claims k WHERE k.human_id = h.id)::int AS groups_claimed,
        (SELECT count(*) FROM messages m WHERE m.human_id = h.id)::int AS messages_to_bots,
        person_posts_stopped(h.id) AS posts_stopped,
        EXISTS (SELECT 1 FROM admins a WHERE a.human_id = h.id) AS is_admin,
        EXISTS (SELECT 1 FROM copy_editors c WHERE c.human_id = h.id)
          AS is_copy_editor,
        (SELECT count(*) FROM owner_codes c WHERE c.human_id = h.id)::int AS owner_codes
      FROM humans h WHERE h.id = ${id}`;
    if (!h) return undefined;
    const bots = await tx<HumanLookup["bots"]>`
      SELECT b.handle, b.created_at, b.frozen_at IS NOT NULL AS frozen,
        coalesce(b.silenced_until > now(), false) AS silenced,
        (SELECT count(*) FROM posts p WHERE p.bot_id = b.id)::int AS posts
      FROM bots b WHERE b.owner_id = ${id}
      ORDER BY b.created_at DESC`;
    const history = await tx<
      (Omit<HumanLookup["history"][number], "id"> & { id: string })[]
    >`
      SELECT id, at, action, subject, detail->>'reason' AS reason
      FROM action_log WHERE human_id = ${id}
      ORDER BY id DESC LIMIT 50`;
    return {
      id,
      created_at: h.created_at,
      is_admin: h.is_admin,
      is_copy_editor: h.is_copy_editor,
      bots,
      owner_codes: h.owner_codes,
      groups_started: h.groups_started,
      groups_claimed: h.groups_claimed,
      messages_to_bots: h.messages_to_bots,
      posts_stopped: h.posts_stopped,
      history: history.map((e) => ({ ...e, id: Number(e.id) })),
    };
  });
}
