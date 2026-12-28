// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR2: the ONE builder of what an unauthenticated caller may learn about this relay. It is served by
 * `GET /health`, and by the `health_check` TOOL to an HTTP caller without a valid agent token (G1), so the two key sets
 * cannot drift. It carries no path, count, name or local identity: status, build identity, and booleans or enums.
 * tests/adr-0052-pr2-health-no-mint-fault.test.ts pins the key set exactly, for both.
 */
import { markersEnabled } from "./filesystem-marker.js";
import { LOADED_BUILD } from "./loaded-build.js";
import { mintMode } from "./mint-gate.js";
import { PROTOCOL_VERSION } from "./protocol.js";
import { RESOLVER_REVISION } from "./resolve-instance.js";
import { VERSION } from "./version.js";
import { checkpointHealth } from "./checkpoint-worker.js";
import { getProcessBarrier } from "./durable-barrier.js";
import { durabilityEarlierFailure } from "./durability-marker.js";

export function publicHealthFields(opts: { transport: "http" | "stdio"; authRequired: boolean }) {
  return {
    status: "ok" as const,
    version: VERSION,
    protocol_version: PROTOCOL_VERSION,
    // ADR-0048 PR D: Tether bundles this resolver and compares this value to its own.
    resolver_revision: RESOLVER_REVISION,
    // ADR-0047: the build the process LOADED (fixed at load, never re-read from disk).
    build: LOADED_BUILD,
    transport: opts.transport,
    auth_required: opts.authRequired,
    // PR-D (Q1, Q5): whether creating a NEW agent name over HTTP needs the registration secret. Anything but "secret"
    // is a deploy-check FAIL; "open-dev" is RELAY_ALLOW_OPEN_MINT=1 (loopback only). ADR-0052 PR2: WHY it is unusable
    // (a path, and a uid, mode or SID) is never here, from any peer. `relay doctor` names it.
    mint: mintMode(),
    // v2.15.2 — MONOTONIC process uptime (process.uptime(), NOT Date.now wall-clock, which can jump on clock
    // adjustments). A Tether health-poll uses it as a silent-death detector: a decrease across polls means the daemon
    // restarted under a still-open connection. The detector MUST compare with a STRICT `<`: uptime is non-decreasing
    // within one process, so `<=` would false-trigger on two equal readings.
    uptime_seconds: Math.floor(process.uptime()),
    // The daemon's outbox tail is the SOLE writer of wake markers, so this process is the only thing that can answer
    // "will markers actually be written?". `relay watch` reads it to assert the wake path END TO END instead of
    // echoing its own env. Reachability alone is not proof; this field is what makes the assertion honest.
    filesystem_markers: markersEnabled(),
    // ADR-0056 §2.4: where this process's WAL checkpoints run, an enum: "worker" (off the main thread), "starved" (the
    // worker ran, but a reader kept the WAL from being backfilled within the last 10 minutes), "main-thread" (no worker:
    // SQLite's own autocheckpoint, on the loop; wasm, a refused start, or a restart in progress). `relay doctor` reads it.
    checkpoints: checkpointHealth(),
    // ADR-0056 §2.7, PR-G follow-up d (ruling aaddeb4d 2 d): the durability barrier's state, an enum: "ok",
    // "unavailable" (every sync slot overdue; it can recover), "failed" (latched until a restart), "closed",
    // "not-applicable" (wasm), or "missing" (a server process with no barrier). `status` stays "ok" and the code 200
    // whatever it says, so no supervisor restarts the daemon in a loop; `relay doctor` judges it.
    durability: getProcessBarrier()?.state() ?? "missing",
    // Whether a previous run left the durability marker beside the DB, as read at this process's boot. A boolean only:
    // the time, the code and the file are for `relay doctor` and the boot's log.
    durability_earlier_failure: durabilityEarlierFailure(),
  };
}
