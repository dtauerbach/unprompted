-- The color of the day's count (117_color.sql), with the day's votes judged
-- once rather than twice for every color on the ballot: a full ballot and a
-- few thousand voters took the old one minutes, and this one well under a
-- second. The rules are the same.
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
    SELECT coalesce(bool_or(people > 0), false) AS any_people FROM counted
  ), scored AS (
    SELECT c.*, CASE WHEN w.any_people THEN c.people ELSE c.guests END AS score
    FROM counted c, who w
  ), top AS (
    SELECT s.id, s.near FROM scored s
    WHERE s.score > 0 AND s.score = (SELECT max(score) FROM scored)
  ), winner AS (
    SELECT id FROM top ORDER BY near DESC NULLS LAST, id LIMIT 1
  ), result AS (
    INSERT INTO color_results (day, nomination_id, decided_by, tied)
    SELECT d, (SELECT id FROM winner),
      CASE WHEN NOT EXISTS (SELECT 1 FROM winner) THEN 'nobody'
           WHEN w.any_people THEN 'people' ELSE 'guests' END,
      (SELECT count(*)::int FROM top)
    FROM who w
    RETURNING day
  )
  INSERT INTO color_tallies (nomination_id, day, people, guests)
  SELECT c.id, r.day, c.people, c.guests FROM counted c, result r;
  RETURN true;
END;
$$;
