// Tether for bot-relay-mcp (VSCode)
// SPDX-License-Identifier: MIT
//
// A path setting of the relay that is not a full path (RELAY_HOME, RELAY_DB_PATH, RELAY_CONFIG_PATH,
// RELAY_ENCRYPTION_KEYRING_PATH) stops Tether's connection and its spawn, and the reason is shown.
//
// Drives the SHIPPED activate(), connect(), promptForAgentSpec() and AgentManager against a real local HTTP server.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type * as vscodeTypes from "vscode";

const errors: string[] = [];
const statusTexts: string[] = [];
const logs: string[] = [];
const terminals: string[] = [];
const disposed: string[] = [];
/** What the user types, in order; past the end every box is cancelled. */
const answers: string[] = [];
const commands = new Map<string, () => unknown>();
let inputBoxes = 0;
const settings: Record<string, unknown> = {};

vi.mock("vscode", () => {
  const disposable = () => ({ dispose: () => undefined });
  return {
    window: {
      showWarningMessage: () => Promise.resolve(undefined),
      showInformationMessage: () => Promise.resolve(undefined),
      showErrorMessage: (m: string) => {
        errors.push(m);
        return Promise.resolve(undefined);
      },
      showInputBox: () => {
        inputBoxes++;
        return Promise.resolve(answers.shift());
      },
      createOutputChannel: () => ({ appendLine: (l: string) => logs.push(l), dispose: () => undefined, show: () => undefined }),
      createStatusBarItem: () => ({
        show: () => undefined,
        hide: () => undefined,
        dispose: () => undefined,
        set text(t: string) {
          statusTexts.push(t);
        },
        get text() {
          return statusTexts[statusTexts.length - 1] ?? "";
        },
      }),
      createTerminal: (o: { name: string }) => {
        terminals.push(o.name);
        return { name: o.name, show: () => undefined, sendText: () => undefined, dispose: () => disposed.push(o.name) };
      },
      onDidCloseTerminal: disposable,
      onDidOpenTerminal: disposable,
      onDidChangeActiveTerminal: disposable,
      terminals: [],
    },
    workspace: { getConfiguration: () => ({ get: (k: string) => settings[k], update: () => Promise.resolve() }), onDidChangeConfiguration: disposable },
    commands: {
      registerCommand: (name: string, fn: () => unknown) => {
        commands.set(name, fn);
        return { dispose: () => undefined };
      },
    },
    extensions: { getExtension: () => undefined },
    env: { openExternal: () => Promise.resolve(true) },
    Uri: { parse: (s: string) => s },
    ThemeColor: class {},
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Beside: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  };
});

const { activate, deactivate, connect, promptForAgentSpec } = await import("./extension.js");
const { AgentManager } = await import("./agent-manager.js");
const { RestartPolicy } = await import("./restart-policy.js");

const NAMES = ["RELAY_HOME", "RELAY_DB_PATH", "RELAY_CONFIG_PATH", "RELAY_ENCRYPTION_KEYRING_PATH"] as const;
const OTHERS = ["RELAY_INSTANCE_ID", "RELAY_AGENT_NAME", "RELAY_AGENT_TOKEN", "RELAY_HTTP_HOST", "RELAY_HTTP_PORT"];
const REL = "some-folder/relay-thing";
const ABS = process.platform === "win32" ? "C:\\synthetic\\relay-thing" : "/synthetic/relay-thing";
const saved: Record<string, string | undefined> = {};

let server: http.Server;
let endpoint = "";
const hits: string[] = [];
/** true: the server accepts Tether and holds its event stream open. false: it answers 401. */
let accepts = false;
const streams = new Set<http.ServerResponse>();
/** Every inbox Tether subscribed to. */
const subscribed: string[] = [];

/** The least of a relay that a Tether connection needs. */
function accept(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (req.method === "GET" && req.url === "/mcp") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
    streams.add(res);
    res.on("close", () => streams.delete(res));
    return;
  }
  let body = "";
  req.on("data", (d: Buffer) => (body += d));
  req.on("end", () => {
    const m = (body ? JSON.parse(body) : {}) as { id?: number; method?: string; params?: { protocolVersion?: string; uri?: string } };
    if (m.id === undefined) return void res.writeHead(202).end();
    if (m.method === "resources/subscribe") subscribed.push(m.params!.uri!);
    const snapshot = JSON.stringify({ agent_name: "watched", pending_count: 0, total_messages_count: 0, last_seq: 0 });
    const result =
      m.method === "initialize"
        ? { protocolVersion: m.params?.protocolVersion, capabilities: { resources: { subscribe: true }, tools: {} }, serverInfo: { name: "stand-in", version: "0" } }
        : m.method === "resources/read"
          ? { contents: [{ uri: m.params?.uri, mimeType: "application/json", text: snapshot }] }
          : m.method === "tools/call"
            ? { content: [{ type: "text", text: "{}" }] }
            : {};
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "synthetic-session" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  });
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (accepts) return accept(req, res);
    res.writeHead(401, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  for (const k of [...NAMES, ...OTHERS]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  for (const a of [errors, statusTexts, logs, terminals, disposed, answers, subscribed, hits]) a.length = 0;
  commands.clear();
  inputBoxes = 0;
  accepts = false;
  for (const k of Object.keys(settings)) delete settings[k];
});
afterEach(async () => {
  await deactivate();
  for (const k of [...NAMES, ...OTHERS]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const cfg = () => ({ endpoint, agentName: "watched", agentToken: "stored-token-0000000000", autoInjectInbox: false, notificationLevel: "none" as const });
const settle = () => new Promise((r) => setTimeout(r, 150));

function context(): vscodeTypes.ExtensionContext {
  return {
    subscriptions: [],
    secrets: { get: () => Promise.resolve("stored-token-0000000000"), store: () => Promise.resolve(), delete: () => Promise.resolve() },
    globalState: { get: () => undefined, update: () => Promise.resolve() },
    globalStorageUri: undefined,
  } as unknown as vscodeTypes.ExtensionContext;
}

describe("a path setting that is not a full path stops the connection", () => {
  it.each(NAMES)("%s: no request leaves Tether, and the reason is shown", async (name) => {
    process.env[name] = REL;
    await connect(cfg()).catch(() => undefined);
    await settle();
    expect(hits).toEqual([]);
    expect(errors.join("\n")).toContain(name);
    expect(errors.join("\n")).toContain("not an absolute path");
  });

  it("two of them: both named", async () => {
    process.env.RELAY_HOME = REL;
    process.env.RELAY_CONFIG_PATH = REL;
    await connect(cfg()).catch(() => undefined);
    expect(errors.join("\n")).toMatch(/RELAY_HOME[\s\S]*RELAY_CONFIG_PATH/);
  });

  it("KNOWN-GOOD: full paths: Tether asks the relay", async () => {
    for (const n of NAMES) process.env[n] = ABS;
    await connect(cfg()).catch(() => undefined);
    await settle();
    expect(hits).toContain("POST /mcp");
    expect(errors.join("\n")).not.toContain("not an absolute path");
  });

  it("the SHIPPED activate() and Reconnect: no request and no retry is scheduled; the status bar says stopped", async () => {
    process.env.RELAY_DB_PATH = REL;
    Object.assign(settings, { endpoint, agentName: "watched" });
    await activate(context());
    await Promise.resolve(commands.get("botRelayTether.reconnect")!()).catch(() => undefined);
    await settle();
    expect(hits).toEqual([]);
    expect(logs.join("\n")).toContain("RELAY_DB_PATH");
    expect(logs.join("\n")).not.toMatch(/reconnecting in/);
    expect(statusTexts[statusTexts.length - 1]).toMatch(/stopped/);
  });
});

describe("a path setting that is not a full path: the token vault is not read", () => {
  /** How often the SHIPPED activate() and Reconnect open the agent's token file. */
  const vaultReads = async (env: Record<string, string>): Promise<number> => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tether-stop-vault-")));
    const tokenFile = path.join(dir, "agents", "watched.token");
    fs.mkdirSync(path.dirname(tokenFile));
    fs.writeFileSync(path.join(dir, "relay.db"), "");
    fs.writeFileSync(tokenFile, "synthetic-token-000000");
    const reads = vi.spyOn(fs, "readFileSync");
    try {
      Object.assign(process.env, { RELAY_DB_PATH: path.join(dir, "relay.db"), ...env });
      Object.assign(settings, { endpoint, agentName: "watched" });
      await activate(context());
      await Promise.resolve(commands.get("botRelayTether.reconnect")!()).catch(() => undefined);
      await settle();
      return reads.mock.calls.filter(([f]) => f === tokenFile).length;
    } finally {
      reads.mockRestore();
      await deactivate();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  it.each(["RELAY_ENCRYPTION_KEYRING_PATH", "RELAY_CONFIG_PATH"])("%s alone: the token file is never opened, at the start or by Reconnect", async (name) => {
    expect(await vaultReads({ [name]: REL })).toBe(0);
    expect(logs.join("\n")).toContain(name);
  });
  it("KNOWN-GOOD: a full path: it is opened", async () => {
    expect(await vaultReads({ RELAY_CONFIG_PATH: ABS })).toBeGreaterThan(0);
  });
});

describe("a path setting that stops being a full path while Tether is connected", () => {
  const bar = () => statusTexts[statusTexts.length - 1] ?? "";
  const reconnect = () => Promise.resolve(commands.get("botRelayTether.reconnect")!());
  const events = () => logs.filter((l) => l.includes("event: ")).length;
  /** The relay says the inbox changed, on this stream. */
  const notify = (s: http.ServerResponse) => {
    if (s.writable) s.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: subscribed[0] } })}\n\n`);
  };
  /** The SHIPPED activate(), connected; a mail notification is seen to arrive. */
  const connected = async (): Promise<http.ServerResponse> => {
    accepts = true;
    Object.assign(settings, { endpoint, agentName: "watched" });
    await activate(context());
    await vi.waitFor(() => expect(streams.size).toBe(1), 5_000);
    const stream = [...streams][0];
    notify(stream);
    await vi.waitFor(() => expect(events()).toBe(1), 5_000);
    expect(bar()).not.toMatch(/stopped/);
    return stream;
  };

  it("Reconnect: the old connection is closed, a later notification is not heard, the status bar says stopped", async () => {
    const stream = await connected();
    process.env.RELAY_CONFIG_PATH = REL;
    await reconnect();
    notify(stream);
    await settle();
    expect(events()).toBe(1);
    expect(streams.size).toBe(0);
    expect(bar()).toMatch(/stopped/);
  }, 20_000);

  it("an automatic retry: no `healthy` line, no further retry, the status bar stays at stopped", async () => {
    const stream = await connected();
    process.env.RELAY_CONFIG_PATH = REL;
    stream.destroy();
    await vi.waitFor(() => expect(statusTexts.some((s) => /stopped/.test(s))).toBe(true), 15_000);
    const scheduled = () => statusTexts.filter((s) => /reconnecting/.test(s)).length;
    const before = scheduled();
    await new Promise((ok) => setTimeout(ok, 2_500));
    expect(logs.join("\n")).not.toContain("connection healthy");
    expect(scheduled()).toBe(before);
    expect(bar()).toMatch(/stopped/);
  }, 30_000);

  it("RECOVERY: the setting is corrected: Reconnect connects", async () => {
    await connected();
    process.env.RELAY_CONFIG_PATH = REL;
    await reconnect();
    expect(bar()).toMatch(/stopped/);
    process.env.RELAY_CONFIG_PATH = ABS;
    await reconnect();
    await vi.waitFor(() => expect(streams.size).toBe(1), 5_000);
    expect(bar()).not.toMatch(/stopped/);
  }, 20_000);
});

describe("a path setting that is not a full path stops the spawn", () => {
  it.each(NAMES)("%s: Spawn Agent asks nothing, opens nothing, and shows the reason", async (name) => {
    process.env[name] = REL;
    expect(await promptForAgentSpec(context())).toBeNull();
    expect(inputBoxes).toBe(0);
    expect(errors.join("\n")).toContain(name);
  });

  const spec = { name: "worker", role: "builder", capabilities: ["build"] };
  const manager = (env: Record<string, string | undefined>, createFails?: () => boolean) => {
    const opened: Array<{ name: string }> = [];
    const closed: string[] = [];
    const shown: string[] = [];
    const timers: Array<() => void> = [];
    let onClose: (t: unknown) => void = () => undefined;
    const m = new AgentManager({
      terminalApi: {
        createTerminal: (o: { name: string }) => {
          if (createFails?.()) throw new Error("no terminal can be made");
          const terminal = { name: o.name, show: () => undefined, sendText: () => undefined, dispose: () => closed.push(o.name) };
          opened.push(terminal);
          return terminal;
        },
        onDidCloseTerminal: (cb: (t: unknown) => void) => {
          onClose = cb;
          return { dispose: () => undefined };
        },
        showWarningMessage: () => Promise.resolve(undefined),
        showErrorMessage: (s: string) => {
          shown.push(s);
          return Promise.resolve(undefined);
        },
      } as unknown as ConstructorParameters<typeof AgentManager>[0]["terminalApi"],
      restartPolicy: new RestartPolicy(),
      scheduler: { setTimeout: (cb: () => void) => (timers.push(cb), { clear: () => undefined }) },
      inheritedEnv: env,
    });
    /** The agent's terminal goes away by itself: an automatic restart is due. */
    const crash = () => onClose(opened[opened.length - 1]);
    return { m, opened, closed, shown, timers, crash };
  };
  it("AgentManager itself refuses: it throws the reason and opens no terminal (spawn and restart share it)", () => {
    const { m, opened } = manager({ RELAY_HOME: REL });
    expect(() => m.spawn(spec)).toThrow(/RELAY_HOME .*not an absolute path/);
    expect(opened).toEqual([]);
    expect(m.snapshot().status).toBe("idle");
  });
  it("KNOWN-GOOD: a full path spawns", () => {
    const { m, opened } = manager({ RELAY_HOME: ABS });
    m.spawn(spec);
    expect(opened).toHaveLength(1);
  });

  it("restart: refused BEFORE the running agent is ended", () => {
    const env: Record<string, string | undefined> = {};
    const { m, opened, closed } = manager(env);
    m.spawn(spec);
    env.RELAY_HOME = REL;
    expect(() => m.restart()).toThrow(/RELAY_HOME .*not an absolute path/);
    expect(closed).toEqual([]);
    expect(opened).toHaveLength(1);
    expect(m.snapshot().status).toBe("connected");
  });

  it("the Restart command shows the reason, and the running agent goes on", async () => {
    Object.assign(settings, { endpoint, agentName: "" });
    await activate(context());
    answers.push("worker", "builder", "build", "synthetic-token-000000");
    await Promise.resolve(commands.get("botRelayTether.spawnAgent")!());
    expect(terminals).toHaveLength(1);
    process.env.RELAY_HOME = REL;
    let thrown: unknown;
    try {
      await commands.get("botRelayTether.restartAgent")!();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeUndefined();
    expect(errors.filter((e) => /RELAY_HOME .*not an absolute path/.test(e))).toHaveLength(1);
    expect(disposed).toEqual([]);
    expect(terminals).toHaveLength(1);
  });

  it.each([
    ["a path setting", /RELAY_HOME .*not an absolute path/],
    ["a terminal that cannot be made", /no terminal can be made/],
  ])("the automatic restart fails on %s: status `error` with the reason, shown once, no new timer", (what, reason) => {
    const env: Record<string, string | undefined> = {};
    let fails = false;
    const { m, opened, shown, timers, crash } = manager(env, () => fails);
    m.spawn(spec);
    crash();
    expect(timers).toHaveLength(1);
    if (what === "a path setting") env.RELAY_HOME = REL;
    else fails = true;
    expect(() => timers[0]()).not.toThrow();
    expect(m.snapshot().status).toBe("error");
    expect(m.snapshot().errorReason).toMatch(reason);
    expect(shown.filter((s) => reason.test(s))).toHaveLength(1);
    expect(timers).toHaveLength(1);
    expect(opened).toHaveLength(1);
  });
});
