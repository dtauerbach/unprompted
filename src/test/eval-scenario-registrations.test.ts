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
const hasModifier = (node: ts.Node, kind: ts.SyntaxKind) =>
  ts.canHaveModifiers(node) &&
  ts.getModifiers(node)?.some((modifier) => modifier.kind === kind);

function collectExports(entry: ts.SourceFile) {
  const names = new Set<string>();
  const addNamed = (name: string) => {
    if (scenarioName(name) || name === "default") names.add(name);
  };
  const addBinding = (binding: ts.BindingName) => {
    if (ts.isIdentifier(binding)) addNamed(binding.text);
    else {
      for (const element of binding.elements) {
        if (ts.isBindingElement(element)) addBinding(element.name);
      }
    }
  };

  for (const declaration of entry.statements) {
    if (ts.isExportAssignment(declaration)) {
      if (!declaration.isExportEquals) names.add("default");
    } else if (ts.isExportDeclaration(declaration) && !declaration.isTypeOnly) {
      const clause = declaration.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const binding of clause.elements) {
          if (!binding.isTypeOnly) addNamed(binding.name.text);
        }
      } else if (clause && ts.isNamespaceExport(clause)) {
        addNamed(clause.name.text);
      } else {
        // A star re-export could hide new registrar names. Require explicit
        // exports so the entry can be checked against the public names.
        names.add("*");
      }
    } else if (hasModifier(declaration, ts.SyntaxKind.ExportKeyword)) {
      if (hasModifier(declaration, ts.SyntaxKind.DefaultKeyword)) {
        names.add("default");
      } else if (ts.isVariableStatement(declaration)) {
        for (const variable of declaration.declarationList.declarations) {
          addBinding(variable.name);
        }
      } else if (
        ts.isFunctionDeclaration(declaration) ||
        ts.isClassDeclaration(declaration) ||
        ts.isEnumDeclaration(declaration) ||
        ts.isModuleDeclaration(declaration) ||
        ts.isImportEqualsDeclaration(declaration)
      ) {
        if (declaration.name) addNamed(declaration.name.text);
      }
    }
  }
  return names;
}

function analyze(
  sources: Readonly<Record<string, string>>,
  exceptions: readonly string[] = [],
) {
  const files = Object.keys(sources).sort();
  const read = (file: string) => parse(file, sources[file] ?? "");
  const expected = new Set<string>();
  for (const file of files.filter((name) => name.endsWith(".scenarios.ts"))) {
    for (const name of collectExports(read(file))) {
      expected.add(key(file, name));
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
      const defaultName = statement.importClause?.name?.text;
      if (defaultName) imports.set(defaultName, key(scenarioFile, "default"));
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

for (const [label, source, binding] of [
  [
    "export list",
    "const fooScenarios = () => {}; export { fooScenarios };",
    "fooScenarios",
  ],
  [
    "aliased export",
    "const x = () => {}; export { x as fooScenarios };",
    "fooScenarios",
  ],
  ["let export", "export let fooScenarios = () => {};", "fooScenarios"],
  ["var export", "export var fooScenarios = () => {};", "fooScenarios"],
  [
    "wrapped as",
    "export const fooScenarios = (() => {}) as () => void;",
    "fooScenarios",
  ],
  [
    "wrapped satisfies",
    "export const fooScenarios = (() => {}) satisfies () => void;",
    "fooScenarios",
  ],
  [
    "wrapped parentheses",
    "export const fooScenarios = (() => {});",
    "fooScenarios",
  ],
  [
    "call initializer",
    "export const fooScenarios = makeScenario();",
    "fooScenarios",
  ],
  [
    "default declaration",
    "export default function fooScenarios() {}",
    "default",
  ],
  ["default expression", "export default () => {};", "default"],
  [
    "binding pattern",
    "export const { x: fooScenarios } = factory();",
    "fooScenarios",
  ],
] as const) {
  test(`names an unregistered ${label}`, () => {
    assert.deepEqual(fixture("", source).missing, [
      `evals/x.scenarios.ts: ${binding}`,
    ]);
  });
}

test("a named export-list alias can be registered through its public name", () => {
  assert.deepEqual(
    fixture(
      "import { fooScenarios as register } from './x.scenarios'; register();",
      "const local = () => {}; export { local as fooScenarios };",
    ),
    { total: 1, missing: [] },
  );
});

test("a default export counts only when its imported binding is called", () => {
  assert.deepEqual(
    fixture(
      "import register from './x.scenarios'; register();",
      "export default () => {};",
    ),
    { total: 1, missing: [] },
  );
});

test("a bare star re-export cannot be covered by a registration", () => {
  assert.deepEqual(
    fixture(
      "import * as s from './x.scenarios'; s.fooScenarios();",
      "export * from './y';",
    ),
    { total: 1, missing: ["evals/x.scenarios.ts: *"] },
  );
});

test("a named star re-export is checked by its public name", () => {
  const source = "export * as fooScenarios from './y';";
  assert.deepEqual(fixture("", source), {
    total: 1,
    missing: ["evals/x.scenarios.ts: fooScenarios"],
  });
  // These are syntax fixtures for the checker, not typechecked entry code.
  for (const entry of [
    "import { fooScenarios as register } from './x.scenarios'; register();",
    "import * as s from './x.scenarios'; s.fooScenarios();",
  ]) {
    assert.deepEqual(fixture(entry, source), { total: 1, missing: [] });
  }
});

test("type-only exports are not scenario bindings", () => {
  const source = `
    type fooScenarios = () => void;
    export type { fooScenarios };
    export { type fooScenarios as otherScenarios };
  `;
  assert.deepEqual(fixture("", source), { total: 0, missing: [] });
});
