// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A STRUCTURAL scan of src/ for every place that can reach a SQLite engine: the module boundary (which files import
 * better-sqlite3 or sql.js, in any form: import, require, createRequire(...)(...), import()), and inside those files
 * every reference to a `Database` constructor or an `export` member (property access, element access, destructuring),
 * plus every `new` expression. Read from the TypeScript AST, so whitespace, aliases, destructuring and computed access
 * cannot hide a site. Each site is keyed by its file and enclosing declaration, never by a line number.
 */
import fs from "fs";
import path from "path";
import ts from "typescript-legacy";

export type Site = string; // "<file> | <enclosing declaration> | <kind>"

const ENGINES = new Set(["better-sqlite3", "sql.js"]);

function enclosing(node: ts.Node): string {
  const names: string[] = [];
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isClassDeclaration(n)) && n.name) names.unshift(n.name.getText());
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) names.unshift(n.name.text);
    else if (ts.isConstructorDeclaration(n)) names.unshift("constructor");
  }
  return names.join(".") || "<module>";
}

function specifierOf(node: ts.Node): string | null {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
    if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) return null; // a type import loads nothing
    return node.moduleSpecifier.text;
  }
  if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
    const callee = node.expression;
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return (node.arguments[0] as ts.StringLiteral).text;
    if (ts.isIdentifier(callee) && callee.text === "require") return (node.arguments[0] as ts.StringLiteral).text;
    if (ts.isCallExpression(callee)) return (node.arguments[0] as ts.StringLiteral).text; // createRequire(...)("x")
  }
  return null;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/**
 * Every import(), require() or createRequire(...)() in src whose module specifier is NOT a string literal: such a load
 * could reach an engine without naming it, so the module boundary above could not see it. Keyed by file and enclosing
 * declaration. (A string inside a worker's source text is not a call here: it is not code until that worker runs it.)
 */
export function scanComputedImports(srcRoot: string): string[] {
  const out: string[] = [];
  for (const f of walkFiles(srcRoot)) {
    const rel = path.relative(srcRoot, f);
    const sf = ts.createSourceFile(f, fs.readFileSync(f, "utf-8"), ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression;
        const loader =
          callee.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) && callee.text === "require") ||
          (ts.isCallExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "createRequire");
        const arg = n.arguments[0];
        const literal = arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg));
        if (loader && !literal) out.push(`${rel} | ${enclosing(n)} | ${n.getText().replace(/\s+/g, " ").slice(0, 80)}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out.sort();
}

export function scanEngineSites(srcRoot: string): { importers: string[]; sites: Site[] } {
  const importers = new Set<string>();
  const sites: Site[] = [];
  const parsed = walkFiles(srcRoot).map((f) => ({
    rel: path.relative(srcRoot, f),
    sf: ts.createSourceFile(f, fs.readFileSync(f, "utf-8"), ts.ScriptTarget.Latest, true),
  }));
  for (const { rel, sf } of parsed) {
    const visit = (n: ts.Node) => {
      const spec = specifierOf(n);
      if (spec && ENGINES.has(spec)) importers.add(`${rel} | ${spec}`);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const engineFiles = new Set([...importers].map((s) => s.split(" | ")[0]));
  // Files that receive the sql.js module from sqlite-compat's exported loader also reach the engine.
  for (const { rel, sf } of parsed) {
    if (/\bloadSqlJs\b/.test(sf.text) && rel !== "sqlite-compat.ts") {
      importers.add(`${rel} | loadSqlJs()`);
      engineFiles.add(rel);
    }
  }
  // Classes src declares itself (errors, statements) are not engines; WasmDatabase IS one (the adapter's construction).
  const srcClasses = new Set<string>();
  for (const { sf } of parsed) {
    const visit = (n: ts.Node) => {
      if (ts.isClassDeclaration(n) && n.name && n.name.text !== "WasmDatabase") srcClasses.add(n.name.text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const BUILTINS = new Set(["Error", "TypeError", "RangeError", "Map", "Set", "WeakMap", "Promise", "Date", "URL", "RegExp", "Uint8Array", "TextDecoder", "TextEncoder", "AbortController", "Array", "Proxy"]);
  for (const { rel, sf } of parsed) {
    if (!engineFiles.has(rel)) continue;
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && ["wasmExport", "exportThenClose"].includes(n.expression.text))
        sites.push(`${rel} | ${enclosing(n)} | call ${n.expression.text}`);
      const at = enclosing(n);
      if (ts.isPropertyAccessExpression(n) && (n.name.text === "Database" || n.name.text === "export")) sites.push(`${rel} | ${at} | .${n.name.text}`);
      if (ts.isElementAccessExpression(n) && ts.isStringLiteral(n.argumentExpression) && ["Database", "export"].includes(n.argumentExpression.text))
        sites.push(`${rel} | ${at} | ["${n.argumentExpression.text}"]`);
      if (ts.isBindingElement(n)) {
        const key = n.propertyName ? n.propertyName.getText() : ts.isIdentifier(n.name) ? n.name.text : "";
        if (key === "Database" || key === "export") sites.push(`${rel} | ${at} | {${key}}`);
      }
      if (ts.isNewExpression(n)) {
        const callee = n.expression.getText().replace(/\s+/g, "");
        if (!srcClasses.has(callee) && !BUILTINS.has(callee)) sites.push(`${rel} | ${at} | new ${callee}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { importers: [...importers].sort(), sites: sites.sort() };
}
