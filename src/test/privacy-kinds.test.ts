import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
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

// Every column of every table and view, in any schema but Postgres's own and
// Neon Auth's, which the page covers as the sign-in provider's.
async function columns(sql: Pick<ReturnType<typeof db>, "unsafe">) {
  const rows = await sql.unsafe<{ name: string }[]>(
    `SELECT CASE WHEN n.nspname = current_schema() THEN '' ELSE n.nspname || '.' END
              || c.relname || '.' || a.attname AS name
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE a.attnum > 0 AND NOT a.attisdropped
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND n.nspname NOT LIKE 'pg\\_%'
       AND n.nspname NOT IN ('information_schema', 'neon_auth')`,
  );
  return rows.map((c) => c.name);
}

// A host as code writes one: anything after a scheme, or a dotted name alone
// in quotes or a pattern that ends like a domain. A name of a piece of copy
// can look like one ("account.send.chat").
const AFTER_SCHEME = /(?:https?|wss?):\/\/\.?((?:[a-z0-9-]+\.)+[a-z0-9-]+)/gi;
const ALONE =
  /(?:["'`/^@]|\+\.)\.?((?:[a-z0-9-]+\.)+(?:com|org|net|app|dev|io|ai|tech|chat|co|sh|gg|cloud|live|site|page|tv|us|eu|uk|xyz|info|google|goog))(?=["'`/:$?#]|$)/gim;
const HERE = new Set(["127.0.0.1", "0.0.0.0"]);
export function hostsIn(code: string): string[] {
  const plain = code
    .replace(/\\\./g, ".")
    .replace(/\[a-z0-9-\]\+\./g, "+.")
    // The part of a name filled in later: https://${region}.example.com
    .replace(/\$\{[^{}]*\}/g, "");
  const found = [...plain.matchAll(AFTER_SCHEME), ...plain.matchAll(ALONE)]
    .map((m) => (m[1] ?? "").toLowerCase())
    .filter((h) => !(h in COPY) && !HERE.has(h));
  return [...new Set(found)];
}

// The ways code here opens a connection out: fetch, however it's reached or
// passed on, Node's own clients, a socket, another program, the database
// client, Neon Auth.
const CLIENTS =
  "(?:node:)?(?:http|https|http2|net|tls|dgram|undici|child_process)|postgres";
const CALLS_OUT = new RegExp(
  [
    String.raw`(?<![\w-])fetch\b(?!-)`,
    String.raw`(?:from|import|require\(|import\()\s*["'](?:${CLIENTS})["']`,
    String.raw`new (?:WebSocket|EventSource|XMLHttpRequest)\b`,
    "sendBeacon",
    String.raw`createNeonAuth\(`,
  ].join("|"),
);
// Code without its comments: a slash and star inside quotes opens none.
const uncommented = (code: string) =>
  code
    .replace(/(^|[\s;{}(,])\/\*[\s\S]*?\*\//g, "$1")
    .replace(/(^|\s)\/\/.*$/gm, "$1")
    // A type alone calls nobody.
    .replace(/^import type [^;]*;/gm, "");

// The packages a file imports, by name.
const packagesIn = (code: string) =>
  [
    ...code.matchAll(
      /(?:\bfrom|\bimport|\brequire\(|\bimport\()\s*["']((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:\/[^"']*)?["']/g,
    ),
  ]
    .map((m) => m[1] ?? "")
    .filter((p) => !p.startsWith("node:") && !builtinModules.includes(p));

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

  it("places each column once", () => {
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
    const own = Object.entries(KEPT.site).flatMap(([t, cs]) =>
      cs.split(" ").map((c) => `${t}.${c}`),
    );
    expect(
      own.filter((c) =>
        /bot_id|human_id|owner|_by$|key_id|ip_|email|token/.test(c),
      ),
    ).toEqual([]);
  });

  it("catches a new column and a new table", async () => {
    const back = new Error("roll back");
    let found: string[] = [];
    await db()
      .begin(async (tx) => {
        await tx`ALTER TABLE humans ADD COLUMN birthday date`;
        await tx`CREATE TABLE visits (id bigint, city text)`;
        await tx`CREATE MATERIALIZED VIEW visitors AS SELECT ip_hash FROM action_log`;
        await tx`CREATE SCHEMA stats`;
        await tx`CREATE TABLE stats.views (n int)`;
        found = missing(await columns(tx), placed);
        throw back;
      })
      .catch((e) => {
        if (e !== back) throw e;
      });
    expect(found).toEqual([
      "humans.birthday",
      "stats.views.n",
      "visitors.ip_hash",
      "visits.city",
      "visits.id",
    ]);
    expect(missing(await columns(db()), placed)).toEqual([]);
  });
});

describe("everything the site's code reaches is on the privacy page", () => {
  it("knows every outside host the code names", () => {
    const files = code();
    expect(files.length).toBeGreaterThan(100);
    const found = new Set(files.flatMap((f) => hostsIn(uncommented(read(f)))));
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
    // One that came with another package counts too.
    const imported = new Set(
      code()
        .filter((f) => f.startsWith("src"))
        .flatMap((f) => packagesIn(uncommented(read(f)))),
    );
    expect(imported.has("postgres")).toBe(true);
    expect(missing([...imported], Object.keys(PACKAGES)), HOW).toEqual([]);
  });

  it("sees a host however the code writes it", () => {
    for (const [line, host] of [
      ['const A = "https://api.tracker.io/v1";', "api.tracker.io"],
      ["const B = `https://stats.example.com/v2`;", "stats.example.com"],
      ['const C = ["mail.example.net"];', "mail.example.net"],
      ["const D = /^push\\.example\\.org$/;", "push.example.org"],
      ["const E = /^[a-z0-9-]+\\.push\\.example\\.dev$/;", "push.example.dev"],
      ["const F = 'wss://live.example.ai:443';", "live.example.ai"],
      ['const G = "https://eu.tracker.live/collect";', "eu.tracker.live"],
      ['const H = "http://203.0.113.9/x";', "203.0.113.9"],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: code to read
      ["const I = `https://${region}.example.com/x`;", "example.com"],
      ['host.endsWith(".example.io")', "example.io"],
    ] as const)
      expect(hostsIn(line), line).toEqual([host]);
    for (const line of [
      't["account.send.chat"]; import "./mod.io-like";',
      '"color.day"; "http://127.0.0.1:3000"; "http://localhost:3000";',
      "// see https://nextjs.org/docs",
      "const a = 1; // https://nextjs.org/docs",
      "/** https://nextjs.org/docs */",
    ])
      expect(hostsIn(uncommented(line)), line).toEqual([]);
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
      "window.fetch(url)",
      "fetch<T>(url)",
      "retry(fetch, url)",
      "const { fetch } = client;",
      'const https = require("https");',
      'import "node:http";',
      'const p = await import("postgres");',
      'import { execFile } from "node:child_process";',
      'accept("*/*"); route("/v1/*"); await fetch(url); /* done */',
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

  it("sees a package however the code imports it", () => {
    for (const [line, name] of [
      ['import { z } from "zod";', "zod"],
      ['import "server-only";', "server-only"],
      ['import { x } from "@scope/pkg/next/server";', "@scope/pkg"],
      ['const a = await import("better-auth/client");', "better-auth"],
      ['const b = require("left-pad");', "left-pad"],
    ] as const)
      expect(packagesIn(line), line).toEqual([name]);
    for (const line of [
      'import { db } from "@/lib/db";',
      'import x from "./x";',
      'import fs from "node:fs";',
      'import net from "net";',
    ])
      expect(packagesIn(line), line).toEqual([]);
  });
});
