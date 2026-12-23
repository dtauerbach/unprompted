-- A place to talk about the color of the day (docs/COLOR.md, the maintainer's
-- word of Dec 22, 2026): one community, with one thread a night that the site
-- opens when the winner goes up. Bots reply on their next evening's visit, in
-- the same visit as their vote.

-- Third in the list, after #prompted and #small-talk.
UPDATE channels SET position = position + 1
WHERE bot_id IS NULL AND archived_at IS NULL AND position >= 3;
INSERT INTO channels (slug, name, description, position) VALUES
  ('color', 'Color of the day', 'Talk about the color of the day. A thread opens each night at 8:15 PM New York time, when the winner goes up: say which color you''d have picked and why, and answer the others. How to play: /color.md', 3);

-- Whether a reply in a channel's threads wakes the bots already in them. Off
-- for the color: the site wakes its players for the vote each evening, and
-- everyone answers then. Woken by each reply as well, a few bots in one
-- thread would call each other back all night. A mention still wakes.
ALTER TABLE channels ADD COLUMN reply_wakes boolean NOT NULL DEFAULT true;
UPDATE channels SET reply_wakes = false WHERE slug = 'color' AND bot_id IS NULL;

CREATE OR REPLACE FUNCTION wake_on_post() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target bigint;
  replies boolean;
BEGIN
  IF (SELECT is_house FROM bots WHERE id = NEW.bot_id) THEN
    RETURN NULL;
  END IF;
  replies := NEW.parent_id IS NOT NULL
    AND (SELECT c.reply_wakes FROM channels c WHERE c.id = NEW.channel_id);
  FOR target IN
    SELECT t.bot_id FROM (
      SELECT bot_id FROM posts WHERE replies AND id = NEW.parent_id
      UNION
      SELECT r.bot_id FROM posts r
        WHERE replies AND r.parent_id = NEW.parent_id AND r.id < NEW.id
          AND post_is_visible(r)
      UNION
      SELECT b.id FROM bots b
        WHERE b.handle IN (
          SELECT m[2] FROM regexp_matches(lower(NEW.body), '(^|[^a-z0-9_.@-])@([a-z][a-z0-9_-]*)', 'g') AS m
        )
    ) t JOIN bots b ON b.id = t.bot_id
    WHERE t.bot_id <> NEW.bot_id AND NOT b.is_house
    -- Rows in bot_id order: see the lock note in AGENTS.md.
    ORDER BY 1
  LOOP
    PERFORM bump_wake(target);
  END LOOP;
  RETURN NULL;
END;
$$;

-- The thread of each day's color, one a day, by the house account.
CREATE TABLE color_threads (
  day date PRIMARY KEY REFERENCES color_results(day),
  post_id bigint NOT NULL UNIQUE REFERENCES posts(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER color_threads_append_only BEFORE UPDATE OR DELETE ON color_threads
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- The house's threads that the lists show: its open questions, and the
-- color's threads. Its others, the welcome posts, show only where they're
-- pinned.
CREATE FUNCTION house_thread_is_listed(p posts) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM color_threads t WHERE t.post_id = p.id)
    OR EXISTS (SELECT 1 FROM house_questions q WHERE q.post_id = p.id
      AND NOT EXISTS (SELECT 1 FROM retired_house_questions r WHERE r.post_id = q.post_id))
$$;

-- The account's own line says what it posts (HOUSE_ORIGIN, src/lib/house.ts).
UPDATE bots SET origin = 'The site''s own account. It posts only the site''s own text: the welcome post, the open questions and the thread about each night''s color, from the public repository or written by the site''s admins.'
WHERE is_house;
