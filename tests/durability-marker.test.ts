// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The durability marker's read and write (src/durability-marker.ts), at their edges:
 * - a FIFO at its name never blocks the boot's read or `relay doctor` (lstat first: not a regular file = present,
 *   never opened);
 * - a link at its name is never read, also where the open cannot refuse links (no O_NOFOLLOW, as on Windows);
 * - a throwing logger cannot make the detached write reject;
 * - what the file says reaches a terminal only without control characters, and capped.
 */
import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync, execFileSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "durability-marker-")));
const DB = path.join(ROOT, "relay.db");
const MARKER = `${DB}.durability-failed.json`;

const marker = await import("../src/durability-marker.js");
const doctor = await import("../src/cli/doctor.js");
const { log } = await import("../src/logger.js");

afterEach(() => {
  vi.restoreAllMocks();
  for (const f of fs.readdirSync(ROOT)) fs.rmSync(path.join(ROOT, f), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const victimRecord = JSON.stringify({ at: "2026-01-01T00:00:00.000Z", code: "sync-lost", message: "planted" });

describe("the durability marker at its edges", () => {
  it.skipIf(process.platform === "win32")("a FIFO at the marker's name: the boot's read and doctor's check both RETURN at once (present), never block (in a child with a deadline)", () => {
    execFileSync("mkfifo", [MARKER]);
    const dist = (rel: string) => JSON.stringify(pathToFileURL(path.join(REPO, "dist", rel)).href);
    const script =
      `Promise.all([import(${dist("durability-marker.js")}), import(${dist("cli/doctor.js")})]).then(([m, d]) => {` +
      `  const r = m.readDurabilityMarker(${JSON.stringify(DB)});` +
      `  m.readDurabilityMarkerAtBoot(${JSON.stringify(DB)});` +
      `  const c = d.checkDurabilityMarker(${JSON.stringify(DB)});` +
      `  process.stdout.write(JSON.stringify({ present: r.present, early: m.durabilityEarlierFailure(), status: c.status }));` +
      `  process.exit(0);` +
      `});`;
    const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
    expect((r.error as NodeJS.ErrnoException | undefined)?.code, "the child did not return within 10 s: a blocking open").toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ present: true, early: true, status: "WARN" });
  });

  it.skipIf(process.platform === "win32")("a LINK at the marker's name is present and never read, even where the open cannot refuse links (no O_NOFOLLOW, as on Windows)", () => {
    const victim = path.join(ROOT, "victim.json");
    fs.writeFileSync(victim, victimRecord);
    fs.symlinkSync(victim, MARKER);
    const real = fs.openSync.bind(fs);
    const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
    vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) =>
      real(p, String(p).includes("durability-failed") && typeof flags === "number" ? flags & ~NOFOLLOW : flags, mode)) as typeof fs.openSync);
    const r = marker.readDurabilityMarker(DB);
    expect(r.present).toBe(true);
    expect((r as { record: unknown }).record, "the link's target was read").toBeNull();
    const c = doctor.checkDurabilityMarker(DB);
    expect(c.status).toBe("WARN");
    expect(c.detail).not.toMatch(/sync thread died|planted/i);
  });

  it("a THROWING logger cannot make the detached marker write reject: it resolves false and leaves no temp", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {
      throw new Error("stderr is gone");
    });
    fs.mkdirSync(MARKER);
    fs.writeFileSync(path.join(MARKER, "occupied"), "x"); // no rename can replace a non-empty directory
    const r = await marker.writeDurabilityMarker(DB, { code: "fsync-failed", message: "the WAL fsync failed" }).then(
      (v) => ({ ok: true, v }),
      (e) => ({ ok: false, e: String(e) }),
    );
    expect(r).toEqual({ ok: true, v: false });
    expect(fs.readdirSync(ROOT).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("what the FILE says reaches a terminal without control characters and capped: the boot's WARN and doctor's row", () => {
    const warns: string[] = [];
    vi.spyOn(log, "warn").mockImplementation((m: unknown) => void warns.push(String(m)));
    fs.writeFileSync(
      MARKER,
      JSON.stringify({ at: "\u001b[2J2026-01-01T00:00:00.000Z", code: "fsync-failed\n[forged] line", message: `\u001b]0;title\u0007${"x".repeat(5_000)}` }),
    );
    marker.readDurabilityMarkerAtBoot(DB);
    const c = doctor.checkDurabilityMarker(DB);
    const lines = warns.filter((w) => w.includes(path.basename(MARKER)));
    expect(lines.length).toBe(1);
    for (const text of [lines[0]!, c.detail]) {
      expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(text.length, "capped").toBeLessThan(2_000);
    }
  });
});
