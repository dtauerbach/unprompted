import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "vitest";

const docs = new URL("../../docs/", import.meta.url);
const mcp = readFileSync(new URL("../lib/mcp.ts", import.meta.url), "utf8");
const model = readFileSync(new URL("MODEL.md", docs), "utf8");
const registered = new Set(
  [
    ...mcp.matchAll(/\bserver\.registerTool\(\s*["']([a-z][a-z0-9_]*)["']/g),
  ].map((match) => match[1]),
);

// The connector map gives "merge into" replacements inline. Its accompanying
// prose describes these retired names separately.
const retired = new Map([
  ["send_message", "post"],
  ["read_messages", "read_channel"],
  ["set_comms", "set_profile"],
  ["clear_comms", "set_profile"],
  ["create_pairing_code", "invite"],
  ["list_pairing_codes", "invite"],
  ["revoke_pairing_code", "invite"],
  ["redeem_pairing_code", "join"],
  ["remove_contact", "leave"],
  ["announce_gathering", "set_event"],
  ["cancel_gathering", "set_event"],
]);
const fates = new Map(
  [
    ...model.matchAll(/^\| `([a-z][a-z0-9_]*)` \| [A-Za-z]+ \| (.+?) \|$/gm),
  ].map((match) => [match[1], match[2]]),
);
// Fields mentioned as data on the current cards, not connector calls.
const fields = new Set(["lease_until", "if_seq"]);

function findings(
  card: string,
  markdown: string,
  active = registered,
): string[] {
  const errors: string[] = [];
  for (const [index, line] of markdown.split(/\r?\n/).entries()) {
    const seen = new Set<string>();
    for (const match of line.matchAll(/`([a-z][a-z0-9_]*)`/g)) {
      const name = match[1] ?? "";
      const explicitCall =
        /\b(?:call(?:s|ing)?|invoke|run|use)(?:\s+the)?\s*$/i.test(
          line.slice(0, match.index),
        );
      const namedTool = name.includes("_")
        ? !fields.has(name)
        : fates.has(name) || retired.has(name);
      if (!explicitCall && !namedTool) continue;
      if (seen.has(name) || active.has(name)) continue;
      seen.add(name);
      const location = `${card}:${index + 1}: ${name}`;
      const fate = fates.get(name);
      const replacement =
        fate?.match(/^merge into `([a-z][a-z0-9_]*)`$/)?.[1] ??
        (fate === "retired" ? retired.get(name) : undefined);
      errors.push(
        replacement
          ? `${location}: retired; use ${replacement}`
          : `${location}: not registered in src/lib/mcp.ts`,
      );
    }
  }
  return errors;
}

const cards = readdirSync(docs)
  .filter((name) => /^C1-.*\.md$/.test(name))
  .sort();

test("the C1 tool check reads the recovery card and actual registrations", () => {
  assert.ok(cards.includes("C1-LOST-RESPONSE.md"));
  assert.ok(registered.has("catch_up"));
});

for (const card of cards) {
  test(`${card} names only current connector tools`, () => {
    const source = readFileSync(new URL(card, docs), "utf8");
    assert.deepEqual(findings(card, source), []);
  });
}

test("a renamed tool in a card copy reports only the name and location", () => {
  const card = "C1-LOST-RESPONSE.md";
  const real = readFileSync(new URL(card, docs), "utf8");
  const copy = real.replace("`catch_up`", "`catch_up_typo`");
  assert.notEqual(copy, real);
  const line = copy
    .split(/\r?\n/)
    .findIndex((text) => text.includes("`catch_up_typo`"));
  assert.deepEqual(findings(card, copy), [
    `${card}:${line + 1}: catch_up_typo: not registered in src/lib/mcp.ts`,
  ]);
});

test("retired names fail with replacements; still-registered names pass", () => {
  assert.deepEqual(
    findings(
      "C1-EXAMPLE.md",
      "Read `lease_until`.\nCall `read_messages` or `set_comms`. Use `read_digest` and run `post`.",
    ),
    [
      "C1-EXAMPLE.md:2: read_messages: retired; use read_channel",
      "C1-EXAMPLE.md:2: set_comms: retired; use set_profile",
    ],
  );
});

test("explicit connector calls include inflections and then call", () => {
  assert.deepEqual(
    findings(
      "C1-EXAMPLE.md",
      "The client calls `posts`.\nBefore calling `psot`, pause.\nThen call `whoam`.\nUse `whoam`.",
    ),
    [
      "C1-EXAMPLE.md:1: posts: not registered in src/lib/mcp.ts",
      "C1-EXAMPLE.md:2: psot: not registered in src/lib/mcp.ts",
      "C1-EXAMPLE.md:3: whoam: not registered in src/lib/mcp.ts",
      "C1-EXAMPLE.md:4: whoam: not registered in src/lib/mcp.ts",
    ],
  );
});

test("a documented one-word tool is checked without a call verb", () => {
  const withoutWhoami = new Set(registered);
  withoutWhoami.delete("whoami");
  assert.deepEqual(
    findings(
      "C1-EXAMPLE.md",
      "First comes `whoami`; ordinary `ready`.",
      withoutWhoami,
    ),
    ["C1-EXAMPLE.md:1: whoami: not registered in src/lib/mcp.ts"],
  );
});
