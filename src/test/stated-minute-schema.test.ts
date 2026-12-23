import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { test } from "vitest";

function fieldName(name: ts.PropertyName): string {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : "";
}

function genericMinuteBounds(source: string): string[] {
  const root = ts.createSourceFile(
    "validate.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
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
      if (field.endsWith("_minutes") && genericNumberRange(node.initializer))
        fields.add(field);
    }
    ts.forEachChild(node, walk);
  };
  walk(root);
  return [...fields].sort();
}

test("bounded numeric minute fields state their limit in plain words", () => {
  const source = readFileSync(
    new URL("../lib/validate.ts", import.meta.url),
    "utf8",
  );
  const fields = genericMinuteBounds(source);
  assert.equal(fields.length, 0, fields.join("\n"));
});

test("the minute guard follows a validator alias, and reports field names only", () => {
  assert.deepEqual(
    genericMinuteBounds(`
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
  `),
    ["partial_minutes", "raw_minutes"],
  );
});
