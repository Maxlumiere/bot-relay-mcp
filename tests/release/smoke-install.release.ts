// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The INSTALLED package works, on the versions a user's install resolves (tests/release/global-setup.ts installs it into a
 * clean room and prints them). This is a SMOKE, not a security invariant: it is not in security/invariants.json, and the
 * registry check exempts it by its file name alone (scripts/release-registry.mjs, SMOKE_FILE).
 *
 * It states what the package ships TODAY, so it does not run against the known-bad control, an older package.
 *
 * KNOWN-BAD (RELAY_RELEASE_SELFTEST=1 only: it copies the whole install): one file of an installed dependency is broken in
 * a copy, and the smoke must go red on the door that uses it.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { installed, sandbox, startHttpDaemon, type HttpDaemon } from "./_installed.js";
import { smokeHealth, smokeLegacy, smokeModern, smokeModernRefusal } from "./_smoke.js";

const CONTROL = process.env.RELAY_RELEASE_MODE === "control";
const SELFTEST = process.env.RELAY_RELEASE_SELFTEST === "1" && !CONTROL;

// RUNTIME skips, never describe.skipIf: `vitest list` drops the tests under one, and the registry check refuses it.
describe("the installed package, a user's first minute", () => {
  let d: HttpDaemon;
  beforeAll(async () => {
    if (!CONTROL) d = await startHttpDaemon(sandbox("smoke"));
  });
  beforeEach((ctx) => {
    if (CONTROL) ctx.skip("the control is an older package: this smoke states what ships today");
  });
  afterAll(async () => {
    await d?.stop();
  });

  it("SMOKE it starts, and /health answers with the installed version", async () => {
    await smokeHealth(d, installed().version);
  });
  it("SMOKE the legacy /mcp door: a session, its SSE stream and a tool call", async () => {
    await smokeLegacy(d);
  });
  it("SMOKE the modern /mcp door: a tool call", async () => {
    await smokeModern(d);
  });
  it("SMOKE the modern /mcp door refuses subscriptions cleanly, as documented", async () => {
    await smokeModernRefusal(d);
  });
});

describe("the smoke can fail: a broken install", () => {
  it("SMOKE-SELFTEST one broken file in @hono/node-server turns the legacy round trip red", async (ctx) => {
    if (!SELFTEST) ctx.skip("RELAY_RELEASE_SELFTEST is not set");
    const { pkg, work } = installed();
    const prefix = path.resolve(pkg, "..", "..");
    const broken = path.join(work, "broken-prefix");
    fs.cpSync(prefix, broken, { recursive: true, verbatimSymlinks: true });
    // The file the package's ESM entry names, whatever the version calls it. Its listener now answers an empty 204.
    const dir = path.join(broken, "node_modules", "@hono", "node-server");
    const entry = (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8")) as { exports: Record<string, { import: string | { default: string } }> }).exports["."]!.import;
    const file = path.join(dir, typeof entry === "string" ? entry : entry.default);
    // The real module moves aside; the entry re-exports it, with a listener that answers an empty 204.
    const real = `real-${path.basename(file)}`;
    fs.renameSync(file, path.join(path.dirname(file), real));
    fs.writeFileSync(file, `export * from "./${real}";\nexport const getRequestListener = () => (_req, res) => { res.statusCode = 204; res.end(); };\n`);

    const d = await startHttpDaemon(sandbox("smoke-broken"), { pkg: path.join(broken, "node_modules", "bot-relay-mcp") });
    try {
      await smokeHealth(d, installed().version); // it still starts: only the door is broken
      await expect(smokeLegacy(d)).rejects.toThrow(/^smoke: the legacy \/mcp door: /);
      await smokeModern(d); // the modern door does not use that listener
    } finally {
      await d.stop();
    }
  }, 120_000);
});
