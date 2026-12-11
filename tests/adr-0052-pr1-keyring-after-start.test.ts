// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Review round 1 (an ASSUMED path leak): "a configured keyring file becomes unreadable after startup; the decryption
 * exception includes its filesystem path". MEASURED here: the keyring is read once (cached by its env signature), so a
 * keyring FILE that becomes unreadable after the first load cannot reach a decryption error, and so no reply. The
 * public-error fix (a fixed message with a ref) is pinned in adr-0052-pr1-idempotent-send.test.ts.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-keyring-after-start-"));
const KEYRING = path.join(DIR, "keyring.json");
fs.writeFileSync(KEYRING, JSON.stringify({ current: "k1", keys: { k1: crypto.randomBytes(32).toString("base64") } }), { mode: 0o600 });
delete process.env.RELAY_ENCRYPTION_KEY;
delete process.env.RELAY_ENCRYPTION_KEYRING;
process.env.RELAY_ENCRYPTION_KEYRING_PATH = KEYRING;

const enc = await import("../src/encryption.js");

afterAll(() => {
  delete process.env.RELAY_ENCRYPTION_KEYRING_PATH;
  enc._resetKeyringCacheForTests();
  fs.rmSync(DIR, { recursive: true, force: true });
});

describe("a keyring file that becomes unreadable after the first load", () => {
  it("decrypting (a good row and a broken one) after the file is gone never names the file's path", () => {
    const good = enc.encryptContent("hello")!;
    expect(enc.decryptContent(good)).toBe("hello"); // loaded once
    fs.rmSync(KEYRING); // the file is gone after start
    expect(enc.decryptContent(good)).toBe("hello"); // still decrypts: the keyring is cached
    const broken = good.split(":")[0] + ":" + good.split(":").slice(1).join("");
    let msg = "";
    try {
      enc.decryptContent(broken);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg, "the broken row still fails").not.toBe("");
    expect(msg).not.toContain(KEYRING);
    expect(msg).not.toContain(DIR);
  });
});
