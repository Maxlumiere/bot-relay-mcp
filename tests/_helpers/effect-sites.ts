// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1's effect-site scanner (ruling 1edfabe5 Q6; the READ's §6): every place in the SERVER process's modules
 * where something leaves the process that a caller or a third party may act on: an HTTP answer, a socket or websocket
 * write, an MCP notification, an outbound request, a child process, a file write. Resolved by the pinned
 * typescript-legacy checker (the receiver's TYPE, the callee's DECLARATION), never matched by name alone.
 *
 * A site's key is `<file>::<site name>::<kind>.<api>` (siteName below; the child-process and fs sites keep their
 * scanners' top-level function); the inventory (tests/adr-0056-gc1-effect-sites.test.ts)
 * pins how many sites each key has and declares each key, so a new or moved site fails until it is declared.
 *
 * The kinds, and how each is found:
 *   - res.<m>     a write method (WRITE_METHODS) called on a value whose type is node's ServerResponse / OutgoingMessage
 *                 or express's Response;
 *   - socket.<m>  the same on node's net.Socket (tls.TLSSocket included) or on a looser stream type, stream.Duplex or
 *                 stream.Writable (an upgrade's socket is typed Duplex: a whole HTTP answer is written through it);
 *   - ws.<m>      send / close / terminate / ping / pong on a `ws` WebSocket;
 *   - mcp.<m>     an MCP SDK notification sender (MCP_SENDERS), declared in @modelcontextprotocol/sdk; and a call of
 *                 send / notification whose declaration is a member of a type WE wrote (a method or property signature,
 *                 no body, outside node_modules): a transport typed by its shape, `{ send(message): ... }`;
 *   - handoff.<f> a HAND-OVER: a call (or `new`) that passes one of the channels above (an HTTP response, a socket or
 *                 looser stream, a WebSocket), as an argument or one level inside an object-literal argument
 *                 (`lib({ res })`, `lib({ inner: res })`), to code whose BODY is not ours, which then writes to it
 *                 unseen. Read from the call's RESOLVED SIGNATURE, never from the callee's name: a const bound to a
 *                 library's return value is the library's. Fail closed: a signature with no declaration (an `any`
 *                 callee) counts, and so does one of ours with NO BODY (an interface method, a function type, a
 *                 declared function), since a library can stand behind the type; an overload of ours counts as its
 *                 implementation. The language's own library is left out (Set.add, Map.delete, Array.push: they
 *                 store, they do not write);
 *   - net.<m>     http(s).request / http(s).get, and the global fetch;
 *   - spawn.<api> child_process (the SEC-22 scanner's sites: tests/_helpers/subprocess-sites.ts);
 *   - fs.<api>    a file write (FS_WRITERS): the INV-DB-01 scanner (tests/_helpers/fs-open-sites.ts) with the fs
 *                 functions that write, create, move or remove a path.
 * NAMED BOUNDARY (not seen, by design): process.stdout / process.stderr as a RECEIVER (the process's own lines; handed
 * over, they are a hand-over), a receiver typed `any` or unknown to the checker, what code outside the scanned files does
 * with a channel it did not get from a call here (its hand-overs are seen), a channel handed over deeper than one
 * object-literal level, inside a spread, or in an object built before the call, and native addons.
 */
import ts from "typescript-legacy";
import { subprocessSites } from "./subprocess-sites.js";
import { fsOpenSites } from "./fs-open-sites.js";

/** The methods that put bytes on the wire (or end it) for an HTTP response or a socket. `status` alone writes nothing. */
const WRITE_METHODS = new Set([
  "json", "jsonp", "send", "sendStatus", "sendFile", "download", "redirect", "render", "end", "write", "writeHead",
  "flushHeaders", "writeContinue", "writeEarlyHints", "destroy",
]);
const WS_METHODS = new Set(["send", "close", "terminate", "ping", "pong"]);
/** The MCP SDK's server-side senders of a notification (or of any request to the client). */
const MCP_SENDERS = new Set([
  "send", "notification", "sendResourceUpdated", "sendResourceListChanged", "sendToolListChanged", "sendPromptListChanged",
  "sendLoggingMessage", "request", "createMessage", "elicitInput", "listRoots", "ping",
]);
/**
 * The fs functions that WRITE, create, move or remove a path (the READ's "fs-open-sites' keys plus utimes and rename",
 * taken as its writers: an fs READ carries nothing out of the process). `open`/`openSync` are kept: a descriptor opened
 * for writing is not told apart from one opened for reading at this level.
 */
export const FS_WRITERS = [
  "open", "openSync", "writeFile", "writeFileSync", "appendFile", "appendFileSync", "createWriteStream",
  "copyFile", "copyFileSync", "cp", "cpSync", "truncate", "truncateSync", "write", "writeSync", "writev", "writevSync",
  "utimes", "utimesSync", "futimes", "futimesSync", "lutimes", "lutimesSync", "rename", "renameSync",
  "link", "linkSync", "symlink", "symlinkSync", "unlink", "unlinkSync", "rm", "rmSync", "rmdir", "rmdirSync",
  "mkdir", "mkdirSync", "mkdtemp", "mkdtempSync", "chmod", "chmodSync", "fchmod", "fchmodSync", "chown", "chownSync",
] as const;

export interface EffectSite {
  /** `<file>::<site name>::<kind>.<api>` */
  key: string;
  kind: "res" | "socket" | "ws" | "mcp" | "net" | "spawn" | "fs" | "handoff";
  /** The site's source text, whitespace collapsed (for a failure message). */
  text: string;
}

/** The declaring file and the name of a type's symbol (its apparent type for a union member), or null. */
function typeOrigins(checker: ts.TypeChecker, t: ts.Type): Array<{ file: string; name: string }> {
  const parts = t.isUnion() ? t.types : [t];
  const out: Array<{ file: string; name: string }> = [];
  for (const p of parts) {
    const seen = new Set<ts.Type>();
    const walk = (ty: ts.Type): void => {
      if (seen.has(ty)) return;
      seen.add(ty);
      const sym = ty.getSymbol() ?? ty.aliasSymbol;
      for (const d of sym?.declarations ?? []) out.push({ file: d.getSourceFile().fileName.replace(/\\/g, "/"), name: sym!.name });
      // A generic instantiation (Response<any, ...>) is a reference: its bases are its target's.
      const target = ty.flags & ts.TypeFlags.Object && (ty as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? (ty as ts.TypeReference).target : ty;
      if (target !== ty) walk(target);
      for (const b of target.isClassOrInterface() ? checker.getBaseTypes(target as ts.InterfaceType) : []) walk(b);
      if (ty.flags & ts.TypeFlags.Intersection) for (const i of (ty as ts.IntersectionType).types) walk(i);
    };
    walk(checker.getApparentType(p));
  }
  return out;
}

const isHttpResponse = (o: { file: string; name: string }) =>
  (/@types\/node\/http\.d\.ts$/.test(o.file) && (o.name === "ServerResponse" || o.name === "OutgoingMessage")) ||
  (/@types\/node\/http2\.d\.ts$/.test(o.file) && o.name === "Http2ServerResponse") ||
  (/@types\/express-serve-static-core\/index\.d\.ts$/.test(o.file) && o.name === "Response");
const isSocket = (o: { file: string; name: string }) =>
  (/@types\/node\/net\.d\.ts$/.test(o.file) && o.name === "Socket") || (/@types\/node\/tls\.d\.ts$/.test(o.file) && o.name === "TLSSocket") ||
  (/@types\/node\/stream\.d\.ts$/.test(o.file) && (o.name === "Duplex" || o.name === "Writable"));
const isWebSocket = (o: { file: string; name: string }) => /@types\/ws\/index\.d\.m?ts$/.test(o.file) && o.name === "WebSocket";
/** A channel a hand-over can carry: an HTTP response, a socket or looser stream, a WebSocket. */
const isChannel = (o: { file: string; name: string }) => isHttpResponse(o) || isSocket(o) || isWebSocket(o);
/** The language's own library (lib.*.d.ts): its calls store a value (Set.add, Map.set, Array.push), they write nothing. */
const isLanguageLib = (f: string) => /typescript[^/]*\/lib\/lib\.[^/]*\.d\.ts$/.test(f);
const isDependency = (f: string) => /\/node_modules\//.test(f);
/** A declaration with code of ours behind it: a function with a body (an overload: its implementation), or a class. */
function hasOwnBody(decl: ts.Declaration): boolean {
  const withBody = (d: ts.Declaration) => ts.isClassLike(d) || (ts.isFunctionLike(d) && (d as ts.FunctionLikeDeclaration).body !== undefined);
  if (withBody(decl)) return true;
  const sym = (decl as unknown as { symbol?: ts.Symbol }).symbol;
  return (sym?.declarations ?? []).some((d) => ts.isFunctionLike(d) && d.kind === decl.kind && withBody(d));
}
/** The expressions a call hands over: each argument, and one level into an object-literal argument. */
function handedOver(args: readonly ts.Expression[]): ts.Node[] {
  const out: ts.Node[] = [];
  for (const a of args) {
    out.push(a);
    if (ts.isObjectLiteralExpression(a)) {
      for (const p of a.properties) {
        if (ts.isPropertyAssignment(p)) out.push(p.initializer);
        else if (ts.isShorthandPropertyAssignment(p)) out.push(p.name);
      }
    }
  }
  return out;
}
/** process.stdout / process.stderr: the process's own log lines (a tty or pipe Socket), not a caller's channel. */
const isProcessStdio = (e: ts.Expression) => /^process\.(?:stdout|stderr)$/.test(e.getText().replace(/\s+/g, ""));

const ROUTE_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "use"]);
/**
 * The name a site is keyed by: the nearest enclosing express ROUTE with a literal path (`route GET /api/x`), else the
 * nearest NAMED function (a declaration, a method, a function or arrow bound to a name), else `<module>`. Finer than
 * the top-level function: one server function registers every route, and each route is declared on its own.
 */
export function siteName(node: ts.Node): string {
  for (let cur: ts.Node = node; cur.parent; cur = cur.parent) {
    const p = cur.parent;
    if (ts.isCallExpression(p) && p.expression !== cur && ts.isPropertyAccessExpression(p.expression) && ROUTE_METHODS.has(p.expression.name.text)) {
      const a0 = p.arguments[0];
      if (a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0))) return `route ${p.expression.name.text.toUpperCase()} ${a0.text}`;
    }
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return p.name.text;
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.initializer === cur && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return p.name.text;
  }
  return "<module>";
}

/**
 * The SERVER process's modules: every src/ file reachable from `entry` (src/index.ts) through its imports, static and
 * dynamic with a literal specifier, and its re-exports. A module only the CLI imports is not the server's (the READ's
 * "src/ minus src/cli/", made exact: some src/ modules are the CLI's alone). A dynamic import with a computed specifier
 * is not followed (named).
 */
export function serverModules(program: ts.Program, rel: (f: string) => string, entry = "src/index.ts"): Set<string> {
  const byRel = new Map(program.getSourceFiles().map((sf) => [rel(sf.fileName), sf] as const));
  const options = program.getCompilerOptions();
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const f = queue.pop()!;
    if (seen.has(f)) continue;
    const sf = byRel.get(f);
    if (!sf || !f.startsWith("src/")) continue;
    seen.add(f);
    const specs: string[] = [];
    const visit = (n: ts.Node): void => {
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) specs.push(n.moduleSpecifier.text);
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && (ts.isStringLiteral(n.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(n.arguments[0]))) specs.push(n.arguments[0].text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    for (const spec of specs) {
      const r = ts.resolveModuleName(spec, sf.fileName, options, ts.sys).resolvedModule;
      if (r && !r.isExternalLibraryImport) queue.push(rel(r.resolvedFileName));
    }
  }
  return seen;
}

export function effectSites(program: ts.Program, rel: (f: string) => string, inFile: (relPath: string) => boolean): EffectSite[] {
  const checker = program.getTypeChecker();
  const out: EffectSite[] = [];
  const collapse = (n: ts.Node) => n.getText().replace(/\s+/g, " ").slice(0, 200);
  for (const sf of program.getSourceFiles()) {
    const file = rel(sf.fileName);
    if (!inFile(file) || sf.isDeclarationFile) continue;
    const add = (n: ts.Node, kind: EffectSite["kind"], api: string) => out.push({ key: `${file}::${siteName(n)}::${kind}.${api}`, kind, text: collapse(n) });
    const visit = (n: ts.Node): void => {
      if (ts.isPropertyAccessExpression(n)) {
        const name = n.name.text;
        // A member REFERENCED (called or used as a value: an alias of res.end is an effect site too).
        if (WRITE_METHODS.has(name) || WS_METHODS.has(name) || MCP_SENDERS.has(name) || name === "request" || name === "get") {
          const origins = typeOrigins(checker, checker.getTypeAtLocation(n.expression));
          if (WRITE_METHODS.has(name) && origins.some(isHttpResponse)) add(n, "res", name);
          else if (WRITE_METHODS.has(name) && origins.some(isSocket)) {
            if (!isProcessStdio(n.expression)) add(n, "socket", name);
          }
          else if (WS_METHODS.has(name) && origins.some(isWebSocket)) add(n, "ws", name);
          else {
            let sym = checker.getSymbolAtLocation(n.name);
            if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
            const decl = sym?.declarations?.[0];
            const dfile = decl ? decl.getSourceFile().fileName.replace(/\\/g, "/") : "";
            if (MCP_SENDERS.has(name) && /@modelcontextprotocol\/sdk\//.test(dfile)) add(n, "mcp", name);
            // A transport typed by its shape, a type we wrote: its send IS the SDK transport's send.
            else if ((name === "send" || name === "notification") && decl && (ts.isMethodSignature(decl) || ts.isPropertySignature(decl)) && dfile && !isDependency(dfile)) add(n, "mcp", name);
            else if ((name === "request" || name === "get") && /@types\/node\/https?\.d\.ts$/.test(dfile)) add(n, "net", name);
          }
        }
      }
      if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && handedOver(n.arguments ?? []).some((a) => typeOrigins(checker, checker.getTypeAtLocation(a)).some(isChannel))) {
        const decl = checker.getResolvedSignature(n)?.declaration;
        const dfile = decl ? decl.getSourceFile().fileName.replace(/\\/g, "/") : "";
        // No declaration (an `any` callee): a hand-over, fail closed. Ours with a body: that body is scanned. Ours with
        // no body (a type's member, a function type): a library may stand behind it, fail closed.
        if (!decl || (isDependency(dfile) ? !isLanguageLib(dfile) : !hasOwnBody(decl))) {
          const callee = n.expression;
          const fname = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "<call>";
          add(n, "handoff", fname);
        }
      }
      if (ts.isIdentifier(n) && n.text === "fetch" && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
        let sym = checker.getSymbolAtLocation(n);
        if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
        const dfile = sym?.declarations?.[0]?.getSourceFile().fileName.replace(/\\/g, "/") ?? "";
        if (/(?:typescript[^/]*\/lib\/lib\.[^/]*\.d\.ts|@types\/node\/[^/]*\.d\.ts|undici-types\/[^/]*\.d\.ts)$/.test(dfile)) add(n, "net", "fetch");
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  for (const s of subprocessSites(program, rel, inFile)) {
    const [f, fn] = s.key.split("::");
    out.push({ key: `${f}::${fn}::spawn.${s.api}`, kind: "spawn", text: s.key });
  }
  for (const s of fsOpenSites(program, rel, inFile, FS_WRITERS)) {
    const [f, fn] = s.key.split("::");
    out.push({ key: `${f}::${fn}::fs.${s.api}`, kind: "fs", text: s.text.replace(/\s+/g, " ").slice(0, 200) });
  }
  return out;
}

/** How many sites each key has. */
export function effectCounts(sites: EffectSite[]): Record<string, number> {
  const c: Record<string, number> = {};
  for (const s of sites) c[s.key] = (c[s.key] ?? 0) + 1;
  return Object.fromEntries(Object.entries(c).sort(([a], [b]) => a.localeCompare(b)));
}
