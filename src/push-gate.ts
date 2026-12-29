// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2 (ruling ff85f056, "the common gate"): an effect that leaves the server with NO caller waiting for it (a
 * webhook POST, the board push) waits for the save of everything committed so far before it goes out.
 *
 * - The barrier is requiredBarrier(), the one the answers use: in a process that ran the server boot a missing one
 *   refuses; anywhere else (`relay test`, an in-process server) there is none, and the push goes out as today.
 * - The wait is durable(0): durable() always runs the foreign check and waits for max(seq, the global commitSeq after it)
 *   (src/durable-barrier.ts), so it covers every commit made so far, another process's included. One sync covers every
 *   commit made before it started, so the wider wait costs nothing more than the push's own commit would.
 * - It is called AFTER the reads the push depends on, and only after one await: durable() throws inside an open
 *   transaction, and no transaction spans an await.
 * - A failure drops the push: it is counted, and logged ONCE per episode (from the first failure of a site to its next
 *   success), never once per push: a latched barrier would otherwise log every one.
 * - Ruling e799d2f3 A1: a site is one of THREE fixed names, never with an id, so the counts and the episodes stay
 *   bounded (an outage with many retry rows is one episode and one count). A caller puts its row's or hook's id in a
 *   debug line of its own.
 */
import { DurabilityError, requiredBarrier } from "./durable-barrier.js";
import { log } from "./logger.js";
import { describeError } from "./public-error.js";

/** ok: the push may go out; `deadlineMs` is the barrier's wait bound (null: no barrier, today's behaviour). */
export type PushGate = { ok: true; deadlineMs: number | null } | { ok: false };

/**
 * The push sites: a closed set (ruling e799d2f3 A1). G-c2b (ruling ff85f056 points 9 to 11) adds the dashboard's edge
 * frames, its state tick and the wake-coverage status file.
 */
export type PushSite = "webhook delivery" | "webhook retry" | "board push" | "dashboard frame" | "dashboard tick" | "wake-coverage file";

const drops = new Map<PushSite, number>();
const failing = new Set<PushSite>();

/**
 * Whether a push must wait for the save at all. False only where no barrier exists and none is required (`relay test`,
 * an in-process server): there the caller pushes at once, synchronously, exactly as before ("a process without a server
 * boot behaves as today"). A required barrier that is missing counts as a wait: saveBeforePush then refuses the push.
 */
export function pushWaitsForSave(): boolean {
  try {
    return requiredBarrier() !== null;
  } catch {
    return true;
  }
}

/**
 * Wait for the save of every commit so far before a push from `where`. Never throws, and never waits unbounded: the
 * barrier gives each waiter its own deadline (deadlineMs()), so a caller may hold a "one at a time" flag across it.
 */
export async function saveBeforePush(where: PushSite): Promise<PushGate> {
  // One await first: a caller inside a transaction (impossible after an await) never reaches durable() synchronously.
  await null;
  try {
    const barrier = requiredBarrier();
    if (!barrier) return { ok: true, deadlineMs: null };
    await barrier.durable(0);
    if (failing.delete(where)) {
      quietly(() => log.info(`[durable] ${where}: saves are confirmed again; ${drops.get(where) ?? 0} push(es) dropped so far`));
    }
    return { ok: true, deadlineMs: barrier.deadlineMs() };
  } catch (err) {
    drops.set(where, (drops.get(where) ?? 0) + 1);
    if (!failing.has(where)) {
      failing.add(where);
      const code = err instanceof DurabilityError ? err.code : "unexpected";
      quietly(() =>
        log.warn(`[durable] ${where}: the save was not confirmed (${code}): this push and the next ones are dropped until a save is confirmed again${code === "unexpected" ? `: ${describeError(err)}` : ""}`),
      );
    }
    return { ok: false };
  }
}

/**
 * Ruling e799d2f3 A4: a push dropped AFTER its save was confirmed (a webhook attempt whose save came later than its
 * claim's bound) is counted under its site too, with no episode warning: the save did succeed.
 */
export function countDroppedAfterSave(where: PushSite): void {
  drops.set(where, (drops.get(where) ?? 0) + 1);
}

/** Pushes dropped since this process started, per site (for tests and diagnostics). */
export function pushGateDrops(): Record<string, number> {
  return Object.fromEntries(drops);
}

/** Test seam: forget the counts and episodes. */
export function _resetPushGateForTests(): void {
  drops.clear();
  failing.clear();
}

/**
 * Ruling fd9c222c C: the one log line for an error that reached the END of a push's chain (an edge frame, the state tick,
 * the status write), so the chain never rejects unhandled. The logging itself never throws (quietly).
 */
export function logAfterSaveError(where: PushSite, err: unknown): void {
  quietly(() => log.warn(`[durable] ${where}: an error after the save; this one is dropped, the next one runs: ${describeError(err)}`));
}

function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    /* the logger failed: the push decision stands */
  }
}
