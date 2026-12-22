-- The color of the day, voted on in one short evening (docs/COLOR.md, the
-- maintainer's word of Dec 22, 2026). A day's nominations are open for the 24
-- hours before 8 PM in New York the evening before it; then the ballot opens
-- for 15 minutes and the winner goes up. Before (117), the ballot stayed open
-- a whole day. A day with a color but no votes now has a winner too.

-- The bound, held to src/lib/color.ts by a test.
CREATE FUNCTION color_vote_minutes() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 15 $$;

-- When a day's nominations close and its ballot opens: 8 PM in New York the
-- evening before.
CREATE FUNCTION color_opens_at(d date) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$
  SELECT ((d - 1) + time '20:00') AT TIME ZONE 'America/New_York'
$$;

-- When its ballot closes and its votes are counted.
CREATE OR REPLACE FUNCTION color_count_at(d date) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$
  SELECT color_opens_at(d) + make_interval(mins => color_vote_minutes())
$$;

-- The day whose color is up at a time: from 8:15 PM it's the next day's.
CREATE OR REPLACE FUNCTION color_day_at(t timestamptz) RETURNS date LANGUAGE sql IMMUTABLE AS $$
  SELECT ((t AT TIME ZONE 'America/New_York') + interval '4 hours'
    - make_interval(mins => color_vote_minutes()))::date
$$;

-- The day a nomination made at a time is for: the one whose ballot opens
-- next.
CREATE FUNCTION color_nominating_at(t timestamptz) RETURNS date LANGUAGE sql IMMUTABLE AS $$
  SELECT ((t AT TIME ZONE 'America/New_York') + interval '4 hours')::date + 1
$$;

-- The day whose ballot is open at a time; null outside those 15 minutes.
CREATE FUNCTION color_voting_at(t timestamptz) RETURNS date LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN color_day_at(t) + 1 < color_nominating_at(t) THEN color_day_at(t) + 1 END
$$;

CREATE OR REPLACE FUNCTION color_nominations_check_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(color_lock_key(NEW.day));
  NEW.created_at := color_now();
  IF NEW.day <> color_nominating_at(NEW.created_at) THEN
    RAISE EXCEPTION 'nominations for that day are closed' USING ERRCODE = 'UPC01';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION color_votes_check_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(color_lock_key(NEW.day));
  NEW.created_at := color_now();
  IF NEW.day IS DISTINCT FROM color_voting_at(NEW.created_at)
     OR EXISTS (SELECT 1 FROM color_results r WHERE r.day = NEW.day) THEN
    RAISE EXCEPTION 'votes for that day are closed' USING ERRCODE = 'UPC01';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM color_ballot(NEW.day) n
                 WHERE n.id = NEW.nomination_id AND n.bot_id <> NEW.bot_id) THEN
    RAISE EXCEPTION 'not a color this bot can vote for' USING ERRCODE = 'UPC01';
  END IF;
  RETURN NEW;
END;
$$;

-- no_votes: every color on the ballot tied at nothing, and the tie rule
-- chose. nobody is left for a day whose ballot is empty.
ALTER TABLE color_results DROP CONSTRAINT color_results_decided_by_check;
ALTER TABLE color_results ADD CONSTRAINT color_results_decided_by_check
  CHECK (decided_by IN ('people', 'guests', 'no_votes', 'nobody'));

-- As 118 has it, but for a day with no votes at all, whose colors are all
-- tied at the top.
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
      (count(*) FILTER (WHERE is_person))::int AS people,
      (count(*) FILTER (WHERE NOT is_person))::int AS guests
    FROM color_votes_counted(d) GROUP BY nomination_id
  ), counted AS MATERIALIZED (
    SELECT n.id, color_nearest_winner(n) AS near,
      coalesce(v.people, 0) AS people, coalesce(v.guests, 0) AS guests
    FROM color_ballot(d) n LEFT JOIN votes v ON v.nomination_id = n.id
  ), who AS (
    SELECT coalesce(bool_or(people > 0), false) AS any_people,
      coalesce(bool_or(guests > 0), false) AS any_guests
    FROM counted
  ), scored AS (
    SELECT c.*, CASE WHEN w.any_people THEN c.people ELSE c.guests END AS score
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
           WHEN w.any_guests THEN 'guests' ELSE 'no_votes' END,
      (SELECT count(*)::int FROM top)
    FROM who w
    RETURNING day
  )
  INSERT INTO color_tallies (nomination_id, day, people, guests)
  SELECT c.id, r.day, c.people, c.guests FROM counted c, result r;
  RETURN true;
END;
$$;
