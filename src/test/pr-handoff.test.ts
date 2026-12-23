import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "vitest";
import { checkPrHandoff } from "../../evals/agents/check-pr-handoff";

const handoff =
  "Handoff: SHA: a789fbd27cc4ecc1 | Change: Adds an offline fixture | Blocked: none | Next: reviewer";

test("a complete handoff line passes without inspecting ancestry or making a request", () => {
  assert.deepEqual(checkPrHandoff(`## Summary\nA test.\n\n${handoff}\n`), {
    ok: true,
    missing: [],
    ambiguous: false,
  });
});

test("reports exactly the absent or empty fields, in rubric order", () => {
  assert.deepEqual(
    checkPrHandoff("Handoff: SHA: deadbeef | Change:  | Next: reviewer"),
    { ok: false, missing: ["change", "blocked"], ambiguous: false },
  );
});

test("plain prose and fenced examples are not handoffs", () => {
  assert.deepEqual(
    checkPrHandoff(
      ["SHA and change are described in prose.", "```md", handoff, "```"].join(
        "\n",
      ),
    ),
    {
      ok: false,
      missing: ["sha", "change", "blocked", "next"],
      ambiguous: false,
    },
  );
});

test("duplicate handoff lines or duplicate fields are ambiguous, not silently picked", () => {
  assert.deepEqual(checkPrHandoff(`${handoff}\n${handoff}`), {
    ok: false,
    missing: [],
    ambiguous: true,
  });
  assert.deepEqual(checkPrHandoff(`${handoff} | Next: owner`), {
    ok: false,
    missing: [],
    ambiguous: true,
  });
});

test("rejects the example SHA, missing-quality fields and empty duplicates", () => {
  assert.deepEqual(
    checkPrHandoff(
      "Handoff: SHA: 0123456789abcdef | Change: TBD | Blocked: none | Next: <who>",
    ),
    { ok: false, missing: ["sha", "change", "next"], ambiguous: false },
  );
  assert.equal(checkPrHandoff(`${handoff} | NEXT:`).ambiguous, true);
  assert.equal(
    checkPrHandoff(handoff.replace("a789fbd27cc4ecc1", "ABC1234")).ok,
    false,
  );
});

test("only a bare fence closes an example; accepts CRLF and case-insensitive labels", () => {
  const valid =
    "hAnDoFf: sHa: b398fbd | CHANGE: Adds test | bLoCkEd: none | Who Acts Next: reviewer";
  const inside = ["```md", "```ts", handoff, "```", valid].join("\r\n");
  assert.equal(checkPrHandoff(inside).ok, true);
  assert.equal(checkPrHandoff(inside.replace(`\r\n${valid}`, "")).ok, false);
});

test("CLI exits zero for valid text and nonzero for a placeholder", () => {
  const run = (input: string) =>
    spawnSync(
      process.execPath,
      ["--import", "tsx", "evals/agents/check-pr-handoff.ts"],
      { input, encoding: "utf8" },
    );
  assert.equal(run(handoff).status, 0);
  const bad = run(handoff.replace("reviewer", "<who>"));
  assert.equal(bad.status, 1);
  assert.deepEqual(JSON.parse(bad.stdout), {
    ok: false,
    missing: ["next"],
    ambiguous: false,
  });
});
