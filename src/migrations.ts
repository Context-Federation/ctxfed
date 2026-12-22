// Database schema, as an ordered list of migrations. This is the only place tables are created or changed.
//
// Rules (see docs/DATABASE.md):
// - Never edit a migration that has shipped. Add a new one with the next id.
// - Each migration runs once, in a transaction, and is recorded in schema_migrations.
// - Products that embed core keep their own list under their own namespace.
// - test/schema.test.ts compares the result with test/schema.snapshot.sql: a schema change without a migration fails CI.
import { copyFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  id: number;
  name: string;
  up: (db: DatabaseSync) => void;
}

export const LAST_USED_MIGRATION = "when connections were last used";

/** Adds a column if it isn't there yet (older databases created it with a try/catch ALTER). */
export function addColumn(db: DatabaseSync, table: string, column: string, decl: string) {
  const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

export const CORE_MIGRATIONS: Migration[] = [
  {
    // Everything that existed before migrations, exactly as the code created it, so databases made by older
    // versions (production included) are recognised as version 1 without changes.
    id: 1, name: "baseline",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS members (space TEXT NOT NULL, user TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (space, user));
        CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, type TEXT NOT NULL, space TEXT NOT NULL, json TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS records_space ON records (space);
        CREATE TABLE IF NOT EXISTS usage (at TEXT NOT NULL, event TEXT NOT NULL, client TEXT NOT NULL, detail TEXT);
        CREATE TABLE IF NOT EXISTS pending_moves (id TEXT PRIMARY KEY, record TEXT NOT NULL, to_space TEXT NOT NULL,
                                                  by_user TEXT NOT NULL, created_at TEXT NOT NULL);
        -- hosted
        CREATE TABLE IF NOT EXISTS web_sessions (hash TEXT PRIMARY KEY, user TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS oauth_clients (client_id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS oauth_txns (id TEXT PRIMARY KEY, json TEXT NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS oauth_connections (id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT);
        CREATE TABLE IF NOT EXISTS oauth_codes (hash TEXT PRIMARY KEY, connection TEXT NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
                                                challenge TEXT NOT NULL, resource TEXT, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS oauth_tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, connection TEXT NOT NULL, client_id TEXT NOT NULL,
                                                 resource TEXT, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS credentials (user TEXT PRIMARY KEY, hash TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS invites (email TEXT PRIMARY KEY, user TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS space_invites (email TEXT NOT NULL, space TEXT NOT NULL, role TEXT NOT NULL, invited_by TEXT NOT NULL,
                                                  created_at TEXT NOT NULL, PRIMARY KEY (email, space));
        CREATE TABLE IF NOT EXISTS hook_keys (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, user TEXT NOT NULL, label TEXT NOT NULL,
                                              created_at TEXT NOT NULL, last_used TEXT);
        CREATE TABLE IF NOT EXISTS signin_states (state TEXT PRIMARY KEY, json TEXT NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS identities (issuer TEXT NOT NULL, subject TEXT NOT NULL, user TEXT NOT NULL, email TEXT,
                                               created_at TEXT NOT NULL, PRIMARY KEY (issuer, subject));
        CREATE TABLE IF NOT EXISTS merge_dismissed (user TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY (user, a, b));
        CREATE TABLE IF NOT EXISTS data_imports (id TEXT PRIMARY KEY, user TEXT NOT NULL, json TEXT NOT NULL, expires INTEGER NOT NULL);
      `);
      addColumn(db, "hook_keys", "spaces", `TEXT NOT NULL DEFAULT '["~"]'`);
      addColumn(db, "identities", "verified", "INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // The lookups that run on every request: records by type within spaces, a person's memberships, tokens by
    // connection, identities by user and email, and pending invites by email.
    id: 2, name: "indexes for common lookups",
    up: (db) => db.exec(`
      CREATE INDEX IF NOT EXISTS records_type_space ON records (type, space);
      CREATE INDEX IF NOT EXISTS members_user ON members (user);
      CREATE INDEX IF NOT EXISTS oauth_tokens_connection ON oauth_tokens (connection);
      CREATE INDEX IF NOT EXISTS oauth_codes_connection ON oauth_codes (connection);
      CREATE INDEX IF NOT EXISTS identities_user ON identities (user);
      CREATE INDEX IF NOT EXISTS identities_email ON identities (email);
      CREATE INDEX IF NOT EXISTS hook_keys_user ON hook_keys (user);
      CREATE INDEX IF NOT EXISTS web_sessions_user ON web_sessions (user);
      CREATE INDEX IF NOT EXISTS usage_at ON usage (at);
    `),
  },
  {
    // Hourly counters for the Admin page's health view: requests by route and tool calls by tool, with errors and time.
    id: 3, name: "hourly metrics",
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS metrics_hourly (hour TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
                                                 errors INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0, max_ms INTEGER NOT NULL DEFAULT 0,
                                                 PRIMARY KEY (hour, kind, name));
    `),
  },
  {
    // Who was active on which day (opaque user ids, no content), for daily and weekly active users.
    id: 4, name: "daily activity",
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS activity_daily (day TEXT NOT NULL, user TEXT NOT NULL, tool_calls INTEGER NOT NULL DEFAULT 0,
                                                 web_requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, user));
      CREATE INDEX IF NOT EXISTS activity_daily_user ON activity_daily (user);
    `),
  },
  {
    // Used authorization codes and rotated refresh tokens are kept (marked) until they expire, so a second use is
    // recognised as theft and the connection revoked (OAuth 2.1 §4.1.2, §4.3.1). Indexes for the nightly purge.
    id: 5, name: "oauth reuse detection",
    up: (db) => {
      addColumn(db, "oauth_codes", "used_at", "INTEGER");
      addColumn(db, "oauth_tokens", "used_at", "INTEGER");
      db.exec(`
        CREATE INDEX IF NOT EXISTS oauth_tokens_expires ON oauth_tokens (expires);
        CREATE INDEX IF NOT EXISTS web_sessions_expires ON web_sessions (expires);
      `);
    },
  },
  {
    // The session library (the session library spec): devices that send sessions, the index, transcript entries,
    // and native archives kept on disk.
    id: 6, name: "session library",
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS lib_devices (id TEXT PRIMARY KEY, user TEXT NOT NULL, label TEXT NOT NULL, os TEXT, key_hash TEXT NOT NULL UNIQUE,
                                              spaces TEXT NOT NULL, created_at TEXT NOT NULL, last_seen TEXT);
      CREATE INDEX IF NOT EXISTS lib_devices_user ON lib_devices (user);
      CREATE TABLE IF NOT EXISTS lib_sessions (id TEXT PRIMARY KEY, user TEXT NOT NULL, tool TEXT NOT NULL, native_id TEXT NOT NULL, space TEXT NOT NULL,
                                               created_at TEXT NOT NULL, updated_at TEXT NOT NULL, title TEXT, repo TEXT, cwd TEXT, bytes INTEGER NOT NULL DEFAULT 0,
                                               json TEXT NOT NULL, UNIQUE (user, tool, native_id));
      CREATE INDEX IF NOT EXISTS lib_sessions_user_updated ON lib_sessions (user, updated_at);
      CREATE INDEX IF NOT EXISTS lib_sessions_space ON lib_sessions (space);
      CREATE TABLE IF NOT EXISTS lib_entries (session TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (session, id));
      CREATE INDEX IF NOT EXISTS lib_entries_seq ON lib_entries (session, seq);
      CREATE TABLE IF NOT EXISTS lib_archives (session TEXT PRIMARY KEY, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, media_type TEXT NOT NULL,
                                               file_name TEXT NOT NULL, uploaded_at TEXT NOT NULL);
    `),
  },
  {
    // Transcript entries stored compressed (deflate), about 5× smaller; `json` stays for rows written before this.
    id: 7, name: "compressed session entries",
    up: (db) => addColumn(db, "lib_entries", "data", "BLOB"),
  },
  {
    // Moves from one bulk operation form a review group, confirmed or rejected together (spec §5.4.4.1).
    id: 8, name: "review groups for bulk moves",
    up: (db) => {
      addColumn(db, "pending_moves", "review_group", "TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS pending_moves_group ON pending_moves (review_group)");
    },
  },
  {
    // Shared skills (the Shared Skills spec §3): the skill itself is a record (type "skill"); its versions and file
    // contents live here, content-addressed per skill. Deleting the record deletes them.
    id: 9, name: "shared skills",
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS skill_versions (skill TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL, hash TEXT NOT NULL,
                                                 json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (skill, version));
      CREATE TABLE IF NOT EXISTS skill_blobs (skill TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL,
                                              PRIMARY KEY (skill, sha256));
      CREATE TRIGGER IF NOT EXISTS skill_record_deleted AFTER DELETE ON records WHEN OLD.type = 'skill'
        BEGIN DELETE FROM skill_versions WHERE skill = OLD.id; DELETE FROM skill_blobs WHERE skill = OLD.id; END;
    `),
  },
  {
    // The knowledge library (the knowledge library spec): sources, their run reports, documents per space, chunks
    // (the text itself, in order), and a full-text index over chunks kept in step by triggers. The cursor is private
    // to the server. Chunks carry their space so search filters by access before it ranks.
    id: 10, name: "knowledge library",
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS kn_sources (id TEXT PRIMARY KEY, space TEXT NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL, cursor TEXT,
                                             created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS kn_sources_space ON kn_sources (space, kind);
      CREATE TABLE IF NOT EXISTS kn_runs (source TEXT NOT NULL, started_at TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS kn_runs_source ON kn_runs (source, started_at);
      CREATE TABLE IF NOT EXISTS kn_documents (id TEXT PRIMARY KEY, source TEXT NOT NULL, item_id TEXT NOT NULL, space TEXT NOT NULL,
                                               version TEXT NOT NULL, sort_at TEXT NOT NULL, url TEXT, stored_bytes INTEGER NOT NULL,
                                               json TEXT NOT NULL, UNIQUE (source, item_id));
      CREATE INDEX IF NOT EXISTS kn_documents_space ON kn_documents (space, sort_at);
      CREATE INDEX IF NOT EXISTS kn_documents_url ON kn_documents (url);
      CREATE TABLE IF NOT EXISTS kn_chunks (id INTEGER PRIMARY KEY, doc TEXT NOT NULL, space TEXT NOT NULL, n INTEGER NOT NULL, hash TEXT NOT NULL,
                                            start INTEGER NOT NULL, end INTEGER NOT NULL, tokens INTEGER NOT NULL, heading_path TEXT NOT NULL,
                                            heading TEXT NOT NULL, text TEXT NOT NULL, UNIQUE (doc, n));
      CREATE INDEX IF NOT EXISTS kn_chunks_space ON kn_chunks (space);
      CREATE INDEX IF NOT EXISTS kn_chunks_hash ON kn_chunks (doc, hash);
      CREATE VIRTUAL TABLE IF NOT EXISTS kn_fts USING fts5(heading, text, content='kn_chunks', content_rowid='id',
                                                           tokenize='porter unicode61 remove_diacritics 2');
      CREATE TRIGGER IF NOT EXISTS kn_chunks_ai AFTER INSERT ON kn_chunks BEGIN
        INSERT INTO kn_fts (rowid, heading, text) VALUES (new.id, new.heading, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS kn_chunks_ad AFTER DELETE ON kn_chunks BEGIN
        INSERT INTO kn_fts (kn_fts, rowid, heading, text) VALUES ('delete', old.id, old.heading, old.text);
      END;
    `),
  },
  {
    // Embeddings for hybrid search (MCP Spec §6.2.1), only written when semantic search is on. Derived data: one
    // vector per memory or entity and per knowledge chunk, tagged with the model that made it and the hash of the text
    // it was made from. The space comes from the record or chunk itself (a join), so a move never leaves a stale
    // space behind. Deleting the record or chunk deletes its vector.
    id: 11, name: "embeddings",
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS emb_records (id TEXT PRIMARY KEY, model TEXT NOT NULL, hash TEXT NOT NULL, updated TEXT NOT NULL, vec BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS emb_chunks (id INTEGER PRIMARY KEY, model TEXT NOT NULL, vec BLOB NOT NULL);
      CREATE TRIGGER IF NOT EXISTS emb_records_ad AFTER DELETE ON records BEGIN DELETE FROM emb_records WHERE id = OLD.id; END;
      CREATE TRIGGER IF NOT EXISTS emb_chunks_ad AFTER DELETE ON kn_chunks BEGIN DELETE FROM emb_chunks WHERE id = OLD.id; END;
    `),
  },
  {
    // Knowledge sources' credentials (the knowledge library spec §3.4), for the default credential store: secrets
    // encrypted with AES-256-GCM under a server key that is not in this file. Source records hold the reference only.
    id: 12, name: "knowledge source credentials",
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS kn_credentials (id TEXT PRIMARY KEY, source TEXT NOT NULL, owner_user TEXT NOT NULL, iv BLOB NOT NULL,
                                                 tag BLOB NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS kn_credentials_source ON kn_credentials (source);
    `),
  },
  {
    // Proposals from documents a person rejected (the knowledge library spec §9.4): the same proposal from the same
    // document isn't offered again. A hash of the normalised text, never the text.
    id: 13, name: "rejected proposals",
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS kn_rejected (space TEXT NOT NULL, doc TEXT NOT NULL, text_hash TEXT NOT NULL, at TEXT NOT NULL,
                                              PRIMARY KEY (space, doc, text_hash));
      CREATE INDEX IF NOT EXISTS kn_rejected_doc ON kn_rejected (doc);
    `),
  },
  {
    // When each connection last read context and last saved, to the minute: the proof on the AI tools page that a tool works.
    id: 14, name: LAST_USED_MIGRATION,
    up: (db) => {
      addColumn(db, "oauth_connections", "last_read_at", "TEXT"); addColumn(db, "oauth_connections", "last_save_at", "TEXT");
      // The Claude Code key of the same computer, when a chat key was set up together with one.
      addColumn(db, "lib_devices", "computer", "TEXT");
    },
  },
  {
    // Accounts opened by an invitation to a shared space, and whose it was: each owner's invitations open a limited number.
    id: 15, name: "accounts opened by invitation",
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS invited_signups (user TEXT PRIMARY KEY, invited_by TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS invited_signups_by ON invited_signups (invited_by, created_at);
    `),
  },
  {
    id: 16, name: "which tool asked for a move, and answers for who suggested something",
    up: (db) => {
      addColumn(db, "pending_moves", "client", "TEXT");
      db.exec(`
        CREATE TABLE IF NOT EXISTS answers (memory TEXT PRIMARY KEY, user TEXT NOT NULL, by_user TEXT NOT NULL, space TEXT NOT NULL,
                                            said TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, detail TEXT, at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS answers_user ON answers (user, at);
      `);
    },
  },
];

function ensureTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (namespace TEXT NOT NULL, id INTEGER NOT NULL, name TEXT NOT NULL,
                                                          applied_at TEXT NOT NULL, PRIMARY KEY (namespace, id));`);
}

/** The highest applied migration id per namespace. */
export function schemaVersions(db: DatabaseSync): Record<string, number> {
  ensureTable(db);
  return Object.fromEntries((db.prepare("SELECT namespace, MAX(id) AS v FROM schema_migrations GROUP BY namespace").all() as { namespace: string; v: number }[])
    .map((r) => [r.namespace, r.v]));
}

export interface MigrateOptions {
  /** The database file, for a backup copy before changing an existing database (skipped for :memory:). */
  file?: string;
  /** How many backups to keep next to the database (default 3). */
  keepBackups?: number;
  log?: (msg: string) => void;
}

/**
 * Applies the migrations of one namespace that haven't run yet, in order, each in its own transaction.
 * Before changing a database that already has data, it copies the file to <file>.pre-<namespace>-<id>.bak.
 */
export function migrate(db: DatabaseSync, namespace: string, migrations: Migration[], opts: MigrateOptions = {}): number[] {
  ensureTable(db);
  const ids = migrations.map((m) => m.id);
  if (ids.some((id, i) => id !== i + 1)) throw new Error(`${namespace} migrations must be numbered 1, 2, 3… in order`);
  const done = new Set((db.prepare("SELECT id FROM schema_migrations WHERE namespace = ?").all(namespace) as { id: number }[]).map((r) => r.id));
  const known = Math.max(0, ...ids);
  const newest = Math.max(0, ...done);
  if (newest > known) throw new Error(`The database is at ${namespace} schema version ${newest}, newer than this code (${known}). Deploy the newer version, or restore a backup.`);
  const pending = migrations.filter((m) => !done.has(m.id));
  if (!pending.length) return [];

  const hasData = (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT IN ('schema_migrations')").get() as { n: number }).n > 0;
  let backup = "";
  if (opts.file && opts.file !== ":memory:" && existsSync(opts.file) && hasData) {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    backup = `${opts.file}.pre-${namespace}-${pending[0].id}.bak`;
    copyFileSync(opts.file, backup);
    // Keep the newest few.
    const dir = dirname(opts.file), base = basename(opts.file);
    const olds = readdirSync(dir).filter((f) => f.startsWith(`${base}.pre-${namespace}-`) && f.endsWith(".bak"))
      .sort((a, b) => Number(a.match(/-(\d+)\.bak$/)?.[1]) - Number(b.match(/-(\d+)\.bak$/)?.[1]));
    for (const f of olds.slice(0, Math.max(0, olds.length - (opts.keepBackups ?? 3)))) rmSync(join(dir, f));
  }

  const applied: number[] = [];
  for (const m of pending) {
    db.exec("BEGIN");
    try {
      m.up(db);
      db.prepare("INSERT INTO schema_migrations (namespace, id, name, applied_at) VALUES (?, ?, ?, ?)").run(namespace, m.id, m.name, new Date().toISOString());
      db.exec("COMMIT");
      applied.push(m.id);
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`${namespace} migration ${m.id} (${m.name}) failed: ${(e as Error).message}${backup ? `; a copy from before is at ${backup}` : ""}`);
    }
  }
  // One line for an upgrade, nothing for a new database: its setup is not news to anyone.
  // (Another namespace's first tables in a database that already has core's are new too.)
  if (newest || backup) opts.log?.(`Updated the database (${namespace} schema ${newest} to ${applied.at(-1)})${backup ? `; a copy from before is at ${backup}` : ""}`);
  return applied;
}
