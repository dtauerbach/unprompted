import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { test } from "vitest";

const evals = new URL("../../evals/", import.meta.url);
// Each exception, if needed, must name both the file and the export.
export const intentionalUnregisteredScenarios: readonly string[] = [];

const parse = (file: string, source: string) =>
  ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
const key = (file: string, name: string) => `evals/${file}: ${name}`;
const scenarioName = (name: string) => name.endsWith("Scenarios");
const exported = (node: ts.Node) =>
  ts.canHaveModifiers(node) &&
  ts
    .getModifiers(node)
    ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

function analyze(
  sources: Readonly<Record<string, string>>,
  exceptions: readonly string[] = [],
) {
  const files = Object.keys(sources).sort();
  const read = (file: string) => parse(file, sources[file] ?? "");
  const expected = new Set<string>();
  for (const file of files.filter((name) => name.endsWith(".scenarios.ts"))) {
    for (const declaration of read(file).statements) {
      if (
        ts.isFunctionDeclaration(declaration) &&
        declaration.name &&
        exported(declaration) &&
        scenarioName(declaration.name.text)
      ) {
        expected.add(key(file, declaration.name.text));
      }
      if (
        ts.isVariableStatement(declaration) &&
        exported(declaration) &&
        (declaration.declarationList.flags & ts.NodeFlags.Const) !== 0
      ) {
        for (const variable of declaration.declarationList.declarations) {
          const value = variable.initializer;
          if (
            ts.isIdentifier(variable.name) &&
            scenarioName(variable.name.text) &&
            value &&
            (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
          )
            expected.add(key(file, variable.name.text));
        }
      }
    }
  }

  const registered = new Set<string>();
  for (const file of files.filter((name) => name.endsWith(".eval.ts"))) {
    const entry = read(file);
    const imports = new Map<string, string>();
    const namespaces = new Map<string, string>();
    for (const statement of entry.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.importClause?.isTypeOnly
      )
        continue;
      const module = statement.moduleSpecifier.text;
      if (!module.startsWith("./")) continue;
      const imported = module.slice(2).replace(/(?:\.ts|\.js)?$/, "");
      const scenarioFile = `${imported}.ts`;
      if (!scenarioFile.endsWith(".scenarios.ts")) continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const name of bindings.elements) {
          if (!name.isTypeOnly) {
            imports.set(
              name.name.text,
              key(scenarioFile, name.propertyName?.text ?? name.name.text),
            );
          }
        }
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        namespaces.set(bindings.name.text, scenarioFile);
      }
    }
    // Registration is a top-level call. A comment, import alone, or call
    // hidden in an uncalled helper must not make an entry count as wired.
    for (const statement of entry.statements) {
      if (!ts.isExpressionStatement(statement)) continue;
      const expression = ts.isAwaitExpression(statement.expression)
        ? statement.expression.expression
        : statement.expression;
      if (!ts.isCallExpression(expression)) continue;
      const callee = expression.expression;
      if (ts.isIdentifier(callee)) {
        const found = imports.get(callee.text);
        if (found) registered.add(found);
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression)
      ) {
        const found = namespaces.get(callee.expression.text);
        if (found) registered.add(key(found, callee.name.text));
      }
    }
  }
  const exempt = new Set(exceptions);
  const missing = [...expected].filter(
    (name) => !registered.has(name) && !exempt.has(name),
  );
  return { total: expected.size, missing };
}

test("every scenario export is imported and called by an eval entry", () => {
  const sources = Object.fromEntries(
    readdirSync(evals)
      .filter(
        (file) => file.endsWith(".eval.ts") || file.endsWith(".scenarios.ts"),
      )
      .map((file) => [file, readFileSync(new URL(file, evals), "utf8")]),
  );
  const result = analyze(sources, intentionalUnregisteredScenarios);
  assert.ok(result.total > 0, "No scenario function exports found");
  assert.equal(
    result.missing.length,
    0,
    `Unregistered scenarios:\n${result.missing.join("\n")}`,
  );
});

const fixture = (
  entry: string,
  source = "export const fooScenarios = () => {};",
) => analyze({ "x.scenarios.ts": source, "root.eval.ts": entry });

test("names an unregistered exported const scenario", () => {
  assert.deepEqual(fixture("").missing, ["evals/x.scenarios.ts: fooScenarios"]);
});

test("accepts a directly registered exported const scenario", () => {
  assert.deepEqual(
    fixture("import { fooScenarios } from './x.scenarios'; fooScenarios();"),
    { total: 1, missing: [] },
  );
});

test("accepts an async arrow called from a namespace import", () => {
  assert.deepEqual(
    fixture(
      "import * as s from './x.scenarios'; s.fooScenarios();",
      "export const fooScenarios = async () => {};",
    ),
    { total: 1, missing: [] },
  );
});

test("a namespace import without a call is not registration", () => {
  assert.deepEqual(fixture("import * as s from './x.scenarios';").missing, [
    "evals/x.scenarios.ts: fooScenarios",
  ]);
});

test("an exported function expression is a scenario too", () => {
  assert.deepEqual(
    fixture("", "export const fooScenarios = function () {};").missing,
    ["evals/x.scenarios.ts: fooScenarios"],
  );
});
