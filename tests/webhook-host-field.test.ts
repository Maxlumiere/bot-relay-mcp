// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A webhook is named by its id and its HOST: in the answers of register_webhook and list_webhooks (`url_host`), in the
 * log lines, and in the errors of a redirect. For many services the rest of the address is the credential, so it goes
 * to the receiver, to the database, and to the authenticated dashboard, and nowhere else.
 *
 * Every address below carries made-up secrets in its userinfo, path and query. A row fails on any 6 characters in a row
 * of one of them, so a shortened address fails too.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wh-host-")));
process.env.RELAY_DB_PATH = path.join(DIR, "relay.db");
process.env.RELAY_CONFIG_PATH = path.join(DIR, "none.json");
process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";
for (const k of ["RELAY_AGENT_TOKEN", "RELAY_AGENT_NAME", "RELAY_AGENT_ROLE", "RELAY_AGENT_CAPABILITIES", "RELAY_ENCRYPTION_KEY", "RELAY_HTTP_SECRET", "RELAY_ALLOW_LEGACY"]) delete process.env[k];
const DASHBOARD_SECRET = "synthetic-dashboard-secret-0123456789abcdef";
process.env.RELAY_DASHBOARD_SECRET = DASHBOARD_SECRET;

const { handleRegisterWebhook, handleListWebhooks } = await import("../src/tools/webhooks.js");
const { deliverPinnedPost } = await import("../src/webhook-delivery.js");
const { _setWebhookDnsLookupForTests } = await import("../src/url-safety.js");
const { fireWebhooks, processDueWebhookRetries } = await import("../src/webhooks.js");
const { startHttpServer } = await import("../src/transport/http.js");
const { createServer } = await import("../src/server.js");
const db = await import("../src/db.js");

const SECRETS = ["uSeRqQzZyY", "pAsSwWxXvV", "PaThKkJjHhGg", "QuErYmMnNoOp", "LoCaTiOnRrSs"] as const;
const [USER, PASS, PATH_, QUERY, LOCATION] = SECRETS;
const address = (hostAndPort: string) => `http://${USER}:${PASS}@${hostAndPort}/services/${PATH_}?key=${QUERY}`;

/** Every 6 characters in a row of a secret that `text` holds. */
function pieces(text: string): string[] {
  const found: string[] = [];
  for (const s of SECRETS) for (let i = 0; i + 6 <= s.length; i++) if (text.includes(s.slice(i, i + 6))) found.push(s.slice(i, i + 6));
  return found;
}
const answer = (r: { content: Array<{ text: string }> }) => ({ text: r.content[0].text, json: JSON.parse(r.content[0].text) });

const servers: http.Server[] = [];
async function serve(handler: http.RequestListener): Promise<number> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return (s.address() as AddressInfo).port;
}
/** A port nothing listens on: it was just given back. */
async function closedPort(): Promise<number> {
  const port = await serve(() => undefined);
  await new Promise<void>((ok) => servers.pop()!.close(() => ok()));
  return port;
}

beforeAll(() => db.initializeDb());
afterEach(async () => {
  vi.restoreAllMocks();
  _setWebhookDnsLookupForTests(null);
  process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";
  delete process.env.RELAY_LOG_LEVEL;
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((ok) => s.close(() => ok()));
  }
  db.getDb().prepare("DELETE FROM webhook_delivery_log").run();
  db.getDb().prepare("DELETE FROM webhook_subscriptions").run();
});
afterAll(() => {
  db.closeDb();
  fs.rmSync(DIR, { recursive: true, force: true });
});

describe("the tools' answers", () => {
  it("register_webhook: url_host, and no url", async () => {
    const r = answer(await handleRegisterWebhook({ url: address("127.0.0.1:9"), event: "message.sent" }));
    expect(r.json).toMatchObject({ success: true, url_host: "127.0.0.1", event: "message.sent", has_secret: false });
    expect(r.json).not.toHaveProperty("url");
    expect(pieces(r.text)).toEqual([]);
  });
  it("register_webhook, refused: url_host, the reason, and no url", async () => {
    delete process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS;
    const r = answer(await handleRegisterWebhook({ url: address("169.254.169.254"), event: "message.sent" }));
    expect(r.json).toMatchObject({ success: false, url_host: "169.254.169.254" });
    expect(r.json.error).toMatch(/Webhook URL rejected: .*blocked range/);
    expect(r.json).not.toHaveProperty("url");
    expect(pieces(r.text)).toEqual([]);
  });
  it("register_webhook, refused because it does not parse: url_host is null", async () => {
    const r = answer(await handleRegisterWebhook({ url: `http://[${PATH_}`, event: "message.sent" }));
    expect(r.json).toMatchObject({ success: false, url_host: null });
    expect(pieces(r.text)).toEqual([]);
  });
  it("list_webhooks: url_host in place of url, the rest unchanged", async () => {
    db.registerWebhook(address("127.0.0.1:9"), "message.sent", "some-agent", "synthetic-hmac");
    const r = answer(handleListWebhooks());
    expect(Object.keys(r.json.webhooks[0]).sort()).toEqual(["created_at", "event", "filter", "has_secret", "id", "url_host"]);
    expect(r.json.webhooks[0]).toMatchObject({ url_host: "127.0.0.1", filter: "some-agent", has_secret: true });
    expect(pieces(r.text)).toEqual([]);
  });

  it("the tools' descriptions name url_host, and who may call them", async () => {
    const [mine, theirs] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await server.connect(theirs);
    const client = new Client({ name: "webhook-host-field", version: "0" }, { capabilities: {} });
    await client.connect(mine);
    try {
      const { tools } = await client.listTools();
      const text = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
      for (const name of ["register_webhook", "list_webhooks"]) {
        expect(text(name), name).toMatch(/Returns: `[^`]*\burl_host\b/);
        expect(text(name), name).not.toMatch(/Returns: `[^`]*\burl\b/);
      }
      for (const name of ["list_webhooks", "delete_webhook"]) expect(text(name), name).toMatch(/Auth: [^.]*`webhooks` capability/);
      expect(text("list_webhooks")).not.toMatch(/any registered agent/);
      expect(text("delete_webhook")).not.toMatch(/registrant/);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("the log lines, debug lines included: the webhook's id and its host", () => {
  /** Everything written to stderr from here on. */
  const stderr = () => {
    process.env.RELAY_LOG_LEVEL = "debug";
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string | Uint8Array) => {
      lines.push(String(s));
      return true;
    }) as typeof process.stderr.write);
    return lines;
  };
  const rows = () => db.getDb().prepare("SELECT status_code, error, terminal_status, claimed_at FROM webhook_delivery_log").all() as Array<{ status_code: number | null; error: string | null; terminal_status: string | null; claimed_at: string | null }>;
  /** The attempt has written its outcome: the row is no longer claimed. */
  const settled = (test: (r: ReturnType<typeof rows>[number]) => boolean) => vi.waitFor(() => expect(rows().some((r) => r.claimed_at === null && test(r))).toBe(true), 10_000);
  const makeDue = () => db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z', claimed_at = NULL, claim_expires_at = NULL, error = NULL").run();
  const fire = () => fireWebhooks("message.sent", "from-a", "to-b", { message_id: "m1" });
  /** Each line that matches is there, and names the id and the host; no line holds a piece of the address. */
  const check = (lines: string[], id: string, host: string, wanted: RegExp[]) => {
    for (const w of wanted) {
      const hit = lines.filter((l) => w.test(l));
      expect(hit.length, `a line like ${w}\n${lines.join("")}`).toBeGreaterThan(0);
      for (const l of hit) {
        expect(l).toContain(id);
        expect(l).toContain(host);
      }
    }
    expect(pieces(lines.join(""))).toEqual([]);
  };

  it("a first attempt and a retry that cannot connect", async () => {
    const hook = db.registerWebhook(address(`127.0.0.1:${await closedPort()}`), "message.sent");
    const lines = stderr();
    fire();
    await settled((r) => r.error !== null);
    makeDue();
    processDueWebhookRetries();
    await settled((r) => r.error !== null);
    check(lines, hook.id, "127.0.0.1", [/\[webhook\] fire /, /\[webhook\] delivery error /, /\[webhook-retry\] log=.* error: /]);
  }, 30_000);

  it("a retry that is delivered", async () => {
    let fail = true;
    const port = await serve((req, res) => {
      req.resume();
      res.statusCode = fail ? 500 : 200;
      res.end();
    });
    const hook = db.registerWebhook(address(`127.0.0.1:${port}`), "message.sent");
    const lines = stderr();
    fire();
    await settled((r) => r.status_code === 500);
    fail = false;
    makeDue();
    processDueWebhookRetries();
    await settled((r) => r.terminal_status === "delivered");
    check(lines, hook.id, "127.0.0.1", [/\[webhook-retry\] log=.*\(delivered\)/]);
  }, 30_000);

  it("the host now resolves to a blocked address: at the first attempt, and on a retry", async () => {
    delete process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS;
    _setWebhookDnsLookupForTests(async () => [{ address: "169.254.169.254" }]);
    const hook = db.registerWebhook(address("hooks.example.test"), "message.sent");
    const lines = stderr();
    fire();
    await settled((r) => r.terminal_status === "failed");
    db.getDb().prepare("UPDATE webhook_delivery_log SET terminal_status = NULL, retry_count = 1").run();
    makeDue();
    processDueWebhookRetries();
    await settled((r) => r.terminal_status === "failed");
    check(lines, hook.id, "hooks.example.test", [/refusal at fire time/, /refusal on retry/]);
  }, 30_000);
});

describe("the errors of a redirect", () => {
  const post = async (location: (port: number) => string) => {
    let port = 0;
    port = await serve((req, res) => {
      req.resume();
      res.writeHead(302, { Location: location(port) });
      res.end();
    });
    return deliverPinnedPost({ url: address(`127.0.0.1:${port}`), pinnedIp: "127.0.0.1", headers: {}, body: "{}", timeoutMs: 5_000 });
  };
  it("too many redirects: said without the start address", async () => {
    const r = await post((port) => `http://127.0.0.1:${port}/${LOCATION}`);
    expect(r.error).toMatch(/^too many redirects \(> 5\)$/);
  });
  it("a refused redirect: the hop, the host and the reason", async () => {
    delete process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS;
    const r = await post(() => `http://${USER}:${PASS}@169.254.169.254/${LOCATION}?key=${QUERY}`);
    expect(r.error).toMatch(/^redirect refused \(hop 1 → 169\.254\.169\.254\): .*blocked range/);
    expect(pieces(r.error!)).toEqual([]);
  });
  it("a Location that does not parse: neither the header nor the parser's words", async () => {
    const r = await post(() => `http://[${LOCATION}`);
    expect(r.error).toBe("invalid Location header");
  });
});

describe("KNOWN-GOOD: where the whole address still goes", () => {
  it("the POST reaches the full path and query", async () => {
    const seen: string[] = [];
    const port = await serve((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      req.resume();
      res.end();
    });
    await handleRegisterWebhook({ url: address(`127.0.0.1:${port}`), event: "message.sent" });
    fireWebhooks("message.sent", "from-a", "to-b", { message_id: "m2" });
    await vi.waitFor(() => expect(seen).toEqual([`POST /services/${PATH_}?key=${QUERY}`]), 10_000);
    await vi.waitFor(() => expect(db.getDb().prepare("SELECT terminal_status FROM webhook_delivery_log").pluck().all()).toEqual(["delivered"]), 10_000);
  }, 30_000);

  it("the dashboard shows it to an authenticated caller", async () => {
    db.registerWebhook(address("127.0.0.1:9"), "message.sent");
    const server = startHttpServer(0, "127.0.0.1");
    servers.push(server);
    if (!server.listening) await new Promise((ok) => server.once("listening", ok));
    const { port } = server.address() as AddressInfo;
    const snapshot = (headers: http.OutgoingHttpHeaders) =>
      new Promise<{ webhooks: Array<Record<string, unknown>> }>((ok, bad) =>
        http
          .get({ host: "127.0.0.1", port, path: "/api/snapshot", headers }, (res) => {
            let body = "";
            res.on("data", (d) => (body += d));
            res.on("end", () => ok(JSON.parse(body)));
          })
          .on("error", bad),
      );
    const authed = await snapshot({ Authorization: `Bearer ${DASHBOARD_SECRET}` });
    expect(authed.webhooks[0].url).toBe(address("127.0.0.1:9"));
  });
});
