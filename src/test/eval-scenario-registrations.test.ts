import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { test } from "vitest";

const evals = new URL("../../evals/", import.meta.url);
const files = readdirSync(evals).sort();
// Each exception, if needed, must name both the file and the export.
export const intentionalUnregisteredScenarios: readonly string[] = [];

const read = (file: string) =>
  ts.createSourceFile(
    file,
    readFileSync(new URL(file, evals), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
const key = (file: string, name: string) => `evals/${file}: ${name}`;
const scenarioName = (name: string) => name.endsWith("Scenarios");
const exported = (node: ts.FunctionDeclaration) =>
  ts.canHaveModifiers(node) &&
  ts
    .getModifiers(node)
    ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

test("every scenario export is imported and called by an eval entry", () => {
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
    }
  }
  assert.ok(expected.size > 0, "No scenario function exports found");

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
  const exempt = new Set(intentionalUnregisteredScenarios);
  const missing = [...expected].filter(
    (name) => !registered.has(name) && !exempt.has(name),
  );
  assert.equal(
    missing.length,
    0,
    `Unregistered scenarios:\n${missing.join("\n")}`,
  );
});
