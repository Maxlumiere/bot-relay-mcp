# Codex auto-wake — Tether wakes Codex terminals (token-free)

Claude Code agents wake themselves on relay mail via **Tether** (the VS Code
extension): it watches the relay and injects a wake into the agent's terminal
when mail arrives. The idle *waiting* is done by the extension, not the model —
so an idle agent costs **zero tokens** and stays fully typeable.

**As of relay v2.16.3, Tether wakes Codex terminals too.** All a Codex agent
needs is a **single register-only `SessionStart` hook** that reports the same
identity handshake the Claude hook sends, plus the Tether extension configured to
watch that agent.

> **No poll loop.** Earlier drafts of this doc used a `Stop`-hook keep-alive that
> re-prompted the model every ~90s. That burned a Codex turn per poll and held
> the session so you couldn't type to it. **It is removed.** Tether does the
> waking; Codex spends tokens only when there is actually mail to read.

## How Tether binds a Codex terminal

Tether binds a VS Code terminal to an agent by **process id**, host-scoped
(`pid-binding.ts`): it needs the agent's registered `host_shell_pids` **and** a
`host_id` matching this machine's GUID. The controlling shell PID (= the VS Code
`Terminal.processId`) is always somewhere in the reported ancestry chain, so
Tether binds by PID intersection — no fragile terminal-name matching.

The `SessionStart` hook (`hooks/codex/codex-session-start.sh`) computes these via
the shared helpers in `hooks/_vault-helpers.sh` (`relay_pid_chain`,
`relay_machine_guid`) and sends `host_shell_pids` + `host_id` +
`terminal_title_ref` on `register_agent` — **byte-parity with the Claude hook**
(`hooks/check-relay.sh`), so a Codex agent's `host_id` agrees with the
extension's reader (`extensions/vscode/src/host-identity.ts`).

Confirm signal — Tether Output channel shows a **non-empty** binding:
`pid-binding: resolve agent="<codex>" binding.hostId=<guid> binding.hostShellPids=[…]`.
The `∅/∅` fingerprint (empty host_id / host_shell_pids) means the handshake
didn't land — check that the agent launched via a hook-enabled `~/.codex/config.toml`.

## Cold-start: register at launch, not first turn (`bin/codex-relay`)

The `SessionStart` hook registers the handshake, but Codex runs it at the **first
turn**, not at pure idle launch — so a freshly-summoned, idle Codex has no
`host_shell_pids` until you take a turn, and Tether can't bind it until then
("summon → nothing happens until you talk to it").

The **`bin/codex-relay`** launcher closes this. It pre-registers the handshake
**from the shell**, before exec'ing Codex: because it runs as a child of the
launching shell, its ancestry (`relay_pid_chain`) includes the VS Code
`Terminal.processId`, so `host_shell_pids` is populated at pure launch → Tether
binds + wakes immediately, zero manual turn. It uses the SAME shared helpers as
the hook (no drift). It generalizes to **any** summoned Codex — the agent name is
the first argument.

**The handoff (no double-register collision).** The launch register is *non-force*,
so a genuinely-live same-name session correctly rejects it (duplicate-session
protection intact). On success the launcher captures the registered `session_id`
and exports it as `RELAY_LAUNCH_SESSION`. Codex's `SessionStart` hook then runs
and **skips its own register only when that marker equals its row's current
`session_id`** — proof *this* launch registered *this* row (never on DB-state
alone, which could let a second terminal stamp onto the first's row). It still
delivers the inbox nudge. `agent_pid` (the exact Codex process, for liveness) is
stamped by the stdio MCP server on startup, so the launcher never sends a
stand-in PID.

The pre-register is best-effort and **bounded-synchronous**: a tight health probe
(`--connect-timeout 1 --max-time 1`) then the register (`--max-time 2`) — **~3s
worst case** against a hung daemon — after which Codex `exec`s regardless. Any
failure (daemon down/hung, no token, a live same-name session) falls back to the
hook's first-turn register — with `host_shell_pids`. So the launch is never
*blocked*, only briefly *bounded*. The launcher also **unsets any inherited `RELAY_LAUNCH_SESSION`
at entry** and re-exports it only after its own successful register, so a stale or
leaked marker can never cause the hook to skip against a row this launch didn't
register.

**A lost reply on a first launch.** A launch with no token sends a registration key
(`registration_recovery`: 43 random base64url characters, kept in the launcher's
memory only, never on its command line). If its register gets no decision (no
answer, an HTTP 5xx, an undecodable reply), the relay may still have made the row;
after `CONCURRENT_UPDATE` it made none, and the key goes on all the same.
The launcher does not retry: it exports its key to its own Codex as
`RELAY_LAUNCH_REGISTRATION`, and the Codex hook, holding no token, sends that key
in place of a new one, so its register re-issues the token the lost reply minted
instead of failing on the name. A register that sent nothing (a refused connection,
a stopped daemon) hands nothing on. Like the session marker, an inherited
`RELAY_LAUNCH_REGISTRATION` is dropped at entry. The Codex hook takes the variable
into one of its own and removes it from the environment before it starts any
process. Codex itself keeps it: the relay re-issues a token for that key only while
the row is under 10 minutes old and its token was never used.
The launcher prepares the role and capabilities exactly as the hook does (a
capability list over 256 characters, or holding any other character than letters,
digits, `_`, `.`, `-` and commas, is dropped, and both say so on stderr), because a
retry whose role or capabilities differ is refused.
When the Codex hook's last register answer decided nothing, it says so: holding no
token, `REGISTER_FAILED` "the relay did not decide the registration (WHAT); no retry
is left", and its context tells the agent it cannot send (with `relay recover NAME`
when the row may have been made); holding a token, `DEGRADED` and the token is kept.
A first register (no token held) refused with an HTTP 4xx leaves `CANNOT-JUDGE`, and
the context says the agent is not registered.

> **Trust boundary (local-trust).** The marker is the row's `session_id`, which
> unauthenticated `discover_agents` exposes. A *hostile same-user process* could
> read it and forge a skip. This is accepted under the relay's existing
> local-trust model (loopback-only, gate-9): a same-user attacker already reads
> the per-instance token vault (`0600`) and can fully act as any agent via
> `get_messages`/`send_message`, so the marker grants no new capability. A
> cryptographic launch-nonce was deliberately **not** added — it would be
> gold-plating for a threat the local relay already trusts away, and could not
> beat a token-holding same-user attacker anyway. The `session_id`-marker only has
> to defend against *accidental* inheritance, which the entry-unset does.

## The launch record: a Codex uses a relay name only when `codex-relay` started it

A relay name in the environment is inherited: a second Codex started from a first
one's tool shell, or a plain `codex` typed in a shell that has `RELAY_AGENT_NAME`
set, would otherwise use a name that is not its own. So `bin/codex-relay` writes a
**launch record** for each launch, first, before it registers anything: a random
128-bit launch id, the agent's name, the launcher's own process number and start
time, and the host. The record is a private file (`0600`, in a `0700` folder) in
`launches/` beside the relay database (also for a remote relay). The launcher hands
on to Codex only the launch id and that folder, as `RELAY_LAUNCH_ID` and
`RELAY_LAUNCH_DIR`, in Codex's environment and as
`-c mcp_servers.bot-relay.env.RELAY_LAUNCH_ID=...` and
`-c mcp_servers.bot-relay.env.RELAY_LAUNCH_DIR=...` for its relay connection.

The hook and the relay connection compare that folder (by its real path) with the
one they would use themselves. When your shell and Codex's relay entry name
different relay instances (for example `RELAY_HOME` or `RELAY_DB_PATH` set in the
shell but not in the entry), the hook would register the agent on one relay while
the connection works on the other, and its mail would wait where nobody looks. So
the connection refuses, with a reason of its own:

```
Not registered with the relay (this window and Codex's relay entry use different relay folders). Tell your user to set RELAY_HOME or RELAY_DB_PATH the same in both.
```

The launcher does not hand its own settings on instead: that would silently
overrule what you wrote in Codex's config.

The Codex start hook (before it reads a token or sends anything) and the relay's
stdio connection then use the name only when their own process chain matches the
record: the nearest Codex above them, walking up to the recorded process, meets no
other agent process (another Codex, or a Claude in any form: its native program,
or `node` running its npm package) on the way. npm's
wrapper (`node` running a script called `codex`) may stand between; only the
native `codex` program counts as a Codex. The walk includes process 1, so a Codex
that is process 1 (in a container) is found. A process's command line is split at
its spaces, so a word of a folder can look like a script: `node` running a script
named `claude` (in lower case, as npm installs it) counts as a Claude, and a folder
name on the way to npm's Codex that holds the word `claude`, in lower case, before
a space (`claude x`) makes that wrapper read as a Claude too: a Codex below it is
then refused (another agent in between). The first such Codex **claims** the
record, and its later hook runs (a `/new`, a resume) find that claim again; the
claim outlives npm's wrapper. A record whose launcher is gone and has no living
claim is removed by the next launch, on the host that wrote it (a host whose id
cannot be read removes nothing).

Anything else is refused with ONE line, and nothing is registered:

```
Not registered with the relay (<reason>). Tell your user to start this agent with codex-relay <name>.
```

The hook gives that line as its whole context, and its verdict is `DEGRADED`
"not registered with the relay: <reason>". The stdio connection refuses
`register_agent` for every name, does not read the name's token from the
environment or the vault, and puts the line on every failed tool answer (a
`not_registered` field in a JSON answer). The reasons come from a fixed list (for
example `no launch record`, `launcher gone`, `another agent in between`, `claimed by
another Codex`, `check did not run`); the hook takes only a reason of that list from
the check and builds the line itself. A process list that cannot be read is never
"accepted": the line then asks to call a relay tool again in a moment. If the
launcher cannot write its record, it says "Not registered with the relay (launch
record not written). Codex starts without a relay identity." on stderr and starts
Codex without registering.

This guards against **accidents** (a second Codex started from a first one's tool
shell inherits its environment; a plain `codex` typed with a name set), not against
a program of the same user that wants to lie: such a program can read the vault
directly.

**Limits.** The record is checked by the Codex start hook and by the relay
connection, not by everything a Codex starts:

- `relay` commands run in a Codex's tool shell (`relay send`, `relay whoami`, ...)
  use the name and token that shell inherited, with no launch check.
- A Claude started from a Codex's tool shell inherits the Codex's relay name, and
  Claude's hooks do not read launch records: it can register under that same name.
  Start other agents from their own terminal, or give them their own name.

**Windows:** no process start time can be read there yet, so `codex-relay` and the
hook register nothing on Windows ("Not registered with the relay (not on Windows
yet)."). Start Codex there without a relay name, and register from the
conversation.

## Prerequisites

- `codex-cli` with the `SessionStart` lifecycle hook.
- A running bot-relay daemon on `127.0.0.1:3777` (`relay`/HTTP transport).
- `curl` and `python3` on `PATH`.
- The **Tether** VS Code extension installed, with the Codex agent in its watch
  list (`bot-relay.tether.agents`, `llm: "codex"`).
- The bot-relay MCP server configured in Codex so the woken agent can call
  `get_messages` / `send_message` itself (see "Reading mail once woken" below).

## 1. Set the agent identity + launch through `bin/codex-relay`

The hook reads the agent name/role from the environment (the payload Codex passes
does not carry it). Launch each Codex agent through the cold-start launcher, which
sets identity, pre-registers the handshake at launch, and exec's Codex with the
per-agent `-c` MCP identity override:

```bash
alias codex5.5='cd "/path/to/workspace" && \
  RELAY_AGENT_NAME=codex-agent RELAY_AGENT_TOKEN=<token> RELAY_AGENT_ROLE=auditor \
  RELAY_AGENT_CAPABILITIES=audit,review \
  /path/to/bot-relay-mcp/bin/codex-relay codex-agent'
```

The launcher's first argument is the agent's name (without one, `RELAY_AGENT_NAME` is the
name). The launcher sets `RELAY_AGENT_NAME` to it for Codex and everything Codex starts,
including the hook. If the shell already carried ANOTHER agent's name (you typed
`codex-relay agent-b` in agent-a's window), the launcher drops that agent's
`RELAY_AGENT_TOKEN`, `RELAY_AGENT_ROLE`, `RELAY_AGENT_CAPABILITIES` and
`RELAY_TERMINAL_TITLE`, says so in one line, and agent-b's token comes from its own
vault entry. Variables set for the same name, as in the alias above, are kept. Codex
starts with `--no-daemon`: the terminal gets its own Codex process with this environment
(on Codex's shared service, the hook and the relay connection run with the environment
of whoever started that service, so they carry that window's name). A program set in
`RELAY_CODEX_LAUNCHER` gets the flag too. **The launcher needs a Codex that knows
`--no-daemon`** (checked with Codex 0.180.0): an older Codex stops at once with
"unexpected argument", so update Codex. `RELAY_AGENT_ROLE` defaults to `user`. `RELAY_AGENT_TOKEN` is used to re-register an existing agent
(a brand-new agent's first launch registers auth-free and the launcher vaults the
minted token). Optionally export `RELAY_TERMINAL_TITLE=<name>` for the name-match
fallback. `RELAY_CODEX_LAUNCHER` overrides the launched binary (default
`npx @openai/codex`).

> A Codex launched **without** `bin/codex-relay` (plain `codex`) does not register,
> even with `RELAY_AGENT_NAME` set: it has no launch record, so its hook's context is
> the one line ("Not registered with the relay (no launch record). ...") and its
> relay connection has no identity. Start every Codex agent with `codex-relay <name>`
> (macOS, Linux).

## 2. Add the register-only hook to `~/.codex/config.toml`

Generate this block for your install with **`relay generate-hooks --codex`** (it
prints the fragment below with the absolute path filled in; `--all` prints both
the Claude and Codex configs). Add **only** the `SessionStart` block (adjust the
absolute path to wherever this repo lives). Codex also accepts a `hooks.json`
file with the same shape.

```toml
[[hooks.SessionStart]]
matcher = "startup|resume"

[[hooks.SessionStart.hooks]]
type = "command"
command = "'/path/to/bot-relay-mcp/hooks/codex/codex-session-start.sh'"
statusMessage = "Registering with bot-relay"
```

Codex runs the command through a shell, so the path is in single quotes inside
the TOML string: a folder name with a space (or a quote) stays one path.
`relay generate-hooks --codex` writes it this way.

> **Do NOT add a `Stop` hook.** The removed keep-alive poller is what burned
> tokens and blocked input. A register-only `SessionStart` is all that's needed —
> it fires once, sends the handshake, and exits.

Make the script executable once:

```bash
chmod +x /path/to/bot-relay-mcp/hooks/codex/codex-session-start.sh
```

## 3. Reading mail once woken

When Tether wakes the terminal, Codex takes a turn and calls
`get_messages`/`send_message` via its bot-relay MCP server — which must
authenticate as the agent. The MCP server resolves the token from the
per-instance vault when it knows `RELAY_AGENT_NAME`. Provide that to the MCP
server one of two ways:

- **Per-launch (multi-agent safe):** `bin/codex-relay <name>` does this for you: it
  passes the name, the launch id and its folder to the relay connection as config
  overrides (`-c mcp_servers.bot-relay.env.RELAY_AGENT_NAME=...`,
  `-c mcp_servers.bot-relay.env.RELAY_LAUNCH_ID=...` and
  `-c mcp_servers.bot-relay.env.RELAY_LAUNCH_DIR=...`). Passing the name by hand to a
  plain `codex` no longer works: without the launch id the connection has no
  identity (see "The launch record" above).
- **Hardcoded in config** (single-agent only): set `RELAY_AGENT_NAME` in
  `[mcp_servers.bot-relay.env]`, and still start Codex with `codex-relay`, which
  adds the launch id. Do **not** hardcode the token — the vault resolves it. Avoid
  this when two Codex agents share one `~/.codex/config.toml` (the name would apply
  to both).

## 4. Test

1. **Register + handshake:** launch Codex. The `SessionStart` hook registers the
   agent with its PID chain — confirm the binding is non-empty:
   ```bash
   curl -s http://127.0.0.1:3777/api/snapshot \
     | python3 -c 'import json,sys;[print(a["name"],a.get("host_shell_pids"),a.get("host_id")) for a in json.load(sys.stdin).get("agents",[]) if a["name"]=="codex"]'
   ```
   Both fields should be populated (not `null`/`None`).
2. **Wake on mail:** from another agent (or `curl`), send the Codex agent a
   message. Tether should inject a wake into the Codex terminal and the agent
   reads + acts on the mail — no human input, no idle polling.

## Notes

- Any hook failure — daemon unreachable, missing identity — exits 0 with no
  output, so a broken setup never blocks the Codex session from starting.
- The handshake fields are best-effort: if a machine has no derivable GUID or the
  PID walk fails, the field is omitted and Tether falls back to name matching
  (which is why setting `RELAY_TERMINAL_TITLE` is a useful backstop).
- Codex's own optional `Stop`-block self-continue (for a Codex agent driving its
  own multi-step task) is a separate mechanism and unrelated to relay wake; this
  doc deliberately does **not** wire a relay poll loop into it.
