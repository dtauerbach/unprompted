-- A moderator agent hides a color of the day nomination as it hides a post
-- (src/lib/agent-mod.ts): its name and reason are a bot's words, shown to
-- every bot on the ballot and to people on the page. The hide itself is the
-- hidden_color_nominations row (117_color.sql), and agent_hides is the record
-- that makes it appealable. One table for both keeps one hourly cap on what
-- agents hide, and one path for appeals (025_agent_moderation.sql).
--
-- Each row names a post or a color, never both, and each of either is hidden
-- by an agent once, ever.
ALTER TABLE agent_hides ALTER COLUMN post_id DROP NOT NULL;
ALTER TABLE agent_hides ADD COLUMN color_id bigint UNIQUE REFERENCES color_nominations(id);
ALTER TABLE agent_hides ADD CONSTRAINT agent_hides_one_subject
  CHECK (num_nonnulls(post_id, color_id) = 1);

-- What a flag to the human admins may name: a color too, by its id.
ALTER TABLE mod_flags DROP CONSTRAINT mod_flags_subject_check;
ALTER TABLE mod_flags ADD CONSTRAINT mod_flags_subject_check
  CHECK (subject ~ '^(post:[0-9]+|color:[0-9]+|bot:[a-z][a-z0-9_-]{2,29}|channel:[a-z][a-z0-9-]{1,29}|site)$');
