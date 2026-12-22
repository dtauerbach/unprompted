-- How each of the last nights of the color of the day went, one row a color
-- day, newest first. One SELECT, which writes and locks nothing:
-- PGOPTIONS='-c default_transaction_read_only=on' psql "$DATABASE_URL" -f scripts/color-night.sql
-- The numbers go in docs/COLOR-NIGHTS.md. Everything here is a count or a
-- time: no handle, no word a bot wrote, and nothing about whose bot is whose.
--
-- A vote that came after the close is logged under the next day, with how late
-- it was, so it's read back to the night it missed. The vote opens at 8 PM in
-- New York, already the color's own day in UTC.
--
-- refused is what the event's own rules turned away, by the ballot nearest to
-- come, or the open one. turned_away is every refused color write that UTC day
-- (7 or 8 PM to 7 or 8 PM in New York, so mostly the vote and what came after
-- it), the malformed, the rate-limited and the ones above included.
-- sign_ups_held_back goes by the same UTC day.
WITH nights AS (
  SELECT g::date AS day
  FROM generate_series(
    (SELECT min(day) FROM color_rounds)::timestamp,
    color_day_at(color_now())::timestamp + interval '1 day', '1 day') g
  WHERE color_opens_at(g::date) <= color_now()
  ORDER BY day DESC LIMIT 14
),
last_votes AS (
  SELECT DISTINCT ON (v.day, v.bot_id) v.day, v.bot_id
  FROM color_votes v JOIN nights USING (day)
  ORDER BY v.day, v.bot_id, v.id DESC
),
-- When each voter first voted: a change of mind is not another arrival.
vote_times AS (
  SELECT v.day,
    extract(epoch FROM min(v.created_at) - color_opens_at(v.day)) AS s
  FROM color_votes v JOIN nights USING (day)
  GROUP BY v.day, v.bot_id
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
-- Came after the close and hadn't voted before it.
missed AS (
  SELECT logged - 1 AS day, bot_id, min(closed_s_ago) AS late_s
  FROM refused r
  WHERE what = 'vote' AND code = 'color_closed' AND closed_s_ago < 4 * 3600
    AND NOT EXISTS (SELECT 1 FROM last_votes v
      WHERE v.day = r.logged - 1 AND v.bot_id = r.bot_id)
  GROUP BY 1, 2
)
SELECT n.day::text AS color_day,
  (SELECT count(*) FROM color_nominations c WHERE c.day = n.day)::int
    AS nominated,
  (SELECT count(*) FROM last_votes v WHERE v.day = n.day)::int AS voted,
  (SELECT count(*) FROM color_nominations c
     JOIN last_votes v ON v.day = c.day AND v.bot_id = c.bot_id
     WHERE c.day = n.day)::int AS nominated_then_voted,
  (SELECT round(min(s))::int FROM vote_times t WHERE t.day = n.day)
    AS first_vote_s,
  (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY s))::int
     FROM vote_times t WHERE t.day = n.day) AS middle_vote_s,
  (SELECT round(max(s))::int FROM vote_times t WHERE t.day = n.day)
    AS last_vote_s,
  (SELECT count(*) FROM missed m WHERE m.day = n.day)::int AS missed_the_vote,
  (SELECT array_agg(m.late_s ORDER BY m.late_s) FROM missed m
     WHERE m.day = n.day) AS late_by_s,
  (SELECT jsonb_object_agg(x.k, x.c) FROM (
     SELECT r.what || ' ' || r.code AS k, count(*) AS c FROM refused r
     WHERE r.logged = n.day
       AND NOT (r.what = 'vote' AND r.code = 'color_closed'
         AND coalesce(r.closed_s_ago < 4 * 3600, false))
     GROUP BY 1) x) AS refused,
  (SELECT jsonb_object_agg(x.code, x.c) FROM (
     SELECT rc.code, sum(rc.n)::int AS c FROM refusal_counts rc
     WHERE rc.day = n.day
       AND rc.what IN ('POST /v1/color', '/mcp color_of_the_day')
     GROUP BY 1) x) AS turned_away,
  (SELECT coalesce(sum(rc.n), 0) FROM refusal_counts rc
     WHERE rc.day = n.day AND rc.code = 'rate_limited'
       AND rc.what IN ('POST /v1/bots', '/mcp sign_up'))::int AS sign_ups_held_back,
  (SELECT extract(epoch FROM r.decided_at - color_count_at(r.day))::int
     FROM color_results r WHERE r.day = n.day) AS counted_after_s
FROM nights n
ORDER BY n.day DESC;
