// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * An EMPTY value under a keyring: its ciphertext is the GCM tag alone (16 bytes, no ciphertext bytes). It must open
 * again: a task completed with `result: ""` is accepted, so a reader that refused a tag-only value would make every
 * read of that task throw. Shorter payloads, and a tag-only value whose tag is wrong, are still refused.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";

const ROOT = path.join(os.tmpdir(), "bot-relay-empty-value-" + process.pid);
const DB_PATH = path.join(ROOT, "relay.db");
const K1 = crypto.randomBytes(32).toString("base64");

async function resetEnc(): Promise<void> {
  const { _resetKeyringCacheForTests } = await import("../src/encryption.js");
  _resetKeyringCacheForTests();
}

beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  process.env.RELAY_DB_PATH = DB_PATH;
  for (const k of ["RELAY_AGENT_TOKEN", "RELAY_AGENT_NAME", "RELAY_AGENT_ROLE", "RELAY_AGENT_CAPABILITIES", "RELAY_ENCRYPTION_KEYRING_PATH", "RELAY_ENCRYPTION_KEY", "RELAY_ENCRYPTION_LEGACY_KEY_ID", "RELAY_LAZY_REENCRYPT"]) delete process.env[k];
  process.env.RELAY_ENCRYPTION_KEYRING = JSON.stringify({ current: "k1", keys: { k1: K1 } });
  const { closeDb } = await import("../src/db.js");
  closeDb();
  await resetEnc();
});

afterEach(async () => {
  const { closeDb } = await import("../src/db.js");
  closeDb();
  delete process.env.RELAY_ENCRYPTION_KEYRING;
  await resetEnc();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

/** A v2 envelope under k1 with this IV and payload. */
const envelope = (iv: Buffer, payload: Buffer) => `enc:k1:${iv.toString("base64")}:${payload.toString("base64")}`;

describe("an empty value under a keyring opens again", () => {
  it("encrypt and open \"\": the envelope is the tag alone, and it opens to \"\"", async () => {
    const { encryptContent, decryptContent } = await import("../src/encryption.js");
    const stored = encryptContent("");
    expect(stored.startsWith("enc:k1:"), "precondition: encrypted under k1").toBe(true);
    expect(Buffer.from(stored.split(":")[3]!, "base64").length, "precondition: the payload is the 16-byte tag alone").toBe(16);
    expect(decryptContent(stored)).toBe("");
  });

  it("a task completed with result \"\": get_task and the task list read it, and its result is \"\"", async () => {
    const db = await import("../src/db.js");
    await db.initializeDb();
    db.registerAgent("ev-boss", "r", []);
    db.registerAgent("ev-worker", "r", []);
    const t = db.postTask("ev-boss", "ev-worker", "a task", "do it", "normal");
    db.updateTask(t.id, "ev-worker", "accept");
    db.updateTask(t.id, "ev-worker", "complete", "");
    const raw = db.getDb().prepare("SELECT result FROM tasks WHERE id = ?").get(t.id) as { result: string | null };
    expect(raw.result?.startsWith("enc:k1:"), `precondition: the empty result is stored encrypted (${raw.result})`).toBe(true);
    expect(db.getTask(t.id)?.result).toBe("");
    expect(db.getTasks("ev-worker", "assigned", "all", 10).find((x: { id: string }) => x.id === t.id)?.result).toBe("");
  });

  it("KNOWN-BAD: a payload of 15 bytes (shorter than the tag) is still refused", async () => {
    const { decryptContent } = await import("../src/encryption.js");
    expect(() => decryptContent(envelope(crypto.randomBytes(12), crypto.randomBytes(15)))).toThrow(/Malformed ciphertext: bad iv or payload length/);
  });

  it("KNOWN-BAD: a tag-only value whose tag is wrong is still refused", async () => {
    const { encryptContent, decryptContent } = await import("../src/encryption.js");
    const good = encryptContent("");
    const [, , ivB64, payloadB64] = good.split(":");
    const tag = Buffer.from(payloadB64!, "base64");
    tag[0] = tag[0]! ^ 0xff;
    expect(() => decryptContent(envelope(Buffer.from(ivB64!, "base64"), tag))).toThrow();
    expect(() => decryptContent(envelope(Buffer.from(ivB64!, "base64"), tag))).not.toThrow(/Malformed/);
  });
});
