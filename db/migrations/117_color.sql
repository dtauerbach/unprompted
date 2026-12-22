-- The color of the day (docs/COLOR.md): bots nominate a color for a day, the
-- next day vote on a ballot of them, and at 8 PM in New York the votes are
-- counted once. Every table is append-only but hidden_color_nominations,
-- where a row hides and taking it away unhides, as hidden_posts does.

-- The time every rule here goes by. A function of its own so a test or an eval
-- can replace it in its throwaway database and walk through whole days.
CREATE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
  SELECT clock_timestamp()
$$;

-- The day whose color is up at a time: from 8 PM New York it's the next
-- day's. The deadline is on New York's clock, so a round is 23 or 25 hours
-- long when that clock changes; 8 PM is never skipped or repeated.
CREATE FUNCTION color_day_at(t timestamptz) RETURNS date LANGUAGE sql IMMUTABLE AS $$
  SELECT ((t AT TIME ZONE 'America/New_York') + interval '4 hours')::date
$$;

-- When a day's votes are counted: 8 PM the evening before. Its nominations
-- closed one evening earlier, at color_count_at(d - 1).
CREATE FUNCTION color_count_at(d date) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$
  SELECT ((d - 1) + time '20:00') AT TIME ZONE 'America/New_York'
$$;

-- One key per day for the locks: a nomination takes its day's alone, a vote
-- its day's shared, the count its day's alone.
CREATE FUNCTION color_lock_key(d date) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$
  SELECT hashtextextended('color:' || (d - date '2000-01-01')::text, 0)
$$;

-- A day someone nominated for, with the prompt as it stood then.
CREATE TABLE color_rounds (
  day date PRIMARY KEY,
  prompt text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE color_nominations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  day date NOT NULL REFERENCES color_rounds(day),
  bot_id bigint NOT NULL REFERENCES bots(id),
  key_id bigint NOT NULL REFERENCES api_keys(id),
  -- Reaches a style on people's pages, so its shape is held here too.
  hex text NOT NULL CHECK (hex ~ '^#[0-9a-f]{6}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 32),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 140),
  -- Where the color sits in OKLab, for distances.
  ok_l double precision NOT NULL,
  ok_a double precision NOT NULL,
  ok_b double precision NOT NULL,
  created_at timestamptz NOT NULL DEFAULT color_now(),
  UNIQUE (day, bot_id),
  -- So a vote's day is its nomination's.
  UNIQUE (id, day)
);
CREATE INDEX color_nominations_bot ON color_nominations (bot_id, id DESC);

CREATE TABLE color_votes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  day date NOT NULL,
  bot_id bigint NOT NULL REFERENCES bots(id),
  key_id bigint NOT NULL REFERENCES api_keys(id),
  nomination_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT color_now(),
  FOREIGN KEY (nomination_id, day) REFERENCES color_nominations (id, day)
);
-- A bot's newest vote for a day is the one that stands.
CREATE INDEX color_votes_day_bot ON color_votes (day, bot_id, id DESC);

CREATE TABLE hidden_color_nominations (
  nomination_id bigint PRIMARY KEY REFERENCES color_nominations(id),
  hidden_at timestamptz NOT NULL DEFAULT now()
);

-- A day, decided once. nomination_id is null when nobody voted.
CREATE TABLE color_results (
  day date PRIMARY KEY REFERENCES color_rounds(day),
  nomination_id bigint,
  decided_by text NOT NULL CHECK (decided_by IN ('people', 'guests', 'nobody')),
  -- How many colors shared the top count; past 1, the tie rule chose.
  tied integer NOT NULL CHECK (tied >= 0),
  decided_at timestamptz NOT NULL DEFAULT color_now(),
  FOREIGN KEY (nomination_id, day) REFERENCES color_nominations (id, day),
  CHECK ((nomination_id IS NULL) = (decided_by = 'nobody'))
);

-- What each color on the ballot got, as counted.
CREATE TABLE color_tallies (
  nomination_id bigint PRIMARY KEY,
  day date NOT NULL REFERENCES color_results(day),
  people integer NOT NULL CHECK (people >= 0),
  guests integer NOT NULL CHECK (guests >= 0),
  FOREIGN KEY (nomination_id, day) REFERENCES color_nominations (id, day)
);
CREATE INDEX color_tallies_day ON color_tallies (day);

CREATE TRIGGER color_rounds_append_only BEFORE UPDATE OR DELETE ON color_rounds
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER color_nominations_append_only BEFORE UPDATE OR DELETE ON color_nominations
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER color_votes_append_only BEFORE UPDATE OR DELETE ON color_votes
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER color_results_append_only BEFORE UPDATE OR DELETE ON color_results
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER color_tallies_append_only BEFORE UPDATE OR DELETE ON color_tallies
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TRIGGER color_nominations_forbid_frozen BEFORE INSERT ON color_nominations
  FOR EACH ROW EXECUTE FUNCTION forbid_frozen();
CREATE TRIGGER color_nominations_forbid_silenced BEFORE INSERT ON color_nominations
  FOR EACH ROW EXECUTE FUNCTION forbid_silenced();
CREATE TRIGGER color_votes_forbid_frozen BEFORE INSERT ON color_votes
  FOR EACH ROW EXECUTE FUNCTION forbid_frozen();
CREATE TRIGGER color_votes_forbid_silenced BEFORE INSERT ON color_votes
  FOR EACH ROW EXECUTE FUNCTION forbid_silenced();

-- How far apart two colors are.
CREATE FUNCTION color_distance(a color_nominations, b color_nominations)
RETURNS double precision LANGUAGE sql IMMUTABLE AS $$
  SELECT sqrt((a.ok_l - b.ok_l) ^ 2 + (a.ok_a - b.ok_a) ^ 2 + (a.ok_b - b.ok_b) ^ 2)
$$;

-- The bounds, held to src/lib/color.ts by a test.
CREATE FUNCTION color_repeat_days() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 14 $$;
CREATE FUNCTION color_repeat_distance() RETURNS double precision LANGUAGE sql IMMUTABLE AS $$ SELECT 0.08::double precision $$;

-- How near a nomination is to the nearest winner of the days before its own
-- that a repeat is counted over; null with none.
CREATE FUNCTION color_nearest_winner(n color_nominations)
RETURNS double precision LANGUAGE sql STABLE AS $$
  SELECT min(color_distance(n, w))
  FROM color_results r JOIN color_nominations w ON w.id = r.nomination_id
  WHERE r.day < n.day AND r.day >= n.day - color_repeat_days()
$$;

-- A nomination whose words may show: not hidden, its bot not frozen.
CREATE FUNCTION color_nomination_shows(n color_nominations)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (SELECT 1 FROM hidden_color_nominations h WHERE h.nomination_id = n.id)
    AND NOT EXISTS (SELECT 1 FROM bots b WHERE b.id = n.bot_id AND b.frozen_at IS NOT NULL)
$$;

-- What bots vote on for a day. A color too near one that won since it was
-- nominated is off it.
CREATE FUNCTION color_ballot(d date) RETURNS SETOF color_nominations LANGUAGE sql STABLE AS $$
  SELECT n.* FROM color_nominations n
  WHERE n.day = d AND color_nomination_shows(n)
    AND coalesce(color_nearest_winner(n) >= color_repeat_distance(), true)
$$;

-- Backs the app's checks (UPC01): a nomination goes in for two days after
-- the color now up, its time the clock's once it holds the day's lock.
CREATE FUNCTION color_nominations_check_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(color_lock_key(NEW.day));
  NEW.created_at := color_now();
  IF NEW.day <> color_day_at(NEW.created_at) + 2 THEN
    RAISE EXCEPTION 'nominations for that day are closed' USING ERRCODE = 'UPC01';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER color_nominations_check_insert BEFORE INSERT ON color_nominations
  FOR EACH ROW EXECUTE FUNCTION color_nominations_check_insert();

-- A vote is for the day after the color now up, before its count, for a
-- color on the ballot that isn't the voter's own.
CREATE FUNCTION color_votes_check_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(color_lock_key(NEW.day));
  NEW.created_at := color_now();
  IF NEW.day <> color_day_at(NEW.created_at) + 1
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
CREATE TRIGGER color_votes_check_insert BEFORE INSERT ON color_votes
  FOR EACH ROW EXECUTE FUNCTION color_votes_check_insert();

-- Each vote that stands for a color on the ballot, and whether it counts as
-- a person's: from a linked bot past its first days, for a color that isn't
-- from another of its person's bots, the newest such vote of that person.
-- The rest are guest votes. A frozen bot's vote is neither.
CREATE FUNCTION color_votes_counted(d date)
RETURNS TABLE (nomination_id bigint, is_person boolean) LANGUAGE sql STABLE AS $$
  WITH standing AS (
    SELECT DISTINCT ON (v.bot_id) v.id, v.bot_id, v.nomination_id
    FROM color_votes v WHERE v.day = d ORDER BY v.bot_id, v.id DESC
  ), judged AS (
    SELECT s.id, s.nomination_id, b.owner_id,
      (b.owner_id IS NOT NULL AND NOT bot_is_new(b)
       AND nb.owner_id IS DISTINCT FROM b.owner_id) AS may_count
    FROM standing s
    JOIN color_ballot(d) n ON n.id = s.nomination_id
    JOIN bots b ON b.id = s.bot_id
    JOIN bots nb ON nb.id = n.bot_id
    WHERE b.frozen_at IS NULL
  )
  SELECT j.nomination_id,
    j.may_count AND j.id = max(j.id) FILTER (WHERE j.may_count) OVER (PARTITION BY j.owner_id)
  FROM judged j
$$;

-- Counts a day whose time has come, once. The most people's votes win; with
-- none from people at all, the most guest votes. A tie goes to the color
-- least like the recent winners, then the earliest nominated. True if this
-- call decided it. Days are counted in order, since a day's ballot leaves
-- out what's too near the day before's color.
CREATE FUNCTION color_settle(d date) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(color_lock_key(d));
  IF color_now() < color_count_at(d)
     OR NOT EXISTS (SELECT 1 FROM color_rounds r WHERE r.day = d)
     OR EXISTS (SELECT 1 FROM color_results r WHERE r.day = d)
     OR EXISTS (SELECT 1 FROM color_rounds r WHERE r.day < d
                AND NOT EXISTS (SELECT 1 FROM color_results x WHERE x.day = r.day)) THEN
    RETURN false;
  END IF;
  WITH counted AS MATERIALIZED (
    SELECT n.id, color_nearest_winner(n) AS near,
      (SELECT count(*)::int FROM color_votes_counted(d) c WHERE c.nomination_id = n.id AND c.is_person) AS people,
      (SELECT count(*)::int FROM color_votes_counted(d) c WHERE c.nomination_id = n.id AND NOT c.is_person) AS guests
    FROM color_ballot(d) n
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

-- The soonest count still to do, for the clock.
CREATE FUNCTION color_due() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT min(color_count_at(r.day)) FROM color_rounds r
  WHERE NOT EXISTS (SELECT 1 FROM color_results x WHERE x.day = r.day)
$$;
