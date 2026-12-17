// bot-relay-mcp — Tether for VSCode
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT

/**
 * v0.1.1 — extension-local vitest config.
 *
 * Without this, vitest walks up the tree and finds the root project's
 * `vitest.config.ts` whose `include: ["tests/**\/*.test.ts"]` excludes
 * our extension-local unit tests at `src/*.test.ts`. The root project's
 * gate runs the drift-guard tests at `tests/v2-6-tether-transport-diagnostics.test.ts`;
 * this config exists so `cd extensions/vscode && npm run test:unit` can
 * pick up `transport-diagnostics.test.ts` (and any future helper unit
 * tests) without touching the root config.
 */
// The repo's shared base (architect 621856a0): a private HOME and port 1, the operator tripwire, and a
// run guard that fails the run on any recorded violation. Some of these tests resolve ~/.bot-relay
// paths (the token vault): they must never resolve the operator's.
import { withOperatorTripwire } from "../../tests/_setup/vitest-tripwire-base.mjs";

export default withOperatorTripwire({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["node_modules/**", "out/**"],
    // v2.15.2 — the VSIX-contents guards (v0-1-4-vsix-contents) shell out to
    // `vsce ls` / `vsce package` via spawnSync (their OWN spawn timeout is
    // 30–60s). vitest's default 5s PER-TEST timeout aborts `vsce package`
    // before it returns on a cold CI runner (observed: V11 timed out at 5000ms
    // on Node 20 while Node 22 squeaked under). Raise the per-test timeout ABOVE
    // the heaviest spawn budget so those subprocess tests get their full window;
    // the ~230 pure-logic tests still finish in milliseconds.
    testTimeout: 90_000,
    hookTimeout: 90_000,
    // The test FILES run one at a time. `vsce package` / `vsce ls` run "vscode:prepublish", whose bundle step deletes
    // out/ before writing it again (esbuild.config.mjs cleanOutDir): run beside another vsce run, or beside a test
    // reading out/extension.js, it deleted the file mid-use (CI: ENOENT on out/extension.js). src/vsce-serial.test.ts
    // names the files that run vsce or read out/, and fails if they could run in parallel.
    fileParallelism: false,
  },
});
