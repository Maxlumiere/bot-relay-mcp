# Encryption Key Rotation

**Introduced:** v2.1 Phase 4b.3 (keyring + versioned ciphertext + `relay re-encrypt`).

This runbook covers rotating the key that protects at-rest encrypted columns in the relay DB. If your threat model doesn't require rotation (single-tenant dev relays, no key compromise events), you can skip this — the keyring works identically with a single key.

## Encrypted columns

The relay encrypts these columns when a keyring is configured:

| Table | Column | Since |
|---|---|---|
| `messages` | `content` | v1.7 |
| `tasks` | `description`, `result` | v1.7 |
| `audit_log` | `params_json` | v1.7 |
| `webhook_subscriptions` | `secret` | v2.1 Phase 4p |
| `channel_messages` | `content` | v2.1.0 or earlier |
| `webhook_delivery_log` | `payload` | the release after 4.0.0 |

All use AES-256-GCM. Ciphertext is base64-encoded with a prefix that identifies the key used to produce it.

## Ciphertext formats (stable forever)

- **`enc:<key_id>:<iv>:<payload>`** — v2 versioned format (Phase 4b.3). Every `encryptContent` call after this phase emits this shape. `<key_id>` is an operator-chosen name (e.g. `k1`, `k2`, `2026q2`); must match `^[a-zA-Z0-9_.-]+$`.
- **`enc1:<iv>:<payload>`** — legacy v1 format (Phase 4p). Never written after Phase 4b.3. Still readable; assumed to use key_id = `RELAY_ENCRYPTION_LEGACY_KEY_ID` (default `k1`).
- **unprefixed** — plaintext. Either no keyring is configured OR the row predates encryption activation.

The parser distinguishes `enc:` vs `enc1:` by the character immediately after `enc` — `:` means v2, `1` means legacy.

## Configuring the keyring

Three sources (pick **exactly one** — multi-set is rejected at startup):

### 1. `RELAY_ENCRYPTION_KEYRING` — JSON blob in env

```bash
export RELAY_ENCRYPTION_KEYRING='{"current":"k2","keys":{"k1":"<base64-32>","k2":"<base64-32>"}}'
```

Best for CI / secrets managers that inject config via env vars. The JSON must parse cleanly + validate.

### 2. `RELAY_ENCRYPTION_KEYRING_PATH` — filesystem path

```bash
export RELAY_ENCRYPTION_KEYRING_PATH=~/.bot-relay/keyring.json
chmod 600 ~/.bot-relay/keyring.json
```

`keyring.json`:

```json
{
  "current": "k2",
  "keys": {
    "k1": "<base64-32-bytes>",
    "k2": "<base64-32-bytes>"
  }
}
```

More ergonomic for direct operator edits. File perms should be 0600 (the relay warns otherwise).

### 3. `RELAY_ENCRYPTION_KEY` — legacy single-key (deprecated)

```bash
export RELAY_ENCRYPTION_KEY=$(openssl rand -base64 32)
```

Phase 4b.3 auto-wraps this into a keyring shape: `{current:"<RELAY_ENCRYPTION_LEGACY_KEY_ID or 'k1'>", keys:{<id>:<value>}}`. Emits a deprecation warning at startup. Still supported indefinitely; migrate to the keyring shape at your own pace.

## Generating a new key

```bash
openssl rand -base64 32
```

Copy the output into the `keys` map with a unique `key_id`. **Do not choose `__proto__`, `constructor` or `prototype`.** They work (the relay treats them as ordinary ids), but the relay warns about them at every load, since they are Object.prototype names. If your keyring already uses one, add a new key, make it `current`, and run `relay re-encrypt --from <that id> --to <new id>`.

## Rotation workflow

This is the workflow for replacing an existing key with a new one:

### Step 1 — Add the new key to your keyring

Edit `keyring.json` (or update the `RELAY_ENCRYPTION_KEYRING` env blob):

```json
{
  "current": "k1",
  "keys": {
    "k1": "<existing-key>",
    "k2": "<new-key-you-just-generated>"
  }
}
```

Note `current` still points to `k1` — new writes keep using the OLD key for now. This is deliberate: the relay needs both keys present BEFORE we start rotating.

Restart the daemon so it picks up the updated keyring.

### Step 2 — Flip `current` to the new key

Edit the keyring:

```json
{
  "current": "k2",
  "keys": { "k1": "...", "k2": "..." }
}
```

Restart the daemon. From this point on, every NEW write uses `k2`. Existing rows still carry `enc:k1:...`. Both decrypt correctly because `k1` is still in the keyring.

### Step 3 — Re-encrypt existing rows

```bash
relay re-encrypt --from k1 --to k2 --yes
```

Scans all 7 encrypted columns, decrypts rows tagged with `k1`, re-encrypts with `k2`. Resumable: if the process is interrupted, re-run the same command. An interrupted run is taken over only after 1 hour; until then a re-run skips the column that run was in and exits 3. After that it continues from the last row recorded in the `reencryption_progress` table.

Add `--dry-run` first to see the plan. It moves nothing, but opening the DB still runs the schema setup and the purge of expired rows:

```bash
relay re-encrypt --from k1 --to k2 --dry-run
```

### Step 4 — Verify retirement safety

```bash
relay re-encrypt --verify-clean k1
```

Run it with the daemon's own key settings, `RELAY_ENCRYPTION_LEGACY_KEY_ID` included if the daemon has it. The first line names the DB it read: check that it is the daemon's.

- **Exit 0**: no stored value needs `k1` any more, so it is safe to retire. It looks at every column of every table, not only at the 7 above.
- **Exit 1**: not safe. The breakdown on stdout says what blocks: values or token digests still under `k1`, values in the old form whose key is unknown (these block every retirement), or `k1` being the current key.
- **Exit 2**: no answer. The keys did not load, `k1` is not in the keyring, or there is no DB at that path. The reason is on stderr.

On exit 1 the output has one line per kind of blocker, with the way to clear it:

- **Values under `k1`, in a column of the table above**: run step 3 again. A row it cannot move is named there.
- **Values under `k1`, in any other column**: this version cannot move them. Keep the key.
- **Values in the old form whose key is unknown**: set `RELAY_ENCRYPTION_LEGACY_KEY_ID` as the daemon has it. If it is right already, see "A row that cannot be moved" below.
- **Token digests**: the relay keeps a keyed digest of each agent's token. It is rewritten under the current key when the agent next authenticates with that token against the restarted daemon, or when the agent gets a new token. The digest of a token that was just rotated goes when its grace period ends. An agent that will never come back, or is revoked, does neither: `relay recover <name>` removes its registration and keeps its messages and tasks.

**Limit:** `--verify-clean` opens the DB for writing (it runs the schema setup and the purge of expired rows, as every start does), so it cannot check a DB on a read-only disk. Check a writable copy instead.

### Step 5 — Retire the old key

- The daemon must already have been restarted with the new key as `current` (step 2). A daemon still running with the old key keeps writing rows under it.
- Keep a copy of the old key for as long as you keep any backup made with it. Such a backup cannot be restored without it.

Remove `k1` from the keyring:

```json
{
  "current": "k2",
  "keys": { "k2": "..." }
}
```

Restart the daemon.

## Audit log retention interaction

The `audit_log.params_json` column has a retention policy (Phase 4c.2) that purges rows older than `RELAY_AUDIT_LOG_RETENTION_DAYS` (default 90). If `relay re-encrypt --verify-clean k1` shows **only audit_log rows pending**, you have two choices:

### A. Wait for natural purge

Do nothing. This works only when retention is on: with `RELAY_AUDIT_LOG_RETENTION_DAYS=0` nothing is ever purged. Otherwise the legacy rows age out via the normal retention piggyback after that many days, and `--verify-clean` will eventually return 0 without any re-encryption work.

This is simpler when the pending count is small and you're in no hurry.

### B. Explicit re-encrypt

Run `relay re-encrypt --from k1 --to k2 --yes` again. It will re-encrypt any lingering audit_log rows.

This is safer when you need the key retired promptly (e.g. key compromise).

## Troubleshooting

### "Row is encrypted with key_id=... but that key is not in the keyring."

You've removed a key from the keyring while rows still reference it. Add the key back + run `relay re-encrypt` to migrate those rows before removing it again.

If the key is permanently lost (credential leak forced destruction), the affected rows are unrecoverable. Your options:

- **Drop the rows.** If they're not critical, purge them via SQL:
  ```sql
  UPDATE messages SET content = '<purged>'
   WHERE substr(content, 1, length('enc:<lost_key_id>:')) = 'enc:<lost_key_id>:';
  ```
  Do not use `LIKE` here: in it `_` matches any character and case does not count, so a purge for `old_1` would also wipe the readable rows of `OLD_1`.
- **Restore from backup.** If you have a pre-loss backup + still possess the old key there, `relay restore` + `relay re-encrypt` + restart.

### "[config] Multiple encryption key sources detected: ..."

Set exactly ONE of `RELAY_ENCRYPTION_KEYRING`, `RELAY_ENCRYPTION_KEYRING_PATH`, `RELAY_ENCRYPTION_KEY`. The error names which variables you currently have set.

### Partial re-encrypt run (exit code 3)

The `relay re-encrypt` command exited with code 3 — one or more tables completed, others aborted mid-run. The `reencryption_progress` table tracks cursor positions per table. Re-run the same command:

```bash
relay re-encrypt --from <same-from> --to <same-to> --yes
```

A column whose run was interrupted continues from its last recorded row once that run is 1 hour old. Every other column is scanned again from the start, which is harmless: a row that has moved no longer matches. If the same row fails every time, see the next section.

### A row that cannot be moved

`relay re-encrypt` names the row (`reencrypt failed on messages.id="…"`), or `--verify-clean` counts a value in the old form whose key is unknown although `RELAY_ENCRYPTION_LEGACY_KEY_ID` is right. To see which row it is, run `relay re-encrypt --from <legacy id> --to <current>`: it stops at the first one in each column and names it. Either the value is damaged, or it is ordinary text that happens to start like an encrypted value (written before encryption was turned on). The relay cannot read it in either case. While it is there it stops the rest of its column from moving, and it can block the retirement of the key it names, or of every key if it names none.

1. **Repair it from a backup.** If a backup from before the damage holds the row, copy that one value back into it. (`relay restore` replaces the whole DB, newer rows included.)
2. **Ordinary text:** put one character in front of it and the relay reads it as text again:
   ```sql
   UPDATE messages SET content = ' ' || content WHERE id = '<id>';
   ```
   Do not do this to a webhook secret, which must stay exactly as it is: register the webhook again.
3. **Give the row up.** This is your choice, and it loses the content for good:
   ```sql
   UPDATE messages SET content = '<purged>' WHERE id = '<id>';
   ```

Make a backup first (`relay backup`), and use the table, column and id that the command named.

### Backup/restore across key rotation

If you're restoring a backup taken pre-rotation into a post-rotation environment, the destination's keyring **must contain every key_id referenced in the archive**. Add the old key_id(s) to the destination keyring BEFORE running `relay restore`.

After restore, `relay re-encrypt --from <old> --to <current>` to migrate to the current key.

## Reserved signals

### `RELAY_LAZY_REENCRYPT=1`

Currently a reserved signal. WRITE paths already use the current key automatically (no runtime behavior change). Reserved for future opportunistic-upgrade features in v2.1.x+. If set, emits an informational log at startup.

## Dashboard visibility

`GET /api/keyring` (dashboard auth required) returns:

```json
{
  "current": "k2",
  "known_key_ids": ["k1", "k2"],
  "legacy_key_id": "k1",
  "legacy_row_counts": {
    "messages_content": 47,
    "tasks_description": 0,
    "tasks_result": 0,
    "audit_log_params_json": 152,
    "webhook_subscriptions_secret": 0
  }
}
```

Never exposes raw keys. `legacy_row_counts` counts rows still carrying the `enc1:` prefix — helpful for confirming migration completeness.

## References

- `src/encryption.ts` — keyring loader + cipher primitives.
- `src/cli/re-encrypt.ts` — batch re-encrypt implementation.
- `tests/encryption-keyring.test.ts` — 30 regression tests.
- `docs/backup-restore.md` — backup/restore workflow (coordinate with key rotation).
- `README.md` — encryption-at-rest overview.
