// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * RED STUB of the timing bars' host-I/O exemption (the FIX replaces this file): every export exists, so the rows fail
 * on their own assertions, never on an import. It exempts nothing and reads nothing.
 */
import type { StallRecord } from "./offcpu-watch.js";

export const HOST_IO_T = 0;
export interface Interval {
  from: number;
  to: number;
}
export interface OffCpuEvidence {
  supported: boolean;
  why?: string;
  records: StallRecord[];
}
export interface HostIoEvidence {
  offcpu: OffCpuEvidence | null;
  countBar: { verdict: string } | { missing: string };
}
export const isRelayDbFile = (_p: string | undefined): boolean => false;
export const readCountBarVerdict = (_env: NodeJS.ProcessEnv = process.env, _read?: (f: string) => string): HostIoEvidence["countBar"] => ({ missing: "RED stub" });
export const hostIoExemption = (_b: Interval, _g: Interval[], _c: number, _ev: HostIoEvidence, _t?: number): { exempt: boolean; why: string } => ({ exempt: false, why: "RED stub" });
