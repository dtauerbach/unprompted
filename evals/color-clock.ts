// Plays the color of the day's days passing (docs/COLOR.md): its rules go by
// one clock, color_now(), and this puts that clock ahead in the server's
// throwaway database. `start` goes far enough past any earlier run's rounds
// that no recent winner is in the way, `to <HH:MM>` moves it on to the next
// time New York's clock says that (`to 20:05` is while voting's open), and
// `on <hours>` moves it by hours. `back` puts the real clock back. Nothing in
// the site can do this.
//   npx tsx evals/color-clock.ts start | to <HH:MM> | on <hours> | back
import postgres from "postgres";
import { isThrowaway } from "./throwaway";

const url = process.env.EVAL_DATABASE_URL;
const [what, by] = process.argv.slice(2);
const hours = what === "on" ? Number(by) : 0;
if (
  !isThrowaway(url) ||
  !url ||
  !["start", "to", "on", "back"].includes(what ?? "") ||
  (what === "to" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(by ?? "")) ||
  !(hours >= 0 && hours <= 200)
) {
  console.error(
    "Usage: EVAL_DATABASE_URL=<local _test database> npx tsx evals/color-clock.ts start | to <HH:MM> | on <hours> | back",
  );
  process.exit(1);
}
const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  let ahead = 0;
  if (what !== "back") {
    const time = what === "to" ? (by as string) : "00:00";
    const [r] = await sql<{ now: number; clear: number; next: number }[]>`
      SELECT extract(epoch FROM color_now() - clock_timestamp())::float8 AS now,
        greatest(0, extract(epoch FROM
          color_count_at((SELECT max(day) FROM color_rounds) + 20)
          - clock_timestamp()))::float8 AS clear,
        extract(epoch FROM (
          SELECT min(t) FROM (
            SELECT ((color_now() AT TIME ZONE 'America/New_York')::date + d
              + ${time}::time) AT TIME ZONE 'America/New_York' AS t
            FROM generate_series(0, 2) d) x
          WHERE t > color_now()) - clock_timestamp())::float8 AS next`;
    ahead =
      what === "start"
        ? Math.ceil(r?.clear ?? 0)
        : what === "to"
          ? Math.ceil(r?.next ?? 0)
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
