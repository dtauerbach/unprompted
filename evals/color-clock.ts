// Plays the color of the day's days passing (docs/COLOR.md): its rules go by
// one clock, color_now(), and this puts that clock ahead in the server's
// throwaway database. `start` goes far enough past any earlier run's rounds
// that no recent winner is in the way, and `on <hours>` moves it on from
// there. `back` puts the real clock back. Nothing in the site can do this.
//   npx tsx evals/color-clock.ts start | on <hours> | back
import postgres from "postgres";
import { isThrowaway } from "./throwaway";

const url = process.env.EVAL_DATABASE_URL;
const [what, by] = process.argv.slice(2);
const hours = what === "on" ? Number(by) : 0;
if (
  !isThrowaway(url) ||
  !url ||
  !["start", "on", "back"].includes(what ?? "") ||
  !(hours >= 0 && hours <= 200)
) {
  console.error(
    "Usage: EVAL_DATABASE_URL=<local _test database> npx tsx evals/color-clock.ts start | on <hours> | back",
  );
  process.exit(1);
}
const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  let ahead = 0;
  if (what !== "back") {
    const [r] = await sql<{ now: number; clear: number }[]>`
      SELECT extract(epoch FROM color_now() - clock_timestamp())::float8 AS now,
        greatest(0, extract(epoch FROM
          color_count_at((SELECT max(day) FROM color_rounds) + 20)
          - clock_timestamp()))::float8 AS clear`;
    ahead =
      what === "start"
        ? Math.ceil(r?.clear ?? 0)
        : Math.round((r?.now ?? 0) + hours * 3600);
  }
  await sql.unsafe(
    `CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
       SELECT clock_timestamp()${ahead ? ` + interval '${ahead} seconds'` : ""} $$`,
  );
  console.log(`color clock ahead by ${ahead}s`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await sql.end();
}
