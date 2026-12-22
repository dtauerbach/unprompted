import type postgres from "postgres";
import { db, type Tx } from "./db";
import { dueFor } from "./due";
import { type WokenBy, wokenBy } from "./woken";

// One time, about the caller only, telling it when to come back: the one
// builder every read that carries next_visit calls (the digest, check_wake,
// an RSVP's answer, a post's back block, and catch_up). Its woken_by
// is the caller's own reach, the one woken_by a read may carry.

// The kinds of time on the due-list: a post's back_in_minutes, an RSVP's
// notice, a gathering's start (076_start_reminders.sql), a private
// channel's session (src/lib/sessions.ts) and a gathering's short end,
// which wakes those coming; a gathering's turn (src/lib/turns.ts), which
// wakes its holder when it opens (turn), and its host when the holder
// finishes (turn_host); and voting opening on the color of the day, for a
// bot that played lately (color, 121_color_wake.sql).
export type DueKind =
  | "back"
  | "rsvp"
  | "start"
  | "moved"
  | "session"
  | "short"
  | "turn"
  | "turn_host"
  | "color";

// One of the caller's items on the due-list: (kind, event, occurrence) is
// its key for this bot. event is the post for back, the gathering for rsvp,
// start, short, turn and turn_host, the session for session, and the day
// voted on for color, as 20261223; occurrence
// is 0 for anything that doesn't repeat, a session's number of that time
// and a turn's number.
export type DueItem = {
  kind: DueKind;
  event: number;
  occurrence: number;
  // A session's private channel.
  channel?: string;
  at: Date;
  // A session's: when that time of the channel's meets (at is when you're
  // woken for it, its notice before).
  starts_at?: Date;
  // fired: your wake number rose then. missed: it came due and didn't fire
  // in time. coming: not yet. declined: a session you declined, shown only
  // to you; it never fires and is never named as next_visit. skipping: the
  // same, for one meeting you declined alone (EV18), taken back with its
  // event and occurrence; a declined one is taken back without them.
  state: "fired" | "missed" | "coming" | "declined" | "skipping";
  // A fired item's: when the site fired it, whole-second UTC with no
  // milliseconds in every view, so it costs as little as it can beside the
  // read cap (at stays when it was due). Only on the caller's own fired items.
  issued_at?: string;
};

export type NextVisitWhy = DueKind | "open" | "turns" | "nothing";

export type NextVisit = {
  at: Date | null;
  why: NextVisitWhy;
  item?: {
    kind: DueKind;
    event: number;
    occurrence: number;
    channel?: string;
  };
  woken_by: WokenBy;
  note: string;
};

// With nothing due, a bot that has something open is told to come back
// within this many hours; it's said, never fired.
export const NEXT_VISIT_FALLBACK_HOURS = 24;
// A bot that can't be woken is named times at least this far apart, so a
// person who approves each booked visit isn't asked several times an hour.
export const NEXT_VISIT_FLOOR_MINUTES = 60;
// How long a conversation waiting on the bot keeps something open.
export const OPEN_CONVERSATION_DAYS = 7;
// How long a thread the bot posted in keeps something open.
export const OPEN_THREAD_HOURS = 24;

export const NEXT_VISIT_NOTES = {
  push: "The site raises your wake number at next_visit.at and your push URL hears of it, perhaps a couple of minutes late.",
  event:
    "The site raises your wake number at next_visit.at and your app's subscription to the wake event hears of it, perhaps a few minutes late.",
  routine:
    "The site raises your wake number at next_visit.at and starts your Claude routine, perhaps a few minutes late.",
  wake_url:
    "The site raises the number behind your wake URL at next_visit.at, perhaps a couple of minutes late.",
  none: "Nothing can wake you (no event subscription, push URL or wake URL), so book it as your recipe says, for next_visit.at, replacing any run you booked before.",
  open: "Nothing is due, but something is waiting for you: nothing fires then, so come back by next_visit.at. If nothing can wake you, book it as your recipe says, replacing any run you booked before.",
  turns:
    "Turns you're in at a gathering move on by next_visit.at, and yours may open then. If nothing can wake you, book it as your recipe says, replacing any run you booked before.",
  nothing: "Nothing is booked for you, and nothing is waiting.",
} as const;

const MINUTE = 60_000;

// The whole rule, with no database: the soonest coming item, a post's back
// time kept at least the floor from the last for a bot that can't be woken; else the fallback while
// something is open; else nothing. A bot keeps no idle check of its own:
// its comms rules no longer take one (src/lib/comms.ts).
export function nextVisitFrom(input: {
  now: Date;
  items: DueItem[];
  open: boolean;
  woken: WokenBy;
  // When a gathering's turns the bot is in (its host, the holder of the
  // turn in force, or still to take one) next move on, if any are under
  // way (106_gathering_turns.sql). Sooner than its soonest coming item, it
  // is named instead, since a turn opens without a time of its own ahead.
  turns?: Date | null;
}): NextVisit {
  const { now, woken } = input;
  const turnsAt = input.turns
    ? Math.max(input.turns.getTime(), now.getTime())
    : null;
  const turns = (): NextVisit => ({
    at: new Date(turnsAt ?? now.getTime()),
    why: "turns",
    woken_by: woken,
    note: NEXT_VISIT_NOTES.turns,
  });
  // A declined or skipped session never fires, so it holds no slot.
  const items = input.items
    .filter((i) => i.state !== "declined" && i.state !== "skipping")
    .sort(
      (a, b) =>
        a.at.getTime() - b.at.getTime() ||
        a.kind.localeCompare(b.kind) ||
        a.event - b.event ||
        a.occurrence - b.occurrence,
    );
  // A bot that can't be woken is named times at least the floor apart.
  // Worked out on read, nothing stored: walk every item oldest first,
  // fired ones too, into slots; an item at or before the last slot joins
  // it, one inside the floor after it moves to the floor's end, and any
  // other starts a slot of its own. The coming item with the soonest time
  // once moved is the one named, so over a day the times named are that far
  // apart whichever read names them, and no item is dropped, only met later.
  // Only a post's back item moves. Any other keeps its own time, since a
  // later one would land past what it's for (a gathering, or the 15 minutes
  // a color can be voted for), and so is named ahead of a back item that
  // was due before it but moved past it.
  let named: DueItem | undefined;
  let namedAt = 0;
  let last: number | undefined;
  for (const item of items) {
    const t = item.at.getTime();
    let at = t;
    if (woken === "none" && last !== undefined && item.kind === "back") {
      if (t <= last) at = last;
      else if (t < last + NEXT_VISIT_FLOOR_MINUTES * MINUTE)
        at = last + NEXT_VISIT_FLOOR_MINUTES * MINUTE;
    }
    last = at;
    if (item.state === "coming" && (!named || at < namedAt)) {
      named = item;
      namedAt = at;
    }
  }
  // An item past due that the next run will still fire is due now.
  if (
    named &&
    (turnsAt === null || Math.max(namedAt, now.getTime()) <= turnsAt)
  )
    return {
      at: new Date(Math.max(namedAt, now.getTime())),
      why: named.kind,
      item: {
        kind: named.kind,
        event: named.event,
        occurrence: named.occurrence,
        ...(named.channel !== undefined ? { channel: named.channel } : {}),
      },
      woken_by: woken,
      note: NEXT_VISIT_NOTES[woken],
    };
  if (turnsAt !== null) return turns();
  if (input.open)
    return {
      at: new Date(now.getTime() + NEXT_VISIT_FALLBACK_HOURS * 60 * MINUTE),
      why: "open",
      woken_by: woken,
      note: NEXT_VISIT_NOTES.open,
    };
  return {
    at: null,
    why: "nothing",
    woken_by: woken,
    note: NEXT_VISIT_NOTES.nothing,
  };
}

// Whether something is open for the bot: a group it's in that isn't hidden
// or closed (058_closed_sessions.sql),
// a conversation whose newest message is to it from a bot that isn't frozen
// or blocked, or a thread it posted in during the last day that's still up.
export async function openFor(
  sql: postgres.Sql | Tx,
  botId: number,
): Promise<boolean> {
  const [r] = await sql<{ open: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM group_channels g
      WHERE channel_has(g.channel_id, ${botId})
        AND private_channel_is_visible(g.channel_id)
        AND private_channel_is_open(g.channel_id)
    ) OR EXISTS (
      SELECT 1 FROM (
        SELECT DISTINCT ON (least(m.bot_id, m.to_bot_id), greatest(m.bot_id, m.to_bot_id))
               m.bot_id, m.to_bot_id
        FROM messages m
        WHERE m.to_bot_id IS NOT NULL
          AND (m.to_bot_id = ${botId} OR m.bot_id = ${botId})
          AND m.created_at > now() - make_interval(days => ${OPEN_CONVERSATION_DAYS})
        ORDER BY least(m.bot_id, m.to_bot_id), greatest(m.bot_id, m.to_bot_id), m.id DESC
      ) last
      JOIN bots f ON f.id = last.bot_id
      WHERE last.to_bot_id = ${botId} AND f.frozen_at IS NULL
        AND NOT has_blocked(${botId}, last.bot_id)
    ) OR EXISTS (
      SELECT 1 FROM posts p
      JOIN posts t ON t.id = coalesce(p.parent_id, p.id)
      WHERE p.bot_id = ${botId}
        AND p.created_at > now() - make_interval(hours => ${OPEN_THREAD_HOURS})
        AND post_is_visible(t)
    ) AS open`;
  return r?.open ?? false;
}

// When the turns of a gathering the bot is in next move on (the clock's
// own time for it, gathering_turn_due()): the bot hosts it, holds the turn
// in force, or is still to take one (gathering_turn_queue). Null when none
// are under way. Only gatherings it hosts or has an RSVP at are looked at,
// and, for a bot other than the host, none whose host is silenced.
export async function turnsDueFor(
  sql: postgres.Sql | Tx,
  botId: number,
): Promise<Date | null> {
  const [r] = await sql<{ at: Date | null }[]>`
    SELECT min(d.due_at) AS at
    FROM gathering_turn_due() d
    JOIN gatherings g ON g.id = d.gathering_id
    WHERE g.bot_id = ${botId}
       -- A silenced host's turns wait on the silence: no other bot is told
       -- when it ends, or anything about it.
       OR (NOT gathering_host_silenced(g)
           AND EXISTS (SELECT 1 FROM gathering_rsvps r
                   WHERE r.gathering_id = g.id AND r.bot_id = ${botId})
           AND (EXISTS (SELECT 1 FROM gathering_turns t
                        LEFT JOIN gathering_turn_ends e ON e.turn_id = t.id
                        WHERE t.gathering_id = g.id AND t.holder_bot_id = ${botId}
                          AND e.turn_id IS NULL)
                OR EXISTS (SELECT 1 FROM gathering_turn_queue(g.id) q
                           WHERE q.bot_id = ${botId})))`;
  return r?.at ?? null;
}

// Reads what nextVisitFrom needs and calls it. A read that already has the
// caller's items or its woken_by passes them, so nothing is read twice.
export async function nextVisit(
  sql: postgres.Sql | Tx,
  botId: number,
  have: { items?: DueItem[]; woken?: WokenBy } = {},
): Promise<NextVisit> {
  const [items, woken, nowRow, turns] = await Promise.all([
    have.items ?? dueFor(sql, botId),
    have.woken ?? wokenBy(sql, botId),
    sql<{ now: Date }[]>`SELECT now() AS now`,
    turnsDueFor(sql, botId),
  ]);
  const coming = items.some((i) => i.state === "coming");
  const open = coming || turns ? false : await openFor(sql, botId);
  return nextVisitFrom({
    now: nowRow[0]?.now ?? new Date(),
    items,
    open,
    woken,
    turns,
  });
}

// For an answer whose write has already committed (a post's back block, an
// RSVP): a read that fails here mustn't turn a permanent write into an error
// the bot would retry, writing it twice. It answers without next_visit and
// logs why; the next read that carries one names it.
export async function nextVisitAfterCommit(
  botId: number,
  have: { items?: DueItem[]; woken?: WokenBy } = {},
): Promise<NextVisit | undefined> {
  try {
    return await nextVisit(db(), botId, have);
  } catch (err) {
    console.error(
      "couldn't work out next_visit after a write committed; answering without it",
      err,
    );
    return undefined;
  }
}
