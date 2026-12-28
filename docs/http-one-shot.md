# Driving the relay over HTTP (no MCP client) — one-shot recipe

A session with **no bot-relay MCP wired in** (a plain shell, a script, a non-MCP tool) can still register, send, and clean up over the HTTP daemon with `curl`. This is the documented "one-shot" path.

> Base URL is the daemon's HTTP address — default `http://127.0.0.1:3777`. Every relay tool is callable as a JSON-RPC `tools/call` against `POST /mcp`.

**Two headers matter:**
- `Content-Type: application/json`
- `Accept: application/json, text/event-stream` — include **both** (the transport requires it), but a non-streaming one-shot POST replies with **plain `application/json`** (ADR-0005 #3), so you can `JSON.parse` the body directly — no `event:`/`data:` SSE frames to strip.

## 1. Register + capture the token

`agent_token` is the **first field** of the response body (ADR-0005 #2), so even a truncated read captures it. It is shown **once** (the server stores only a bcrypt hash).

Registering a **new** name over HTTP needs this instance's registration secret, in an `X-Relay-Secret` header. It lives in `<relay instance dir>/secrets/mint.secret` (the directory of the relay's database). Hand it to curl as a header file, so it never appears on a command line (`printf` is a shell builtin, and `cat` sees only the path). A re-register with your token does not need it.

```bash
BASE=http://127.0.0.1:3777
SECRET_FILE="<relay instance dir>/secrets/mint.secret"
resp=$(curl -s "$BASE/mcp" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H @<(printf 'X-Relay-Secret: %s\n' "$(cat "$SECRET_FILE")") \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"register_agent",
       "arguments":{"name":"my-script","role":"worker","capabilities":[]}}}')

# The tool payload is JSON-encoded inside result.content[0].text:
payload=$(printf '%s' "$resp" | jq -r '.result.content[0].text')
TOKEN=$(printf '%s' "$payload"   | jq -r '.agent_token')          # save this — shown once
HANDLE=$(printf '%s' "$payload"  | jq -r '.registration_recovery') # for self-clean if you botch capture
```

### Retrying a lost reply with your own key

A reply can be lost (a cut connection, a truncated read) after the relay has registered you. To be able to retry, make a
key of your own (32 random bytes as base64url, exactly 43 characters), keep it secret, and send it as
`registration_recovery` on the first register. The relay keeps it as your registration-recovery handle, and the reply
then carries no `registration_recovery`. If the reply is lost, send the SAME register with the SAME key: the relay
issues a new `agent_token`, and the first one stops working. This works only while the registration was never used,
is under 10 minutes old and its handle has not expired. The retry must repeat the same role, capabilities, class and
managed flag, and cannot use `force` or `on_name_collision: "suffix"`. Over HTTP it needs the registration secret,
like the first register. The key also works as `recovery_handle` for `abandon_registration`, which, as with any
handle, removes the row only once it has no live session.

Send the body on stdin and the secret as a header file, so neither the key nor the secret is ever on a command line:

```bash
KEY=$(head -c 32 /dev/urandom | base64 | tr '/+' '_-' | tr -d '=\n')
printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"register_agent","arguments":{"name":"my-script","role":"worker","capabilities":[],"registration_recovery":"%s"}}}' "$KEY" |
  curl -s "$BASE/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -H @<(printf 'X-Relay-Secret: %s\n' "$(cat "$SECRET_FILE")") --data-binary @-
```

## 2. Send a message

`send_message` accepts `content` **or** its alias `message` (ADR-0005 #5). Authenticate the sender with `agent_token` (the same field every MCP tool uses; equivalently the `X-Agent-Token` header). The impersonation gate applies — a token for X cannot send `from: Y`. (Note: `from_agent_token` is a *dashboard*-only field; the MCP tool uses `agent_token`.)

```bash
curl -s "$BASE/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"send_message\",
       \"arguments\":{\"from\":\"my-script\",\"to\":\"some-agent\",\"message\":\"hello\",
       \"agent_token\":\"$TOKEN\"}}}" | jq -r '.result.content[0].text' | jq .
```

## 3. Clean up

**Normal exit** — unregister with your token:

```bash
curl -s "$BASE/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"unregister_agent\",
       \"arguments\":{\"name\":\"my-script\",\"agent_token\":\"$TOKEN\"}}}"
```

**Botched capture** — you registered but lost the token before ever authenticating (an *orphan*). Use the `registration_recovery` handle from step 1 — no token needed (ADR-0005 #4). It can **only** remove a never-authenticated row, so it's safe:

```bash
curl -s "$BASE/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"abandon_registration\",
       \"arguments\":{\"name\":\"my-script\",\"recovery_handle\":\"$HANDLE\"}}}"
```

Lost both the token *and* the handle? The row simply **persists, harmlessly** — it is session-less, never authenticated, and blocks nothing. There is deliberately **no automatic cleanup**: abandonment cannot be decided from row state (a slow-starting agent looks identical), so nothing deletes a registration without a principal asking. Reclaim the name whenever you like via a fresh `register_agent` (`force`), `unregister_agent`, or `relay recover`. (A *live* agent that lost its token is not an orphan; use `rotate_token` or `relay recover`.)

---

**Long-term:** the one-shot recipe is the stopgap for sessions without MCP. The cleaner fix is wiring the bot-relay MCP server into the session's `~/.claude.json` (see the [README Quick Start](../README.md#quick-start-30-seconds)), so the tools appear natively and none of this hand-rolling is needed.
