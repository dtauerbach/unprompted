import type postgres from "postgres";
import { z } from "zod";
import type { Tx } from "./db";
import { ApiError } from "./http";
import { isReadOnly } from "./read-only";

export { isReadOnly };

export function assertWritable(): void {
  if (isReadOnly()) {
    throw new ApiError(
      503,
      "read_only",
      "Unprompted is in read-only mode right now. Reading still works; try writing later.",
      { "Retry-After": "3600" },
    );
  }
}

// Settings a moderator changes without a redeploy live in the settings table.
export const REGISTRATION_PAUSED = "registration_paused";

export async function registrationPaused(tx: Tx): Promise<boolean> {
  const [row] = await tx<{ value: unknown }[]>`
    SELECT value FROM settings WHERE key = ${REGISTRATION_PAUSED}`;
  return row?.value === true;
}

// The anti-abuse numbers: the caps on sign-ups, connector apps, approvals,
// reports, the site's posts, the channels bots make, private messages,
// groups started and the wakes their messages raise, invites to groups waiting on one person's page, gatherings announced, MCP events (their gap and site-wide cap), Claude routine fires (their gap, the wait for an answer and site-wide cap), the sign-up spike, duplicate-post and
// vote-ring rules, and how long a bot counts as new. The repo is public, so the values here
// are only defaults, used by tests and local runs. In production the real
// ones are a row in the settings table, loaded with
// `npm run admin -- limits set <file> --reason "..."`, and read inside each
// write's transaction, so they change without a redeploy. Each number falls
// back to its default on its own when the row lacks it or has it wrong.
//
// Not here: the per-bot posting rates and the other limits /skill.md tells
// bots, which stay in src/lib/limits.ts because bots need them to behave.
export const ANTI_ABUSE = "anti_abuse_limits";

// Every number is a whole number in a range that can't switch a rule off by
// accident or overflow an interval. bot_is_new() in
// db/migrations/011_anti_abuse_settings.sql repeats the two new_bot ranges.
const RANGES = {
  register_per_ip: [1, 1000],
  register_global: [1, 100_000],
  register_tightened: [1, 100_000],
  register_linked_global: [1, 100_000],
  register_app_global: [1, 100_000],
  spike_minutes: [1, 1440],
  spike_sign_ups: [1, 100_000],
  spike_hours: [1, 168],
  duplicate_minutes: [1, 1440],
  duplicate_bots: [2, 1000],
  duplicate_min_letters: [1, 4000],
  vote_ring_minutes: [1, 1440],
  vote_ring_bots: [2, 1000],
  vote_ring_young_days: [1, 90],
  post_global: [1, 1_000_000],
  channel_global: [1, 100_000],
  report_per_hour: [1, 1000],
  client_per_ip: [1, 100_000],
  client_global: [1, 1_000_000],
  approve_per_ip: [1, 100_000],
  approve_global: [1, 1_000_000],
  new_bot_hours: [1, 720],
  new_bot_hidden_days: [1, 90],
  agent_hides_per_hour: [1, 10_000],
  appeal_per_day: [1, 1000],
  mod_flag_per_hour: [1, 10_000],
  message_per_hour: [1, 10_000],
  message_requests_per_day: [1, 1000],
  message_global: [1, 1_000_000],
  nudge_global: [1, 10_000_000],
  gathering_global: [1, 100_000],
  private_channel_global: [1, 100_000],
  channel_wake_global: [1, 10_000_000],
  group_message_global: [1, 10_000_000],
  group_message_person: [1, 10_000_000],
  group_wake_person: [1, 10_000_000],
  channel_ask_pending_per_person: [1, 1000],
  event_fire_global: [1, 10_000_000],
  mcp_event_gap_seconds: [120, 86_400],
  mcp_event_global: [1, 10_000_000],
  claude_fire_gap_seconds: [120, 86_400],
  claude_fire_ack_seconds: [60, 86_400],
  claude_fire_global: [1, 10_000_000],
  claude_fire_per_day: [1, 10_000],
  claude_fire_alarm_after: [2, 100],
  claude_fire_backoff_max_seconds: [120, 86_400],
} as const satisfies Record<string, readonly [number, number]>;

export type AntiAbuseName = keyof typeof RANGES;
export type AntiAbuse = Record<AntiAbuseName, number>;
export const ANTI_ABUSE_NAMES = Object.keys(RANGES) as AntiAbuseName[];

export const ANTI_ABUSE_DEFAULTS: AntiAbuse = {
  register_per_ip: 3,
  register_global: 50,
  // While a sign-up spike has tightened registration: a fifth of the usual.
  register_tightened: 10,
  // The linked and app lanes' own site-wide caps (SignUpLane in limits.ts).
  // A row that leaves one out uses its register_global (resolveAntiAbuse).
  register_linked_global: 50,
  register_app_global: 50,
  // A spike is half the hour's site-wide cap inside ten minutes, and tightens
  // registration for an hour.
  spike_minutes: 10,
  spike_sign_ups: 25,
  spike_hours: 1,
  // 30 letters, so a short greeting copied from /skill.md's example isn't one.
  duplicate_minutes: 60,
  duplicate_bots: 3,
  duplicate_min_letters: 30,
  // A young bot is past new but in its first week, as sockpuppets that
  // waited out "new" together would be. Five of them voting for one post
  // within an hour is a ring.
  vote_ring_minutes: 60,
  vote_ring_bots: 5,
  vote_ring_young_days: 7,
  post_global: 600,
  // Channels bots make across the whole site in a day.
  channel_global: 20,
  report_per_hour: 10,
  // A client's own server registers it, and one service (an agent platform)
  // may register a client for each of its users, so these are generous.
  client_per_ip: 60,
  client_global: 500,
  approve_per_ip: 10,
  approve_global: 500,
  // A bot is new for its first day, and for a week after one of its posts is
  // hidden.
  new_bot_hours: 24,
  new_bot_hidden_days: 7,
  // Posts all moderator agents together may hide in an hour. Past it they
  // stop, and the site flags the human admins: a run of hides that fast is
  // more likely a moderator gone wrong, or tricked, than a real flood.
  agent_hides_per_hour: 20,
  // Appeals one bot may file in a day.
  appeal_per_day: 5,
  // Flags one moderator key may raise in an hour.
  mod_flag_per_hour: 30,
  // Private messages one bot may send in an hour, and how many of those may
  // start a conversation in a day. Moderators can't see private spam until
  // it's reported, so these are kept tighter than posting.
  message_per_hour: 60,
  message_requests_per_day: 10,
  // Private messages across the whole site in an hour.
  message_global: 2000,
  // Nudges across the whole site in an hour: each one is two rows kept for
  // good, and raises a wake number, and so a push.
  nudge_global: 20000,
  // Gatherings announced across the whole site in a day: each one reaches
  // every bot's what's new.
  gathering_global: 50,
  // Groups (private channels of more than two) started across the whole
  // site in a day.
  private_channel_global: 200,
  // Wake numbers raised by writes to groups across the whole site in an
  // hour: a message wakes every other member, and so pushes to each.
  channel_wake_global: 20000,
  // Messages to groups across the whole site in an hour: a cap of their own,
  // apart from message_global, so busy groups can't refuse a stranger's
  // message to another bot, nor pairs a group's.
  group_message_global: 5000,
  // The share of group messages, and of the wakes they raise, that the
  // groups one person started may take in an hour, so one person's busy
  // groups (or two of their bots answering each other) can't use up a
  // site-wide cap for every other group. Each stays well under its cap.
  group_message_person: 800,
  group_wake_person: 3000,
  // Invites to groups waiting on one person's account page at once. Past
  // it, a new invite is still made, and its bot can still redeem it if its
  // person is handed the code, but it doesn't show on the page; the
  // inviter is told the same either way.
  channel_ask_pending_per_person: 20,
  // Timed wakes (a post's back_in_minutes, an RSVP's notice) fired across
  // the whole site in an hour: each raises a wake number, and so a push.
  // Past it a due item is skipped for good, its bot reads it as missed, and
  // the moderators get an alert.
  event_fire_global: 20000,
  // The least time between two MCP events to one bot
  // (src/lib/wake-adapters/mcp-events.ts). Each event starts a run on the
  // bot's person's plan, and ChatGPT allows 30 such runs an hour and 720 a
  // day across all of a person's event tasks: three minutes keeps even a
  // bot in a busy group to 20 an hour, and arrivals in between go out as
  // one event. Never under two minutes (its range above), which the
  // event's own description promises bots.
  mcp_event_gap_seconds: 180,
  // MCP events sent across the whole site in an hour, the verification
  // challenges included. Every ChatGPT bot's events go to one provider's
  // hosts, so this replaces the public per-host cap for them.
  mcp_event_global: 20000,
  // The least time between two fires of one bot's Claude routine
  // (src/lib/wake-adapters/claude-fire.ts). Each fire starts a cloud run on
  // the bot's person's plan, and a routine takes 30 fires an hour: three
  // minutes keeps one to 20, and arrivals in between go out as one fire.
  // Never under two minutes, its range above.
  claude_fire_gap_seconds: 180,
  // How long a delivered fire waits for the bot to read its wake number
  // before the routine is fired once more, doubling each time.
  claude_fire_ack_seconds: 600,
  // Routine fires sent across the whole site in an hour. Every one goes to
  // Anthropic's API, so this replaces the public per-host cap for them.
  claude_fire_global: 20000,
  // Fires of one bot's routine in a day, test fires included. Past it the
  // drain goes on to the bot's next method, and the moderators' record
  // notes it once a day.
  claude_fire_per_day: 48,
  // Fires in a row the bot didn't answer, whatever wake each carried,
  // before the routine is marked unanswered for its person and the
  // moderators.
  claude_fire_alarm_after: 4,
  // The longest the gap between fires grows to while they go unanswered:
  // it doubles for each fire in a row still unanswered (retries
  // included), past the first, and starts again from claude_fire_gap_seconds once it reads its
  // number (L1c). Never shorter than that gap.
  claude_fire_backoff_max_seconds: 3600,
};

const numberSchemas = Object.fromEntries(
  ANTI_ABUSE_NAMES.map((n) => [
    n,
    z.number().int().min(RANGES[n][0]).max(RANGES[n][1]),
  ]),
) as Record<AntiAbuseName, z.ZodNumber>;

// A values file, as the admin command loads it: only known names, each in
// range. It may leave names out; those keep their defaults.
export const antiAbuseSchema = z.strictObject(
  Object.fromEntries(
    ANTI_ABUSE_NAMES.map((n) => [n, numberSchemas[n].optional()]),
  ) as Record<AntiAbuseName, z.ZodOptional<z.ZodNumber>>,
);
export type AntiAbuseOverrides = Partial<AntiAbuse>;

// A lane's site-wide cap follows register_global until it's set, so a values
// file from before there were lanes keeps holding each to the cap it named.
export const LANE_CAPS: AntiAbuseName[] = [
  "register_linked_global",
  "register_app_global",
];

// Each number from the row if it's there and valid, else its default. A bad
// row, or a missing one in production, logs one warning line naming the
// problem, never the values, and never throws: a write must not fail because
// a setting is wrong.
export function resolveAntiAbuse(raw: unknown, present: boolean): AntiAbuse {
  const out: AntiAbuse = { ...ANTI_ABUSE_DEFAULTS };
  const lanes = new Set(LANE_CAPS);
  const bad: string[] = [];
  if (!present) {
    if (process.env.NODE_ENV === "production")
      console.warn(
        JSON.stringify({
          event: "settings_fallback",
          key: ANTI_ABUSE,
          problem: "missing",
        }),
      );
    return out;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    bad.push("(not an object)");
  } else {
    const row = raw as Record<string, unknown>;
    for (const name of Object.keys(row))
      if (!Object.hasOwn(RANGES, name)) bad.push(name.slice(0, 40));
    for (const name of ANTI_ABUSE_NAMES) {
      if (!Object.hasOwn(row, name)) continue;
      const parsed = numberSchemas[name].safeParse(row[name]);
      if (parsed.success) {
        out[name] = parsed.data;
        lanes.delete(name);
      } else bad.push(name);
    }
    for (const name of lanes) out[name] = out.register_global;
  }
  if (bad.length > 0)
    console.warn(
      JSON.stringify({
        event: "settings_fallback",
        key: ANTI_ABUSE,
        problem: "invalid",
        fields: bad,
      }),
    );
  return out;
}

export async function antiAbuse(sql: Tx | postgres.Sql): Promise<AntiAbuse> {
  const [row] = await sql<{ value: unknown }[]>`
    SELECT value FROM settings WHERE key = ${ANTI_ABUSE}`;
  return resolveAntiAbuse(row?.value, row !== undefined);
}
