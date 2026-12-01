import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { test } from "vitest";

function fieldName(name: ts.PropertyName): string {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : "";
}

function genericMinuteBounds(root: ts.SourceFile): string[] {
  const aliases = new Map<string, ts.Expression>();
  for (const line of root.statements) {
    if (!ts.isVariableStatement(line)) continue;
    for (const d of line.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer)
        aliases.set(d.name.text, d.initializer);
    }
  }

  const namedRefusal = (value: ts.Expression) =>
    ts.isIdentifier(value) && value.text.endsWith("_REFUSAL");
  function statesRange(arg: ts.Expression | undefined): boolean {
    if (!arg) return false;
    if (namedRefusal(arg)) return true;
    return (
      ts.isObjectLiteralExpression(arg) &&
      arg.properties.some(
        (property) =>
          ts.isPropertyAssignment(property) &&
          fieldName(property.name) === "error" &&
          namedRefusal(property.initializer),
      )
    );
  }

  function genericNumberRange(expression: ts.Expression): boolean {
    const visited = new Set<string>();
    let usesNumber = false;
    let genericRange = false;
    let current = expression;
    for (;;) {
      if (ts.isParenthesizedExpression(current)) current = current.expression;
      else if (ts.isIdentifier(current)) {
        if (visited.has(current.text)) break;
        visited.add(current.text);
        const resolved = aliases.get(current.text);
        if (!resolved) break;
        current = resolved;
      } else if (
        ts.isCallExpression(current) &&
        ts.isPropertyAccessExpression(current.expression)
      ) {
        const method = current.expression.name.text;
        if (method === "number") usesNumber = true;
        if (
          (method === "min" || method === "max") &&
          !statesRange(current.arguments[1])
        ) {
          genericRange = true;
        }
        current = current.expression.expression;
      } else if (
        ts.isCallExpression(current) &&
        ts.isIdentifier(current.expression) &&
        current.expression.text === "wholeMinutes"
      ) {
        return genericRange; // later min/max overrides must state their own bound
      } else break;
    }
    return usesNumber && genericRange;
  }

  const fields = new Set<string>();
  const walk = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node)) {
      const field = fieldName(node.name);
      if (
        (field === "minutes" || field.endsWith("_minutes")) &&
        genericNumberRange(node.initializer)
      )
        fields.add(field);
    }
    ts.forEachChild(node, walk);
  };
  walk(root);
  return [...fields].sort();
}

function importsSchemaBinding(statement: ts.Statement): boolean {
  if (
    !ts.isImportDeclaration(statement) ||
    !ts.isStringLiteral(statement.moduleSpecifier)
  )
    return false;
  if (/^zod(?:\/|$)/.test(statement.moduleSpecifier.text)) return true;
  const clause = statement.importClause;
  if (!clause || clause.isTypeOnly) return false;
  if (clause.name?.text === "z") return true;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  const relative = /^\.\.?\//.test(statement.moduleSpecifier.text);
  if (ts.isNamespaceImport(bindings)) {
    const alias = bindings.name.text;
    if (alias === "z") return true;
    if (!relative) return false;
    const usesZ = (node: ts.Node): boolean =>
      (ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === alias &&
        node.name.text === "z") ||
      (ts.forEachChild(node, (child) => usesZ(child) || undefined) ?? false);
    return usesZ(statement.getSourceFile());
  }
  return bindings.elements.some(
    (binding) =>
      !binding.isTypeOnly &&
      (binding.name.text === "z" ||
        (relative && binding.propertyName?.text === "z")),
  );
}

function analyze(sources: Readonly<Record<string, string>>): string[] {
  const issues: string[] = [];
  for (const [file, text] of Object.entries(sources).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const root = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    if (root.statements.some(importsSchemaBinding)) {
      for (const field of genericMinuteBounds(root))
        issues.push(`${file}: ${field}`);
    }
  }
  return issues;
}

test("bounded numeric minute fields state their limit in plain words", () => {
  const lib = new URL("../lib/", import.meta.url);
  const sources = Object.fromEntries(
    readdirSync(lib, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts"))
      .map((name) => [name, readFileSync(new URL(name, lib), "utf8")]),
  );
  const issues = analyze(sources);
  assert.equal(issues.length, 0, issues.join("\n"));
});

const zod = 'import { z } from "zod";';
test("a raw bare minutes field fails in the primary schema", () => {
  assert.deepEqual(
    analyze({
      "validate.ts": `${zod} const s = z.object({ minutes: z.number().min(2).max(30) });`,
    }),
    ["validate.ts: minutes"],
  );
});

test("a raw bounded minutes field in a second zod file also fails", () => {
  assert.deepEqual(
    analyze({
      "validate.ts": zod,
      "sub/second.ts": `${zod} const s = z.object({ hold_minutes: z.number().min(1).max(60) });`,
      "non-schema.ts":
        "const s = { unrelated_minutes: anything.number().min(1) };",
    }),
    ["sub/second.ts: hold_minutes"],
  );
});

test("wholeMinutes in either schema file passes", () => {
  assert.deepEqual(
    analyze({
      "validate.ts": `${zod} const s = z.object({ minutes: wholeMinutes(2, 30, TURN_REFUSAL) });`,
      "sub/second.ts":
        'import { z } from "zod/v4"; const s = z.object({ hold_minutes: wholeMinutes(1, 60, HOLD_REFUSAL) });',
    }),
    [],
  );
});

test("the minute guard follows a validator alias, and reports field names only", () => {
  assert.deepEqual(
    analyze({
      "alias.ts": `${zod}
    const raw = z.number().min(3).max(6);
    const bound = z.number().min(1, { error: MIN_REFUSAL }).max(8, { error: MAX_REFUSAL });
    const partial = z.number().min(3, { error: MIN_REFUSAL }).max(6);
    const p = z.strictObject({
      raw_minutes: raw.optional(),
      safe_minutes: bound.optional(),
      direct_minutes: wholeMinutes(1, 8, DIRECT_REFUSAL).optional(),
      partial_minutes: partial,
      name_minutes: z.string().min(1),
    });
  `,
    }),
    ["alias.ts: partial_minutes", "alias.ts: raw_minutes"],
  );
});

test("a Zod binding imported through a local re-export is checked", () => {
  for (const imported of [
    'import { z } from "./validate";',
    'import { validator as z } from "./validate";',
    'import z from "./validate";',
    'import * as z from "./validate";',
  ]) {
    const sources = {
      "sub/raw.ts": `${imported} const s = z.object({ minutes: z.number().min(2).max(30) });`,
      "sub/good.ts": `${imported} const s = z.object({ minutes: wholeMinutes(2, 30, TURN_REFUSAL) });`,
      "sub/other.ts":
        'import { other } from "./validate"; const s = { minutes: other.number().min(2) };',
      "sub/type.ts":
        'import { type z } from "./validate"; const s = { minutes: other.number().min(2) };',
    };
    assert.deepEqual(analyze(sources), ["sub/raw.ts: minutes"]);
  }
});

test("a relative schema import is checked by the imported name z", () => {
  const sources = {
    "alias/raw.ts":
      'import { z as v } from "./validate"; const s = v.object({ minutes: v.number().min(2).max(30) });',
    "alias/good.ts":
      'import { z as v } from "../schema"; const s = v.object({ minutes: wholeMinutes(2, 30, TURN_REFUSAL) });',
    "alias/type.ts":
      'import { type z as v } from "./validate"; const s = { minutes: other.number().min(1) };',
  };
  assert.deepEqual(analyze(sources), ["alias/raw.ts: minutes"]);
});

test("a relative namespace used through .z gates the schema scan", () => {
  const sources = {
    "alias/ns.ts":
      'import * as v from "./validate"; const s = v.z.object({ minutes: v.z.number().min(2).max(30) });',
    "alias/other.ts":
      'import * as v from "./validate"; const s = { minutes: v.other.number().min(1) };',
    "alias/runtime-safe.ts":
      'import * as v from "./validate"; const s = v.z.object({ minutes: wholeMinutes(2, 30, TURN_REFUSAL) });',
  };
  assert.deepEqual(analyze(sources), ["alias/ns.ts: minutes"]);
});
