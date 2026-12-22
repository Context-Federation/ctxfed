// SQLite persistence. Records are stored as JSON documents keyed by id, with the columns needed for filtering
// pulled out. The schema lives in migrations.ts and is applied when the store opens.
import { DatabaseSync } from "node:sqlite";
import { CORE_MIGRATIONS, migrate } from "./migrations.js";
import type { AnyRecord, Entity, Link, Memory, RecordType, Role, Space, User } from "./types.js";
import { clock, isCurrent } from "./util.js";

export interface Answer { memory: string; user: string; by_user: string; space: string; said: "accepted" | "preference" | "dismissed"; kind: string; text: string; detail: string | null; at: string }

export class Store {
  readonly db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;");
    migrate(this.db, "core", CORE_MIGRATIONS, { file: path, log: (m) => console.error(m) });
    // A bulk move used to store a skill it was given by id as a link, which hid the skill. Its versions are intact, so
    // giving it its type back is all it needs. An id range on the primary key: free when there is nothing to repair.
    // One that ended up in a shared space waits for an owner there: nobody there confirmed it, and it was never served.
    this.db.exec(`UPDATE skill_versions SET state = 'proposed', json = json_set(json, '$.state', 'proposed', '$.provenance.confirmed_by', json('null'))
      WHERE state = 'confirmed' AND skill IN (SELECT r.id FROM records r JOIN spaces s ON s.id = r.space
        WHERE r.id >= 'skl_' AND r.id < 'skl\`' AND r.type <> 'skill' AND json_extract(s.json, '$.kind') = 'shared')`);
    this.db.exec("UPDATE records SET type = 'skill' WHERE id >= 'skl_' AND id < 'skl`' AND type <> 'skill'");
    this.keepSelves();
  }

  /** Each person's own card ("me") lives in their Personal space. One that was moved out, ended or deleted before that was
   *  refused (spec §4.7.4) comes back at start-up: without it their AI tools have nothing to say things about. */
  private keepSelves() {
    const spaces = new Map(this.spaces().map((s) => [s.id, s]));
    for (const u of this.users()) {
      const e = this.get(u.me) as Entity | undefined, home = spaces.get(u.root_space), in_ = e && spaces.get(e.space);
      if (!home || !u.me?.startsWith("ent_") || (e && in_?.kind === "personal" && !e.valid_to)) continue;
      const now = new Date().toISOString(), own = in_?.kind === "personal";
      this.put("entity", { ...(e ?? { id: u.me, type: "person", slug: "me", aliases: [], attributes: {}, scope: [], provenance: { actor: { kind: "system", client: "repair" }, sources: [], confirmed_by: null }, created_at: now, extensions: {} }),
        // In a shared space others could have renamed it.
        label: own ? e!.label : u.label, space: own ? e!.space : home.id, valid_to: null, updated_at: now });
      this.dropMovesOf(u.me);
    }
  }

  private depth = 0;
  /** Runs fn in a transaction. Rolls back when fn throws or when rollback is true (dry runs). Inside another one it is a
   *  part of it: undone alone when it throws, and with the whole when the outer one does. */
  tx<T>(fn: () => T, rollback = false): T {
    const inner = this.depth > 0 ? `t${this.depth}` : "";
    const undo = inner ? `ROLLBACK TO ${inner}; RELEASE ${inner}` : "ROLLBACK";
    this.db.exec(inner ? `SAVEPOINT ${inner}` : "BEGIN");
    this.depth++;
    try {
      const out = fn();
      this.db.exec(rollback ? undo : inner ? `RELEASE ${inner}` : "COMMIT");
      return out;
    } catch (e) {
      this.db.exec(undo);
      throw e;
    } finally { this.depth--; }
  }

  // users
  putUser(u: User) {
    this.db.prepare("INSERT OR REPLACE INTO users (id, json) VALUES (?, ?)").run(u.id, JSON.stringify(u));
  }
  users(): User[] {
    return (this.db.prepare("SELECT json FROM users ORDER BY id").all() as { json: string }[]).map((r) => JSON.parse(r.json) as User);
  }
  userIds(): string[] {
    return (this.db.prepare("SELECT id FROM users").all() as { id: string }[]).map((r) => r.id);
  }
  /** The entity ids that are somebody themself. */
  selves(): Set<string> {
    return new Set((this.db.prepare("SELECT json_extract(json, '$.me') AS me FROM users").all() as { me: string }[]).map((r) => r.me));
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
    // Never changes what a stored record is: a wrong type would hide it from every list.
    const done = this.db
      .prepare(`INSERT INTO records (id, type, space, json) VALUES (?, ?, ?, ?)
                ON CONFLICT (id) DO UPDATE SET space = excluded.space, json = excluded.json WHERE type = excluded.type`)
      .run(r.id, type, r.space, JSON.stringify(r));
    if (!done.changes) throw new Error(`Record ${r.id} is not a ${type}`);
    // What ended is not moved later by a request from before: nobody would see it on the card that asks (spec §8.1).
    const until = (r as Memory).valid_to;
    if (until && new Date(until) <= clock.now()) this.dropMovesOf(r.id);
  }
  get(id: string): AnyRecord | undefined {
    const r = this.db.prepare("SELECT json FROM records WHERE id = ?").get(id) as { json: string } | undefined;
    return r && JSON.parse(r.json);
  }
  delete(id: string) {
    this.db.prepare("DELETE FROM records WHERE id = ?").run(id);
    this.dropMovesOf(id);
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
  /** The memories in force now. What ended stays out before it is parsed: with years of history that is most of the time a page takes. */
  current(spaces: Iterable<string>): Memory[] {
    const day = new Date(clock.now().getTime() - 2 * 86_400_000).toISOString(), until = "json_extract(json, '$.valid_to')";
    const q = `SELECT json FROM records WHERE type = 'memory' AND space IN (SELECT value FROM json_each(?)) AND (${until} IS NULL OR ${until} >= ? OR ${until} NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*')`;
    return (this.db.prepare(q).all(JSON.stringify([...spaces]), day) as { json: string }[]).map((r) => JSON.parse(r.json) as Memory).filter((m) => isCurrent(m));
  }
  links(spaces: Iterable<string>) { return this.list<Link>("link", spaces); }
  /** Rules in these spaces: for checks that must see rules the caller can't read. Never shown to anyone. Finds them by
   *  the text of the stored JSON, which is many times quicker than parsing every memory. */
  rules(spaces: string[]): Memory[] {
    if (!spaces.length) return [];
    const q = `SELECT json FROM records WHERE type = 'memory' AND space IN (${spaces.map(() => "?").join(",")}) AND instr(json, '"kind":"rule"')`;
    return (this.db.prepare(q).all(...spaces) as { json: string }[]).map((r) => JSON.parse(r.json) as Memory).filter((m) => m.kind === "rule");
  }

  /** Usage signals for `ctxfed doctor` (does the agent call the brief unprompted?). No content, only event names. */
  logUsage(event: string, client: string, detail?: string) {
    this.db.prepare("INSERT INTO usage (at, event, client, detail) VALUES (?, ?, ?, ?)").run(new Date().toISOString(), event, client, detail ?? null);
  }
  usageSince(since: string): { event: string; client: string; n: number }[] {
    return this.db.prepare("SELECT event, client, COUNT(*) AS n FROM usage WHERE at >= ? GROUP BY event, client ORDER BY n DESC").all(since) as never;
  }

  /** A move that widens who can see a record, waiting for a person (spec §4.7.4). Moves from one bulk item share a
   *  review group (§5.4.4.1), so they can be confirmed or rejected together. */
  addPendingMove(m: { id: string; record: string; to_space: string; by_user: string; created_at: string; review_group?: string | null; client?: string | null }) {
    this.db
      .prepare("INSERT INTO pending_moves (id, record, to_space, by_user, created_at, review_group, client) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(m.id, m.record, m.to_space, m.by_user, m.created_at, m.review_group ?? null, m.client ?? null);
  }
  pendingMoves(): { id: string; record: string; to_space: string; by_user: string; review_group: string | null; client: string | null; created_at: string }[] {
    return this.db.prepare("SELECT id, record, to_space, by_user, review_group, client, created_at FROM pending_moves ORDER BY created_at, id").all() as never;
  }
  deletePendingMove(id: string) {
    this.db.prepare("DELETE FROM pending_moves WHERE id = ?").run(id);
  }
  /** What an owner said to somebody else's suggestion, for that person to read once (spec §8.1). */
  addAnswer(a: Answer) {
    this.db.prepare("INSERT OR REPLACE INTO answers (memory, user, by_user, space, said, kind, text, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(a.memory, a.user, a.by_user, a.space, a.said, a.kind, a.text, a.detail, a.at);
  }
  answers(user: string): Answer[] {
    return this.db.prepare("SELECT memory, user, by_user, space, said, kind, text, detail, at FROM answers WHERE user = ? ORDER BY at, memory").all(user) as never;
  }
  /** `user`: only when it is for them. */
  deleteAnswer(memory: string, user?: string) {
    this.db.prepare("DELETE FROM answers WHERE memory = ? AND user = COALESCE(?, user)").run(memory, user ?? null);
  }
  private dropMovesOf(record: string) {
    this.db.prepare("DELETE FROM pending_moves WHERE record = ?").run(record);
  }
}
