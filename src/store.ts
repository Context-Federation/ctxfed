// SQLite persistence. Records are stored as JSON documents keyed by id, with the columns needed for filtering
// pulled out. The schema lives in migrations.ts and is applied when the store opens.
import { DatabaseSync } from "node:sqlite";
import { CORE_MIGRATIONS, migrate } from "./migrations.js";
import type { AnyRecord, Entity, Link, Memory, RecordType, Role, Space, User } from "./types.js";

export class Store {
  readonly db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;");
    migrate(this.db, "core", CORE_MIGRATIONS, { file: path, log: (m) => console.error(m) });
  }

  /** Runs fn in a transaction. Rolls back when fn throws or when rollback is true (dry runs). */
  tx<T>(fn: () => T, rollback = false): T {
    this.db.exec("BEGIN");
    try {
      const out = fn();
      this.db.exec(rollback ? "ROLLBACK" : "COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // users
  putUser(u: User) {
    this.db.prepare("INSERT OR REPLACE INTO users (id, json) VALUES (?, ?)").run(u.id, JSON.stringify(u));
  }
  users(): User[] {
    return (this.db.prepare("SELECT json FROM users ORDER BY id").all() as { json: string }[]).map((r) => JSON.parse(r.json) as User);
  }
  user(id: string): User | undefined {
    const r = this.db.prepare("SELECT json FROM users WHERE id = ?").get(id) as { json: string } | undefined;
    return r && JSON.parse(r.json);
  }

  // spaces
  putSpace(s: Space) {
    this.db.prepare("INSERT OR REPLACE INTO spaces (id, json) VALUES (?, ?)").run(s.id, JSON.stringify(s));
  }
  spaces(): Space[] {
    return (this.db.prepare("SELECT json FROM spaces").all() as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  setMember(space: string, user: string, role: Role) {
    this.db.prepare("INSERT OR REPLACE INTO members (space, user, role) VALUES (?, ?, ?)").run(space, user, role);
  }
  removeMember(space: string, user: string) {
    this.db.prepare("DELETE FROM members WHERE space = ? AND user = ?").run(space, user);
  }
  members(): { space: string; user: string; role: Role }[] {
    return this.db.prepare("SELECT space, user, role FROM members").all() as never;
  }

  // records
  put(type: RecordType, r: AnyRecord) {
    this.db
      .prepare("INSERT OR REPLACE INTO records (id, type, space, json) VALUES (?, ?, ?, ?)")
      .run(r.id, type, r.space, JSON.stringify(r));
  }
  get(id: string): AnyRecord | undefined {
    const r = this.db.prepare("SELECT json FROM records WHERE id = ?").get(id) as { json: string } | undefined;
    return r && JSON.parse(r.json);
  }
  delete(id: string) {
    this.db.prepare("DELETE FROM records WHERE id = ?").run(id);
  }
  /** All records of a type in the given spaces. */
  list<T extends AnyRecord>(type: RecordType, spaces: Iterable<string>): T[] {
    const ids = [...spaces];
    if (ids.length === 0) return [];
    const q = `SELECT json FROM records WHERE type = ? AND space IN (${ids.map(() => "?").join(",")})`;
    return (this.db.prepare(q).all(type, ...ids) as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  entities(spaces: Iterable<string>) { return this.list<Entity>("entity", spaces); }
  memories(spaces: Iterable<string>) { return this.list<Memory>("memory", spaces); }
  links(spaces: Iterable<string>) { return this.list<Link>("link", spaces); }

  /** Usage signals for `ctxfed doctor` (does the agent call the brief unprompted?). No content, only event names. */
  logUsage(event: string, client: string, detail?: string) {
    this.db.prepare("INSERT INTO usage (at, event, client, detail) VALUES (?, ?, ?, ?)").run(new Date().toISOString(), event, client, detail ?? null);
  }
  usageSince(since: string): { event: string; client: string; n: number }[] {
    return this.db.prepare("SELECT event, client, COUNT(*) AS n FROM usage WHERE at >= ? GROUP BY event, client ORDER BY n DESC").all(since) as never;
  }

  /** A move that widens who can see a record, waiting for a person (spec §4.7.4). Moves from one bulk item share a
   *  review group (§5.4.4.1), so they can be confirmed or rejected together. */
  addPendingMove(m: { id: string; record: string; to_space: string; by_user: string; created_at: string; review_group?: string | null }) {
    this.db
      .prepare("INSERT INTO pending_moves (id, record, to_space, by_user, created_at, review_group) VALUES (?, ?, ?, ?, ?, ?)")
      .run(m.id, m.record, m.to_space, m.by_user, m.created_at, m.review_group ?? null);
  }
  pendingMoves(): { id: string; record: string; to_space: string; by_user: string; review_group: string | null; created_at: string }[] {
    return this.db.prepare("SELECT id, record, to_space, by_user, review_group, created_at FROM pending_moves ORDER BY created_at, id").all() as never;
  }
  deletePendingMove(id: string) {
    this.db.prepare("DELETE FROM pending_moves WHERE id = ?").run(id);
  }
}
