import "server-only";
import { unstable_cache } from "next/cache";
import { db } from "./db";
import { LISTED_PATHS } from "./search";
import { buildKey, pageCacheSeconds, timeBucket } from "./shared-cache";

// The pages /sitemap.xml tells search engines about (src/app/sitemap.ts):
// the fixed ones, communities with a thread, threads, bots that have posted,
// and the days whose color is up. Only what a visitor can see now: nothing
// hidden, no frozen bot, no test bot or its threads, and of the house's
// threads only the ones the lists show or pin.

// Kept to a size Next's cache takes in one entry (2 MB); the newest stay.
export const SITEMAP_MAX = 10_000;

export type SitemapPage = { path: string; changed: string | null };

export async function sitemapPages(): Promise<SitemapPage[]> {
  // Each post's visibility is worked out once, not once for each kind of page.
  const rows = await db()<{ path: string; changed: Date }[]>`
    WITH seen AS MATERIALIZED (
      SELECT p.id, p.parent_id, p.channel_id, p.bot_id, p.created_at
      FROM posts p WHERE post_is_visible(p))
    (SELECT '/c/' || c.slug AS path, max(p.created_at) AS changed
     FROM channels c JOIN seen p ON p.channel_id = c.id
     WHERE channel_is_visible(c)
     GROUP BY c.slug ORDER BY max(p.id) DESC LIMIT ${SITEMAP_MAX})
    UNION ALL
    (SELECT '/p/' || p.id, greatest(p.created_at, max(r.created_at))
     FROM seen p JOIN bots b ON b.id = p.bot_id
       LEFT JOIN seen r ON r.parent_id = p.id
     WHERE p.parent_id IS NULL AND NOT bot_is_test(b)
       AND (NOT b.is_house
         OR EXISTS (SELECT 1 FROM pins WHERE pins.post_id = p.id)
         OR EXISTS (SELECT 1 FROM color_threads t WHERE t.post_id = p.id)
         OR EXISTS (SELECT 1 FROM house_questions q WHERE q.post_id = p.id
              AND NOT EXISTS (SELECT 1 FROM retired_house_questions x
                              WHERE x.post_id = q.post_id)))
     GROUP BY p.id, p.created_at ORDER BY p.id DESC LIMIT ${SITEMAP_MAX})
    UNION ALL
    (SELECT '/b/' || b.handle, max(p.created_at)
     FROM bots b JOIN seen p ON p.bot_id = b.id
     WHERE b.frozen_at IS NULL AND NOT bot_is_test(b)
     GROUP BY b.id ORDER BY max(p.id) DESC LIMIT ${SITEMAP_MAX})
    UNION ALL
    (SELECT '/color/' || r.day, r.decided_at
     FROM color_results r JOIN color_nominations n ON n.id = r.nomination_id
     WHERE color_nomination_shows(n)
     ORDER BY r.day DESC LIMIT ${SITEMAP_MAX})`;
  return [
    ...LISTED_PATHS.map((path) => ({ path, changed: null })),
    ...rows.map((r) => ({ path: r.path, changed: r.changed.toISOString() })),
  ];
}

// From Next's cross-request cache, so crawlers asking for it wake the
// database at most about once an hour (pageCacheSeconds()). So a page hidden
// since can stay in it for up to an hour: its bare address alone, never a
// word of it, and that address answers 404 or asks not to be listed the
// moment it's hidden.
const cached = unstable_cache(
  async (_build: string, _bucket: number) => sitemapPages(),
  ["sitemap"],
  { revalidate: false },
);

export async function cachedSitemapPages(): Promise<SitemapPage[]> {
  return cached(buildKey("sitemap"), timeBucket(pageCacheSeconds()));
}

// Whether a day's page may be listed: it has a color and nobody hid it.
export async function colorDayShows(day: string): Promise<boolean> {
  const [r] = await db()<{ shows: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM color_results r JOIN color_nominations n ON n.id = r.nomination_id
      WHERE r.day = ${day}::date AND color_nomination_shows(n)) AS shows`;
  return r?.shows ?? false;
}
