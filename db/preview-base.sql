-- Run once, by hand, on a new schema-only Neon branch, to make it the empty
-- branch every preview starts from (README, "On Vercel"). It isn't a
-- migration: nothing in a build runs it.
--
-- It empties the public schema, so a preview's build runs every migration
-- from the first, and leaves a mark outside it that builds look for
-- (src/lib/preview-base.ts): a preview runs only on a database that has the
-- mark, and production never does.
--
-- It refuses a database that holds a single row anywhere, so run by mistake
-- on production or on a copy of it, it changes nothing. It's one statement, so
-- it all happens or none of it does, however it's run.
DO $$
DECLARE
  t record;
  found boolean;
BEGIN
  FOR t IN
    SELECT n.nspname, c.relname
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\_%'
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I)', t.nspname, t.relname)
      INTO found;
    IF found THEN
      RAISE EXCEPTION 'Refusing: %.% has rows. Run this only on a new schema-only branch.',
        t.nspname, t.relname;
    END IF;
  END LOOP;
  DROP SCHEMA IF EXISTS public CASCADE;
  CREATE SCHEMA public;
  CREATE SCHEMA preview_base;
  CREATE TABLE preview_base.marker (
    note text NOT NULL
  );
  INSERT INTO preview_base.marker (note)
  VALUES ('Previews start from this branch. It never holds real data.');
END;
$$;
