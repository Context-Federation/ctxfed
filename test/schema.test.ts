// The schema is defined only by migrations (src/migrations.ts). These tests catch schema changes made without a
// migration, broken upgrades from older databases, and code running against a newer database than it knows.
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CORE_MIGRATIONS, migrate, schemaVersions } from "../src/migrations.js";
import { Store } from "../src/store.js";

const SNAPSHOT = new URL("./schema.snapshot.sql", import.meta.url);

function dump(db: DatabaseSync): string {
  return (db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { sql: string }[])
    .map((r) => r.sql.replace(/\s+/g, " ").trim() + ";").join("\n") + "\n";
}

describe("database schema", () => {
  it("matches test/schema.snapshot.sql (run with UPDATE_SCHEMA=1 after adding a migration)", () => {
    const now = dump(new Store().db);
    if (process.env.UPDATE_SCHEMA || !existsSync(SNAPSHOT)) writeFileSync(SNAPSHOT, now);
    expect(now).toBe(readFileSync(SNAPSHOT, "utf8"));
  });

  it("upgrades a database made before migrations existed, keeping its data, with a backup first", () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-schema-"));
    const file = join(dir, "old.db");
    // What the code created before migrations: tables made on first use, without the columns added later.
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE users (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE spaces (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE members (space TEXT NOT NULL, user TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (space, user));
      CREATE TABLE records (id TEXT PRIMARY KEY, type TEXT NOT NULL, space TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX records_space ON records (space);
      CREATE TABLE usage (at TEXT NOT NULL, event TEXT NOT NULL, client TEXT NOT NULL, detail TEXT);
      CREATE TABLE pending_moves (id TEXT PRIMARY KEY, record TEXT NOT NULL, to_space TEXT NOT NULL, by_user TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE hook_keys (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, user TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL, last_used TEXT);
      CREATE TABLE identities (issuer TEXT NOT NULL, subject TEXT NOT NULL, user TEXT NOT NULL, email TEXT, created_at TEXT NOT NULL, PRIMARY KEY (issuer, subject));
      INSERT INTO users VALUES ('lena', '{"id":"lena","label":"Lena","me":"ent_1"}');
      INSERT INTO records VALUES ('mem_1', 'memory', 'sp_1', '{"id":"mem_1","text":"Prefers tea."}');
      INSERT INTO hook_keys VALUES ('hk_1', 'h', 'lena', 'laptop', '2026-11-01', NULL);
      INSERT INTO identities VALUES ('https://accounts.google.com', 'g1', 'lena', 'c@x.example', '2026-11-01');`);
    old.close();

    const store = new Store(file);
    expect(schemaVersions(store.db)).toEqual({ core: CORE_MIGRATIONS.length });
    expect(store.user("lena")?.label).toBe("Lena");
    expect((store.db.prepare("SELECT json FROM records WHERE id = 'mem_1'").get() as { json: string }).json).toContain("Prefers tea.");
    expect(store.db.prepare("SELECT spaces FROM hook_keys WHERE id = 'hk_1'").get()).toEqual({ spaces: '["~"]' });   // old keys read only ~
    expect(store.db.prepare("SELECT verified FROM identities").get()).toEqual({ verified: 0 });
    expect(dump(store.db)).toBe(dump(new Store().db));                       // ends up exactly like a fresh database
    expect(readdirSync(dir).some((f) => f.startsWith("old.db.pre-core-1") && f.endsWith(".bak"))).toBe(true);

    // Opening it again changes nothing and makes no new backup.
    const before = readdirSync(dir).length;
    new Store(file);
    expect(readdirSync(dir).length).toBe(before);
  });

  it("refuses to run against a database from newer code, and rolls back a failing migration", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db, "core", CORE_MIGRATIONS);
    db.prepare("INSERT INTO schema_migrations VALUES ('core', ?, 'from the future', '2030-01-01')").run(CORE_MIGRATIONS.length + 1);
    expect(() => migrate(db, "core", CORE_MIGRATIONS)).toThrow(/newer than this code/);

    const t = new DatabaseSync(":memory:");
    const broken = [{ id: 1, name: "ok", up: (d: DatabaseSync) => d.exec("CREATE TABLE a (x)") },
                    { id: 2, name: "fails halfway", up: (d: DatabaseSync) => { d.exec("CREATE TABLE b (x)"); d.exec("NOT SQL"); } }];
    expect(() => migrate(t, "test", broken)).toThrow(/test migration 2 \(fails halfway\) failed/);
    expect(schemaVersions(t)).toEqual({ test: 1 });
    expect(t.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'b'").get()).toEqual({ n: 0 });   // rolled back
    expect(() => migrate(t, "test", [{ id: 2, name: "gap", up: () => {} }])).toThrow(/numbered 1, 2, 3/);
  });
});
