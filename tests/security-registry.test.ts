// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The security invariant registry (security/invariants.json) is checked, not trusted. A security rule with no test is
 * not a rule (the release security gate, R1):
 *   - an ACTIVE invariant names at least one test, and every test id it names RESOLVES (vitest's own `list --json`,
 *     never a regex over source);
 *   - every release test (tests/release/*.release.ts) belongs to an invariant: no orphan that the gate never reports. The
 *     one exemption is a SMOKE (tests/release/smoke-*.release.ts): it is no security rule, so it must not be listed here;
 *   - an active invariant with no test against the INSTALLED package carries a waiver { reason, ruling_id,
 *     revisit_when } (ruled 13 Oct), and the gate prints every waiver on every run;
 *   - a PENDING invariant names its reason, owner and what blocks it;
 *   - the KNOWN-BAD control (security/known-bad.json) pins an integrity, and each must_fail entry is the exact title
 *     of ONE registry HARM test.
 * The rules live in ONE module (scripts/release-registry.mjs), which the gate runner also runs as its mandatory first
 * step, so the two cannot drift. Here: each check on the real registry, and a fixture per rule that must be CAUGHT.
 * (Whether every security RULING names an invariant is a fleet-governance check, run outside this public repo.)
 */
import { describe, it, expect, beforeAll } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { CHECKS, collectPools, hiddenTests, loadRegistry, smokesNotRun, validateRegistry } from "../scripts/release-registry.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // never URL.pathname: it keeps %20

type Pools = { releaseTests: Set<string>; inProcessTests: Set<string>; releaseHidden?: string[] };
type Fault = { check: string; msg: string };
const { invariants, knownBad } = loadRegistry(REPO);
let pools: Pools;
beforeAll(() => {
  pools = collectPools(REPO, invariants);
}, 120_000);

describe("the security invariant registry (the real one)", () => {
  for (const check of CHECKS) {
    it(`check ${check}: no fault`, () => {
      const faults = (validateRegistry(invariants, knownBad, pools) as Fault[]).filter((f) => f.check === check).map((f) => f.msg);
      expect(faults).toEqual([]);
    });
  }
});

describe("when the gate runs (.github/workflows/release-gate.yml)", () => {
  it("a pull request that changes what an install resolves runs it: package.json and package-lock.json are trigger paths", () => {
    const lines = fs.readFileSync(path.join(REPO, ".github", "workflows", "release-gate.yml"), "utf-8").split(/\r?\n/);
    const from = lines.indexOf("    paths:", lines.indexOf("  pull_request:")) + 1;
    const entry = /^ {6}- '([^']+)'$/;
    const paths: string[] = [];
    for (let i = from; entry.test(lines[i] ?? ""); i++) paths.push(entry.exec(lines[i])![1]);
    expect(paths, "TWIN: the list was read").toContain("tests/release/**");
    expect(paths).toEqual(expect.arrayContaining(["package.json", "package-lock.json"]));
  });
});

describe("each registry rule CATCHES its violation (a fixture per rule, on a copy of the real registry)", () => {
  const copy = () => JSON.parse(JSON.stringify(invariants)) as Array<Record<string, any>>;
  const faultsOf = (inv: unknown, kb: unknown = knownBad) => (validateRegistry(inv, kb, pools) as Fault[]).map((f) => `${f.check}: ${f.msg}`);
  const byId = (inv: Array<Record<string, any>>, id: string) => inv.find((i) => i.id === id)!;

  it("TWIN the real registry, copied unchanged, has no fault", () => {
    expect(faultsOf(copy())).toEqual([]);
  });
  it("CAUGHT an unknown status (it never reads as pending)", () => {
    const inv = copy();
    byId(inv, "SEC-11").status = "activ";
    expect(faultsOf(inv)).toContain('shape: SEC-11: unknown status "activ" (one of active, pending)');
  });
  it("CAUGHT an unknown test mode", () => {
    const inv = copy();
    byId(inv, "SEC-11").tests[0].mode = "installd";
    expect(faultsOf(inv).some((f) => f.startsWith('shape: SEC-11: unknown test mode "installd"'))).toBe(true);
  });
  it("CAUGHT an active invariant whose LAST test was removed", () => {
    const inv = copy();
    byId(inv, "SEC-11").tests = [];
    expect(faultsOf(inv)).toContain("active-coverage: SEC-11: active with no test");
  });
  it("CAUGHT a test id that resolves to no collected test", () => {
    const inv = copy();
    byId(inv, "SEC-11").tests[0].id += " (renamed)";
    expect(faultsOf(inv).some((f) => f.startsWith("active-coverage: SEC-11: installed test"))).toBe(true);
  });
  it("CAUGHT a release test that belongs to no invariant (an orphan)", () => {
    const inv = copy().filter((i) => i.id !== "SEC-11");
    expect(faultsOf(inv).some((f) => f.startsWith("orphans: release test tests/release/sec-11.release.ts::"))).toBe(true);
  });
  // MEASURED 21 Dec, vitest 5.0.3: `vitest list` drops every test under skipIf, runIf or skip (on describe or on it), whatever
  // the condition. Such a test would belong to no invariant and no check would see it. So a release file may use describe, it,
  // test and suite in ONE way only, a direct call; every other use is refused, whatever it is.
  describe("a release test the listing cannot see is refused", () => {
    const F = "tests/release/sec-99.release.ts";
    const hidden = (body: string) => hiddenTests(F, `import { describe, it, test } from "vitest";\n${body}`);
    it.each([
      ['describe.skipIf(C)("g", () => {});'],
      ['describe.runIf(C)("g", () => {});'],
      ['describe.skip("g", () => {});'],
      ['it.skipIf(C)("a", () => {});'],
      ['it.only("a", () => {});'],
      ['it.todo("a");'],
      ['describe\n  .skip("g", () => {});'],
      ['describe["skip"]("g", () => {});'],
      ['const later = it; later("a", () => {});'],
      ['const { skip } = test; skip("a", () => {});'],
      ['run(it);'],
    ])("CAUGHT %s", (body) => {
      expect(hidden(body)).toEqual([expect.stringMatching(new RegExp(`^${F}:2 `))]);
    });
    it("CAUGHT an import under another name, and the whole of vitest", () => {
      expect(hiddenTests(F, 'import { it as later } from "vitest";\n')).toHaveLength(1);
      expect(hiddenTests(F, 'import * as v from "vitest";\n')).toHaveLength(1);
    });
    it("TWIN direct calls, a runtime skip, and a comment or a string that names a form, are fine", () => {
      expect(hidden('// never describe.skipIf: the listing drops it\ndescribe("it.skip", () => { it("a", (ctx) => { if (C) ctx.skip(); }); test("b", () => {}); });\n')).toEqual([]);
    });
    it("CAUGHT by the check itself, and so is a release file no test was collected from", () => {
      const hidden = [`${F}:2 it.skip`, "tests/release/sec-98.release.ts: no test was collected from it"];
      const faults = (validateRegistry(copy(), knownBad, { ...pools, releaseHidden: hidden }) as Fault[]).map((f) => `${f.check}: ${f.msg}`);
      for (const h of hidden) expect(faults.filter((f) => f.startsWith(`orphans: ${h}`)), h).toHaveLength(1);
    });
  });
  describe("the smoke exemption is one file-name pattern, and nothing else", () => {
    const withTests = (...ids: string[]) => ({ releaseTests: new Set([...pools.releaseTests, ...ids]), inProcessTests: pools.inProcessTests });
    const orphans = (inv: unknown, p: Pools) => (validateRegistry(inv, knownBad, p) as Fault[]).filter((f) => f.check === "orphans").map((f) => f.msg);
    it("TWIN a smoke file's tests need no invariant", () => {
      expect(orphans(copy(), withTests("tests/release/smoke-anything.release.ts::SMOKE it works"))).toEqual([]);
    });
    it("CAUGHT an unregistered sec- file, still", () => {
      const id = "tests/release/sec-99.release.ts::SEC-99.T1 HARM something";
      expect(orphans(copy(), withTests(id))).toEqual([`release test ${id} belongs to no invariant`]);
    });
    it("CAUGHT a name that only looks like a smoke", () => {
      const ids = ["tests/release/sec-99-smoke-x.release.ts::a", "tests/release/sub/smoke-x.release.ts::a", "tests/release/smoke-.release.ts::a", "tests/release/smoke-x.release.ts.release.ts::a", "tests/release/xsmoke-x.release.ts::a", "tests/other/smoke-x.release.ts::a"];
      expect(orphans(copy(), withTests(...ids))).toEqual(ids.map((id) => `release test ${id} belongs to no invariant`));
    });
    it("CAUGHT a security test hiding in a smoke file: a SEC- title is never exempt", () => {
      const id = "tests/release/smoke-x.release.ts::SEC-99.T1 HARM something";
      expect(orphans(copy(), withTests(id))).toEqual([`release test ${id} belongs to no invariant`]);
    });
    it("CAUGHT a smoke listed as a security invariant's test", () => {
      const id = "tests/release/smoke-x.release.ts::SMOKE it works";
      const inv = copy();
      byId(inv, "SEC-11").tests.push({ id, mode: "installed" });
      expect(orphans(inv, withTests(id))).toEqual([`SEC-11: ${id} is a smoke, not a security rule: it must not be in the registry`]);
    });
  });
  describe("every smoke must have RUN: one that passes does not speak for the others", () => {
    const ids = ["a", "b"].map((t) => `tests/release/smoke-x.release.ts::SMOKE ${t}`);
    const self = "tests/release/smoke-x.release.ts::SMOKE-SELFTEST broken";
    const sec = "tests/release/sec-1.release.ts::SEC-1.T1 HARM x";
    const run = (r: Record<string, string>, selftest = false) => smokesNotRun(new Set([...ids, self, sec]), new Map(Object.entries(r).map(([k, status]) => [k, { status }])), selftest);
    it("TWIN all ran, one of them red: nothing is missing (the red is the suite's own)", () => {
      expect(run({ [ids[0]!]: "passed", [ids[1]!]: "failed", [self]: "skipped" })).toEqual([]);
    });
    it("CAUGHT a skipped smoke, and one with no result, beside a green one", () => {
      expect(run({ [ids[0]!]: "passed", [ids[1]!]: "skipped" })).toEqual([ids[1]]);
      expect(run({ [ids[0]!]: "passed" })).toEqual([ids[1]]);
    });
    it("CAUGHT a self-test that was asked for and did not run", () => {
      expect(run({ [ids[0]!]: "passed", [ids[1]!]: "passed", [self]: "skipped" }, true)).toEqual([self]);
    });
    it("CAUGHT a listing with no smoke at all", () => {
      expect(smokesNotRun(new Set([sec]), new Map(), false)).toEqual(["(the release suite lists no smoke)"]);
    });
  });
  it("CAUGHT an active invariant with only in-process tests and NO waiver (it would print WAIVED)", () => {
    const inv = copy();
    const s22 = byId(inv, "SEC-22");
    s22.tests = s22.tests.filter((t: { mode: string }) => t.mode === "in-process");
    const faults = faultsOf(inv).filter((f) => !f.startsWith("orphans:")); // SEC-22's installed tests are now orphans too
    expect(faults).toContain("waivers: SEC-22: only in-process tests and no waiver");
  });
  it("CAUGHT a test title vitest cannot resolve statically, with the fix named (a template or an it.each title)", () => {
    // Pure: a collected release title that kept its `${...}` (what `vitest list` printed for a loop, 20 Oct), and a
    // registry id written with an it.each `%s`.
    const tmpl = "tests/release/x.release.ts::SEC-20.T2 HARM ${v.what} does not bring a REVOKED agent back";
    const fake = { releaseTests: new Set([...pools.releaseTests, tmpl]), inProcessTests: pools.inProcessTests };
    const inv = copy();
    byId(inv, "SEC-11").tests.push({ id: "tests/release/sec-11.release.ts::SEC-11.T2 %s", mode: "installed" });
    const faults = (validateRegistry(inv, knownBad, fake) as Fault[]).map((f) => `${f.check}: ${f.msg}`);
    const hint = "title not statically resolvable: use a literal title";
    expect(faults.filter((f) => f.startsWith(`orphans: release test ${tmpl}: ${hint}`))).toHaveLength(1);
    expect(faults.filter((f) => f.startsWith(`active-coverage: SEC-11: installed test tests/release/sec-11.release.ts::SEC-11.T2 %s: ${hint}`))).toHaveLength(1);
  });
  it("CAUGHT an incomplete waiver", () => {
    const inv = copy();
    byId(inv, "SEC-11").waiver = { reason: "r", ruling_id: "", revisit_when: "w" };
    expect(faultsOf(inv)).toContain("waivers: SEC-11: waiver.ruling_id missing");
  });
  it("CAUGHT a pending invariant with no owner, and a not_yet gap on an os it claims", () => {
    const inv = copy();
    delete byId(inv, "SEC-03").pending.owner;
    byId(inv, "SEC-22").os.push("linux");
    const faults = faultsOf(inv);
    expect(faults).toContain("pending: SEC-03: pending.owner missing");
    expect(faults).toContain("pending: SEC-22: not_yet.linux, but os includes linux");
  });
  it("CAUGHT a known-bad control with no integrity, a must_fail entry that is no registry HARM test, or a TWIN", () => {
    // A VERSION where the integrity belongs (read from the file: tests/ carries no current-version literal).
    expect(faultsOf(copy(), { ...knownBad, integrity: knownBad.version }).some((f) => f.startsWith("known-bad: the known-bad control pins no sha512 integrity"))).toBe(true);
    expect(faultsOf(copy(), { ...knownBad, must_fail: [...knownBad.must_fail, "SEC-99.T1 HARM nothing"] })).toContain('known-bad: must_fail "SEC-99.T1 HARM nothing" names 0 registry tests (exactly 1 expected)');
    expect(faultsOf(copy(), { ...knownBad, must_fail: ["SEC-20.T1 TWIN relay send --from an ACTIVE agent delivers"] })).toContain('known-bad: must_fail "SEC-20.T1 TWIN relay send --from an ACTIVE agent delivers" is not a HARM test title');
  });
});
