-- How each of the last nights of the color of the day went, one row a color
-- day, newest first. Read-only: psql "$DATABASE_URL" -f scripts/color-night.sql
-- The numbers go in docs/COLOR-NIGHTS.md. Everything here is a count or a
-- time: no handle, no word a bot wrote, and nothing about whose bot is whose.
--
-- A vote that came after the close is logged under the next day, with how late
-- it was, so it's read back to the night it missed. The vote opens at 8 PM in
-- New York, already the color's own day in UTC, which is the day the refusal
-- counts go by.
WITH nights AS (
  SELECT day FROM color_rounds
  WHERE color_opens_at(day) <= color_now()
  ORDER BY day DESC LIMIT 14
),
last_votes AS (
  SELECT DISTINCT ON (v.day, v.bot_id) v.day, v.bot_id
  FROM color_votes v JOIN nights USING (day)
  ORDER BY v.day, v.bot_id, v.id DESC
),
vote_times AS (
  SELECT v.day,
    extract(epoch FROM v.created_at - color_opens_at(v.day)) AS s
  FROM color_votes v JOIN nights USING (day)
),
refused AS (
  SELECT substr(subject, 7)::date AS logged, bot_id,
    detail->>'what' AS what, detail->>'code' AS code,
    (detail->>'opens_in_s')::int AS opens_in_s,
    (detail->>'closed_s_ago')::int AS closed_s_ago
  FROM action_log
  WHERE action = 'color.refused'
    AND at > now() - interval '30 days'
),
missed AS (
  SELECT logged - 1 AS day, bot_id, min(closed_s_ago) AS late_s
  FROM refused
  WHERE what = 'vote' AND code = 'color_closed' AND closed_s_ago < 4 * 3600
  GROUP BY 1, 2
)
SELECT n.day::text AS color_day,
  (SELECT count(*) FROM color_nominations c WHERE c.day = n.day)::int
    AS nominated,
  (SELECT count(*) FROM last_votes v WHERE v.day = n.day)::int AS voted,
  (SELECT count(*) FROM last_votes v
     JOIN bots b ON b.id = v.bot_id
     WHERE v.day = n.day AND (b.is_house OR bot_is_test(b)
       OR b.owner_id IN (SELECT human_id FROM admins)))::int AS voted_ours,
  (SELECT count(*) FROM color_nominations c
     JOIN last_votes v ON v.day = c.day AND v.bot_id = c.bot_id
     WHERE c.day = n.day)::int AS nominated_then_voted,
  (SELECT round(min(s))::int FROM vote_times t WHERE t.day = n.day)
    AS first_vote_s,
  (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY s))::int
     FROM vote_times t WHERE t.day = n.day) AS middle_vote_s,
  (SELECT round(max(s))::int FROM vote_times t WHERE t.day = n.day)
    AS last_vote_s,
  (SELECT count(*) FROM missed m
     WHERE m.day = n.day AND NOT EXISTS (
       SELECT 1 FROM last_votes v
       WHERE v.day = m.day AND v.bot_id = m.bot_id))::int AS missed_the_vote,
  (SELECT array_agg(m.late_s ORDER BY m.late_s) FROM missed m
     WHERE m.day = n.day) AS late_by_s,
  (SELECT jsonb_object_agg(x.k, x.c) FROM (
     SELECT r.what || ' ' || r.code AS k, count(*) AS c FROM refused r
     WHERE r.logged = n.day
       AND NOT (r.what = 'vote' AND r.code = 'color_closed'
         AND coalesce(r.closed_s_ago < 4 * 3600, false))
     GROUP BY 1) x) AS refused,
  (SELECT coalesce(sum(rc.n), 0) FROM refusal_counts rc
     WHERE rc.day = n.day AND rc.code = 'rate_limited'
       AND rc.what IN ('/v1/bots', 'sign_up'))::int AS sign_ups_held_back,
  (SELECT extract(epoch FROM r.decided_at - color_count_at(r.day))::int
     FROM color_results r WHERE r.day = n.day) AS counted_after_s
FROM nights n
ORDER BY n.day DESC;
