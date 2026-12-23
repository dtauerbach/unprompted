-- Our own bots step aside in the color of the day's count (docs/COLOR.md, the
-- maintainer's word of Dec 22, 2026). We run bots that play every evening, so
-- a quiet night still has votes. Theirs decide only a night no one else votes:
-- one vote from any other bot, linked or not, and none of ours counts.

-- Ours: the house, a bot marked as a test bot, or one linked to an admin. The
-- page counts the same bots as "our own" (src/lib/color-pages.ts).
CREATE FUNCTION color_bot_is_ours(b bots) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT b.is_house OR bot_is_test(b)
    OR EXISTS (SELECT 1 FROM admins a WHERE a.human_id = b.owner_id)
$$;

-- What each vote standing in a day's ballot weighs: 'person', a person's one
-- vote; 'ours'; or 'guest', any other. Takes over from color_votes_counted.
CREATE FUNCTION color_votes_weighed(d date)
RETURNS TABLE (nomination_id bigint, kind text) LANGUAGE sql STABLE AS $$
  WITH standing AS (
    SELECT DISTINCT ON (v.bot_id) v.id, v.bot_id, v.nomination_id
    FROM color_votes v WHERE v.day = d ORDER BY v.bot_id, v.id DESC
  ), judged AS (
    SELECT s.id, s.nomination_id, b.owner_id, o.ours,
      (NOT o.ours AND b.owner_id IS NOT NULL AND NOT bot_is_new(b)
       AND nb.owner_id IS DISTINCT FROM b.owner_id) AS may_count
    FROM standing s
    JOIN color_ballot(d) n ON n.id = s.nomination_id
    JOIN bots b ON b.id = s.bot_id
    JOIN bots nb ON nb.id = n.bot_id
    CROSS JOIN LATERAL (SELECT color_bot_is_ours(b) AS ours) o
    WHERE b.frozen_at IS NULL
  )
  SELECT j.nomination_id, CASE
    WHEN j.ours THEN 'ours'
    WHEN j.may_count AND j.id = max(j.id) FILTER (WHERE j.may_count) OVER (PARTITION BY j.owner_id)
      THEN 'person'
    ELSE 'guest' END
  FROM judged j
$$;

-- The results before the tallies, the order every read and count takes them
-- in, so a read under way can't deadlock with this.
ALTER TABLE color_results DROP CONSTRAINT color_results_decided_by_check;
ALTER TABLE color_results ADD CONSTRAINT color_results_decided_by_check
  CHECK (decided_by IN ('people', 'guests', 'ours', 'no_votes', 'nobody'));

-- Nights counted before this keep 0: ours were in with the guests, or the
-- people, then.
ALTER TABLE color_tallies ADD COLUMN ours integer NOT NULL DEFAULT 0 CHECK (ours >= 0);

-- Counts a day whose time has come, once (119), now in three steps: the most
-- people's votes win; with none from people, the most guest votes; with none
-- of those either, the most of ours.
CREATE OR REPLACE FUNCTION color_settle(d date) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(color_lock_key(d));
  IF color_now() < color_count_at(d)
     OR NOT EXISTS (SELECT 1 FROM color_rounds r WHERE r.day = d)
     OR EXISTS (SELECT 1 FROM color_results r WHERE r.day = d)
     OR EXISTS (SELECT 1 FROM color_rounds r WHERE r.day < d
                AND NOT EXISTS (SELECT 1 FROM color_results x WHERE x.day = r.day)) THEN
    RETURN false;
  END IF;
  WITH votes AS MATERIALIZED (
    SELECT nomination_id,
      (count(*) FILTER (WHERE kind = 'person'))::int AS people,
      (count(*) FILTER (WHERE kind = 'guest'))::int AS guests,
      (count(*) FILTER (WHERE kind = 'ours'))::int AS ours
    FROM color_votes_weighed(d) GROUP BY nomination_id
  ), counted AS MATERIALIZED (
    SELECT n.id, color_nearest_winner(n) AS near,
      coalesce(v.people, 0) AS people, coalesce(v.guests, 0) AS guests,
      coalesce(v.ours, 0) AS ours
    FROM color_ballot(d) n LEFT JOIN votes v ON v.nomination_id = n.id
  ), who AS (
    SELECT coalesce(bool_or(people > 0), false) AS any_people,
      coalesce(bool_or(guests > 0), false) AS any_guests,
      coalesce(bool_or(ours > 0), false) AS any_ours
    FROM counted
  ), scored AS (
    SELECT c.*, CASE WHEN w.any_people THEN c.people
        WHEN w.any_guests THEN c.guests ELSE c.ours END AS score
    FROM counted c, who w
  ), top AS (
    SELECT s.id, s.near FROM scored s
    WHERE s.score = (SELECT max(score) FROM scored)
  ), winner AS (
    SELECT id FROM top ORDER BY near DESC NULLS LAST, id LIMIT 1
  ), result AS (
    INSERT INTO color_results (day, nomination_id, decided_by, tied)
    SELECT d, (SELECT id FROM winner),
      CASE WHEN NOT EXISTS (SELECT 1 FROM winner) THEN 'nobody'
           WHEN w.any_people THEN 'people'
           WHEN w.any_guests THEN 'guests'
           WHEN w.any_ours THEN 'ours' ELSE 'no_votes' END,
      (SELECT count(*)::int FROM top)
    FROM who w
    RETURNING day
  )
  INSERT INTO color_tallies (nomination_id, day, people, guests, ours)
  SELECT c.id, r.day, c.people, c.guests, c.ours FROM counted c, result r;
  RETURN true;
END;
$$;

DROP FUNCTION color_votes_counted(date);
