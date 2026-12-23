// Everything a person can read, as one ZIP (spec §11.2): the context as a bundle, and documents, skills and chats in the
// layouts of their own specs. Written while it is read, a piece at a time, so a full account neither fills the memory nor
// holds up the others on the same thread. Who may read what is looked up again for every record: when a space goes away
// while it is written, by whoever, the download breaks off instead of looking whole without it.
import { setImmediate as breathe } from "node:timers/promises";
import { Zip, ZipDeflate } from "fflate";
import type { Access } from "./access.js";
import { bundleHead, probe } from "./bundle.js";
import type { CF } from "./cf.js";
import { headOf, type Library, shownOf } from "./library/store.js";
import type { Entry, IndexEntry } from "./library/types.js";
import { blob, type SkillRecord, versions } from "./skills/store.js";
import type { KnowledgeDocument, KnowledgeSource } from "./knowledge/types.js";
import type { Entity, Link, Memory } from "./types.js";
import { CFError } from "./types.js";
import { isCurrent, nowIso } from "./util.js";

/** One file of the ZIP. Text may come in pieces. */
interface Item { path: string; data: Uint8Array | string | Iterable<string> | AsyncIterable<string> }
export interface Counts { memories: number; people: number; documents: number; skills: number; chats: number; left_out: string[] }

/** Rows read at a time, and how much goes into the ZIP before others get their turn. */
const ROWS = 200, PIECE = 64 * 1024;
/** This ZIP format ends at 4 GB; a file that big stops well before it. */
const MOST = 3.5 * 1024 ** 3;

const OTHER = /[^\p{L}\p{N}\p{M}]+/gu;
/** "Q3 plan / draft" as the start of a file name: letters and digits of any language, nothing a computer could trip over. */
export function nameFor(title: unknown, id: string): string {
  const t = [...String(title ?? "").normalize("NFC").slice(0, 200).replace(OTHER, "-")].slice(0, 50).join("").replace(/^-+|-+$/g, "");
  return t ? `${t}-${id}` : id;
}
/** The day of a moment an AI tool sent, which can be anything. */
const day = (iso: unknown) => /^\d{4}-\d\d-\d\d(?=[Tt ]|$)/.exec(String(iso ?? ""))?.[0] ?? "undated";
/** A path every computer can unpack inside the folder chosen for it, whatever a skill's files are called; never the same twice. */
export function safePath(path: string, taken: Set<string>): string {
  const parts = path.split("/").filter((x) => x && x !== "." && x !== "..").map((x) => {
    const y = x.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>:"\\|?*]/gu, "_").replace(/[. ]+$/, (e) => "_".repeat(e.length));
    return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(y) ? `_${y}` : y;
  });
  const key = (p: string) => p.normalize("NFC").toLowerCase(), last = parts.pop() ?? "file";
  // A folder can't have the name of a file, nor a file that of a folder or of another file.
  let at = "";
  for (const x of parts) {
    let to = `${at}${x}`;
    for (let n = 2; taken.has(key(to)); n++) to = `${at}${x}-${n}`;
    at = `${to}/`; taken.add(key(at));
  }
  let out = `${at}${last}`;
  for (let n = 2; taken.has(key(out)) || taken.has(`${key(out)}/`); n++) out = `${at}${last.replace(/(\.[^.]*)?$/, `-${n}$1`)}`;
  taken.add(key(out));
  return out;
}
/** A Buffer's slice() shares its memory; what packs the file counts on a copy. */
const plain = (b: Buffer) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
const line = (v: unknown) => `${JSON.stringify(v)}\n`;

type Table = "records" | "kn_documents" | "kn_sources" | "lib_sessions";
class Reader {
  private seen?: { access: Access; spaces: string[]; writes: number; at: number };
  /** The spaces they could read when it began: all of them are in it, or it isn't finished. */
  private readonly start: string[];
  private turn = performance.now();
  constructor(readonly cf: CF, readonly user: string) { this.start = this.look().spaces; }

  /** What they may read right now: looked up again after any write, and at least every second. */
  private look() {
    const { store } = this.cf, { n } = store.db.prepare("SELECT total_changes() AS n").get() as { n: number }, now = Date.now();
    if (!this.seen || this.seen.writes !== n || now - this.seen.at > 1000) {
      if (!store.user(this.user)) throw new Error("the account is gone");
      const access = probe(this.cf, this.user), spaces = [...access.byId.keys()].filter((id) => access.role(this.user, id));
      const has = new Set(spaces);
      if (this.start?.some((id) => !has.has(id))) throw new Error("a space went away while it was written");
      this.seen = { access, spaces: this.start ?? spaces, writes: n, at: now };
    }
    return this.seen;
  }
  access(): Access { return this.look().access; }
  spaces(): string[] { return this.look().spaces; }
  /** Gives the others on this thread their turn, when this has gone on for a moment. */
  async pause(): Promise<void> { if (performance.now() - this.turn > 15) { await breathe(); this.turn = performance.now(); } }

  /** Records in the spaces they can read, by id. Each is read when its turn comes: one that was deleted or moved away is not there. */
  async *rows<T>(table: Table, type?: string, only?: { space: string; kind: string }): AsyncGenerator<T> {
    const { db } = this.cf.store, one = db.prepare(`SELECT json, space FROM ${table} WHERE id = ?`);
    for (let after = ""; ;) {
      const ids = (db.prepare(`SELECT id FROM ${table} WHERE id > ? AND space IN (SELECT value FROM json_each(?))${type ? " AND type = ?" : ""}${only ? " AND json_extract(json, '$.kind') = ?" : ""} ORDER BY id LIMIT ${ROWS}`)
        .all(after, JSON.stringify(only ? this.spaces().filter((id) => id === only.space) : this.spaces()), ...(type ? [type] : []), ...(only ? [only.kind] : [])) as { id: string }[]).map((r) => r.id);
      for (const id of ids) {
        await this.pause();
        const r = one.get(id) as { json: string; space: string } | undefined;
        if (r && this.spaces().includes(r.space) && (!only || r.space === only.space)) yield JSON.parse(r.json) as T;
      }
      await this.pause();
      if (ids.length < ROWS) return;
      after = ids[ids.length - 1];
    }
  }
}

async function* context(r: Reader, n: Counts): AsyncGenerator<string> {
  const head = bundleHead(r.cf, r.user);
  yield `{"spec_version":${JSON.stringify(head.spec_version)},"exported_at":${JSON.stringify(head.exported_at)},"user":${JSON.stringify(head.user)},\n"spaces":[\n${head.spaces.map((s) => JSON.stringify(s)).join(",\n")}\n]`;
  for (const [key, type] of [["entities", "entity"], ["memories", "memory"], ["links", "link"]] as const) {
    yield `,\n"${key}":[`;
    let first = true;
    for await (const x of r.rows<Entity | Memory | Link>("records", type)) {
      yield `${first ? "\n" : ",\n"}${JSON.stringify(x)}`; first = false;
      if (isCurrent(x)) { if (type === "memory") n.memories++; else if (type === "entity" && x.id !== head.user) n.people++; }
    }
    yield "\n]";
  }
  yield `,\n"extensions":{}}\n`;
}

const KINDS: [string, string][] = [["rule", "Rules"], ["preference", "Preferences"], ["fact", "Facts"], ["decision", "Decisions"], ["status", "Where things stand"], ["handoff", "Next steps"]];
const flat = (t: string) => t.replace(/\s*\n\s*/g, " ");
/** The memories in force, to read: by space, then by kind. */
async function* memoriesToRead(r: Reader): AsyncGenerator<string> {
  yield "# Your memories\n\nWhat counts now. The file context.cfcontext.json has all of it, with the history.\n";
  const names = new Map<string, string>(), who = new Map<string, string[]>(), self = r.cf.store.user(r.user)?.me;
  for await (const e of r.rows<Entity>("records", "entity")) {
    names.set(e.id, e.label);
    if (!isCurrent(e) || e.id === self) continue;
    if (!who.has(e.space)) who.set(e.space, []);
    who.get(e.space)!.push(`- **${flat(e.label)}**${e.description ? `: ${flat(e.description)}` : ""}\n`);
  }
  const there = new Set((r.cf.store.db.prepare("SELECT DISTINCT space, json_extract(json, '$.kind') AS kind FROM records WHERE type = 'memory' AND space IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(r.spaces())) as { space: string; kind: string }[]).map((x) => `${x.space} ${x.kind}`));
  for (const space of r.spaces()) {
    const a = r.access(), path = a.path(space);
    let title = `\n## ${path === "~" ? "Personal" : path.startsWith("~/") ? `Personal, ${path.slice(2)}` : a.called(space)}\n`;
    if (who.has(space)) { yield `${title}\n### People and projects\n\n`; yield* who.get(space)!; title = ""; }
    for (const [kind, words] of KINDS) {
      if (!there.has(`${space} ${kind}`)) continue;
      let heading = `\n### ${words}\n\n`;
      for await (const m of r.rows<Memory>("records", "memory", { space, kind })) {
        if (!isCurrent(m)) continue;
        const about = m.about.map((x) => names.get(x)).filter(Boolean).join(", ");
        yield `${title}${heading}- ${flat(m.text)}${m.state === "proposed" ? " (waits to be accepted)" : ""}${about ? ` _(${about})_` : ""}\n${m.detail ? `${m.detail.trim().split("\n").map((l) => `  ${l}`).join("\n")}\n` : ""}`;
        title = heading = "";
      }
    }
  }
}

async function* documents(r: Reader, n: Counts): AsyncGenerator<Item> {
  const { cf, user } = r;
  // The same question the page of a document asks.
  try { cf.hooks.beforeKnowledge?.({ action: "read", user, via: "web" }); }
  catch (e) { if (!(e instanceof CFError)) throw e; if (cf.knowledge.usage(r.spaces()).documents) n.left_out.push(`Documents: ${e.message}`); return; }
  const editor = (space: string) => { const role = r.access().role(user, space); return role === "editor" || role === "owner"; };
  const sources: KnowledgeSource[] = [];
  for await (const s of r.rows<KnowledgeSource>("kn_sources")) if (editor(s.space)) sources.push(s);
  if (sources.length) yield { path: "knowledge/sources.jsonl", data: sources.map((s) => line({ ...s, credential: null })) };
  const list: string[] = [];
  for await (const d of r.rows<KnowledgeDocument>("kn_documents")) {
    list.push(line(d)); n.documents++;
    yield { path: `knowledge/text/${nameFor(d.title, d.id)}.md`, data: cf.knowledge.chunks(d.id).map((c) => c.text) };
  }
  if (list.length) yield { path: "knowledge/documents.jsonl", data: list };
}

async function* skills(r: Reader, n: Counts): AsyncGenerator<Item> {
  const { store } = r.cf, list: string[] = [];
  for await (const s of r.rows<SkillRecord>("records", "skill")) {
    const vs = versions(store, s.id).filter((v) => v.state === "confirmed" || v.state === "proposed");
    list.push(line({ ...s, versions: vs })); if (isCurrent(s)) n.skills++;
    for (const v of vs) for (const f of v.files) {
      const data = blob(store, s.id, f.sha256);
      if (data) yield { path: `skills/files/${nameFor(s.name, s.id)}/${v.version}/${f.path}`, data };
    }
  }
  if (list.length) yield { path: "skills/skills.jsonl", data: list };
}

const TOOLS: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", "gemini-cli": "Gemini CLI", chatgpt: "ChatGPT", claude: "Claude", gemini: "Gemini", cursor: "Cursor", "copilot-cli": "Copilot CLI", opencode: "OpenCode" };
/** What was said in an entry, without what the tools did in between. What a tool sent can have any shape. */
const said = (e: Entry) => (e.role !== "user" && e.role !== "assistant") || !Array.isArray(e.parts) ? ""
  : e.parts.filter((p) => p && p.type === "text").map((p) => String((p as { text?: unknown }).text ?? "")).join("\n\n").trim();
interface Turn { id: string; parent?: string | null; role: string; said: string }
function* chatToRead(s: IndexEntry, turns: Turn[]): Generator<string> {
  yield `# ${String(s.title ?? "").replace(/\s+/g, " ").trim() || "Chat"}\n\n${TOOLS[s.source.tool] ?? s.source.tool}, ${day(s.created_at)}\n`;
  for (const t of turns) if (t.said) yield `\n## ${t.role === "user" ? "Person" : "AI"}\n\n${t.said}\n`;
}
async function* chats(r: Reader, lib: Library, n: Counts): AsyncGenerator<Item> {
  const list: string[] = [];
  for await (const s of r.rows<IndexEntry>("lib_sessions")) {
    const at = `sessions/transcripts/${day(s.created_at)}-${nameFor(s.title, s.id!)}`, turns: Turn[] = [];
    let shown: Turn[] = [];
    yield { path: `${at}.json`, data: (async function* () {
      yield `{"session":${JSON.stringify(s.id)},"format":"cf-transcript/0.1","entries":[`;
      for await (const e of lib.stream(s.id!)) {
        r.access(); await r.pause();
        yield `${turns.length ? ",\n" : "\n"}${JSON.stringify(e)}`;
        turns.push({ id: e.id, parent: e.parent, role: e.role, said: said(e) });
      }
      // Deleted while it was read: half a chat isn't a chat.
      if (!lib.has(s.id!)) throw new Error("a chat was deleted while it was read");
      shown = shownOf(turns, headOf(s));
      yield `\n],"head":${JSON.stringify(shown[shown.length - 1]?.id ?? null)}}\n`;
    })() };
    yield { path: `${at}.md`, data: chatToRead(s, shown) };
    list.push(line(s)); if (!s.parent) n.chats++;
  }
  if (list.length) yield { path: "sessions/index.jsonl", data: list };
  const { originals } = r.cf.store.db.prepare("SELECT COUNT(*) AS originals FROM lib_archives a JOIN lib_sessions s ON s.id = a.session WHERE s.user = ?").get(r.user) as { originals: number };
  if (originals) n.left_out.push(`The original files of ${count(originals, "chat")}, as your AI tools wrote them. A chat's own page has its original.`);
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
function readMe(cf: CF, user: string, at: string, n: Counts, shared: string[]): string {
  return [`Everything ${cf.store.user(user)?.label ?? user} could read on ${day(at)}`, "",
    `${count(n.memories, "memory", "memories")}, ${count(n.people, "person or project", "people and projects")}, ${count(n.documents, "document")}, ${count(n.skills, "skill")}, ${count(n.chats, "chat")}.`, "",
    "To read", "  memories.md             your memories, people and projects, by space",
    ...(n.documents ? ["  knowledge/text          your documents, as text"] : []), ...(n.skills ? ["  skills/files            your skills, a folder for each, with a folder for each version"] : []),
    ...(n.chats ? ["  sessions/transcripts    your chats: .md to read, .json with everything in them"] : []),
    "", "For another program to read", "  context.cfcontext.json  your memories, people and projects, with their history", "",
    "To bring it back in", "  Settings, Bring things in, A Context Federation file. Choose this ZIP. (On the command line: ctxfed import and this ZIP.)",
    "  The memories, people and projects in it are saved again. Those of a shared space only when it is there and you can add to",
    "  it. If not, make it first, with the same short name. Documents, skills and chats don't go back in: keep this file.", ...(shared.length ? [`  Short names of the shared spaces in here: ${shared.join(", ")}`] : []), "",
    "What is shared with you is in here too. Think of the others before you pass it on.",
    ...(n.left_out.length ? ["", "Not in here", ...n.left_out.map((x) => `  ${x}`)] : []), ""].join("\n");
}

/** The files of the ZIP, in order. The bundle comes first, and what is said about all of it last. */
async function* files(cf: CF, user: string, library: Library | undefined, n: Counts): AsyncGenerator<Item> {
  const r = new Reader(cf, user), at = nowIso();
  yield { path: "context.cfcontext.json", data: context(r, n) };
  yield { path: "memories.md", data: memoriesToRead(r) };
  yield* documents(r, n);
  yield* skills(r, n);
  if (library) yield* chats(r, library, n);
  const a = r.access();
  yield { path: "READ ME.txt", data: readMe(cf, user, at, n, r.spaces().filter((id) => a.byId.get(id)!.kind === "shared").map((id) => a.path(id)).sort()) };
}

/** The ZIP, in pieces as they are ready. Stops when nobody takes them any more. */
export async function* download(cf: CF, user: string, library?: Library, n: Counts = { memories: 0, people: 0, documents: 0, skills: 0, chats: 0, left_out: [] }): AsyncGenerator<Uint8Array> {
  const taken = new Set<string>();
  let ready: Uint8Array[] = [], failed: Error | null = null, size = 0, since = 0;
  const zip = new Zip((e, piece) => { if (e) failed = e; else ready.push(piece); });
  const take = function* () {
    if (failed) throw failed;
    const out = ready; ready = [];
    for (const p of out) { size += p.length; yield p; }
    if (size > MOST) throw new Error("the download is larger than one ZIP can be");
  };
  for await (const f of files(cf, user, library, n)) {
    const z = new ZipDeflate(safePath(f.path, taken), { level: 6 });
    z.mtime = new Date();
    zip.add(z);
    let held: Uint8Array[] = [], bytes = 0;
    const pieces = typeof f.data === "string" ? [f.data] : f.data instanceof Uint8Array ? [f.data] : f.data;
    for await (const p of pieces as AsyncIterable<string | Uint8Array>) {
      const b = typeof p === "string" ? Buffer.from(p, "utf8") : p;
      held.push(b); bytes += b.length;
      if (bytes < PIECE) continue;
      const all = plain(Buffer.concat(held)); held = []; bytes = 0;
      for (let i = 0; i < all.length; i += PIECE) { z.push(all.subarray(i, i + PIECE)); yield* take(); await breathe(); }
    }
    z.push(plain(Buffer.concat(held)), true);
    since += bytes;
    yield* take();
    if (since > PIECE) { since = 0; await breathe(); }
  }
  zip.end();
  yield* take();
}
