// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A static scan for shell constructs that can hide a failing command's exit status (tests/shell-pipe-mask-scan.test.ts).
 *
 * Four rules, each a finding unless the test's allow-list names the line with a reason:
 *  - "no-pipefail":  a pipe while pipefail is OFF. The pipeline's status is its LAST command's, so a failing earlier
 *                    command is lost. A left side that is one plain `echo`/`printf` with no command substitution is not
 *                    flagged (it can fail only on a write error).
 *  - "early-reader": a pipe into a reader that can exit before its input ends (`grep -q`, `grep -m`, `head`, `read`,
 *                    `true`, `:`) while pipefail is ON. The writer then dies of SIGPIPE (141) and pipefail returns it,
 *                    so the reader's own answer is replaced: `! printf … | grep -q X` PASSES an output holding X.
 *  - "procsub":      a process substitution `<(…)` / `>(…)`. Its command's exit status is never seen by the shell.
 *  - "swallowed":    under pipefail, a pipeline whose status is thrown away: `|| true` / `|| :` on its command (also
 *                    around the command's $(…), ( … ) or { … }), or a $(…) used as an argument or by local/export.
 *
 * The lexer knows quotes (across lines), comments, `\` escapes, `$(…)`, `$((…))`, `${…}`, backticks, `[[ … ]]`,
 * here-documents (`<<`, `<<-`; `<<<` is a here-string), and `case` pattern alternation. It does NOT evaluate. Pipefail
 * follows the `set -o pipefail` / `set +o pipefail` the shell executes: one where a command starts, at top level or in a
 * function body (a function's toggle applies inside it; after the function, a pipe is judged both ways). A sourced file
 * is judged as written, on its own. Readers that exit early through their script (`sed …q`, `awk … exit`) are not
 * recognised.
 *
 * TRIPWIRES (the stop rule): a shape this scan does not model is recognised and the scan THROWS "unmodeled shape: …",
 * instead of judging it wrong. Today: a pipefail toggle inside a subshell; a conditional toggle; any other pipefail word
 * in code or inside quotes; a pipe that is not the last command of an assignment substitution; a `set` option that is
 * not literal (an escape, a quote, an expansion); a toggle inside a conditional brace group.
 */

export type Rule = "no-pipefail" | "early-reader" | "procsub" | "swallowed";
export interface Finding {
  line: number; // 1-based line in the scanned text
  rule: Rule;
  text: string; // that line, trimmed
  detail: string;
}

const EARLY_READERS = new Set(["head", "read", "true", ":"]);

/** Is `reader` (the command text after a pipe) one that may exit before reading all of its input? */
export function earlyReader(reader: string): string | null {
  const words = reader.trim().split(/\s+/).filter(Boolean);
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift(); // VAR=value prefixes
  if (words[0] === "!" ) words.shift();
  const cmd = words[0] ?? "";
  if (EARLY_READERS.has(cmd)) return cmd;
  if (cmd === "grep" || cmd === "egrep" || cmd === "fgrep") {
    for (const w of words.slice(1)) {
      if (w === "--") break;
      if (/^--(quiet|silent|max-count)(=|$)/.test(w)) return `grep ${w}`;
      if (/^-[A-Za-z]*[qm]/.test(w) && !w.startsWith("--")) return `grep ${w}`;
    }
  }
  return null;
}

/** A pipe: where it is, its pipeline's left text and its reader; `start` is its pipeline's start (shared by every pipe of
 *  one pipeline); `swallowed` when `|| true` / `|| :` discards the pipeline's status; `subst` when it sits in a $(…) or
 *  backticks: "assign" (a plain assignment keeps the substitution's status) or "arg" (any other use discards it). */
interface PipeEvent { idx: number; left: string; reader: string; start: number; swallowed: boolean; subst: "assign" | "arg" | null; outer: number[]; }
/** A `set -o pipefail` / `set +o pipefail` the shell EXECUTES (a code position), and its innermost function (-1: none). */
interface Toggle { idx: number; on: boolean; fn: number; }
/** A function body: from its `{` to its `}` (end -1 while unclosed). */
interface FnRange { start: number; end: number; }
interface Lexed { pipes: PipeEvent[]; procsubs: number[]; toggles: Toggle[]; fns: FnRange[]; }

/** The text before a $( is ONLY assignments (VAR=…), so the command's status is the substitution's. */
const ASSIGN_ONLY = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=(?:"[^"]*"|'[^']*'|[^\s"']+)*\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=(?:"[^"]*"|'[^']*'|[^\s"']+)*"?[^"\s]*$/;

/** Lex shell source: every unquoted pipe (with its pipeline's left text and its reader) and every process substitution. */
export function lex(src: string): Lexed {
  const pipes: PipeEvent[] = [];
  const procsubs: number[] = [];
  const toggles: Toggle[] = [];
  const fns: FnRange[] = [];
  // Each open { … }: its function index (or -1 for a plain group, with the start of the command holding it), and whether
  // the group itself opened on a condition (a toggle anywhere inside it may then not run).
  const braceStack: Array<{ fn: number; outer: number; cond: boolean }> = [];
  const substStack: Array<"assign" | "arg"> = []; // the $(…) / `…` we are inside, innermost last
  let fnPending = false; // a function header was read: the next { opens its body
  const currentFn = (): number => { for (let i = braceStack.length - 1; i >= 0; i--) if (braceStack[i]!.fn >= 0) return braceStack[i]!.fn; return -1; };
  // The start of each command that ENCLOSES the current position through a $(…), a ( … ) or a { … }: an outer
  // `|| true` on that command discards the status of the pipelines inside it too.
  const outerStack: number[] = [];
  let subDepth = 0; // inside a $(…), `…`, <(…) or ( … ): a separate shell
  let ctlDepth = 0; // inside if / while / until / for / select … fi / done
  /** A limit of this static scan (the stop rule): the shape is recognised, and the scan FAILS instead of judging it. */
  const unmodeled = (at: number, what: string): never => {
    const line = src.slice(0, at).split("\n").length;
    throw new Error(`unmodeled shape: ${what} (line ${line}: ${(src.split("\n")[line - 1] ?? "").trim()})`);
  };
  /** Is `at` where a command starts (only keywords, `!` or `{` between it and the last separator)? */
  const atCommand = (at: number): boolean => /^(?:\s|\\\n|!|\{|(?:if|then|do|else|elif|while|until|time)(?=\s))*$/.test(src.slice(cmdStart, at));
  /** Does the command at `cmdStart` run only on a condition (after && / ||, or inside a control block or a case body)? */
  const conditional = (): boolean =>
    ctlDepth > 0 || caseStack.length > 0 || /(?:&&|\|\|)$/.test(src.slice(0, cmdStart).replace(/(?:\s|\\\n|\{)+$/, ""));
  const QUOTED_PIPEFAIL = "a pipefail word inside quotes (eval or another shell's text: not modeled)";
  /** Entering a command substitution at `at`: is its status kept (a plain assignment) or discarded? */
  // A leading `if`/`!`/`while`/… keeps the assignment's status in use (`if ! x=$(…)`), so it is stripped first.
  const substKind = (at: number): "assign" | "arg" =>
    ASSIGN_ONLY.test(src.slice(cmdStart, at).replace(/^(?:\s+|!|(?:if|then|do|else|elif|while|until)(?=\s))+/, "")) ? "assign" : "arg";
  const n = src.length;
  // Start of the current pipeline (after a separator), for the left-side text.
  let cmdStart = 0;
  const pendingHeredocs: { word: string; strip: boolean }[] = [];
  // case handling: a stack of modes.
  const caseStack: ("pre-in" | "pattern" | "body")[] = [];

  const isWordStart = (k: number) => k === 0 || /[\s;&|()`{}!]/.test(src[k - 1]);
  const skipSingle = (k: number) => { // k at the opening '
    const f = src.indexOf("'", k + 1);
    const e = f === -1 ? n : f + 1;
    if (/\bpipefail\b/.test(src.slice(k, e))) unmodeled(k, QUOTED_PIPEFAIL);
    return e;
  };
  /** A command substitution ($( or a backtick) at `at`, its body from `body` to `term`: lexed as a separate shell. */
  const subst = (at: number, body: number, term: string): number => {
    const kind = substKind(at);
    substStack.push(kind);
    outerStack.push(cmdStart);
    subDepth++;
    const e = code(body, term, kind);
    subDepth--;
    outerStack.pop();
    substStack.pop();
    return e;
  };
  // Skip a double-quoted string; code inside $(…) and `…` is lexed (pipes there are real).
  const skipDouble = (k: number): number => {
    let j = k + 1;
    while (j < n) {
      const c = src[j];
      if (c === "\\") { j += 2; continue; }
      if (c === '"') {
        if (/\bpipefail\b/.test(src.slice(k, j + 1))) unmodeled(k, QUOTED_PIPEFAIL);
        return j + 1;
      }
      if (c === "$" && src[j + 1] === "(" && src[j + 2] === "(") { j = skipArith(j); continue; }
      if (c === "$" && src[j + 1] === "(") { j = subst(j, j + 2, ")"); continue; }
      if (c === "$" && src[j + 1] === "{") { j = skipBrace(j + 1); continue; }
      if (c === "`") { j = subst(j, j + 1, "`"); continue; }
      j++;
    }
    return n;
  };
  const skipBrace = (k: number): number => { // k at '{' of ${
    let depth = 0;
    let j = k;
    while (j < n) {
      const c = src[j];
      if (c === "\\") { j += 2; continue; }
      if (c === "'") { j = skipSingle(j); continue; }
      if (c === '"') { j = skipDouble(j); continue; }
      if (c === "{") depth++;
      else if (c === "}") { depth--; if (depth === 0) return j + 1; }
      j++;
    }
    return n;
  };
  const skipArith = (k: number): number => { // k at '$' of $((
    let depth = 0;
    let j = k + 1;
    while (j < n) {
      if (src[j] === "(") depth++;
      else if (src[j] === ")") { depth--; if (depth === 0) return j + 1; }
      j++;
    }
    return n;
  };
  const skipTest = (k: number): number => { // k at '[' of [[
    let j = k + 2;
    while (j < n) {
      const c = src[j];
      if (c === "\\") { j += 2; continue; }
      if (c === "'") { j = skipSingle(j); continue; }
      if (c === '"') { j = skipDouble(j); continue; }
      if (c === "]" && src[j + 1] === "]") return j + 2;
      j++;
    }
    return n;
  };
  const readerText = (k: number): string => { // text after a pipe up to the next control operator on that line
    let j = k;
    while (j < n && /[\s\\]/.test(src[j])) j++; // a pipe may end its line: the reader is on the next one
    let out = "";
    while (j < n) {
      const c = src[j];
      if (c === "\n" || c === ";" || c === "|" || c === "&" || c === ")" || c === "}") break;
      if (c === "'" ) { const e = skipSingle(j); out += src.slice(j, e); j = e; continue; }
      if (c === '"') { const e = skipDouble(j); out += src.slice(j, e); j = e; continue; }
      if (c === "\\" && src[j + 1] === "\n") { j += 2; out += " "; continue; }
      out += c;
      j++;
    }
    return out;
  };

  /** Lex code from k until `term` (")" for $( and <( , "`" for backticks, "" for the whole text). Returns the index after
   *  it. `kind`: the substitution this body belongs to ("assign" keeps its status), or null. */
  function code(k: number, term: string, kind: "assign" | "arg" | null = null): number {
    let j = k;
    let depth = 0; // bare ( … ) subshells inside this context
    const subs: number[] = []; // each open ( … ): the start of the command it belongs to
    const savedStart = cmdStart;
    cmdStart = j;
    // In an assignment substitution only the LAST command's status reaches the assignment: a pipe, then a separator,
    // then another command means the pipe's status is lost (an unmodeled shape).
    let sawPipe = false;
    let sepAfterPipe = false;
    let cmdAfterSep = false;
    let afterOp = false; // the last token was | / && / ||: a newline continues the command
    const unwind = () => { while (subs.length) { subs.pop(); outerStack.pop(); subDepth--; } };
    while (j < n) {
      const c = src[j];
      if (term && c === term && depth === 0 && !(term === ")" && caseStack.length && caseStack[caseStack.length - 1] === "pattern")) {
        if (kind === "assign" && cmdAfterSep) unmodeled(k, "a pipe that is not the last command of an assignment substitution (its status never reaches the assignment)");
        unwind();
        cmdStart = savedStart;
        return j + 1;
      }
      if (!/\s/.test(c)) afterOp = false;
      if (sepAfterPipe && !cmdAfterSep && !/[\s;&#]/.test(c)) cmdAfterSep = true;
      if (c === "\\") { j += 2; continue; }
      if (c === "'") { j = skipSingle(j); continue; }
      if (c === '"') { j = skipDouble(j); continue; }
      if (c === "`") { j = subst(j, j + 1, "`"); continue; }
      if (c === "#" && isWordStart(j)) { const e = src.indexOf("\n", j); j = e === -1 ? n : e; continue; }
      if (c === "$" && src[j + 1] === "(" && src[j + 2] === "(") { j = skipArith(j); continue; }
      if (c === "$" && src[j + 1] === "(") { j = subst(j, j + 2, ")"); continue; }
      if (c === "$" && src[j + 1] === "{") { j = skipBrace(j + 1); continue; }
      if (c === "(" && src[j + 1] === "(" && isWordStart(j)) { j = skipArith(j - 1); continue; } // (( … )) arithmetic
      if (c === "[" && src[j + 1] === "[" && isWordStart(j)) { j = skipTest(j); continue; }
      if ((c === "<" || c === ">") && src[j + 1] === "(") { procsubs.push(j); subDepth++; j = code(j + 2, ")"); subDepth--; continue; }
      if (c === "<" && src[j + 1] === "<" && src[j + 2] === "<") { j += 3; continue; } // here-string
      if (c === "<" && src[j + 1] === "<") {
        const m = /^<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(src.slice(j, j + 80));
        if (m) { pendingHeredocs.push({ word: m[3], strip: m[1] === "-" }); j += m[0].length; continue; }
      }
      if (c === "\n") {
        j++;
        // A newline right after | / && / || continues the command; otherwise it ends it.
        if (!afterOp) { cmdStart = j; if (sawPipe) sepAfterPipe = true; }
        while (pendingHeredocs.length) { // skip each here-document body, in order
          const h = pendingHeredocs.shift()!;
          for (;;) {
            if (j >= n) break;
            const e = src.indexOf("\n", j);
            const line = src.slice(j, e === -1 ? n : e);
            j = e === -1 ? n : e + 1;
            if ((h.strip ? line.replace(/^\t+/, "") : line) === h.word) break;
          }
          cmdStart = j;
        }
        continue;
      }
      // case … in pattern) body ;; esac
      if (/[a-z]/.test(c) && isWordStart(j)) {
        const w = /^[a-z]+/.exec(src.slice(j, j + 8))![0];
        const after = src[j + w.length];
        const isWord = after === undefined || /[\s;)]/.test(after);
        if (isWord && w === "case") { caseStack.push("pre-in"); j += 4; continue; }
        if (isWord && w === "in" && caseStack.length && caseStack[caseStack.length - 1] === "pre-in") { caseStack[caseStack.length - 1] = "pattern"; j += 2; continue; }
        if (isWord && w === "esac" && caseStack.length) { caseStack.pop(); j += 4; cmdStart = j; continue; }
        if (isWord && ["if", "while", "until", "for", "select"].includes(w) && atCommand(j)) ctlDepth++;
        if (isWord && (w === "fi" || w === "done") && atCommand(j)) ctlDepth = Math.max(0, ctlDepth - 1);
        // Recognise-or-deny: a `set -o pipefail` / `set +o pipefail` where a command starts is a toggle; any OTHER
        // pipefail word in code (an argument of echo, shopt -o, another set form) is an unmodeled shape.
        if (isWord && w === "set" && atCommand(j)) {
          // Its OPTIONS (before ` -- ` and a trailing ` #` comment) must be literal: an escape, a quote or an expansion can
          // spell a pipefail toggle this scan does not read (`set +o p\ipefail`, `set +o 'pi'pefail`, `set +o $opt`).
          const cmd = /^set\b(?:[^\n;&|)`]|\\\n)*/.exec(src.slice(j))![0]; // to the command's end ($(…) and `…` close it too)
          const opts = cmd.slice(3).replace(/\s#.*$/s, "").split(/\s--(?=\s|$)/)[0]!;
          if (/[\\'"$`*?[]/.test(opts)) unmodeled(j, "a set option the scan cannot read literally (an escape, a quote or an expansion can spell a pipefail toggle)");
          const m = /^set\s+(?:[-+][A-Za-z]*o\s+pipefail)\b/.exec(src.slice(j, j + 80));
          if (m) {
            if (subDepth > 0) unmodeled(j, "a pipefail toggle inside a subshell ($(…), `…`, <(…) or ( … )): its effect ends with the subshell");
            if (conditional()) unmodeled(j, "a conditional pipefail toggle (after && / ||, or inside if / while / until / for / case): it may not run");
            if (braceStack.some((b) => b.cond)) unmodeled(j, "a pipefail toggle inside a conditional brace group (the group may not run)");
            toggles.push({ idx: j, on: /^set\s+-/.test(m[0]), fn: currentFn() });
            j += m[0].length;
            continue;
          }
        }
        if (isWord && w === "pipefail") unmodeled(j, "a pipefail word that is not a recognised `set -o` / `set +o pipefail` where a command starts (an argument, shopt -o, another set form)");
        if (isWord && w === "function") fnPending = true;
        j += w.length;
        continue;
      }
      const mode = caseStack.length ? caseStack[caseStack.length - 1] : null;
      if (mode === "pattern") {
        if (c === ")") { caseStack[caseStack.length - 1] = "body"; j++; cmdStart = j; continue; }
        j++; // a `|` here is pattern alternation
        continue;
      }
      if (mode === "body" && c === ";" && src[j + 1] === ";") { caseStack[caseStack.length - 1] = "pattern"; j += src[j + 2] === "&" ? 3 : 2; continue; }
      if (mode === "body" && c === ";" && src[j + 1] === "&") { caseStack[caseStack.length - 1] = "pattern"; j += 2; continue; }
      if (c === "(") {
        const hdr = /^\(\s*\)/.exec(src.slice(j, j + 8));
        if (hdr && /^\s*(?:function\s+)?[A-Za-z_][\w.:-]*\s*$/.test(src.slice(cmdStart, j))) { fnPending = true; j += hdr[0].length; continue; }
        subs.push(cmdStart); outerStack.push(cmdStart); subDepth++;
        depth++; j++; cmdStart = j; continue;
      }
      if (c === ")") {
        if (depth > 0) { depth--; subDepth--; outerStack.pop(); j++; cmdStart = subs.pop() ?? j; continue; } // back to the command holding the ( … )
        j++; cmdStart = j; continue;
      }
      if (c === "|" && src[j + 1] === "|") {
        // `… | … || true` / `|| :` (on this line or the next): the pipeline's status is discarded, and so is that of every
        // pipeline inside the command's $(…), ( … ) or { … }.
        if (/^(?:[ \t]|\\\n|\n)*(?:true|:)(?=[\s;&|)}]|$)/.test(src.slice(j + 2, j + 64))) {
          for (const p of pipes) if ((p.start === cmdStart || p.outer.includes(cmdStart)) && p.idx < j) p.swallowed = true;
        }
        j += 2; cmdStart = j; afterOp = true; continue;
      }
      if (c === "&" && src[j + 1] === "&") { j += 2; cmdStart = j; afterOp = true; continue; }
      if (c === ">" && src[j + 1] === "|") { j += 2; continue; } // >| clobber
      if (c === "|") {
        const k2 = src[j + 1] === "&" ? j + 2 : j + 1;
        pipes.push({ idx: j, left: src.slice(cmdStart, j), reader: readerText(k2), start: cmdStart, swallowed: false, subst: substStack.length ? substStack[substStack.length - 1]! : null, outer: [...outerStack] });
        sawPipe = true;
        j = k2;
        afterOp = true;
        continue;
      }
      if (c === "{") {
        if (fnPending) { fns.push({ start: j, end: -1 }); braceStack.push({ fn: fns.length - 1, outer: -1, cond: false }); fnPending = false; }
        else { braceStack.push({ fn: -1, outer: cmdStart, cond: conditional() }); outerStack.push(cmdStart); }
        j++; cmdStart = j; continue;
      }
      if (c === "}") {
        const b = braceStack.pop();
        if (b && b.fn >= 0) { fns[b.fn]!.end = j; j++; cmdStart = j; continue; }
        if (b) { outerStack.pop(); j++; cmdStart = b.outer; continue; } // back to the command holding the { … }
        j++; cmdStart = j; continue;
      }
      if (c === ";" || c === "&") { j++; cmdStart = j; if (sawPipe) sepAfterPipe = true; continue; }
      j++;
    }
    unwind();
    cmdStart = savedStart;
    return n;
  }
  code(0, "");
  return { pipes, procsubs, toggles, fns };
}


/** Is `left` one plain echo/printf (no command substitution, no earlier pipe)? */
function plainEcho(left: string): boolean {
  const t = left.replace(/^(?:\s+|!|(?:if|then|do|else|elif|while|until)(?=\s))+/, "").trim();
  return /^(echo|printf)\b/.test(t) && !t.includes("$(") && !t.includes("`") && !t.includes("|");
}

/** Scan shell text. `pipefailAtStart`: true when the runner starts it with pipefail on; "both" judges it both ways. */
export function scanShell(src: string, pipefailAtStart: boolean | "both"): Finding[] {
  const lines = src.split("\n");
  const lineStarts: number[] = [];
  let off = 0;
  for (const l of lines) { lineStarts.push(off); off += l.length + 1; }
  const lineOf = (idx: number) => { let lo = 0, hi = lineStarts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= idx) lo = mid; else hi = mid - 1; } return lo; };
  const { pipes, procsubs, toggles, fns } = lex(src);
  // Pipefail at a position, from the toggles the shell EXECUTES (by index, so a same-line `set` counts). A toggle in a
  // function body applies inside that body; once a function holding one has ended, a later pipe is judged both ways
  // (it may or may not have been called), until a top-level toggle settles it again.
  const innermostFn = (idx: number): number => {
    let best = -1;
    fns.forEach((f, i) => { if (f.start < idx && (f.end === -1 || idx < f.end) && (best === -1 || f.start > fns[best]!.start)) best = i; });
    return best;
  };
  const stateAt = (idx: number, start: boolean): boolean | "both" => {
    const fnIn = innermostFn(idx);
    if (fnIn >= 0) {
      const own = toggles.filter((t) => t.fn === fnIn && t.idx < idx);
      if (own.length) return own[own.length - 1]!.on;
    }
    const events: Array<{ idx: number; v: boolean | "both" }> = [
      ...toggles.filter((t) => t.fn === -1 && t.idx < idx).map((t) => ({ idx: t.idx, v: t.on as boolean | "both" })),
      ...fns.filter((f, i) => f.end !== -1 && f.end < idx && toggles.some((t) => t.fn === i)).map((f) => ({ idx: f.end, v: "both" as const })),
    ].sort((a, b) => a.idx - b.idx);
    let s: boolean | "both" = start;
    for (const e of events) s = e.v;
    return s;
  };

  const out: Finding[] = [];
  const starts = pipefailAtStart === "both" ? [false, true] : [pipefailAtStart];
  // Each pipeline's FIRST command (the left side of its first pipe), keyed by the pipeline's start.
  const firstLeft = new Map<number, string>();
  for (const p of [...pipes].sort((a, b) => a.idx - b.idx)) if (!firstLeft.has(p.start)) firstLeft.set(p.start, p.left);
  for (const p of pipes) {
    const k = lineOf(p.idx);
    for (const start of starts) {
      const st = stateAt(p.idx, start);
      for (const pf of st === "both" ? [false, true] : [st]) {
        if (!pf && !plainEcho(p.left)) out.push({ line: k + 1, rule: "no-pipefail", text: lines[k].trim(), detail: `a pipe without pipefail; left side: ${p.left.trim().slice(-80)}` });
        const r = earlyReader(p.reader);
        if (pf && r) out.push({ line: k + 1, rule: "early-reader", text: lines[k].trim(), detail: `under pipefail, '${r}' can exit early; the writer's SIGPIPE (141) replaces its answer` });
        // A pipeline whose FIRST command is a plain echo/printf has no producer that can fail in a way that matters (as for
        // no-pipefail): what `|| true` absorbs there is a filter's "no lines left" (grep -v exit 1). Not swallowed.
        if (pf && (p.swallowed || p.subst === "arg") && !plainEcho(firstLeft.get(p.start) ?? p.left)) out.push({ line: k + 1, rule: "swallowed", text: lines[k].trim(), detail: p.swallowed ? "under pipefail, `|| true` / `|| :` discards the pipeline's status" : "under pipefail, the $(…) holding this pipe is used as an argument (or by local/export), which discards its status" });
      }
    }
  }
  for (const idx of procsubs) {
    const k = lineOf(idx);
    out.push({ line: k + 1, rule: "procsub", text: lines[k].trim(), detail: "a process substitution: its command's exit status is never checked" });
  }
  // One finding per (line, rule).
  const seen = new Set<string>();
  return out.filter((f) => { const key = `${f.line}:${f.rule}`; if (seen.has(key)) return false; seen.add(key); return true; }).sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

export interface RunBlock { line: number; body: string; shell: "bash-pipefail" | "bash" | "unknown" | "not-bash"; }

/**
 * Every `run:` body of a GitHub Actions workflow, with the shell it runs under. Text-based: a block scalar (`run: |`)
 * or a one-line value. The shell: the step's own `shell:`, else the runner's default (`bash -e {0}`, NO pipefail, on
 * Linux and macOS; pwsh on Windows); with `runs-on` from an expression, "unknown" (judged both ways). A `defaults:`
 * key anywhere is refused (this extractor does not model it).
 */
export function workflowRuns(yaml: string, file: string): RunBlock[] {
  const lines = yaml.split("\n");
  if (lines.some((l) => /^\s*defaults:\s*$/.test(l))) throw new Error(`${file}: a 'defaults:' key: the scan does not model a default shell; extend tests/_helpers/shell-pipe-scan.ts`);
  const indent = (l: string) => l.length - l.trimStart().length;
  const out: RunBlock[] = [];
  for (let k = 0; k < lines.length; k++) {
    const m = /^(\s*)(-\s+)?run:\s*(.*)$/.exec(lines[k]);
    if (!m) continue;
    const keyIndent = m[1].length + (m[2] ? m[2].length : 0);
    const value = m[3].replace(/\s+#.*$/, "");
    let body: string;
    let bodyLine: number;
    if (/^[|>][-+]?\s*$/.test(value)) {
      const blk: string[] = [];
      let j = k + 1;
      let blockIndent = -1;
      for (; j < lines.length; j++) {
        const l = lines[j];
        if (l.trim() === "") { blk.push(""); continue; }
        if (indent(l) <= keyIndent) break;
        if (blockIndent === -1) blockIndent = indent(l);
        blk.push(l.slice(blockIndent));
      }
      while (blk.length && blk[blk.length - 1] === "") blk.pop();
      body = blk.join("\n");
      bodyLine = k + 2;
    } else {
      body = value.replace(/^'(.*)'$/, (_s, x: string) => x.replace(/''/g, "'")).replace(/^"(.*)"$/, "$1");
      bodyLine = k + 1;
    }
    // The step: up to its `- ` (dash at keyIndent - 2, or this line) and down to the next one.
    let top = k;
    if (!m[2]) { while (top > 0 && !(new RegExp(`^\\s{${Math.max(keyIndent - 2, 0)}}-\\s`).test(lines[top]))) top--; }
    let bottom = k + 1;
    while (bottom < lines.length && !(lines[bottom].trim() !== "" && indent(lines[bottom]) < keyIndent) && !(new RegExp(`^\\s{${Math.max(keyIndent - 2, 0)}}-\\s`).test(lines[bottom]))) bottom++;
    const stepLines = lines.slice(top, bottom);
    const shellLine = stepLines.find((l) => new RegExp(`^\\s{${keyIndent}}shell:|^\\s{${Math.max(keyIndent - 2, 0)}}-\\s+shell:`).test(l));
    let shell: RunBlock["shell"];
    if (shellLine) {
      const s = shellLine.replace(/^.*shell:\s*/, "").replace(/\s+#.*$/, "").trim();
      if (s === "bash" || /pipefail/.test(s)) shell = "bash-pipefail";
      else if (/^(bash|sh)\b/.test(s)) shell = "bash";
      else shell = "not-bash";
    } else {
      // The job's runs-on: the nearest `runs-on:` above this step.
      let r = k;
      while (r >= 0 && !/^\s*runs-on:/.test(lines[r])) r--;
      const runsOn = r >= 0 ? lines[r].replace(/^\s*runs-on:\s*/, "").trim() : "";
      if (/\$\{\{/.test(runsOn)) shell = "unknown";
      else if (/windows/i.test(runsOn)) shell = "not-bash";
      else shell = "bash";
    }
    out.push({ line: bodyLine, body, shell });
  }
  return out;
}

/** Scan a workflow: findings with workflow line numbers. pwsh/cmd bodies are not scanned. */
export function scanWorkflow(yaml: string, file: string): Finding[] {
  const out: Finding[] = [];
  for (const run of workflowRuns(yaml, file)) {
    if (run.shell === "not-bash") continue;
    const start = run.shell === "bash-pipefail" ? true : run.shell === "bash" ? false : "both";
    for (const f of scanShell(run.body, start)) out.push({ ...f, line: run.line + f.line - 1 });
  }
  return out;
}
