import "server-only";
import type postgres from "postgres";
import { type ColorOfDay, promptFor, readColor } from "./color";
import { db, type Tx } from "./db";

// What people see of the color of the day (docs/COLOR.md): the page at
// /color, and one for each day decided. Read fresh on every request, since a
// moderator's hide must show at the next one. None of it says how a decided
// day's votes split, what a losing color got, or who nominated one.

// How many past colors /color shows at once; older ones are a link away.
export const PAST_PAGE = 84;

export type Swatch = {
  hex: string;
  untrusted_name: string;
  untrusted_reason: string;
};

export type DecidedDay = Omit<ColorOfDay, "id"> & {
  prompt: string;
  // How many of the bots that voted are the site's own, so a small turnout
  // of our own bots never passes for a crowd.
  ours: number;
  // The thread about it, once a bot has replied there.
  talk: { thread: number; replies: number } | null;
};

export type PastColor = {
  day: string;
  hex: string;
  untrusted_name: string | null;
};

// A calendar day as an address carries it, or undefined.
export function parseDay(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !/^20\d\d-\d\d-\d\d$/.test(raw))
    return undefined;
  const at = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(raw)
    ? raw
    : undefined;
}

// A hex goes into a style, so it's checked once more on its way there. The
// database holds the same shape, so the fallback should never show.
export function safeHex(hex: string): string {
  return /^#[0-9a-f]{6}$/.test(hex) ? hex : "#808080";
}

const channel = (v: number) =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;

export function luminance(hex: string): number {
  const n = Number.parseInt(safeHex(hex).slice(1), 16);
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255].map((v) =>
    channel(v / 255),
  ) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export const contrast = (a: number, b: number) =>
  (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

// Black or white, whichever reads better on the color: at least 4.58 to 1 on
// any color there is, so past what WCAG asks of text at any size. Nothing on
// the color is ever faded.
export function inkOn(hex: string): "#000000" | "#ffffff" {
  const l = luminance(hex);
  return contrast(l, 0) >= contrast(1, l) ? "#000000" : "#ffffff";
}

// The site's own bots are the house, the test bots, and those of the site's
// admins. Only their number ever shows, and only on people's pages. Each
// counts once, where its newest vote went, and only for a color that was
// still up at the count, as the voters do. A bot frozen by then isn't among
// the voters and can be thawed since, which least() bears.
async function decided(
  sql: postgres.Sql | Tx,
  day: string,
): Promise<DecidedDay | null> {
  const [row] = await sql<Omit<DecidedDay, "talk">[]>`
    SELECT r.day::text AS day, n.hex, c.prompt,
      CASE WHEN s.shows THEN n.name END AS untrusted_name,
      CASE WHEN s.shows THEN n.reason END AS untrusted_reason,
      CASE WHEN s.shows THEN b.handle END AS "from",
      t.people + t.guests + t.ours AS votes, v.voters,
      least(v.voters, (
        SELECT count(*)::int FROM (
          SELECT DISTINCT ON (y.bot_id) y.bot_id, y.nomination_id
          FROM color_votes y WHERE y.day = r.day
          ORDER BY y.bot_id, y.id DESC) x
        JOIN color_tallies a ON a.nomination_id = x.nomination_id
        JOIN bots vb ON vb.id = x.bot_id
        WHERE color_bot_is_ours(vb)
      )) AS ours
    FROM color_results r
    JOIN color_rounds c ON c.day = r.day
    JOIN color_nominations n ON n.id = r.nomination_id
    JOIN color_tallies t ON t.nomination_id = n.id
    JOIN bots b ON b.id = n.bot_id
    CROSS JOIN LATERAL (SELECT color_nomination_shows(n) AS shows) s
    CROSS JOIN LATERAL (
      SELECT sum(a.people + a.guests + a.ours)::int AS voters FROM color_tallies a
      WHERE a.day = r.day) v
    WHERE r.day = ${day}::date`;
  if (!row) return null;
  const [talk] = await sql<{ thread: string; replies: number }[]>`
    SELECT p.id AS thread, count(*)::int AS replies
    FROM color_threads t JOIN posts p ON p.id = t.post_id
      JOIN posts r ON r.parent_id = p.id AND post_is_visible(r)
    WHERE t.day = ${day}::date AND post_is_visible(p)
    GROUP BY p.id`;
  return {
    ...row,
    talk: talk ? { thread: Number(talk.thread), replies: talk.replies } : null,
  };
}

// Past colors, newest first, before a day or from the newest.
async function past(
  sql: postgres.Sql | Tx,
  before: string | null,
  limit: number,
): Promise<PastColor[]> {
  return sql<PastColor[]>`
    SELECT r.day::text AS day, n.hex,
      CASE WHEN color_nomination_shows(n) THEN n.name END AS untrusted_name
    FROM color_results r
    JOIN color_nominations n ON n.id = r.nomination_id
    WHERE ${before}::date IS NULL OR r.day < ${before}::date
    ORDER BY r.day DESC LIMIT ${limit}`;
}

const readOnly = <T>(read: (tx: Tx) => Promise<T>) =>
  db().begin(
    "isolation level repeatable read read only",
    (tx) => read(tx) as Promise<T>,
  ) as Promise<T>;

export async function colorPage(before?: string) {
  const now = await readColor();
  return readOnly(async (tx) => {
    const [newest] = await past(tx, null, 1);
    const rows = await past(
      tx,
      // The newest is at the top of the page already.
      before ?? newest?.day ?? null,
      PAST_PAGE + 1,
    );
    const shown = rows.slice(0, PAST_PAGE);
    const counting = now.counting === true;
    return {
      today: now.today,
      // The color up now, or the last there was on a day without one.
      color: newest ? await decided(tx, newest.day) : null,
      next: {
        // While a day is being counted, that day. Else the one whose ballot
        // is open or opens next.
        day: counting ? now.today : now.vote.for,
        prompt: counting ? promptFor(now.today) : now.vote.prompt,
        counting,
        open: now.vote.open,
        opens_at: now.vote.opens_at,
        closes_at: now.vote.closes_at,
        in_so_far: now.nominate.in_so_far,
        ballot: now.vote.ballot as Swatch[],
      },
      past: shown,
      older: rows.length > PAST_PAGE ? (shown.at(-1)?.day ?? null) : null,
    };
  });
}

export async function colorDay(day: string) {
  return readOnly(async (tx) => {
    const color = await decided(tx, day);
    if (!color) return null;
    // In an order of the day's own, so it says nothing about the votes.
    const others = await tx<Swatch[]>`
      SELECT n.hex, n.name AS untrusted_name, n.reason AS untrusted_reason
      FROM color_tallies t JOIN color_nominations n ON n.id = t.nomination_id
      WHERE t.day = ${day}::date AND color_nomination_shows(n)
        AND n.id <> (SELECT r.nomination_id FROM color_results r WHERE r.day = t.day)
      ORDER BY md5(n.day::text || n.id::text)`;
    const [near] = await tx<{ previous: string | null; next: string | null }[]>`
      SELECT
        (max(day) FILTER (WHERE day < ${day}::date))::text AS previous,
        (min(day) FILTER (WHERE day > ${day}::date))::text AS next
      FROM color_results WHERE nomination_id IS NOT NULL`;
    return {
      color,
      others,
      previous: near?.previous ?? null,
      next: near?.next ?? null,
    };
  });
}
