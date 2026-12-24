// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Is the owner-peek listener's port closed on the LAN address? The peek listener binds 127.0.0.1 only; the daemon's main
 * listener binds the LAN address on a port of its own. The kernel may hand both the same port NUMBER.
 */
export interface LanPortAnswer {
  ok: boolean;
  /** What answered, and both ports: printed by the caller, pass or fail. */
  line: string;
}

export async function lanPortAnswer(o: { lan: string; peekPort: number; mainPort: number; timeoutMs?: number }): Promise<LanPortAnswer> {
  const off = await fetch(`http://${o.lan}:${o.peekPort}/owner/v1/peek`, { method: "POST", body: "{}", signal: AbortSignal.timeout(o.timeoutMs ?? 5_000) }).then((x) => x.status, () => "refused");
  return { ok: off === "refused", line: `${off}` };
}
