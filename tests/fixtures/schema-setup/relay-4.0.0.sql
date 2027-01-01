-- The database a 4.0.0 relay creates on its first open (schema version 26), rebuilt for the schema-setup rows.
-- Generated from a 4.0.0 build: every sqlite_master entry in creation order, the rows it seeds, then the indexes,
-- triggers and views. Timestamps and the edge id are fixed invented values.
CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      content TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    , read_by_session TEXT, seq INTEGER, epoch TEXT, routed_capability TEXT, resolved_at TEXT, disposition TEXT NOT NULL DEFAULT 'log', deadline TEXT, read_at TEXT);
CREATE TABLE webhook_subscriptions (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      event TEXT NOT NULL,
      filter TEXT,
      secret TEXT,
      created_at TEXT NOT NULL
    );
CREATE TABLE webhook_delivery_log (
      id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL,
      event TEXT NOT NULL,
      payload TEXT NOT NULL,
      status_code INTEGER,
      error TEXT,
      attempted_at TEXT NOT NULL
    , claimed_at TEXT, claim_expires_at TEXT, retry_count INTEGER DEFAULT 0, next_retry_at TEXT, terminal_status TEXT);
CREATE TABLE audit_log (
      id TEXT PRIMARY KEY,
      agent_name TEXT,
      tool TEXT NOT NULL,
      params_summary TEXT,
      success INTEGER NOT NULL DEFAULT 1,
      error TEXT,
      source TEXT NOT NULL DEFAULT 'stdio',
      created_at TEXT NOT NULL
    , params_json TEXT);
CREATE TABLE rate_limit_state (
      agent_name TEXT NOT NULL,
      bucket TEXT NOT NULL,
      window_start TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (agent_name, bucket)
    );
CREATE TABLE schema_info (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      initialized_at TEXT NOT NULL,
      last_migrated_at TEXT NOT NULL
    );
INSERT INTO "schema_info" ("id", "version", "initialized_at", "last_migrated_at") VALUES (1, 26, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
CREATE TABLE reencryption_progress (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      from_key_id TEXT NOT NULL,
      to_key_id TEXT NOT NULL,
      table_name TEXT NOT NULL,
      last_row_id TEXT,
      rows_processed INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      status TEXT NOT NULL DEFAULT 'running'
        CHECK (status IN ('running','completed','aborted'))
    );
CREATE TABLE channels (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      description TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
CREATE TABLE channel_members (
      channel_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (channel_id, agent_name),
      FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
    );
CREATE TABLE channel_messages (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      from_agent TEXT NOT NULL,
      content TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal',
      created_at TEXT NOT NULL,
      FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
    );
CREATE TABLE agent_capabilities (
      agent_name TEXT NOT NULL,
      capability TEXT NOT NULL,
      PRIMARY KEY (agent_name, capability)
    );
CREATE TABLE "tasks" (
          id TEXT PRIMARY KEY,
          from_agent TEXT NOT NULL,
          to_agent TEXT,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          priority TEXT NOT NULL DEFAULT 'normal',
          status TEXT NOT NULL DEFAULT 'posted',
          result TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          lease_renewed_at TEXT,
          required_capabilities TEXT
        , schema_id TEXT);
CREATE TABLE "agents" (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL,
        capabilities TEXT NOT NULL DEFAULT '[]',
        last_seen TEXT NOT NULL,
        created_at TEXT NOT NULL,
        token_hash TEXT,
        session_id TEXT,
        agent_status TEXT NOT NULL DEFAULT 'online',
        description TEXT,
        busy_expires_at TEXT,
        auth_state TEXT NOT NULL DEFAULT 'active'
          CHECK (auth_state IN ('active','legacy_bootstrap','revoked','recovery_pending','rotation_grace')),
        revoked_at TEXT,
        recovery_token_hash TEXT,
        managed INTEGER NOT NULL DEFAULT 0,
        rotation_grace_expires_at TEXT,
        previous_token_hash TEXT
      , visibility TEXT NOT NULL DEFAULT 'local' CHECK (visibility IN ('local','federated')), session_started_at TEXT, terminal_title_ref TEXT, last_drain_at TEXT, signal_received_at INTEGER, signal_kind TEXT, last_dispatched_at INTEGER, host_shell_pids TEXT, host_id TEXT, last_alive TEXT, agent_pid INTEGER, agent_pid_start TEXT, token_lookup TEXT, previous_token_lookup TEXT, class TEXT, server_version TEXT, cli_profile TEXT, first_authed_at TEXT, established_at TEXT, registration_recovery_hash TEXT, registration_recovery_expires_at TEXT);
CREATE TABLE mailbox (
      mailbox_id TEXT PRIMARY KEY,
      epoch TEXT NOT NULL,
      next_seq INTEGER NOT NULL DEFAULT 1
    , agent_name TEXT, created_at TEXT);
CREATE TABLE agent_cursor (
      mailbox_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      last_seen_seq INTEGER NOT NULL DEFAULT 0, agent_name TEXT, updated_at TEXT,
      PRIMARY KEY (mailbox_id, epoch)
    );
CREATE TABLE dashboard_prefs (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      theme TEXT NOT NULL DEFAULT 'catppuccin'
        CHECK (theme IN ('catppuccin', 'dark', 'light', 'custom')),
      custom_json TEXT,
      updated_at TEXT NOT NULL
    );
INSERT INTO "dashboard_prefs" ("id", "theme", "custom_json", "updated_at") VALUES (1, 'catppuccin', NULL, '2026-01-01T00:00:00.000Z');
CREATE TABLE inbox_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_name TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('message_received', 'message_read', 'broadcast_received')),
      created_at TEXT NOT NULL,
      source_pid INTEGER
    );
CREATE TABLE task_schemas (
      id          TEXT PRIMARY KEY,
      json_schema TEXT NOT NULL,
      created_by  TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );
INSERT INTO "task_schemas" ("id", "json_schema", "created_by", "created_at") VALUES ('ship_pong_v1', '{"type":"object","properties":{"ci_status":{"type":"string","enum":["green"]},"tests_passed":{"type":"integer","minimum":0},"summary":{"type":"string","minLength":1},"pr_number":{"type":"integer"},"head_sha":{"type":"string","minLength":7}},"required":["ci_status","tests_passed","summary"],"additionalProperties":true}', 'system', '2026-01-01T00:00:00.000Z');
INSERT INTO "task_schemas" ("id", "json_schema", "created_by", "created_at") VALUES ('audit_verdict_v1', '{"type":"object","properties":{"verdict":{"type":"string","enum":["SHIP","PATCH_THEN_SHIP","BLOCK"]},"summary":{"type":"string","minLength":1},"findings":{"type":"array"}},"required":["verdict","summary"],"additionalProperties":true}', 'system', '2026-01-01T00:00:00.000Z');
INSERT INTO "task_schemas" ("id", "json_schema", "created_by", "created_at") VALUES ('merge_ready_v1', '{"type":"object","properties":{"ci_green":{"type":"boolean"},"audit_ship":{"type":"boolean"},"head_sha":{"type":"string","minLength":7},"summary":{"type":"string","minLength":1}},"required":["ci_green","audit_ship","head_sha"],"additionalProperties":true}', 'system', '2026-01-01T00:00:00.000Z');
CREATE TABLE auth_meta (id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL DEFAULT 0);
INSERT INTO "auth_meta" ("id", "generation") VALUES (1, 0);
CREATE TABLE relay_edge (id INTEGER PRIMARY KEY CHECK (id = 1), edge_id TEXT NOT NULL CHECK (edge_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'), created_at TEXT NOT NULL);
INSERT INTO "relay_edge" ("id", "edge_id", "created_at") VALUES (1, '00000000-0000-4000-8000-000000000400', '2026-01-01T00:00:00.000Z');
CREATE TABLE agent_bindings (binding_id TEXT NOT NULL, edge_id TEXT NOT NULL, binding_version INTEGER NOT NULL DEFAULT 1, agent_name TEXT, agent_class TEXT, conversation_id TEXT NOT NULL, conversation_title TEXT, cwd TEXT, host_id TEXT NOT NULL, window_pid INTEGER NOT NULL, window_pid_start TEXT NOT NULL, bound_via TEXT NOT NULL, bound_at TEXT NOT NULL, last_verified_at TEXT, superseded_at TEXT, superseded_by TEXT, end_reason TEXT, supersede_reason TEXT, PRIMARY KEY (edge_id, binding_id));
CREATE TABLE connectors (edge_id TEXT NOT NULL, pid INTEGER NOT NULL, pid_start TEXT NOT NULL, parent_pid INTEGER, parent_start TEXT, build_id TEXT NOT NULL, deps_id TEXT, deps_state TEXT, node TEXT, commit_sha TEXT, dirty INTEGER, built_at TEXT, resolver_revision TEXT, install_dir TEXT NOT NULL, host_id TEXT, started_at TEXT NOT NULL, CHECK (substr(pid_start, -4) = ' UTC'), CHECK (parent_start IS NULL OR substr(parent_start, -4) = ' UTC'), PRIMARY KEY (edge_id, pid, pid_start));
CREATE INDEX idx_messages_to_status ON messages(to_agent, status);
CREATE INDEX idx_messages_created ON messages(created_at);
CREATE INDEX idx_webhooks_event ON webhook_subscriptions(event);
CREATE INDEX idx_delivery_webhook ON webhook_delivery_log(webhook_id);
CREATE INDEX idx_delivery_attempted ON webhook_delivery_log(attempted_at);
CREATE INDEX idx_audit_agent ON audit_log(agent_name);
CREATE INDEX idx_audit_tool ON audit_log(tool);
CREATE INDEX idx_audit_created ON audit_log(created_at);
CREATE INDEX idx_reencryption_run ON reencryption_progress(run_id);
CREATE UNIQUE INDEX idx_reencryption_active
      ON reencryption_progress(from_key_id, to_key_id, table_name)
      WHERE status = 'running';
CREATE INDEX idx_channels_name ON channels(name);
CREATE INDEX idx_channel_msgs_channel ON channel_messages(channel_id, created_at);
CREATE INDEX idx_agent_caps ON agent_capabilities(capability, agent_name);
CREATE INDEX idx_tasks_to_status ON tasks(to_agent, status);
CREATE INDEX idx_tasks_from ON tasks(from_agent);
CREATE INDEX idx_tasks_priority ON tasks(to_agent, status, priority, created_at);
CREATE INDEX idx_messages_priority
      ON messages(to_agent, status, priority, created_at);
CREATE INDEX idx_agents_name ON agents(name);
CREATE INDEX idx_agents_role ON agents(role);
CREATE INDEX idx_agents_auth_state ON agents(auth_state);
CREATE UNIQUE INDEX idx_mailbox_agent_name ON mailbox(agent_name);
CREATE INDEX idx_messages_to_seq ON messages(to_agent, seq);
CREATE INDEX idx_inbox_events_id_after ON inbox_events(id);
CREATE INDEX idx_inbox_events_agent_id ON inbox_events(agent_name, id);
CREATE INDEX idx_agents_token_lookup ON agents(token_lookup);
CREATE INDEX idx_agents_prev_token_lookup ON agents(previous_token_lookup) WHERE previous_token_hash IS NOT NULL;
CREATE INDEX idx_messages_from_disposition ON messages(from_agent, disposition);
CREATE TRIGGER relay_edge_immutable_insert BEFORE INSERT ON relay_edge BEGIN SELECT RAISE(ABORT, 'relay_edge is immutable: the edge identity is created once and never changed'); END;
CREATE TRIGGER relay_edge_immutable_update BEFORE UPDATE ON relay_edge BEGIN SELECT RAISE(ABORT, 'relay_edge is immutable: the edge identity is created once and never changed'); END;
CREATE TRIGGER relay_edge_immutable_delete BEFORE DELETE ON relay_edge BEGIN SELECT RAISE(ABORT, 'relay_edge is immutable: the edge identity is created once and never changed'); END;
CREATE TRIGGER messages_priority_domain_insert BEFORE INSERT ON messages WHEN NEW.priority NOT IN ('critical', 'high', 'normal', 'low') BEGIN SELECT RAISE(ABORT, 'messages.priority must be one of critical, high, normal, low (ADR-0046: the domain is enforced at write)'); END;
CREATE TRIGGER messages_priority_domain_update BEFORE UPDATE OF priority ON messages WHEN NEW.priority NOT IN ('critical', 'high', 'normal', 'low') BEGIN SELECT RAISE(ABORT, 'messages.priority must be one of critical, high, normal, low (ADR-0046: the domain is enforced at write)'); END;
CREATE TRIGGER channel_messages_priority_domain_insert BEFORE INSERT ON channel_messages WHEN NEW.priority NOT IN ('critical', 'high', 'normal', 'low') BEGIN SELECT RAISE(ABORT, 'channel_messages.priority must be one of critical, high, normal, low (ADR-0046: the domain is enforced at write)'); END;
CREATE TRIGGER channel_messages_priority_domain_update BEFORE UPDATE OF priority ON channel_messages WHEN NEW.priority NOT IN ('critical', 'high', 'normal', 'low') BEGIN SELECT RAISE(ABORT, 'channel_messages.priority must be one of critical, high, normal, low (ADR-0046: the domain is enforced at write)'); END;
CREATE INDEX idx_agent_bindings_anchor ON agent_bindings(edge_id, host_id, window_pid, window_pid_start);
CREATE UNIQUE INDEX idx_agent_bindings_current_anchor ON agent_bindings(edge_id, host_id, window_pid, window_pid_start) WHERE superseded_at IS NULL;
CREATE INDEX idx_agent_bindings_agent_name ON agent_bindings(edge_id, agent_name);
CREATE INDEX idx_agent_bindings_conversation ON agent_bindings(edge_id, conversation_id);
CREATE TRIGGER agent_bindings_local_edge_insert BEFORE INSERT ON agent_bindings WHEN NEW.edge_id IS NOT (SELECT edge_id FROM relay_edge WHERE id = 1) BEGIN SELECT RAISE(ABORT, 'agent_bindings: foreign edge_id refused (no federation ingress before v2.3; rows are stamped from relay_edge only)'); END;
CREATE TRIGGER agent_bindings_local_edge_update BEFORE UPDATE OF edge_id ON agent_bindings WHEN NEW.edge_id IS NOT (SELECT edge_id FROM relay_edge WHERE id = 1) BEGIN SELECT RAISE(ABORT, 'agent_bindings: foreign edge_id refused (no federation ingress before v2.3; rows are stamped from relay_edge only)'); END;
CREATE INDEX idx_connectors_parent ON connectors(edge_id, host_id, parent_pid, parent_start);
CREATE TRIGGER connectors_local_edge_insert BEFORE INSERT ON connectors WHEN NEW.edge_id IS NOT (SELECT edge_id FROM relay_edge WHERE id = 1) BEGIN SELECT RAISE(ABORT, 'connectors: foreign edge_id refused (no federation ingress before v2.3; rows are stamped from relay_edge only)'); END;
CREATE TRIGGER connectors_local_edge_update BEFORE UPDATE OF edge_id ON connectors WHEN NEW.edge_id IS NOT (SELECT edge_id FROM relay_edge WHERE id = 1) BEGIN SELECT RAISE(ABORT, 'connectors: foreign edge_id refused (no federation ingress before v2.3; rows are stamped from relay_edge only)'); END;
