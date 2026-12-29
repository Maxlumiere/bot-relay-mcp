// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.8 — Dashboard-state decay broadcaster.
 *
 * Periodically computes `deriveDashboardState` for every registered
 * agent and fires `broadcastDashboardEvent({ event: 'agent.status_changed', kind: <new state> })`
 * when the derived state CHANGES between ticks. Pure time-based decay:
 * even when no mutation fires, transitions like `active → waiting →
 * stale → closed` need to surface on the dashboard wire.
 *
 * Architectural calls locked during the v2.8 dashboard state-machine
 * design review:
 *   - HTTP daemon process only (stdio skips it).
 *   - `setInterval` at `RELAY_DECAY_TICK_MS` (default 30s).
 *   - O(N) per tick where N = registered agents; tiny.
 *   - In-process Map<agentName, prevState> for dedup. Lost on restart;
 *     first-tick-after-restart emits a fresh event for every agent.
 *   - Opt-out via `RELAY_DECAY_TICK_DISABLED=1` (test rigs, smoke).
 *
 * The broadcaster takes its dependencies via constructor injection so
 * unit tests inject a fake clock + fake getAgents + fake broadcastFn
 * without monkey-patching globals. The HTTP-side wiring at
 * `src/transport/http.ts` constructs the real instance with the live
 * dependencies.
 */

import {
  deriveDashboardState,
  resolveThresholdsFromEnv,
  type AgentStateInputs,
  type AgentStateThresholds,
  type DashboardAgentState,
} from "./agent-state-machine.js";
import type { DashboardBroadcastResult, DashboardEvent } from "./transport/websocket.js";
import { logAfterSaveError, pushWaitsForSave, saveBeforePush } from "./push-gate.js";

/**
 * Per-agent snapshot the broadcaster needs to derive state. Sourced
 * from the agents table + a pre-computed pending count. Caller is
 * responsible for the COUNT query (broadcaster stays pure-ish — no DB
 * handle here, just data in).
 */
export interface BroadcasterAgentSnapshot {
  /** Agent name — used as entity_id on the broadcast event. */
  name: string;
  /** Observable facts for deriveDashboardState. */
  inputs: AgentStateInputs;
}

export type AgentSnapshotsProvider = () => BroadcasterAgentSnapshot[];
export type BroadcastFn = (evt: DashboardEvent) => DashboardBroadcastResult;

export interface BroadcasterDeps {
  /** Snapshot provider — typically reads from `agents` table + pending-message counts. */
  getAgents: AgentSnapshotsProvider;
  /**
   * Broadcast sink — `broadcastDashboardEvent` from websocket.ts, the SYNCHRONOUS send (never the gated edge one: the
   * tick waits for the save itself, then commits on this answer).
   */
  broadcast: BroadcastFn;
  /**
   * The dashboard's baseline generation (`dashboardBaselineGeneration` from websocket.ts): bumped on every client
   * connect and on every async write error. REQUIRED, so a wiring that forgets it does not compile: when it changes,
   * a screen may show something other than what this broadcaster last queued, so the baseline is void and every
   * CURRENT state is re-sent.
   */
  baselineGeneration: () => number;
  /**
   * Tick interval in ms. Defaults to `RELAY_DECAY_TICK_MS` env (30000).
   * Must be > 0.
   */
  tickIntervalMs?: number;
  /** Thresholds — defaults to env-resolved. */
  thresholds?: AgentStateThresholds;
  /** Clock for transition timestamps. Defaults to Date.now. */
  now?: () => number;
  /**
   * Timer factory. Tests inject a fake to drive ticks without
   * `vi.useFakeTimers()` global pollution.
   */
  scheduler?: {
    setInterval: (cb: () => void, ms: number) => { stop: () => void };
  };
}

/** Default scheduler — real setInterval. */
export function realIntervalScheduler(): NonNullable<BroadcasterDeps["scheduler"]> {
  return {
    setInterval(cb, ms) {
      const handle = setInterval(cb, ms);
      return {
        stop: () => clearInterval(handle),
      };
    },
  };
}

/** Resolve the decay tick interval from env + defaults. */
export function resolveTickIntervalMs(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): number {
  const raw = env.RELAY_DECAY_TICK_MS;
  if (raw === undefined || raw === "") return 30_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 30_000;
  return Math.floor(n);
}

/** Is the broadcaster disabled via env? */
export function isDisabledByEnv(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): boolean {
  return env.RELAY_DECAY_TICK_DISABLED === "1";
}

export class DashboardStateBroadcaster {
  private readonly deps: Required<
    Omit<BroadcasterDeps, "scheduler" | "tickIntervalMs" | "thresholds" | "now">
  > & {
    scheduler: NonNullable<BroadcasterDeps["scheduler"]>;
    tickIntervalMs: number;
    thresholds: AgentStateThresholds;
    now: () => number;
  };
  /**
   * Last broadcasted state per agent. Used to dedup: only fire a
   * broadcast when the derived state actually changes between ticks.
   */
  private readonly lastBroadcastedState: Map<string, DashboardAgentState> = new Map();
  /** The baseline generation the map above was built for; null = none yet. */
  private baselineBuiltFor: number | null = null;
  private handle: { stop: () => void } | null = null;
  /** A tick is waiting for its save (one at a time). */
  private waiting = false;
  /** Bumped by stop(): a tick whose wait ends after a stop sends nothing. */
  private runs = 0;

  constructor(deps: BroadcasterDeps) {
    this.deps = {
      getAgents: deps.getAgents,
      broadcast: deps.broadcast,
      baselineGeneration: deps.baselineGeneration,
      scheduler: deps.scheduler ?? realIntervalScheduler(),
      tickIntervalMs: deps.tickIntervalMs ?? resolveTickIntervalMs(),
      thresholds: deps.thresholds ?? resolveThresholdsFromEnv(),
      now: deps.now ?? (() => Date.now()),
    };
    if (this.deps.tickIntervalMs <= 0) {
      throw new Error(
        `DashboardStateBroadcaster.tickIntervalMs must be > 0, got ${this.deps.tickIntervalMs}`,
      );
    }
  }

  /**
   * Start the periodic tick. No-op if already started. Returns this
   * for fluent chaining at the http.ts wire-up site.
   */
  start(): this {
    if (this.handle !== null) return this;
    this.handle = this.deps.scheduler.setInterval(
      () => this.tick(),
      this.deps.tickIntervalMs,
    );
    return this;
  }

  /** Stop the tick + clear the dedup state. Idempotent. */
  stop(): void {
    this.runs++;
    if (this.handle !== null) {
      this.handle.stop();
      this.handle = null;
    }
    this.lastBroadcastedState.clear();
    this.baselineBuiltFor = null;
  }

  /**
   * Public entrypoint for tests to drive a single tick without timer
   * scheduling. Production callers should `start()` instead.
   */
  tick(): void {
    // One at a time (ruling ff85f056 point 10): RELAY_DECAY_TICK_MS can be shorter than the save's wait. A tick that
    // comes due while one waits does nothing. The flag is held only across saveBeforePush, which never throws and whose
    // wait the barrier bounds (its deadline), so it can never stay set.
    if (this.waiting) return;
    // The generation is taken BEFORE the reads: a client that connects while this tick reads or waits bumps it, so the
    // next tick sees the change and re-sends every current state.
    const generation = this.deps.baselineGeneration();
    const now = this.deps.now();
    const snapshots = this.deps.getAgents();
    // The frame carries a state derived from those reads, so it waits for the save of every commit so far (another
    // process's included), then sends SYNCHRONOUSLY: the baseline is committed on the send's own answer ("queued").
    // A process without a server boot has no barrier: the tick runs at once, as before.
    if (!pushWaitsForSave()) {
      this.commit(generation, now, snapshots);
      return;
    }
    this.waiting = true;
    const run = this.runs;
    void saveBeforePush("dashboard tick")
      .then((gate) => {
        // A failed save sends and commits nothing: the next tick sends the CURRENT state ("latest wins"). A tick
        // stopped during the wait sends nothing.
        if (gate.ok && run === this.runs) this.commit(generation, now, snapshots);
      })
      // Ruling fd9c222c C: an error in commit() (a snapshot that throws) is one log line; the next tick runs.
      .catch((err: unknown) => logAfterSaveError("dashboard tick", err))
      .finally(() => {
        this.waiting = false;
      });
  }

  /** Send each changed state and commit the ones queued (the tick's synchronous half, after its wait). */
  private commit(generation: number, now: number, snapshots: BroadcasterAgentSnapshot[]): void {
    // The baseline generation moved since the map was built: a client connected (its snapshot can differ from what
    // this broadcaster last queued, e.g. a transition that was rate-limited, then reverted), or a queued frame failed
    // in its write callback (it never arrived). Void the map, so this tick re-sends every agent's CURRENT state to
    // every client: the state this tick read.
    if (generation !== this.baselineBuiltFor) {
      this.lastBroadcastedState.clear();
      this.baselineBuiltFor = generation;
    }
    for (const snap of snapshots) {
      const next = deriveDashboardState(snap.inputs, now, this.deps.thresholds);
      const prev = this.lastBroadcastedState.get(snap.name);
      if (prev === next) {
        // No transition — skip the broadcast. The dedup keeps the
        // dashboard wire quiet during steady-state.
        continue;
      }
      // LEVEL-TRIGGERED. The baseline commits a state when its frame is QUEUED (an OPEN client's ws.send() accepted
      // it), or when no client is open (nothing on any screen to go stale; the next connect re-sends it). Any async
      // write error voids it (the baseline generation above), so the next tick re-sends the current state to every
      // client: never lost beyond one tick plus the limiter window. A rate-limited or failed send leaves it
      // uncommitted, so the next tick sends the CURRENT state again (latest wins). Before, it was recorded first, and a
      // transition the limiter dropped was never re-sent: the dashboard kept the old state. That is the `waiting` the
      // macOS CI runs never saw: a new agent first seen 500-1000 ms old (registerAgent stamps last_seen before its
      // bcrypt hashes) gets `active`, then `waiting` inside the 500 ms window
      // (tests/dashboard-transition-stale-first-sight.test.ts).
      let result: DashboardBroadcastResult;
      try {
        result = this.deps.broadcast({
          event: "agent.status_changed",
          entity_id: snap.name,
          ts: new Date(now).toISOString(),
          kind: next,
        });
      } catch {
        // broadcast() is already swallow-and-log via broadcastDashboardEvent; a fake sink that throws is undelivered.
        result = "error";
      }
      if (result === "queued" || result === "no_clients") this.lastBroadcastedState.set(snap.name, next);
    }
  }

  /** Test introspection — return a snapshot of the dedup map. */
  getLastBroadcastedState(): Map<string, DashboardAgentState> {
    return new Map(this.lastBroadcastedState);
  }

  /** Test introspection — running state. */
  isRunning(): boolean {
    return this.handle !== null;
  }
}
