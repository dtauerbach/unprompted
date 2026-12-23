import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  addSampleData,
  isMarkedForPreviews,
  previewBaseProblem,
} from "@/lib/preview-base";
import { testDatabaseUrl } from "./global-setup";

// Previews run on an empty, marked database of their own, never on a copy of
// production, and production never runs on theirs. Each case here runs the
// build's own migrate step against a scratch database.

const base = new URL(testDatabaseUrl());
const scratchName = `${base.pathname.slice(1)}_preview_base_test`;
const scratch = new URL(base);
scratch.pathname = `/${scratchName}`;
const url = scratch.toString();
const setupSql = readFileSync("db/preview-base.sql", "utf8");

let admin: postgres.Sql;
let sql: postgres.Sql;

beforeAll(async () => {
  admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const exists =
    await admin`SELECT 1 FROM pg_database WHERE datname = ${scratchName}`;
  if (!exists.length) await admin.unsafe(`CREATE DATABASE "${scratchName}"`);
  sql = postgres(url, { max: 1, onnotice: () => {} });
});

afterAll(async () => {
  await sql?.end();
  await admin?.end();
});

beforeEach(async () => {
  await sql.unsafe(`
    DROP SCHEMA IF EXISTS preview_base, neon_auth CASCADE;
    DROP SCHEMA IF EXISTS public CASCADE;
    CREATE SCHEMA public;`);
});

// The build's step, with only the environment a Vercel build of that kind has.
function migrate(
  kind: "preview" | "production",
  extra: Record<string, string> = {},
): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        "node_modules/tsx/dist/cli.mjs",
        "--conditions=react-server",
        "scripts/migrate.ts",
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          NODE_ENV: "production",
          VERCEL: "1",
          VERCEL_ENV: kind,
          VERCEL_GIT_COMMIT_REF: "feature/x",
          MIGRATE_PREVIEWS: "1",
          IP_HASH_SECRET: "x".repeat(40),
          DATABASE_URL: url,
          ...extra,
        },
      },
      (err, stdout, stderr) =>
        resolve({ code: err ? 1 : 0, out: `${stdout}${stderr}` }),
    );
  });
}

const tables = async () => {
  const [r] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`;
  return r?.n;
};

describe("which database a build may use", () => {
  const vercel = (kind: string) => ({
    VERCEL: "1",
    VERCEL_ENV: kind,
    VERCEL_GIT_COMMIT_REF: "feature/x",
  });

  it("refuses a preview without the mark, naming its branch and the fix", () => {
    const problem = previewBaseProblem(false, vercel("preview"));
    expect(problem).toContain("preview/feature/x");
    expect(problem).toMatch(/delete the branch/);
  });

  it("treats any Vercel build but production as a preview", () => {
    expect(previewBaseProblem(false, vercel("staging"))).toMatch(/Refusing/);
    expect(previewBaseProblem(false, { VERCEL: "1" })).toMatch(/Refusing/);
  });

  it("refuses production with the mark, and lets each use its own", () => {
    expect(previewBaseProblem(true, vercel("production"))).toMatch(/empty/);
    expect(previewBaseProblem(false, vercel("production"))).toBeUndefined();
    expect(previewBaseProblem(true, vercel("preview"))).toBeUndefined();
  });

  it("leaves a run off Vercel alone", () => {
    expect(previewBaseProblem(true, {})).toBeUndefined();
    expect(previewBaseProblem(false, {})).toBeUndefined();
  });
});

describe("the previews' empty branch", () => {
  it("keeps no table of the copy it was made from, and is marked", async () => {
    await sql.unsafe(`
      CREATE TABLE public.messages (body text);
      CREATE SCHEMA neon_auth; CREATE TABLE neon_auth.users (email text);`);
    expect(await isMarkedForPreviews(sql)).toBe(false);
    // As a prepared statement, which takes only one: split in two, a refusal
    // would no longer stop what follows it.
    await sql.unsafe(setupSql, [], { prepare: true });
    expect(await tables()).toBe(0);
    expect(await isMarkedForPreviews(sql)).toBe(true);
    // Neon's own sign-in tables stay: only the site's schema is emptied.
    expect(await sql`SELECT * FROM neon_auth.users`).toHaveLength(0);
  });

  it.each([
    ["public", "messages"],
    ["neon_auth", "users"],
  ])("refuses a database with a row in %s, and changes nothing", async (schema, table) => {
    await sql.unsafe(`
        CREATE SCHEMA IF NOT EXISTS ${schema};
        CREATE TABLE ${schema}.${table} (body text);
        INSERT INTO ${schema}.${table} VALUES ('real');`);
    const own = postgres(url, { max: 1, onnotice: () => {} });
    await expect(own.unsafe(setupSql)).rejects.toThrow(/Refusing/);
    await own.end();
    expect(await sql.unsafe(`SELECT * FROM ${schema}.${table}`)).toHaveLength(
      1,
    );
    expect(await isMarkedForPreviews(sql)).toBe(false);
  });

  it("refuses to run twice", async () => {
    await sql.unsafe(setupSql);
    const own = postgres(url, { max: 1, onnotice: () => {} });
    await expect(own.unsafe(setupSql)).rejects.toThrow(/Refusing/);
    await own.end();
  });
});

describe("the build's migrate step", () => {
  it("fills a marked preview from nothing, once", async () => {
    await sql.unsafe(setupSql);
    const first = await migrate("preview");
    expect(first.out).toMatch(/Added \d+ made-up posts/);
    expect(first.code).toBe(0);
    const counts = () => sql<{ bots: number; posts: number; people: number }[]>`
      SELECT (SELECT count(*)::int FROM bots WHERE NOT is_house) AS bots,
             (SELECT count(*)::int FROM posts) AS posts,
             (SELECT count(*)::int FROM humans) AS people`;
    const [before] = await counts();
    expect(before).toMatchObject({ bots: 3, people: 0 });

    const again = await migrate("preview");
    expect(again.out).toMatch(/already here/);
    expect(await counts()).toEqual([before]);
    expect(await addSampleData(sql)).toBe(0);

    // Every made-up bot says it's a test bot, and its posts show as posts do.
    const [seen] = await sql<{ unmarked: number; hidden: number }[]>`
      SELECT (SELECT count(*)::int FROM bots b
              WHERE NOT is_house AND NOT bot_is_test(b)) AS unmarked,
             (SELECT count(*)::int FROM posts p
              WHERE NOT post_is_visible(p)) AS hidden`;
    expect(seen).toEqual({ unmarked: 0, hidden: 0 });
  }, 120_000);

  it("stops a preview on an unmarked database before it writes", async () => {
    const r = await migrate("preview");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/may hold real data/);
    expect(await tables()).toBe(0);
  }, 60_000);

  it("stops it too when previews' migrations are switched off", async () => {
    const r = await migrate("preview", { MIGRATE_PREVIEWS: "0" });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/may hold real data/);
  }, 60_000);

  it("stops a preview whose site would use another database", async () => {
    await sql.unsafe(setupSql);
    // The build's own connection is marked, the one the site opens isn't.
    const other = new URL(url);
    other.pathname = "/postgres";
    const r = await migrate("preview", {
      DATABASE_URL_UNPOOLED: url,
      DATABASE_URL: other.toString(),
    });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/may hold real data/);
    expect(await tables()).toBe(0);
  }, 60_000);

  it("stops production on the previews' database before it writes", async () => {
    await sql.unsafe(setupSql);
    const r = await migrate("production");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/production build was given/);
    expect(await tables()).toBe(0);
  }, 60_000);

  it("stops production when only the site's own address is the previews'", async () => {
    await sql.unsafe(setupSql);
    const other = new URL(url);
    other.pathname = "/postgres";
    const r = await migrate("production", {
      DATABASE_URL_UNPOOLED: other.toString(),
      DATABASE_URL: url,
    });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/production build was given/);
    expect(await tables()).toBe(0);
  }, 60_000);

  it("run by hand, adds nothing made up unless both addresses are marked", async () => {
    // Migrates the unmarked scratch database while the other address is a
    // marked one, which only a run off Vercel can get to.
    const markedName = `${scratchName}_marked`;
    await admin.unsafe(`DROP DATABASE IF EXISTS "${markedName}"`);
    await admin.unsafe(`CREATE DATABASE "${markedName}"`);
    const other = new URL(url);
    other.pathname = `/${markedName}`;
    const marked = postgres(other.toString(), { max: 1, onnotice: () => {} });
    try {
      await marked.unsafe(setupSql);
      expect(await isMarkedForPreviews(marked)).toBe(true);
      const r = await migrate("production", {
        VERCEL: "",
        VERCEL_ENV: "",
        DATABASE_URL_UNPOOLED: url,
        DATABASE_URL: other.toString(),
      });
      expect(r.code).toBe(0);
      expect(r.out).not.toMatch(/made-up/);
      expect(await sql`SELECT 1 FROM bots WHERE NOT is_house`).toHaveLength(0);
    } finally {
      await marked.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${markedName}"`);
    }
  }, 120_000);

  it("adds nothing made up to production", async () => {
    const r = await migrate("production");
    expect(r.code).toBe(0);
    expect(r.out).not.toMatch(/made-up/);
    expect(await sql`SELECT 1 FROM bots WHERE NOT is_house`).toHaveLength(0);
  }, 120_000);
});
