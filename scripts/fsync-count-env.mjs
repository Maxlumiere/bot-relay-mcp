// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The environments scripts/run-timing-bars.mjs gives its two steps: the fsync-count bar, then the latency bars. Pure
 * (tests/host-io-exemption.test.ts pins it). The count bar's verdict reaches the latency bars ONLY through this.
 */

/** Every variable that carries a count verdict to the latency bars. */
export const COUNT_VERDICT_KEYS = ["RELAY_FSYNC_COUNT_VERDICT", "RELAY_FSYNC_COUNT_NONCE", "RELAY_FSYNC_COUNT_HEAD"];

/**
 * @param {Record<string, string | undefined>} parent the runner's own environment
 * @param {{ ran: boolean; verdictFile: string; nonce: string; head: string }} o
 * @returns {{ countEnv: Record<string, string | undefined>; barsEnv: Record<string, string | undefined> }}
 */
export function stepEnvs(parent, o) {
  // Review R1 B3: nothing a parent exported can carry a verdict into either step.
  const clean = { ...parent };
  for (const k of COUNT_VERDICT_KEYS) delete clean[k];
  const verdict = { RELAY_FSYNC_COUNT_VERDICT: o.verdictFile, RELAY_FSYNC_COUNT_NONCE: o.nonce, RELAY_FSYNC_COUNT_HEAD: o.head };
  const countEnv = { ...clean, ...verdict };
  const barsEnv = { ...clean, RELAY_TIMING_BARS: "1", ...(o.ran ? verdict : {}) };
  return { countEnv, barsEnv };
}
