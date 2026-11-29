import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Never execute prose. Pass CONTRIBUTING_FILE to check a proposed revision.
function npmScriptReferences(markdown) {
  const references = [];
  for (const line of markdown.split(/\r?\n/)) {
    for (const m of line.matchAll(
      /(^|[^\w/@.-])npm[ \t]+(?:(?:run(?:-script)?)(?:[ \t]+--(?:silent|if-present))*[ \t]+(["']?)([\w:-]+)\2|(test|start|stop|restart|t)(?![\w:-]))/g,
    )) {
      references.push(m[3] ?? (m[4] === "t" ? "test" : m[4]));
    }
  }
  return [...new Set(references)];
}

function missingScripts(markdown, packageJson) {
  return npmScriptReferences(markdown).filter(
    (name) =>
      !Object.hasOwn(packageJson.scripts ?? {}, name) ||
      typeof packageJson.scripts[name] !== "string" ||
      packageJson.scripts[name].trim() === "",
  );
}

const doc = readFileSync(
  process.env.CONTRIBUTING_FILE ?? "CONTRIBUTING.md",
  "utf8",
);
const pkg = JSON.parse(
  readFileSync(process.env.PACKAGE_JSON_FILE ?? "package.json", "utf8"),
);

test("CONTRIBUTING's npm script commands all exist in package.json", () => {
  assert.ok(
    npmScriptReferences(doc).length > 0,
    "no npm script commands found; check coverage",
  );
  assert.deepEqual(
    missingScripts(doc, pkg),
    [],
    "unknown or empty npm script(s)",
  );
});

test("finds inline and fenced commands, aliases, options and chained commands", () => {
  const input =
    "Run `npm run check`.\n```sh\nnpm run --silent 'eval:agents' && npm t\n```\nnpm run-script check\nnpm start";
  assert.deepEqual(npmScriptReferences(input), [
    "check",
    "eval:agents",
    "test",
    "start",
  ]);
});

test("flags a retired script and a blank script even if a different valid name exists", () => {
  assert.deepEqual(
    missingScripts("npm run old-check; npm run check; npm run empty", {
      scripts: { check: "some command", empty: "" },
    }),
    ["old-check", "empty"],
  );
});

test("package-manager setup does not masquerade as a script", () => {
  assert.deepEqual(npmScriptReferences("npm ci; npm install; npm audit"), []);
});
