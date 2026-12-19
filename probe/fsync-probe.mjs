// PROBE ONLY (removed before review): what strace sees of SQLite's commits and fsyncs on a Linux runner.
// node probe/fsync-probe.mjs sqlite <dir>   (run UNDER strace: phases marked by writes to <dir>/marker)
// node probe/fsync-probe.mjs daemon         (runs the daemon under strace and drives a workload)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const mode = process.argv[2];

if (mode === "sqlite") {
  const Database = require("better-sqlite3");
  const dir = process.argv[3];
  const marker = fs.openSync(path.join(dir, "marker"), "w");
  const mark = (s) => fs.writeSync(marker, `PHASE ${s}\n`);
  const db = new Database(path.join(dir, "t.db"));
  db.pragma("journal_mode = WAL");
  console.log("synchronous", db.pragma("synchronous", { simple: true }), "wal_autocheckpoint", db.pragma("wal_autocheckpoint", { simple: true }), "sqlite", db.prepare("select sqlite_version() v").get().v);
  console.log("compile", db.pragma("compile_options").map((r) => r.compile_options).join(" "));
  db.exec("CREATE TABLE t(x)");
  const ins = db.prepare("INSERT INTO t VALUES(?)");
  mark("auto5");
  for (let i = 0; i < 5; i++) ins.run(i);
  mark("tx3");
  db.transaction(() => { for (let i = 0; i < 3; i++) ins.run(i); })();
  mark("read");
  db.prepare("SELECT count(*) FROM t").get();
  mark("noop-update");
  db.prepare("UPDATE t SET x = x WHERE 0").run();
  console.log("synchronous after writes", db.pragma("synchronous", { simple: true }));
  mark("explicit-full-2");
  db.pragma("synchronous = FULL");
  ins.run(100); ins.run(101);
  mark("explicit-normal-2");
  db.pragma("synchronous = NORMAL");
  ins.run(102); ins.run(103);
  mark("ckpt");
  db.pragma("wal_checkpoint(TRUNCATE)");
  mark("close");
  db.close();
  mark("end");
  process.exit(0);
}

if (mode === "daemon") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fsync-probe-"));
  const trace = path.join(root, "strace.out");
  const env = { ...process.env, RELAY_TRANSPORT: "http", RELAY_HOME: root, RELAY_DB_PATH: path.join(root, "relay.db"), RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "", RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: "37791", RELAY_HTTP_RATE_LIMIT_PER_MINUTE: "100000" };
  const child = spawn("strace", ["-f", "-qq", "-ttt", "-y", "-x", "-s", "32", "-e", "trace=fsync,fdatasync,pwrite64,pwritev,pwritev2,write,sync_file_range", "-o", trace, process.execPath, "dist/index.js"], { env, stdio: ["ignore", "inherit", "pipe"], detached: true });
  let err = "";
  child.stderr.on("data", (d) => { err += d; });
  const t0 = Date.now();
  while (!/HTTP server listening on http:\/\/127\.0\.0\.1:37791\n/.test(err)) {
    if (Date.now() - t0 > 20000) { console.log("NOT READY", err.slice(-2000)); process.exit(1); }
    await new Promise((r) => setTimeout(r, 50));
  }
  const rpc = (tool, args, token) => fetch("http://127.0.0.1:37791/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { "X-Agent-Token": token } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }), signal: AbortSignal.timeout(5000) }).then((r) => r.text()).catch((e) => { console.log(`RPC ${tool} failed: ${e.name} ${e.message}`); return ""; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const windows = [];
  const win = async (label, fn) => { const from = Date.now() / 1000; await fn(); windows.push({ label, from, to: Date.now() / 1000 }); };
  await sleep(1000);
  await win("idle 3s", () => sleep(3000));
  console.log("first control reply:", (await rpc("register_agent", {})).slice(0, 200));
  console.log("first wrong-token reply:", (await rpc("get_messages", { agent_name: "victim" }, "wrong-0")).slice(0, 200));
  await win("idle 3s (b)", () => sleep(3000));
  for (const [label, n, tool, args, tok] of [
    ["control x20 serial", 20, "register_agent", {}, undefined],
    ["control x20 burst", 20, "register_agent", {}, undefined, true],
    ["(b) wrong-token register_agent x20 + 3s", 20, "register_agent", { name: "victim", role: "worker", capabilities: [] }, "wrong"],
    ["(c) wrong-token get_messages x20 + 3s", 20, "get_messages", { agent_name: "victim" }, "wrong"],
    ["(b) again x20 + 3s", 20, "register_agent", { name: "victim", role: "worker", capabilities: [] }, "wrong"],
    ["(b) x40 + 3s", 40, "register_agent", { name: "victim", role: "worker", capabilities: [] }, "wrong"],
    ["control x200 serial (60 s deadline) + 3s", 200, "register_agent", {}, undefined],
  ]) {
    console.log(`${new Date().toISOString()} start ${label}`);
    await win(label, async () => {
      if (label.includes("burst")) await Promise.all(Array.from({ length: n }, () => rpc(tool, args, tok)));
      else {
        const began = Date.now();
        for (let i = 0; i < n; i++) {
          const t = Date.now();
          const body = await rpc(tool, args, tok ? `${tok}-${i}-${Math.random()}` : undefined);
          if (i % 25 === 0 || Date.now() - t > 1000) console.log(`  call ${i}: ${Date.now() - t} ms: ${body.slice(0, 160).replace(/\s+/g, " ")}`);
          if (Date.now() - began > 60000) { console.log(`  DEADLINE after ${i + 1} calls`); break; }
        }
      }
      await sleep(3000);
    });
  }
  await win("idle 3s (end)", () => sleep(3000));
  const exited = new Promise((r) => child.on("exit", (code, sig) => r(`exit ${code} ${sig}`)));
  process.kill(-child.pid, "SIGTERM"); // the whole group: strace AND the traced daemon
  const how = await Promise.race([exited, sleep(15000).then(() => "TIMEOUT")]);
  console.log(`stop: ${how}`);
  if (how === "TIMEOUT") { try { process.kill(-child.pid, "SIGKILL"); } catch {} await Promise.race([exited, sleep(5000)]); }
  const lines = fs.readFileSync(trace, "utf8").split("\n").filter(Boolean);
  console.log(`strace lines: ${lines.length}`);
  const ts = (l) => Number(l.split(/\s+/)[1]);
  const kind = (l) => {
    const m = /^\d+\s+[\d.]+\s+(\w+)\((\d+)<([^>]*)>/.exec(l);
    if (!m) return null;
    return { call: m[1], file: path.basename(m[3]), line: l };
  };
  for (const w of windows) {
    const inW = lines.filter((l) => { const t = ts(l); return t >= w.from && t <= w.to; }).map(kind).filter((k) => k && /relay\.db/.test(k.file));
    const counts = {};
    for (const k of inW) counts[`${k.call} ${k.file}`] = (counts[`${k.call} ${k.file}`] ?? 0) + 1;
    const walHeaders = inW.filter((k) => k.call === "pwrite64" && k.file.endsWith("-wal") && /, 24, \d+\)/.test(k.line));
    const commitFrames = walHeaders.filter((k) => { const hx = /"((?:\\x[0-9a-f]{2}|[^"\\]|\\.)*)"/.exec(k.line)?.[1] ?? ""; return !/^(?:\\x[0-9a-f]{2}|[^\\]|\\.){4}(?:\\x00|\\0){4}/.test(hx); });
    console.log(`WINDOW ${w.label} (${(w.to - w.from).toFixed(2)} s): ${JSON.stringify(counts)} | wal frame headers ${walHeaders.length}, commit frames ${commitFrames.length}`);
  }
  console.log("---- every relay.db line (first 400) ----");
  console.log(lines.filter((l) => /relay\.db/.test(l)).slice(0, 400).join("\n"));
  process.exit(0);
}
