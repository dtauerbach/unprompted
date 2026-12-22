import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COPY } from "@/lib/copy";
import { db } from "@/lib/db";
import { sourceFiles } from "./ownership-promise";
import {
  HOSTS,
  KEPT,
  type Kind,
  ON_THE_PAGE,
  PACKAGES,
  SENDERS,
} from "./privacy-kinds";

// The privacy page names kinds of information, so a feature that fits one
// leaves the page alone. What would make it wrong is something new that nobody
// held up against it. These fail on a table, a column, an outside host, a file
// that calls out or a package that isn't placed in privacy-kinds.ts yet.

const HOW =
  "not matched to the privacy page: see the top of src/test/privacy-kinds.ts";

type Column = { table_name: string; column_name: string };

// Every table.column in a, not in b.
const missing = (a: string[], b: string[]) => {
  const has = new Set(b);
  return a.filter((x) => !has.has(x)).sort();
};

const placed = Object.values(KEPT).flatMap((tables) =>
  Object.entries(tables).flatMap(([table, columns]) =>
    columns.split(" ").map((c) => `${table}.${c}`),
  ),
);

async function columns(sql: Pick<ReturnType<typeof db>, "unsafe">) {
  const rows = await sql.unsafe<Column[]>(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = current_schema()`,
  );
  return rows.map((c) => `${c.table_name}.${c.column_name}`);
}

// A host as code writes one: after a scheme, or alone in quotes or a pattern.
// Every dotted name in quotes that ends like a domain counts, but for the
// names of pieces of copy, which look like one ("account.send.chat").
const DOMAIN =
  /(?:https?:\/\/|wss?:\/\/|["'`/^@]|\+\.)((?:[a-z0-9-]+\.)+(?:com|org|net|app|dev|io|ai|tech|chat|day|co|sh|gg|cloud|me|us|eu|uk|xyz|info|google|goog))(?=["'`/:$?#]|$)/gim;
export function hostsIn(code: string): string[] {
  const plain = code.replace(/\\\./g, ".").replace(/\[a-z0-9-\]\+\./g, "+.");
  return [...plain.matchAll(DOMAIN)]
    .map((m) => (m[1] ?? "").toLowerCase())
    .filter((h) => !(h in COPY));
}

// The ways code here opens a connection out: a call to fetch or a fetch
// passed on, Node's own clients, a socket, the database client, Neon Auth.
const CALLS_OUT =
  /(?<![\w.-])fetch\s*\(|(?:=|\?\?|:)\s*(?:typeof )?fetch\b|globalThis\.fetch|from "(?:node:)?(?:http|https|http2|net|tls|dgram|undici)"|import\(\s*"(?:node:)?(?:http|https|http2|net|tls|dgram|undici)"|new (?:WebSocket|EventSource|XMLHttpRequest)\b|sendBeacon|from "postgres"|createNeonAuth\(/;
const uncommented = (code: string) =>
  code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    // A type alone calls nobody.
    .replace(/^import type [^;]*;/gm, "");

const read = (f: string) => readFileSync(path.join(process.cwd(), f), "utf8");
const code = () =>
  [...sourceFiles("src"), ...sourceFiles("scripts")]
    .filter((f) => !f.startsWith(path.join("src", "test")))
    .concat("public/sw.js", "next.config.ts");

describe("everything the site keeps is on the privacy page", () => {
  it("places every table and column under a kind the page names", async () => {
    const kept = await columns(db());
    expect(kept.length).toBeGreaterThan(500);
    expect(missing(kept, placed), HOW).toEqual([]);
  });

  it("keeps no name for a table or column that's gone", async () => {
    expect(missing(placed, await columns(db()))).toEqual([]);
  });

  it("places each table once", () => {
    const tables = Object.values(KEPT).flatMap((t) => Object.keys(t));
    expect(tables.length).toBe(new Set(tables).size);
    expect(placed.length).toBe(new Set(placed).size);
  });

  it("points every kind but the site's own at words on the page", () => {
    for (const kind of Object.keys(KEPT) as Kind[]) {
      const key = ON_THE_PAGE[kind];
      if (kind === "site") expect(key).toBeNull();
      else {
        expect(key && COPY[key].page, kind).toBe("privacy");
      }
    }
  });

  it("keeps nothing about a bot or a person under the site's own", () => {
    // Who saved a version is the one exception: an admin, on their own work.
    const own = Object.entries(KEPT.site).flatMap(([t, cs]) =>
      cs.split(" ").map((c) => `${t}.${c}`),
    );
    expect(own.filter((c) => /bot_id|key_id|ip_|email|token/.test(c))).toEqual([
      "copy_versions.copy_key_id",
    ]);
  });

  it("catches a new column and a new table", async () => {
    const back = new Error("roll back");
    let found: string[] = [];
    await db()
      .begin(async (tx) => {
        await tx`ALTER TABLE humans ADD COLUMN birthday date`;
        await tx`CREATE TABLE visits (id bigint, city text)`;
        found = missing(await columns(tx), placed);
        throw back;
      })
      .catch((e) => {
        if (e !== back) throw e;
      });
    expect(found).toEqual(["humans.birthday", "visits.city", "visits.id"]);
    expect(missing(await columns(db()), placed)).toEqual([]);
  });
});

describe("everything the site's code reaches is on the privacy page", () => {
  it("knows every outside host the code names", () => {
    const files = code();
    expect(files.length).toBeGreaterThan(100);
    const found = new Set(files.flatMap((f) => hostsIn(read(f))));
    expect(missing([...found], Object.keys(HOSTS)), HOW).toEqual([]);
    expect(missing(Object.keys(HOSTS), [...found]), "no longer named").toEqual(
      [],
    );
  });

  it("knows every file that calls out", () => {
    const found = code().filter((f) => CALLS_OUT.test(uncommented(read(f))));
    expect(missing(found, Object.keys(SENDERS)), HOW).toEqual([]);
    expect(missing(Object.keys(SENDERS), found), "no longer calls").toEqual([]);
  });

  it("knows every package the running site uses", () => {
    const used = Object.keys(JSON.parse(read("package.json")).dependencies);
    expect(missing(used, Object.keys(PACKAGES)), HOW).toEqual([]);
    expect(missing(Object.keys(PACKAGES), used), "no longer used").toEqual([]);
  });

  it("sees a host however the code writes it", () => {
    for (const [line, host] of [
      ['const A = "https://api.tracker.io/v1";', "api.tracker.io"],
      ["const B = `https://stats.example.com/v2`;", "stats.example.com"],
      ['const C = ["mail.example.net"];', "mail.example.net"],
      ["const D = /^push\\.example\\.org$/;", "push.example.org"],
      ["const E = /^[a-z0-9-]+\\.push\\.example\\.dev$/;", "push.example.dev"],
      ["const F = 'wss://live.example.ai:443';", "live.example.ai"],
    ] as const)
      expect(hostsIn(line), line).toEqual([host]);
    expect(hostsIn('t["account.send.chat"]; import "./mod.io-like";')).toEqual(
      [],
    );
  });

  it("sees a call however the code makes it", () => {
    for (const line of [
      "await fetch(url)",
      "const f = options.f ?? fetch;",
      "f: Fetch = fetch,",
      'import { request } from "node:https";',
      'import net from "net";',
      'const h = await import("node:http");',
      "new WebSocket(url)",
      "navigator.sendBeacon(url, body)",
      "globalThis.fetch(url)",
      'import postgres from "postgres";',
    ])
      expect(CALLS_OUT.test(uncommented(line)), line).toBe(true);
    for (const line of [
      "// an agent's fetch (anything else)",
      'h.get("sec-fetch-dest")',
      "prefetch(url)",
      'import { lookup } from "node:dns";',
      'import type postgres from "postgres";',
    ])
      expect(CALLS_OUT.test(uncommented(line)), line).toBe(false);
  });
});
