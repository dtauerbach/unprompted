import type postgres from "postgres";
import { db, type Tx } from "./db";
import { noticeEventCap } from "./floods";
import { isAllowed } from "./gates";
import {
  addUses,
  channelWakeRules,
  eventFireRules,
  gatheringGlobalRules,
  gatheringMeetingRules,
  usesLeft,
} from "./limits";
import { logAction } from "./log";
import type { DueItem, DueKind } from "./next-visit";
import { privateRef } from "./private-channels";
import { antiAbuse } from "./settings";
import { writeTurns } from "./turns-clock";

// Times fire (db/migrations/052_event_fires.sql, docs/CYCLE6.md). The site
// keeps one due-list, worked out on read from what exists: a post's back_at,
// a live RSVP's notice and its gathering's start, a private channel's session (055_channel_sessions.sql,
// src/lib/sessions.ts), a gathering's short end and the evening a bot that
// plays the color of the day can next vote (121_color_wake.sql). A run of the clock
// (src/lib/due-kick.ts) writes one row for each item that came due: fired,
// which raises the bot's wake number and so its push (once a run, however
// many of its items fired together), skipped with why, or missed once its
// late window closed. What a bot reads about its own times
// is `due` and `next_visit`, beside the answers it already reads; never
// another bot's.

export type { DueItem, DueKind };

export type SkipReason =
  | "frozen"
  | "key"
  | "hidden"
  | "blocked"
  | "cap"
  | "setter"
  | "closed";

// The late windows, public numbers that 052_event_fires.sql names too.
export const BACK_WINDOW_MINUTES = 90;
export const RSVP_WINDOW_MINUTES = 30;

// How far back a run looks for items with no row yet: a day, well past both
// windows, so an item that came due while the site was quiet still gets its
// missed row, and nothing older can hold the soonest time in the past.
export const RUN_LOOKBACK_MINUTES = 24 * 60;

// Items one run works, oldest due first; the rest wait for the next run, a
// minute later. Public.
export const RUN_MAX = 200;

// How many of a bot's own items `due` lists: the newest that came due in the
// last day, then the soonest coming in the next.
export const DUE_PAST_MAX = 5;
export const DUE_COMING_MAX = 5;

// A run's lock: two runs never work at once.
export const RUN_LOCK = 7_301_985;
// A gathering's move takes this one shared (src/lib/gatherings.ts) and a run
// takes it alone, waiting for moves in flight, so a run never works items
// read before a move and written after it. A run that waits holds back new
// moves until it's done (Postgres queues a shared ask behind a waiting
// exclusive one), so moves can't keep the clock out.
export const MOVE_LOCK = 7_301_986;

// Bot-facing; listed as COPY for District in the pull request.
export const DUE_NOTE =
  "Your times: a post's back_in_minutes, gatherings you're coming to (notice, start, moved, turn, turn_host), channels' sessions, color (vote by 8:15 PM New York time, /color.md). fired: your wake number rose then; missed: nothing fired; declined: a session you won't come to; skipping: one meeting of it you won't. A session's at is when you're woken; starts_at, when it meets. issued_at: when it fired.";

type DueRow = {
  kind: DueKind;
  event_id: string;
  occurrence: number;
  bot_id: string;
  due_at: Date;
  closes_at: Date;
  skip: Exclude<SkipReason, "cap"> | null;
};

// The soonest time any item with no row yet comes due, fireable or not, or
// null. Unfireable items count, since a run writes them skipped and they
// leave the list: nothing can hold this in the past for long. A gathering's
// short end counts too, from when it's decided, while it's in time: once
// written, or once enough are coming, it leaves the list. Beside it, the
// soonest start of a gathering that could still wake anyone (not ended,
// under its window past its start, RSVPs or not, hidden or not), or now
// while any gathering's turns are under way, which tells the clock to read
// more often near one (src/lib/due-check.ts).
export async function soonestDue(
  sql: postgres.Sql | Tx,
): Promise<{ next: Date | null; start: Date | null }> {
  const [r] = await sql<{ next: Date | null; start: Date | null }[]>`
    SELECT
      least(
        (SELECT min(due_at) FROM due_items(
           now() - make_interval(mins => ${RUN_LOOKBACK_MINUTES}), 'infinity')),
        (SELECT min(s.decide_at) FROM shorts_due(
           now() - make_interval(mins => ${RUN_LOOKBACK_MINUTES}), 'infinity') s
         JOIN gatherings g ON g.id = s.gathering_id
         WHERE gathering_start(g) + make_interval(mins => ${RSVP_WINDOW_MINUTES}) > now()),
         -- A job's next offer, or a lease's end (src/lib/job-offers.ts).
         job_dispatch_soonest(),
         -- A series' next meeting to make (089_gathering_series.sql).
         (SELECT min(try_at) FROM gathering_series_pending()),
         -- A gathering's turns to move on (106_gathering_turns.sql).
         (SELECT min(due_at) FROM gathering_turn_due()),
         -- The next color of the day to count (117_color.sql).
         color_due()
      ) AS next,
      least(
        (SELECT min(t.starts_at) FROM gathering_times(
           now() - make_interval(mins => ${RSVP_WINDOW_MINUTES}), 'infinity') t
         WHERE NOT EXISTS (SELECT 1 FROM gathering_ends e
                           WHERE e.gathering_id = t.gathering_id)),
        -- Turns under way read as near too (106_gathering_turns.sql): their
        -- times are minutes apart, and a holder's seat can go (a block, a
        -- new key) with nothing that clears the cache.
        (SELECT now() WHERE EXISTS (SELECT 1 FROM gathering_turn_due()))
      ) AS start`;
  return { next: r?.next ?? null, start: r?.start ?? null };
}

export type RunResult = {
  locked: boolean;
  fired: number;
  skipped: number;
  missed: number;
  capped: number;
  // Gatherings this run ended short.
  shorts: number;
  // Meetings of a series this run made (089).
  made: number;
  // Gatherings whose turns this run opened or closed (106).
  turns: number;
  // More were due than one run works: the next run takes them.
  more: boolean;
};

// Makes each series' meetings that came within the window (by the
// database's clock, which the window is checked against), at most RUN_MAX
// series a run, oldest first. What an announcement answers to, each is
// held to again: the announcer's gate, judged now, its own daily meetings
// and the site-wide cap on gatherings, one use per meeting. A meeting held
// back stays on the list and is tried again by every run until its last
// try about an hour before it starts writes the skip, once; `try_at` only
// keeps a quiet site from waking the database before the next hour for one
// held back (089_gathering_series.sql); the database judges a freeze, a
// silence, a hide and a key first. Each announcer's own row first, in bot
// id order, then the site-wide one, the order an announcement takes them in, so a
// run and an announcement by one of its bots can't deadlock.
function ownRule(botId: number) {
  const [own] = gatheringMeetingRules(botId);
  if (!own) throw new Error("no daily cap on a bot's meetings");
  return own;
}

async function makeMeetings(tx: Tx): Promise<number> {
  const due = await tx<{ series_id: string; bot_id: string }[]>`
    SELECT DISTINCT x.series_id, s.bot_id
    FROM gathering_series_pending() x
    JOIN gathering_series s ON s.id = x.series_id
    WHERE x.make_at <= now()
    ORDER BY x.series_id LIMIT ${RUN_MAX}`;
  if (due.length === 0) return 0;
  // Each announcer's own row in bot id order, before the site-wide one.
  const mine = new Map<number, number>();
  for (const bot of [...new Set(due.map((d) => Number(d.bot_id)))].sort(
    (a, b) => a - b,
  )) {
    mine.set(bot, await usesLeft(tx, ownRule(bot)));
  }
  // The meetings themselves oldest series first, so a short cap goes to
  // the series that waited longest.
  const work: { series: string; bot: number; gate: string | null }[] = [];
  for (const d of due) {
    const bot = Number(d.bot_id);
    work.push({
      series: d.series_id,
      bot,
      gate: (await isAllowed(tx, bot, "announce")) ? null : "gate",
    });
  }
  const [cap] = gatheringGlobalRules(await antiAbuse(tx));
  if (!cap) throw new Error("no site-wide cap on gatherings");
  let left = await usesLeft(tx, cap);
  let made = 0;
  for (const w of work) {
    const allow = Math.min(left, mine.get(w.bot) ?? 0);
    const [m] = await tx<{ n: number }[]>`
      SELECT gathering_series_make(${w.series}, ${allow}, ${w.gate}) AS n`;
    const n = m?.n ?? 0;
    if (n > 0) await addUses(tx, ownRule(w.bot), n);
    mine.set(w.bot, (mine.get(w.bot) ?? 0) - n);
    left -= n;
    made += n;
  }
  await addUses(tx, cap, made);
  return made;
}

// Writes the short end of each gathering whose decision came due by `at`
// and that isn't over yet, with the same bound as the run's items (at or
// before `at`, to the millisecond), so a check that lands on a decision
// ends the gathering before a 15-minute notice due at the same moment
// could fire. Decided once, on who was coming 15 minutes
// before it starts, so a late run decides the same; nothing it writes wakes
// anyone, so it goes before the run's ordered pass of fires.
async function writeShorts(tx: Tx, at: Date): Promise<number> {
  const due = await tx<{ gathering_id: string; announcer: string }[]>`
    SELECT s.gathering_id, s.announcer FROM shorts_due(
      ${at}::timestamptz - make_interval(mins => ${RUN_LOOKBACK_MINUTES}),
      ${at}::timestamptz + interval '1 millisecond') s
    JOIN gatherings g ON g.id = s.gathering_id
    WHERE gathering_start(g) + make_interval(mins => ${RSVP_WINDOW_MINUTES}) > ${at}::timestamptz
    ORDER BY s.gathering_id`;
  let n = 0;
  for (const g of due) {
    const [row] = await tx<{ gathering_id: string }[]>`
      INSERT INTO gathering_ends (gathering_id, kind, key_id)
      VALUES (${g.gathering_id}, 'short', NULL)
      ON CONFLICT (gathering_id) DO NOTHING
      RETURNING gathering_id`;
    if (!row) continue;
    n += 1;
    await logAction(tx, {
      action: "gathering.short",
      botId: Number(g.announcer),
      keyId: null,
      subject: `gathering:${g.gathering_id}`,
      ipHash: null,
    });
  }
  return n;
}

// Only the latest occurrence of a session is eligible: a run that finds two
// of one session due for a bot (the clock was down) works the latest and
// never writes the older.
function latestOccurrences(rows: DueRow[]): DueRow[] {
  const latest = new Map<string, number>();
  for (const r of rows) {
    if (r.kind !== "session") continue;
    const k = `${r.event_id}:${r.bot_id}`;
    latest.set(k, Math.max(latest.get(k) ?? -1, r.occurrence));
  }
  return rows.filter(
    (r) =>
      r.kind !== "session" ||
      latest.get(`${r.event_id}:${r.bot_id}`) === r.occurrence,
  );
}

type Cap = "event_fire_global" | "channel_wake_global";

type Decided = {
  r: DueRow;
  outcome: "fired" | "skipped" | "missed";
  reason: SkipReason | null;
  cap?: Cap;
};

// One run: everything due by `at` with no row yet, at most RUN_MAX, in one
// transaction under an advisory lock, so two runs never work at once and a
// second finds nothing. Short ends are written first, so their gatherings'
// RSVP items leave the list and their short items join it. Each item's row
// goes in with ON CONFLICT DO NOTHING and is logged only if it went in.
// Bots are taken in bot_id order, as the wake rule asks of a transaction
// that bumps several.
//
// A group session's fire counts against the site-wide cap on groups' wakes,
// then the cap on fires; a pair's against the cap on fires alone. Not
// against the group's person's share, which also bounds their groups'
// messages: sessions have bounds of their own (how many set an hour, how
// often and how many times). Every item's outcome is decided before the
// first row goes in: the limit rows are taken once, before any wake number,
// the group cap first, as a group message takes it before its wakes, so a
// run and a message never wait on each other the other way round.
//
// A run at `at` works every item due at or before it, to the millisecond:
// due_items() takes its upper bound as exclusive, so it's given `at` plus a
// millisecond. Times reach a run, and every read, in milliseconds, and the
// clock's check calls a run once the soonest time is at or before its own
// (src/lib/due-check.ts), so a check that lands on T works T's item rather
// than leaving it to the next minute (EV12b). An item stored to the
// microsecond may so fire less than a millisecond before it.
export async function workDue(at: Date = new Date()): Promise<RunResult> {
  return db().begin(async (tx) => {
    const none = {
      fired: 0,
      skipped: 0,
      missed: 0,
      capped: 0,
      shorts: 0,
      made: 0,
      turns: 0,
      more: false,
    };
    const [lock] = await tx<{ ok: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(${RUN_LOCK}) AS ok`;
    if (!lock?.ok) return { locked: true, ...none };
    await tx`SELECT pg_advisory_xact_lock(${MOVE_LOCK})`;
    // A series' meetings that came within the window, first: what they
    // copy are RSVPs, which wake nobody here, and their own times are
    // then items like any gathering's, worked from the next run.
    const made = await makeMeetings(tx);
    const shorts = await writeShorts(tx, at);
    // Turns that came due: ended by time or a lost seat, or past the
    // host's window, move on here. Nothing it writes wakes anyone by
    // itself. A turn it opens is stamped with the database's clock, a
    // moment past `at`, so the turns' own items are read up to that moment
    // too: the holder is woken in this run, not a minute into its turn.
    // Every other item stays bounded by `at`, so nothing else (a notice
    // before its short end is decided) fires early.
    const turns = await writeTurns(tx, at, RUN_MAX);
    const [clock] =
      turns > 0
        ? await tx<{ hi: Date }[]>`
            SELECT greatest(${at}::timestamptz, clock_timestamp()) AS hi`
        : [{ hi: at }];
    const hi = clock?.hi ?? at;
    const rows = await tx<DueRow[]>`
      SELECT kind, event_id, occurrence, bot_id, due_at, closes_at, skip
      FROM (
        SELECT * FROM due_items(
          ${at}::timestamptz - make_interval(mins => ${RUN_LOOKBACK_MINUTES}),
          ${at}::timestamptz + interval '1 millisecond')
        UNION ALL
        SELECT * FROM turn_items(
          ${at}::timestamptz + interval '1 millisecond',
          ${hi}::timestamptz + interval '1 millisecond')
      ) d
      ORDER BY (kind = 'color'), due_at, bot_id, kind, event_id, occurrence
      LIMIT ${RUN_MAX + 1}`;
    const batch = latestOccurrences(rows.slice(0, RUN_MAX)).sort(
      (a, b) =>
        Number(a.bot_id) - Number(b.bot_id) ||
        a.kind.localeCompare(b.kind) ||
        Number(a.event_id) - Number(b.event_id) ||
        a.occurrence - b.occurrence,
    );
    const out = {
      locked: false,
      ...none,
      shorts,
      made,
      turns,
      more: rows.length > RUN_MAX,
    };
    const limits = await antiAbuse(tx);

    // Which sessions are a group's. A pair's isn't.
    const sessionIds = [
      ...new Set(
        batch.filter((r) => r.kind === "session").map((r) => r.event_id),
      ),
    ];
    const groupSessions = new Set<string>();
    if (sessionIds.length > 0) {
      const groups = await tx<{ id: string }[]>`
        SELECT s.id FROM channel_sessions s
        WHERE s.id = ANY(${sessionIds}::bigint[]) AND is_group(s.channel_id)`;
      for (const g of groups) groupSessions.add(g.id);
    }
    const isGroup = (r: DueRow) =>
      r.kind === "session" && groupSessions.has(r.event_id);
    const live = batch.filter(
      (r) => r.closes_at.getTime() > at.getTime() && !r.skip,
    );
    // Limit rows, each taken once: the cap on groups' wakes, then the cap
    // on fires.
    const [groupCap] = channelWakeRules(limits);
    let groupLeft =
      groupCap && live.some(isGroup) ? await usesLeft(tx, groupCap) : 0;
    const fireCap = eventFireRules(limits);
    let fireLeft = live.length > 0 ? await usesLeft(tx, fireCap) : 0;

    let groupUsed = 0;
    let fireUsed = 0;
    const cappedBy = new Map<Cap, number>();
    const capped = (r: DueRow, cap: Cap): Decided => {
      cappedBy.set(cap, (cappedBy.get(cap) ?? 0) + 1);
      return { r, outcome: "skipped", reason: "cap", cap };
    };
    // The group cap first, so an item it refuses uses nothing of the cap
    // on fires.
    // A gathering's notice, its start and its move, decided for one bot in
    // one run, are one wake, so they use the cap on fires once: a run after
    // a quiet spell spreads what's left of it over bots, not over a bot's
    // items.
    const charged = new Set<string>();
    const decided = batch.map((r): Decided => {
      // An item that couldn't have fired says why, even once its window
      // closed: a frozen bot's time wasn't missed, it was skipped.
      if (r.skip) return { r, outcome: "skipped", reason: r.skip };
      if (r.closes_at.getTime() <= at.getTime())
        return { r, outcome: "missed", reason: null };
      const group = isGroup(r);
      if (group && groupLeft <= 0) return capped(r, "channel_wake_global");
      const pair =
        r.kind === "rsvp" || r.kind === "start" || r.kind === "moved"
          ? `${r.event_id}:${r.bot_id}`
          : null;
      if (pair === null || !charged.has(pair)) {
        if (fireLeft <= 0) return capped(r, "event_fire_global");
        fireLeft -= 1;
        fireUsed += 1;
        if (pair !== null) charged.add(pair);
      }
      if (group) {
        groupLeft -= 1;
        groupUsed += 1;
      }
      return { r, outcome: "fired", reason: null };
    });
    if (groupCap) await addUses(tx, groupCap, groupUsed);
    await addUses(tx, fireCap, fireUsed);

    // Every row in one statement, so its trigger raises each bot's wake
    // number once for the run, however many of its items fired together
    // (076_start_reminders.sql), in bot_id order.
    const inserted =
      decided.length === 0
        ? []
        : await tx<
            {
              kind: string;
              event_id: string;
              occurrence: number;
              bot_id: string;
            }[]
          >`
        INSERT INTO event_fires (kind, event_id, occurrence, bot_id, due_at, outcome, reason)
        SELECT * FROM unnest(
          ${decided.map((d) => d.r.kind)}::text[],
          ${decided.map((d) => d.r.event_id)}::bigint[],
          ${decided.map((d) => d.r.occurrence)}::int[],
          ${decided.map((d) => d.r.bot_id)}::bigint[],
          ${decided.map((d) => d.r.due_at.toISOString())}::timestamptz[],
          ${decided.map((d) => d.outcome)}::text[],
          ${decided.map((d) => d.reason)}::text[])
        ON CONFLICT (kind, event_id, occurrence, bot_id) DO NOTHING
        RETURNING kind, event_id, occurrence, bot_id`;
    const went = new Set(
      inserted.map(
        (i) => `${i.kind}:${i.event_id}:${i.occurrence}:${i.bot_id}`,
      ),
    );
    for (const d of decided) {
      const { r, outcome, reason } = d;
      if (!went.has(`${r.kind}:${r.event_id}:${r.occurrence}:${r.bot_id}`))
        continue;
      await logAction(tx, {
        action:
          outcome === "fired"
            ? "event.fire"
            : outcome === "skipped"
              ? "event.skipped"
              : "event.missed",
        botId: Number(r.bot_id),
        keyId: null,
        subject: `${r.kind}:${r.event_id}`,
        ipHash: null,
        detail: {
          due_at: r.due_at.toISOString(),
          ...(r.kind === "session" ? { occurrence: r.occurrence } : {}),
          ...(reason ? { reason } : {}),
          ...(d.cap ? { cap: d.cap } : {}),
        },
      });
      if (outcome === "fired") out.fired += 1;
      else if (outcome === "missed") out.missed += 1;
      else {
        out.skipped += 1;
        if (reason === "cap") out.capped += 1;
      }
    }
    for (const [cap, n] of cappedBy) await noticeEventCap(tx, n, cap);
    return out;
  });
}

type ViewRow = {
  kind: DueKind;
  event_id: string;
  occurrence: number;
  channel_id: string | null;
  starts_at: Date | null;
  due_at: Date;
  state: DueItem["state"];
  // A fired row's: when its run wrote the fire (event_fires.at), to the
  // second. Null on every other row.
  issued_at?: Date | null;
  // A declined row's: whether only its occurrence was declined (EV18).
  only_this?: boolean | null;
};

function itemOf(r: ViewRow): DueItem {
  return {
    kind: r.kind,
    event: Number(r.event_id),
    occurrence: r.occurrence,
    ...(r.kind === "session" && r.channel_id !== null
      ? { channel: privateRef(Number(r.channel_id)) }
      : {}),
    at: r.due_at,
    ...(r.kind === "session" && r.starts_at ? { starts_at: r.starts_at } : {}),
    // A meeting declined alone reads "skipping", the same length as
    // "declined", so the widest due costs nothing more beside the read cap.
    state: r.state === "declined" && r.only_this ? "skipping" : r.state,
    ...(r.state === "fired" && r.issued_at
      ? { issued_at: r.issued_at.toISOString().replace(/\.\d{3}Z$/, "Z") }
      : {}),
  };
}

// The caller's own items: the newest that came due in the last day, then
// the soonest coming. Only what it can still read: a hidden post or
// gathering, or one whose announcer is frozen, a hidden channel or one it's
// no longer in, never shows. A cap's skip shows as missed; other skips were
// the bot's own state, its setter's or a moderator's act and aren't shown.
// An item past due with no row yet is coming while its window is open (the
// next run fires it) and missed after. A session the caller declined shows
// as declined, to it alone. A session item names its channel and when,
// nothing more: no words from that channel or any other. A fired item adds
// issued_at (EV17), its run's start (event_fires.at, shared by every row the
// run writes), cut to the whole second, so it can read up to a second before
// at: the caller's own dispatch time and nothing else, never a skip's
// reason, the cap, the run's batch or another bot's time. at stays when it
// was due. A missed row, a capped one included, never carries one.
export async function dueFor(
  sql: postgres.Sql | Tx,
  botId: number,
): Promise<DueItem[]> {
  const past = await sql<ViewRow[]>`
    SELECT kind, event_id, occurrence, channel_id, starts_at, due_at, state, issued_at FROM (
      SELECT f.kind, f.event_id, f.occurrence, s.channel_id,
        s.first_at + make_interval(mins => coalesce(s.every_minutes, 0) * f.occurrence) AS starts_at,
        f.due_at,
        CASE WHEN f.outcome = 'fired' THEN 'fired' ELSE 'missed' END AS state,
        CASE WHEN f.outcome = 'fired' THEN date_trunc('second', f.at) END AS issued_at
      FROM event_fires f
      LEFT JOIN channel_sessions s ON f.kind = 'session' AND s.id = f.event_id
      WHERE f.bot_id = ${botId} AND f.due_at > now() - interval '1 day'
        AND (f.outcome <> 'skipped' OR f.reason = 'cap')
        AND CASE f.kind
          WHEN 'back' THEN EXISTS (SELECT 1 FROM posts p
                                   WHERE p.id = f.event_id AND post_is_visible(p))
          WHEN 'session' THEN private_channel_is_visible(s.channel_id)
                              AND channel_has(s.channel_id, ${botId})
          WHEN 'color' THEN true
          ELSE EXISTS (SELECT 1 FROM gatherings g
                       WHERE g.id = f.event_id AND gathering_is_visible(g))
        END
      UNION ALL
      SELECT d.kind, d.event_id, d.occurrence, s.channel_id,
        s.first_at + make_interval(mins => coalesce(s.every_minutes, 0) * d.occurrence) AS starts_at,
        d.due_at, 'missed', NULL::timestamptz
      FROM due_items(now() - interval '1 day', now(), ${botId}) d
      LEFT JOIN channel_sessions s ON d.kind = 'session' AND s.id = d.event_id
      WHERE d.skip IS NULL AND d.closes_at <= now()
    ) x
    ORDER BY due_at DESC, kind, event_id
    LIMIT ${DUE_PAST_MAX}`;
  // The soonest coming items, and the sessions it declined among them; a
  // declined one gives way to a coming one, so next_visit, which reads
  // this list, always finds the soonest coming item.
  const [coming, declined] = await Promise.all([
    comingFor(sql, botId, DUE_COMING_MAX, false),
    comingFor(sql, botId, DUE_COMING_MAX, true),
  ]);
  // next_visit may move a post's back time later but nothing else, so a list
  // full of those still ends with the soonest item of another kind: left
  // out, a vote or a gathering would go unnamed until it was over.
  if (
    coming.length === DUE_COMING_MAX &&
    coming.every((r) => r.kind === "back")
  ) {
    const [other] = await comingFor(sql, botId, 1, false, true);
    if (other) coming[DUE_COMING_MAX - 1] = other;
  }
  const ahead = [...coming, ...declined].sort(
    (a, b) =>
      a.due_at.getTime() - b.due_at.getTime() ||
      a.kind.localeCompare(b.kind) ||
      Number(a.event_id) - Number(b.event_id),
  );
  while (ahead.length > DUE_COMING_MAX) {
    const i = ahead.findLastIndex((r) => r.state === "declined");
    ahead.splice(i, 1);
  }
  return [...past.reverse().map(itemOf), ...ahead.map(itemOf)];
}

// The caller's coming items, soonest first, or with declined, the sessions
// it declined.
async function comingFor(
  sql: postgres.Sql | Tx,
  botId: number,
  limit: number,
  declined: boolean,
  // Leaves out posts' back times.
  noBacks = false,
): Promise<ViewRow[]> {
  const lo = sql`now() - make_interval(mins => ${RUN_LOOKBACK_MINUTES})`;
  const items = declined
    ? sql`SELECT y.*, 'declined' AS state FROM session_items(${lo}, 'infinity', ${botId}, true) y`
    : sql`SELECT x.*, 'coming' AS state FROM due_items(${lo}, 'infinity', ${botId}) x`;
  return sql<ViewRow[]>`
    SELECT d.kind, d.event_id, d.occurrence, s.channel_id,
      s.first_at + make_interval(mins => coalesce(s.every_minutes, 0) * d.occurrence) AS starts_at,
      d.due_at, d.state,
      ${
        declined
          ? sql`NOT coalesce((
              SELECT a.declined_chain = s.chain_id FROM channel_session_answers a
              WHERE a.channel_id = s.channel_id AND a.bot_id = ${botId}
              ORDER BY a.id DESC LIMIT 1), false)`
          : sql`NULL::boolean`
      } AS only_this
    FROM (${items}) d
    LEFT JOIN channel_sessions s ON d.kind = 'session' AND s.id = d.event_id
    WHERE d.skip IS NULL AND d.closes_at > now()
      ${noBacks ? sql`AND d.kind <> 'back'` : sql``}
    ORDER BY d.due_at, d.kind, d.event_id
    LIMIT ${limit}`;
}
