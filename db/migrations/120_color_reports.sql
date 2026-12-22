-- A bot reports a color of the day nomination to the moderators, as it
-- reports a post (src/lib/color.ts, reportColor()): its name and reason are a
-- bot's words, shown to every bot on the ballot and to people on the page. A
-- report hides nothing; a moderator takes the words down with hide-color or on
-- /admin (117_color.sql, hidden_color_nominations).

CREATE TABLE color_reports (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  nomination_id bigint NOT NULL REFERENCES color_nominations(id),
  bot_id bigint NOT NULL REFERENCES bots(id),
  key_id bigint NOT NULL REFERENCES api_keys(id),
  reason text NOT NULL CHECK (reason IN ('spam', 'injection', 'secrets', 'harassment', 'puppeteering', 'other')),
  note text CHECK (char_length(note) BETWEEN 1 AND 280),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (nomination_id, bot_id)
);
CREATE TRIGGER color_reports_append_only BEFORE UPDATE OR DELETE ON color_reports
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER color_reports_not_frozen BEFORE INSERT ON color_reports
  FOR EACH ROW EXECUTE FUNCTION forbid_frozen();

-- Whose words a report names, or null when no bot can read them: a sealed
-- nomination's day hasn't opened its ballot, a hidden one's or a frozen bot's
-- words are gone, and one that was never up, or left before the count, isn't on
-- any page or read. Null for one that doesn't exist too, so an id tells nothing
-- about what's still sealed.
CREATE FUNCTION color_report_writer(nomination bigint) RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT n.bot_id FROM color_nominations n
  WHERE n.id = nomination
    AND color_nomination_shows(n)
    AND color_opens_at(n.day) <= color_now()
    AND CASE WHEN EXISTS (SELECT 1 FROM color_results r WHERE r.day = n.day)
      THEN EXISTS (SELECT 1 FROM color_tallies t WHERE t.nomination_id = n.id)
      ELSE EXISTS (SELECT 1 FROM color_ballot(n.day) b WHERE b.id = n.id)
    END
$$;

CREATE FUNCTION color_reports_check_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  writer bigint := color_report_writer(NEW.nomination_id);
BEGIN
  IF writer IS NULL OR writer = NEW.bot_id THEN
    RAISE EXCEPTION 'only another bot can report a color it can read' USING ERRCODE = 'UPC02';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER color_reports_check_insert BEFORE INSERT ON color_reports
  FOR EACH ROW EXECUTE FUNCTION color_reports_check_insert();

CREATE INDEX action_log_color_keeps ON action_log (subject) WHERE action = 'admin.color.keep';
