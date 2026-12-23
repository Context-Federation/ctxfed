// The session library store (the session library spec): devices and their keys, idempotent sync, listing with
// access by space, transcripts, native archives on disk, deletion and usage for plan limits.
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { basename, dirname, join } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { ulid } from "ulid";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { spacesForUser } from "../hosted/accounts.js";
import { repoKey } from "../resolve.js";
import { isDiskFull } from "../storage.js";
import { CFError, type Connection, type Entity } from "../types.js";
import { nowIso } from "../util.js";
import { redactEntries, redactValue } from "./redact.js";
import type { Entry, IndexEntry } from "./types.js";

const sha = (s: string) => createHash("sha256").update(s).digest("base64url");
const MAX_SESSIONS_PER_SYNC = 50;
export const MAX_SYNC_BYTES = 10 * 1024 * 1024;
export const MAX_TRANSCRIPT_BYTES = 20 * 1024 * 1024;
/** Largest original file accepted in one upload. */
export const MAX_ARCHIVE_BYTES = 60 * 1024 * 1024;

/** The entry a conversation ends with, when its tool says so. */
export const headOf = (s: IndexEntry) => s.extensions?.["dev.contextfederation/head"] as string | undefined;
/** Entries along the active branch (head to root), oldest first. */
export function shownOf<T extends { id: string; parent?: string | null }>(all: T[], head: string | undefined): T[] {
  if (!head || !all.some((e) => e.id === head)) return all;
  const byId = new Map(all.map((e) => [e.id, e])), path: T[] = [], seen = new Set<string>();
  for (let e = byId.get(head); e && !seen.has(e.id); e = e.parent ? byId.get(e.parent) : undefined) { seen.add(e.id); path.push(e); }
  // Entries without a parent link (linear sources) stay in order if the chain is incomplete.
  return path.length > 1 ? path.reverse() : all;
}

export class LibraryError extends Error { constructor(message: string, readonly status = 400) { super(message); } }

export interface Device { id: string; user: string; label: string; os: string | null; spaces: string[]; created_at: string; last_seen: string | null;
  /** The Claude Code key of the same computer, when they were set up together. */ computer?: string | null }
export interface SyncSession { index: IndexEntry; entries?: Entry[]; head?: string | null }
export interface SyncResult { native_id: string; tool: string; id?: string; cursor?: string | null; space?: string; accepted: number; skipped_reason?: string; /** It wasn't here before. */ created?: boolean }
export interface LibraryLimits { maxBytes?: (user: string) => number | undefined; maxArchiveBytes?: (user: string) => number | undefined;
  /** What to say when one of these limits stops a chat or a file, from a product that knows why and what to do. */
  whenFull?: (user: string) => string | undefined;
  /** Refuse new data of every kind when the disk is fuller than this (0–1): sets CF.storage. Off when unset. */
  maxDiskUse?: number }

const LOST_SPACE = "This chat is in a space it can't be saved to any more, so nothing new was added to it.";

const conn = (user: string, granted: string[]): Connection => ({ user, granted, default_write_space: granted[0] ?? "~", elicitation: false, trusted_for_rules: false, client: "library" });

export class Library {
  constructor(private cf: CF, private opts: { archiveDir?: string; limits?: LibraryLimits } = {}) {
    // The disk limit covers every kind of data, not only sessions, unless the server sets its own on cf.storage.
    const max = opts.limits?.maxDiskUse;
    if (max !== undefined && cf.storage.maxDiskUse === undefined) cf.storage = { maxDiskUse: max, ...(opts.archiveDir ? { dir: dirname(opts.archiveDir) } : {}) };
  }
  private get db() { return this.cf.store.db; }

  // ---- devices --------------------------------------------------------------------------------------------
  createDevice(user: string, label: string, spaces: string[] = ["~"], os: string | null = null, computer: string | null = null): { id: string; key: string } {
    const access = new Access(this.cf.store, conn(user, spaces));
    // Sessions go only to spaces the person can write; a key may also name spaces they can only read, to sync
    // their shared skills (the Shared Skills spec §7.5).
    const bad = spaces.filter((p) => { const id = access.byPath(p)?.id; return !id || !access.readable.has(id); });
    if (bad.length) throw new LibraryError(`You can't use ${bad.join(", ")}.`);
    if (!spaces.some((p) => access.writable.has(access.byPath(p)!.id))) throw new LibraryError("You can't save to any of these spaces: add one you can save to (a key may also name spaces you can only read, for skills).");
    const id = `dev_${ulid()}`;
    const key = `cfd_${randomBytes(24).toString("base64url")}`;
    this.db.prepare("INSERT INTO lib_devices (id, user, label, os, key_hash, spaces, created_at, computer) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, user, (label.trim() || "My computer").slice(0, 60), os, sha(key), JSON.stringify(spaces.length ? spaces : ["~"]), nowIso(), computer);
    return { id, key };
  }
  devices(user: string): Device[] {
    return (this.db.prepare("SELECT id, user, label, os, spaces, created_at, last_seen, computer FROM lib_devices WHERE user = ? ORDER BY created_at DESC").all(user) as (Omit<Device, "spaces"> & { spaces: string })[])
      .map((d) => ({ ...d, spaces: JSON.parse(d.spaces) as string[] }));
  }
  revokeDevice(user: string, id: string): boolean { return this.db.prepare("DELETE FROM lib_devices WHERE id = ? AND user = ?").run(id, user).changes > 0; }
  deviceForKey(key: string): Device | undefined {
    if (!key.startsWith("cfd_")) return undefined;
    const d = this.db.prepare("SELECT id, user, label, os, spaces, created_at, last_seen FROM lib_devices WHERE key_hash = ?").get(sha(key)) as (Omit<Device, "spaces"> & { spaces: string }) | undefined;
    if (!d || !this.cf.store.user(d.user)) return undefined;
    return { ...d, spaces: JSON.parse(d.spaces) };
  }

  // ---- sync -----------------------------------------------------------------------------------------------
  /** Spec §5.3: idempotent by (user, tool, native_id); appends only entries the server doesn't have. */
  sync(device: Device, body: { device?: { label?: string; os?: string }; sessions: SyncSession[] }): SyncResult[] {
    if (!Array.isArray(body.sessions)) throw new LibraryError("sessions is required");
    if (body.sessions.length > MAX_SESSIONS_PER_SYNC) throw new LibraryError(`At most ${MAX_SESSIONS_PER_SYNC} sessions per request.`, 413);
    const now = nowIso();
    this.db.prepare("UPDATE lib_devices SET last_seen = ?, os = COALESCE(?, os), label = COALESCE(?, label) WHERE id = ?")
      .run(now, body.device?.os ?? null, body.device?.label?.slice(0, 60) ?? null, device.id);
    const access = new Access(this.cf.store, conn(device.user, device.spaces));
    const writable = device.spaces.map((p) => access.byPath(p)?.id).filter((id): id is string => !!id && access.writable.has(id));
    if (!writable.length) throw new LibraryError("This device key can't save to any space anymore.", 403);
    const out: SyncResult[] = [];
    for (const s of body.sessions) {
      const tool = String(s.index?.source?.tool ?? ""), native = String(s.index?.source?.native_id ?? "");
      if (!tool || !native || !s.index.created_at || !s.index.updated_at) { out.push({ tool, native_id: native, accepted: 0, skipped_reason: "index.source.tool, source.native_id, created_at and updated_at are required" }); continue; }
      if (!DATE.test(String(s.index.created_at)) || !DATE.test(String(s.index.updated_at))) { out.push({ tool, native_id: native, accepted: 0, skipped_reason: "created_at and updated_at must be dates (RFC 3339)" }); continue; }
      // These end up in resume commands other people may run: plain identifiers only.
      if (!SAFE_TOOL.test(tool) || !SAFE_NATIVE_ID.test(native)) { out.push({ tool: tool.slice(0, 40), native_id: native.slice(0, 200), accepted: 0, skipped_reason: "tool and native_id may only contain letters, digits, '.', '_', ':' and '-'" }); continue; }
      try { out.push(this.cf.store.tx(() => this.upsert(device.user, s, { id: device.id, label: device.label }, writable, access, access.writable))); }
      catch (e) { out.push({ tool, native_id: native, accepted: 0, skipped_reason: (e as Error).message }); }
    }
    return out;
  }

  /** Sessions from an uploaded export (spec §5.4), into one space the person chose. */
  importSessions(user: string, sessions: { index: IndexEntry; entries: Entry[]; head: string | null }[], spacePath = "~"): SyncResult[] {
    const access = new Access(this.cf.store, conn(user, [spacePath]));
    const sp = access.byPath(spacePath);
    if (!sp || !access.writable.has(sp.id)) throw new LibraryError(`You can't save to ${spacePath}.`, 403);
    const may = this.readable(user).writable;                                   // one that is here already stays where it is
    return sessions.map((s) => {
      try { return this.cf.store.tx(() => this.upsert(user, { index: s.index, entries: s.entries, head: s.head }, { id: "upload", label: "Uploaded export" }, [sp.id], access, may)); }
      catch (e) { return { tool: s.index.source.tool, native_id: s.index.source.native_id, accepted: 0, skipped_reason: (e as Error).message }; }
    });
  }

  private chooseSpace(user: string, index: IndexEntry, writable: string[]): string {
    const repo = index.workspace?.repo ? repoKey(index.workspace.repo) : undefined;
    if (repo) {
      const access = this.readable(user);
      for (const e of this.cf.store.entities([...access.readable]) as Entity[]) {
        if (e.valid_to || !writable.includes(e.space)) continue;
        if ([e.label, e.slug ?? "", ...e.aliases].some((x) => x && repoKey(x) === repo)) return e.space;
      }
    }
    return writable[0];
  }

  private upsert(user: string, s: SyncSession, device: { id: string; label: string }, writable: string[], access: Access, may: ReadonlySet<string>): SyncResult {
    const tool = s.index.source.tool, native = s.index.source.native_id;
    const row = this.db.prepare("SELECT id, space, json, bytes FROM lib_sessions WHERE user = ? AND tool = ? AND native_id = ?").get(user, tool, native) as
      { id: string; space: string; json: string; bytes: number } | undefined;
    // A chat stays in its space only while they can save there: after leaving it, or with a key that lost it, what they
    // say next is not for the people in it.
    if (row && !may.has(row.space)) throw new LibraryError(LOST_SPACE);
    const now = nowIso();
    const { value: index, count: idxRedactions } = redactValue({ ...s.index });
    if (index.title != null && typeof index.title !== "string") index.title = String(index.title);
    // Whatever a tool sends, everybody who reads the chat finds a list of parts.
    const { entries, count } = redactEntries((Array.isArray(s.entries) ? s.entries : []).filter((e) => e && typeof e === "object").map((e) => ({ ...e, parts: (Array.isArray(e.parts) ? e.parts : []).filter((p) => p && typeof p === "object") })));
    const prev = row ? (JSON.parse(row.json) as IndexEntry) : undefined;
    // Readers name related sessions as "tool:native_id"; point them at our ids when we have those sessions.
    const ref = (r: { session: string } | null | undefined) => {
      const m = r?.session.match(/^([a-z][a-z0-9.-]*):(.+)$/);
      const hit = m && this.db.prepare("SELECT id FROM lib_sessions WHERE user = ? AND tool = ? AND native_id = ?").get(user, m[1], m[2]) as { id: string } | undefined;
      return r && hit ? { ...r, session: hit.id } : r;
    };
    if (index.parent) index.parent = ref(index.parent) as IndexEntry["parent"];
    if (index.continues) index.continues = ref(index.continues) as IndexEntry["continues"];
    const id = row?.id ?? `ses_${ulid()}`;
    const space = row?.space ?? this.chooseSpace(user, index, writable);
    // New entries only.
    const have = new Set((this.db.prepare("SELECT id FROM lib_entries WHERE session = ?").all(id) as { id: string }[]).map((r) => r.id));
    const fresh = entries.filter((e) => e && typeof e.id === "string" && !have.has(e.id));
    const addBytes = fresh.reduce((n, e) => n + JSON.stringify(e).length, 0);
    if ((row?.bytes ?? 0) + addBytes > MAX_TRANSCRIPT_BYTES) throw new LibraryError("Transcript is over the 20 MB limit; the index was not changed.");
    const cap = this.opts.limits?.maxBytes?.(user);
    if (cap !== undefined && addBytes > 0 && this.usage(user).bytes + addBytes > cap) throw new LibraryError(this.opts.limits?.whenFull?.(user) ?? "There is no room for more chats. Delete some you don't need.", 413);
    if (addBytes > 0) this.beforeStore(user, addBytes);
    let seq = (this.db.prepare("SELECT COALESCE(MAX(seq), -1) AS n FROM lib_entries WHERE session = ?").get(id) as { n: number }).n;
    const ins = this.db.prepare("INSERT INTO lib_entries (session, id, seq, json, data) VALUES (?, ?, ?, '', ?)");
    for (const e of fresh) ins.run(id, e.id, ++seq, deflateRawSync(JSON.stringify(e)));
    const devices = [...(prev?.devices ?? []).filter((d) => d.id !== device.id), { id: device.id, label: device.label, last_seen: now }];
    const merged: IndexEntry = {
      ...prev, ...index, id, space: access.path(space), collected_at: now, devices,
      created_at: prev && prev.created_at < index.created_at ? prev.created_at : index.created_at,
      updated_at: prev && prev.updated_at > index.updated_at ? prev.updated_at : index.updated_at,
      levels: { transcript: (row?.bytes ?? 0) + addBytes > 0, native_archive: !!this.archiveInfo(id) },
      privacy: { redactions: (prev?.privacy?.redactions ?? 0) + count + idxRedactions },
      ...(s.head !== undefined ? { extensions: { ...(prev?.extensions ?? {}), ...(index.extensions ?? {}), "dev.contextfederation/head": s.head } } : {}),
    };
    const sql = row
      ? "UPDATE lib_sessions SET updated_at = ?, title = ?, repo = ?, cwd = ?, bytes = bytes + ?, json = ? WHERE id = ?"
      : "INSERT INTO lib_sessions (updated_at, title, repo, cwd, bytes, json, id, user, tool, native_id, space, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
    const args = [merged.updated_at, merged.title ?? null, merged.workspace?.repo ? repoKey(merged.workspace.repo) ?? merged.workspace.repo : null, merged.workspace?.cwd ?? null, addBytes, JSON.stringify(merged), id];
    if (row) this.db.prepare(sql).run(...args); else this.db.prepare(sql).run(...args, user, tool, native, space, merged.created_at);
    const last = this.db.prepare("SELECT id FROM lib_entries WHERE session = ? ORDER BY seq DESC LIMIT 1").get(id) as { id: string } | undefined;
    return { tool, native_id: native, id, cursor: last?.id ?? null, space: access.path(space), accepted: fresh.length, ...(row ? {} : { created: true }) };
  }

  // ---- reading --------------------------------------------------------------------------------------------
  private readable(user: string, granted?: string[]): Access { return new Access(this.cf.store, conn(user, granted ?? this.allPaths(user))); }
  private allPaths(user: string): string[] { return spacesForUser(this.cf, user).map((s) => s.path); }

  list(user: string, f: { query?: string; tool?: string; repo?: string; device?: string; since?: string; limit?: number; cursor?: string; includeSubagents?: boolean; granted?: string[] } = {}) {
    const access = this.readable(user, f.granted);
    const spaces = [...access.readable];
    if (!spaces.length) return { sessions: [] as IndexEntry[], next_cursor: null };
    const limit = Math.min(Math.max(f.limit ?? 20, 1), 100);
    const where = [`space IN (${spaces.map(() => "?").join(",")})`];
    const args: (string | number)[] = [...spaces];
    if (f.tool) { where.push("tool = ?"); args.push(f.tool); }
    if (f.repo) { const k = repoKey(f.repo); where.push("(repo = ? OR cwd = ? OR cwd LIKE ?)"); args.push(k ?? f.repo, f.repo, `${f.repo.replace(/\/$/, "")}/%`); }
    if (f.since) { where.push("updated_at >= ?"); args.push(f.since); }
    if (f.cursor) { where.push("updated_at < ?"); args.push(f.cursor); }
    if (f.query) { where.push("(LOWER(COALESCE(title,'')) LIKE ? OR LOWER(COALESCE(cwd,'')) LIKE ? OR LOWER(COALESCE(repo,'')) LIKE ?)"); const q = `%${f.query.toLowerCase()}%`; args.push(q, q, q); }
    const rows = this.db.prepare(`SELECT json FROM lib_sessions WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`).all(...args, limit * 3 + 1) as { json: string }[];
    let out = rows.map((r) => JSON.parse(r.json) as IndexEntry).filter((s) => f.includeSubagents || !s.parent);
    if (f.device) out = out.filter((s) => s.devices?.some((d) => d.id === f.device));
    const page = out.slice(0, limit);
    return { sessions: page.map((s) => ({ ...s, resume: resumeFor(s) })), next_cursor: out.length > limit ? page[page.length - 1].updated_at : null };
  }

  get(user: string, id: string, granted?: string[]): IndexEntry | undefined {
    const row = this.db.prepare("SELECT json, space FROM lib_sessions WHERE id = ? AND user = ?").get(id, user) as { json: string; space: string } | undefined;
    const fromOthers = row ? undefined : this.db.prepare("SELECT json, space FROM lib_sessions WHERE id = ?").get(id) as { json: string; space: string } | undefined;
    const r = row ?? fromOthers;
    if (!r || !this.readable(user, granted).readable.has(r.space)) return undefined;
    const s = JSON.parse(r.json) as IndexEntry;
    // Restoring the original file is offered to its owner only (see readArchive).
    return { ...s, resume: resumeFor(s, r === row && this.archiveInfo(id) !== undefined) };
  }

  /** Entries along the active branch (head → root), oldest first. */
  entries(id: string): Entry[] {
    const all = [...this.stream(id, Infinity)], row = this.db.prepare("SELECT json FROM lib_sessions WHERE id = ?").get(id) as { json: string } | undefined;
    return row ? shownOf(all, headOf(JSON.parse(row.json) as IndexEntry)) : [];
  }

  has(id: string): boolean { return !!this.db.prepare("SELECT 1 FROM lib_sessions WHERE id = ?").get(id); }

  /** Every entry of a session, in the order they came, read a few at a time. For somebody who may read it: asked before. */
  *stream(id: string, atOnce = 200): Generator<Entry> {
    const next = this.db.prepare("SELECT seq, json, data FROM lib_entries WHERE session = ? AND seq > ? ORDER BY seq LIMIT ?");
    for (let after = -1; ;) {
      const rows = next.all(id, after, atOnce === Infinity ? -1 : atOnce) as { seq: number; json: string; data: Uint8Array | null }[];
      for (const r of rows) yield JSON.parse(r.data ? inflateRawSync(r.data).toString("utf8") : r.json) as Entry;
      if (rows.length < atOnce) return;
      after = rows[rows.length - 1].seq;
    }
  }

  delete(user: string, id: string): boolean {
    const row = this.db.prepare("SELECT space, user FROM lib_sessions WHERE id = ?").get(id) as { space: string; user: string } | undefined;
    if (!row) return false;
    const access = this.readable(user);
    if (!access.readable.has(row.space)) return false;
    // Your own sessions, or any in a space you own.
    if (row.user !== user && access.role(user, row.space) !== "owner") throw new LibraryError("Only the person who saved this session, or the space's owner, can delete it.", 403);
    this.cf.store.tx(() => {
      this.db.prepare("DELETE FROM lib_entries WHERE session = ?").run(id);
      this.db.prepare("DELETE FROM lib_archives WHERE session = ?").run(id);
      this.db.prepare("DELETE FROM lib_sessions WHERE id = ?").run(id);
    });
    const file = this.archivePath(id);
    if (file && existsSync(file)) rmSync(file);
    return true;
  }

  /** Everything a person stored, for plan limits and the account page. */
  usage(user: string): { sessions: number; bytes: number; archive_bytes: number } {
    const s = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM lib_sessions WHERE user = ?").get(user) as { n: number; b: number };
    const a = this.db.prepare("SELECT COALESCE(SUM(a.bytes), 0) AS b FROM lib_archives a JOIN lib_sessions s ON s.id = a.session WHERE s.user = ?").get(user) as { b: number };
    return { sessions: s.n, bytes: s.b, archive_bytes: a.b };
  }

  deleteAllFor(user: string) {
    for (const r of this.db.prepare("SELECT id FROM lib_sessions WHERE user = ?").all(user) as { id: string }[]) {
      this.db.prepare("DELETE FROM lib_entries WHERE session = ?").run(r.id);
      this.db.prepare("DELETE FROM lib_archives WHERE session = ?").run(r.id);
      const f = this.archivePath(r.id); if (f && existsSync(f)) rmSync(f);
    }
    this.db.prepare("DELETE FROM lib_sessions WHERE user = ?").run(user);
    this.db.prepare("DELETE FROM lib_devices WHERE user = ?").run(user);
  }

  /** The server's storage brake (CF.beforeStore), as an answer this API gives: 507 when the disk is nearly full. */
  beforeStore(user: string, bytes = 0) {
    try { this.cf.beforeStore({ kind: "library", user, bytes }); }
    catch (e) { throw e instanceof CFError ? new LibraryError(e.message, isDiskFull(e) ? 507 : 413) : e; }
  }

  // ---- native archives (spec §3.5, §6.2) -------------------------------------------------------------------
  get archivesEnabled() { return !!this.opts.archiveDir; }
  private archivePath(id: string) { return this.opts.archiveDir ? join(this.opts.archiveDir, `${id.replace(/[^A-Za-z0-9_]/g, "")}.bin`) : undefined; }
  archiveInfo(id: string) { return this.db.prepare("SELECT bytes, sha256, media_type, file_name, uploaded_at FROM lib_archives WHERE session = ?").get(id) as
    { bytes: number; sha256: string; media_type: string; file_name: string; uploaded_at: string } | undefined; }

  saveArchive(device: Device, id: string, data: Buffer, mediaType: string, fileName: string) {
    const { file, room } = this.archiveTarget(device, id);
    if (data.length > room) throw this.tooBig(device.user, room);
    writeFileSync(file, data, { mode: 0o600 });
    this.recordArchive(id, data.length, createHash("sha256").update(data).digest("hex"), mediaType, fileName);
  }

  /**
   * Like saveArchive, for an upload as it arrives: written to a temporary file and checked against the size limit
   * chunk by chunk, so a large upload is never held in memory. A declared size past the limit is refused before
   * anything is read. The archive is replaced only once the whole file is in.
   */
  async saveArchiveStream(device: Device, id: string, body: AsyncIterable<Uint8Array>, mediaType: string, fileName: string,
                          opts: { declaredBytes?: number; maxBytes?: number } = {}) {
    const { file, room: planRoom } = this.archiveTarget(device, id);
    const room = Math.min(planRoom, opts.maxBytes ?? Infinity);
    if (opts.declaredBytes !== undefined && opts.declaredBytes > room) throw this.tooBig(device.user, room, planRoom);
    const part = `${file}.${randomBytes(6).toString("hex")}.part`;
    const hash = createHash("sha256");
    let bytes = 0;
    const over = () => this.tooBig(device.user, room, planRoom);
    const meter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        bytes += chunk.length;
        if (bytes > room) { done(over()); return; }
        hash.update(chunk); done(null, chunk);
      },
    });
    try {
      await pipeline(body, meter, createWriteStream(part, { mode: 0o600 }));
      renameSync(part, file);
    } catch (e) {
      rmSync(part, { force: true });
      throw e;
    }
    this.recordArchive(id, bytes, hash.digest("hex"), mediaType, fileName);
  }

  /** Checks an upload may be stored; returns the file to write and how many bytes it may have. */
  private archiveTarget(device: Device, id: string): { file: string; room: number } {
    const file = this.archivePath(id);
    if (!file) throw new LibraryError("This server doesn't keep original session files.", 404);
    const row = this.db.prepare("SELECT user, space FROM lib_sessions WHERE id = ?").get(id) as { user: string; space: string } | undefined;
    if (!row || row.user !== device.user) throw new LibraryError("No such session.", 404);
    const access = new Access(this.cf.store, conn(device.user, device.spaces));
    if (!access.writable.has(row.space)) throw new LibraryError(LOST_SPACE, 403);
    const cap = this.opts.limits?.maxArchiveBytes?.(device.user);
    const prev = this.archiveInfo(id)?.bytes ?? 0;
    const room = cap === undefined ? Infinity : cap - (this.usage(device.user).archive_bytes - prev);
    mkdirSync(this.opts.archiveDir!, { recursive: true });
    this.beforeStore(device.user);
    return { file, room };
  }

  /** The plan's storage is the limit when it is the tighter one; otherwise the per-file maximum. */
  private tooBig(user: string, room: number, planRoom = room) {
    return new LibraryError(planRoom <= room ? this.opts.limits?.whenFull?.(user) ?? "There is no room for more original chat files. Delete some chats you don't need." : `Original files are limited to ${Math.round(room / 1024 / 1024)} MB.`, 413);
  }

  private recordArchive(id: string, bytes: number, sha256: string, mediaType: string, fileName: string) {
    fileName = basename(fileName.replace(/\\/g, "/")).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "") || "session";
    this.db.prepare("INSERT OR REPLACE INTO lib_archives (session, bytes, sha256, media_type, file_name, uploaded_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, bytes, sha256, mediaType.slice(0, 80), fileName.slice(0, 200), nowIso());
    const s = JSON.parse((this.db.prepare("SELECT json FROM lib_sessions WHERE id = ?").get(id) as { json: string }).json) as IndexEntry;
    this.db.prepare("UPDATE lib_sessions SET json = ? WHERE id = ?").run(JSON.stringify({ ...s, levels: { transcript: s.levels?.transcript ?? false, native_archive: true } }), id);
  }
  /** Original files are the owner's only: they are the tool's raw file, which redaction didn't touch. */
  readArchive(user: string, id: string, granted?: string[]): { data: Buffer; media_type: string; file_name: string } | undefined {
    const owner = this.db.prepare("SELECT user FROM lib_sessions WHERE id = ?").get(id) as { user: string } | undefined;
    if (owner?.user !== user) return undefined;
    const s = this.get(user, id, granted); const info = this.archiveInfo(id); const file = this.archivePath(id);
    if (!s || !info || !file || !existsSync(file)) return undefined;
    return { data: readFileSync(file), media_type: info.media_type, file_name: info.file_name };
  }
}

const DATE = /^\d{4}-\d\d-\d\d([Tt ][\d:.]+([Zz]|[+-]\d\d:?\d\d)?)?$/;
const SAFE_TOOL = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SAFE_NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/** How a session can be resumed (spec §6). */
export function resumeFor(s: IndexEntry, archived = s.levels?.native_archive ?? false) {
  const id = s.source.native_id;
  if (!SAFE_NATIVE_ID.test(id)) return { native: null, handoff: !!s.levels?.transcript };     // stored before ids were checked
  const cmd: Record<string, string> = {
    "claude-code": `claude --resume ${id}`, codex: `codex resume ${id}`, "gemini-cli": `gemini --resume ${id}`,
    "copilot-cli": `copilot --resume ${id}`, opencode: `opencode --session ${id}`, "cursor-cli": `agent --resume ${id}`,
  };
  const restorable = archived && ["claude-code", "gemini-cli", "codex"].includes(s.source.tool);
  return {
    native: cmd[s.source.tool] ? { command: cmd[s.source.tool], cwd: s.workspace?.cwd ?? null, devices: (s.devices ?? []).map((d) => d.id), restorable } : null,
    handoff: !!s.levels?.transcript,
  };
}
