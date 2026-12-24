// Tether for bot-relay-mcp (VSCode)
// SPDX-License-Identifier: MIT
//
// A path setting of the relay that is not a full path (RELAY_HOME, RELAY_DB_PATH, RELAY_CONFIG_PATH,
// RELAY_ENCRYPTION_KEYRING_PATH) stops Tether's connection and its spawn, and the reason is shown.
//
// Drives the SHIPPED activate(), connect(), promptForAgentSpec() and AgentManager against a real local HTTP server.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type * as vscodeTypes from "vscode";

const errors: string[] = [];
const statusTexts: string[] = [];
const logs: string[] = [];
const terminals: string[] = [];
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
        return Promise.resolve(undefined);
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
        return { name: o.name, show: () => undefined, sendText: () => undefined, dispose: () => undefined };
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

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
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
  for (const a of [errors, statusTexts, logs, terminals, hits]) a.length = 0;
  commands.clear();
  inputBoxes = 0;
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

describe("a path setting that is not a full path stops the spawn", () => {
  it.each(NAMES)("%s: Spawn Agent asks nothing, opens nothing, and shows the reason", async (name) => {
    process.env[name] = REL;
    expect(await promptForAgentSpec(context())).toBeNull();
    expect(inputBoxes).toBe(0);
    expect(errors.join("\n")).toContain(name);
  });

  const spec = { name: "worker", role: "builder", capabilities: ["build"] };
  const manager = (env: Record<string, string | undefined>) => {
    const opened: string[] = [];
    const m = new AgentManager({
      terminalApi: {
        createTerminal: (o: { name: string }) => {
          opened.push(o.name);
          return { show: () => undefined, sendText: () => undefined, dispose: () => undefined };
        },
        onDidCloseTerminal: () => ({ dispose: () => undefined }),
        showWarningMessage: () => Promise.resolve(undefined),
        showErrorMessage: () => Promise.resolve(undefined),
      } as unknown as ConstructorParameters<typeof AgentManager>[0]["terminalApi"],
      restartPolicy: new RestartPolicy(),
      scheduler: { setTimeout: () => ({ clear: () => undefined }) } as unknown as ConstructorParameters<typeof AgentManager>[0]["scheduler"],
      inheritedEnv: env,
    });
    return { m, opened };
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
});
