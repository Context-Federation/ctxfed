// "Bring your context from another AI": a prompt people paste into ChatGPT, Claude, Gemini … that makes the AI
// write out what it knows about them as JSON in the shape of `remember`, and an importer for its answer.
// Everything goes through `remember` (spec §7), so the usual rules hold: agent rules arrive proposed, duplicates
// merge (§7.3), secrets are refused, and products' beforeTool hooks (plan limits) apply. An answer in any other form
// becomes separate notes, always information and never rules (§11.1): it is text to keep, nobody follows it.
import type { CF } from "../cf.js";
import { findSecret } from "../secrets.js";
import type { Connection, ToolResult } from "../types.js";
import { CFError, LIMITS } from "../types.js";
import { isCurrent, normText, stripUnseen } from "../util.js";
import { forget } from "../write.js";
import { Access } from "../access.js";
import { spacesForUser } from "./accounts.js";
import { settleGrants } from "./grants.js";

/** They answer with JSON the person pastes back. */
export const PASTE_PROMPT = `I'm moving my personal context to Context Federation. From everything you know about me (your memory, my custom instructions and our past conversations), write it out as JSON in exactly this shape, inside a single code block, with no other text:

{
  "entities": [
    { "handle": "e1", "type": "person | organization | project | repo | system | document | concept | event", "label": "Name", "description": "one line, optional" }
  ],
  "memories": [
    { "kind": "rule | preference | fact | decision | status", "text": "One self-contained sentence.", "about": ["me", "e1"], "detail": "optional: context or the reason behind it" }
  ],
  "links": [
    { "from": "me", "type": "partner_of | parent_of | sibling_of | relative_of | friend_of | works_at | member_of | part_of | collaborates_with | related_to", "to": "e1" }
  ]
}

How to fill it in:
- rule: an instruction I gave you about how to work with me ("always ...", "never ..."). Only if I really said it.
- preference: my taste or style. fact: something true about me or my world, including things that happened. decision: a choice I made, with the reason in "detail". status: where a project stands right now, at most one per project.
- One idea per memory, about one main subject, written so it makes sense on its own. "about" lists who or what it is about, main subject first: "me" for me, or an entity's handle.
- If something covers several people or projects (for example gift ideas for three people), write one memory for each.
- Add the people, organisations and projects I mention as entities, each with a short unique handle (e1, e2, ...), and link them to me or to each other: my partner (partner_of), parents (parent_of, from the parent), siblings (sibling_of), other family (relative_of), friends (friend_of), where I work (works_at). A partner's sister is linked to the partner with sibling_of.
- Leave out passwords, keys, account numbers, and health or financial details unless I clearly asked you to remember them.
- If you're unsure about something, leave it out. Quality over quantity.`;

const MAX = { entities: 500, memories: 2000, links: 1000 };
const MAX_NOTES = 300;
/** Pieces of an answer that can't be read, before the rest of it is taken as words: each one costs a repair. */
const MAX_BROKEN = 200;
/** More than any answer, and little enough to read while others wait. */
const MAX_CHARS = 1_000_000;
const KINDS = new Set(["rule", "preference", "fact", "decision", "status", "handoff"]);

export interface PastedContext {
  entities: { handle: string; type: string; label: string; description?: string }[];
  /** `chat`: the AI talking ("Let me know if…"), so it isn't ticked at first. */
  memories: { kind: string; text: string; about: string[]; detail?: string; chat?: boolean }[];
  links: { from: string; type: string; to: string }[];
  warnings: string[];
  /** Not in the form we asked for: these are its lines, one note each. */
  plain?: boolean;
}

export class PasteError extends Error {}

const KNOWS_NOTHING = "That AI hasn't remembered anything about you. Try another one, or write one thing yourself.";
const CUT_OFF = "The answer stops before its first note is complete. Ask the AI to go on, then paste all of it.";
const STOPS = "The answer stops in the middle, so what came after this is missing. Ask the AI to go on, and bring in the rest after this.";

/** Every complete top-level {...} in the text (braces inside strings ignored), and what was left open at the end. */
export function topLevelObjects(text: string): { objects: string[]; truncated: boolean; open: string } {
  const objects: string[] = [];
  let depth = 0, start = -1, inStr = false, quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (c === "\\") i++; else if (c === quote) inStr = false; continue; }
    if (c === '"' || c === "\u201C") { inStr = true; quote = c === "\u201C" ? "\u201D" : '"'; continue; }
    if (c === "{") { if (depth === 0) start = i; depth++; }
    else if (c === "}" && depth > 0) { depth--; if (depth === 0) objects.push(text.slice(start, i + 1)); }
  }
  return { objects, truncated: depth > 0, open: depth > 0 ? text.slice(start) : "" };
}

/** JSON.parse, then again after repairing what AIs often get wrong: curly quotes, comments and trailing commas. */
export function parseLenient(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text);
  } catch (first) {
    let t = unMarkdown(text).replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"').replace(/[\u2018\u2019]/g, "'");
    t = stripComments(t).replace(/,(\s*[}\]])/g, "$1");
    try { return JSON.parse(t); } catch { throw first; }
  }
}

/**
 * Undoes what copying a *rendered* chat answer does to JSON (ChatGPT, when the JSON isn't in a code block):
 * HTML entities such as &#x20; for indentation, a backslash at the end of every line (Markdown line breaks),
 * and Markdown escapes such as \_ that aren't valid JSON escapes.
 */
export function unMarkdown(text: string): string {
  const char = (n: number, typed: string) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : typed);
  const named: Record<string, string> = { nbsp: " ", amp: "&", quot: '"', lt: "<", gt: ">", apos: "'" };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (all, h) => char(parseInt(h, 16), all))
    .replace(/&#(\d+);/g, (all, d) => char(Number(d), all))
    .replace(/&(nbsp|amp|quot|lt|gt|apos);/g, (_, n) => named[n])
    .replace(/\u00a0/g, " ")
    .replace(/\\[ \t]*(\r?\n)/g, "$1")                 // Markdown hard line breaks
    .replace(/\\(?!["\\/bfnrtu])/g, "");                 // \_ \* \[ … → the character itself
}

/** Removes line (//) and block comments outside strings. */
function stripComments(s: string): string {
  let out = "", inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) { out += c; if (c === "\\") { out += s[++i] ?? ""; } else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && s[i + 1] === "/") { while (i < s.length && s[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && s[i + 1] === "*") { i += 2; while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++; i++; continue; }
    out += c;
  }
  return out;
}

/** The bodies of ``` fenced blocks, found with indexOf (a lazy regex is quadratic on an unclosed fence). */
function codeBlocks(text: string): string[] {
  const out: string[] = [];
  for (let i = text.indexOf("```"); i !== -1; ) {
    const end = text.indexOf("```", i + 3);
    if (end === -1) break;
    out.push(text.slice(i + 3, end).replace(/^[a-z]{0,20}\s*/i, ""));
    i = text.indexOf("```", end + 3);
  }
  return out;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** The AI talking around its answer, in English: shown, but not ticked. */
const CHAT = /^(sure|of course|certainly|absolutely|here['’]s|here (is|are)|let me know|would you like|do you want|if you['’]d like|i hope this|feel free|is there anything)\b/i;
/** The AI saying that it knows nothing: not something about the person. */
const knowsNothing = (t: string) => t.length <= 240 && (/^no (saved |stored )?memor(y|ies)\b/i.test(t) || (/^(.{0,60}\b)?(I|[Tt]here)\b/.test(t) && /\b(no|not|nothing|don['’]t|haven['’]t|isn['’]t|aren['’]t)\b/i.test(t)
  && /\b(memory|memories|information|details|anything)\b/i.test(t) && /\b(saved|stored|remember|about you|yet|conversations?|chats?)\b/i.test(t)));

/** A list's own mark at the start of a line: which kind of list, how far in, and the rest. */
const MARK = /^([ \t>]*)([-*•‣◦–]|\d{1,3}[.)])[ \t]+(?:\[[ xX]\][ \t]*)?/;
/** The line under a table's first row: |---|:--| */
const RULED = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+(?:\s*:?-{2,}:?\s*)?$/;
/** A few words that say little by themselves. Chinese, Japanese and Thai put no spaces between theirs. */
const short = (t: string) => t.length <= 40 && t.split(" ").length <= 4 && !/[.!?:;…。！？：；，]/.test(t) && (t.length <= 8 || !/[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}]/u.test(t));

/**
 * An answer in its own words, as separate notes: one per bullet or line. A short one keeps its heading, because "nuts"
 * says nothing without "Allergies", but only in the list right under it (or the one line there). Nothing in here is read
 * as an instruction or a rule.
 */
export function plainNotes(raw: string): { text: string; chat?: boolean }[] {
  const out: { text: string; chat?: boolean }[] = [], seen = new Set<string>(), lines = stripUnseen(raw).split("\n");
  /** `list`: the kind and place of the first item under it; null until something came. */
  let head = null as { text: string; list: { mark: string; at: number } | null } | null, table = false;
  for (let n = 0; n < lines.length && out.length <= MAX_NOTES; n++) {
    const typed = lines[n], line = typed.replace(/\s+/g, " ").trim();
    if (!line) { table = false; continue; }
    if (line.includes("|") && RULED.test(lines[n + 1] ?? "")) { table = true; head = null; continue; }    // the names of its columns
    table &&= line.includes("|");
    const m = MARK.exec(typed), mark = m ? /\d/.test(m[2]) ? "1" : m[2] : "", at = m?.[1].length ?? 0;
    const heading = /^#{1,6} /.test(line) || /^\*\*[^*]+\*\*[:：]?$/.test(line);
    const t = line.replace(/^[ >]*(?:#{1,6} |[-*•‣◦–] |\d{1,3}[.)] )?(?:\[[ xX]\] )?/, "").replace(/\*\*|__|`/g, "")
      .replace(/^\||\|$/g, "").replace(/ ?\| ?/g, ", ").trim();
    if (!/[\p{L}\p{N}]/u.test(t)) continue;
    const chat = CHAT.test(t) || knowsNothing(t), ends = /[:：]$/.test(t);
    if (heading || (ends && t.length <= 60)) { head = chat ? null : { text: t.replace(/[:：]$/, ""), list: null }; continue; }
    if (table || line.startsWith("|") || (head?.list && (head.list.mark !== mark || at < head.list.at))) head = null;
    let rest = head && short(t) ? `${head.text}: ${t}` : t;
    if (head) head = mark ? { ...head, list: head.list ?? { mark, at } } : null;
    while (rest && out.length <= MAX_NOTES) {
      // Too long for one memory: cut after a sentence, else between words, else (no spaces at all) where it is full.
      const max = LIMITS.max_text_chars, stop = Math.max(rest.lastIndexOf(". ", max - 1), rest.lastIndexOf("。", max - 1)) + 1, gap = rest.lastIndexOf(" ", max);
      const cut = rest.length <= max ? rest.length : stop > 0 ? stop : gap > 0 ? gap : max;
      const note = rest.slice(0, cut).trim();
      rest = rest.slice(cut).trim();
      if (!note || seen.has(normText(note))) continue;
      seen.add(normText(note)); out.push({ text: note, ...(chat || ends ? { chat: true } : {}) });
    }
  }
  if (out.length && out.every((x) => x.chat)) throw new PasteError(out.some((x) => knowsNothing(x.text)) ? KNOWS_NOTHING : "There is nothing to save in that. Paste the AI's whole answer.");
  return out;
}

const UNNAMED = /^(text|memory|memories|content|facts?|notes?|value|description|summary)$/i, NOT_SAID = /^(id|handle|kind|type|about|date|confidence|.*_at|timestamp)$/i;
/** JSON in another shape: every value in it, with its name when that says something. */
function valuesOf(v: unknown, name = "", out: string[] = [], depth = 0): string[] {
  if (out.length > MAX_NOTES || depth > 20) return out;
  if (Array.isArray(v)) for (const x of v) valuesOf(x, name, out, depth + 1);
  else if (isObject(v)) { for (const [k, x] of Object.entries(v)) if (!NOT_SAID.test(k)) valuesOf(x, k, out, depth + 1); }
  else if (typeof v === "string" ? v.trim() : typeof v === "number" || typeof v === "boolean") out.push(name && !UNNAMED.test(name) ? `${name.replace(/[_-]+/g, " ")}: ${v}` : String(v));
  return out;
}

/** Reads an AI's answer: the JSON in it (code fences and chatter around it are fine), or else its lines as notes. */
export function parsePaste(raw: string): PastedContext {
  let text = stripUnseen(raw).trim();
  if (!text) throw new PasteError("Paste its answer first.");
  if (text.length > MAX_CHARS) throw new PasteError("That is too long for one answer. Paste it in parts. For old chats, use Your old chats.");
  if (/&#x?[0-9a-f]+;|\\\r?\n/i.test(text)) text = stripUnseen(unMarkdown(text)).trim();   // a rendered copy: undo it first
  // Long answers often come in several parts: read every code block (or the whole text if there are none),
  // take every complete top-level {...} in them, and combine.
  const fences = codeBlocks(text), body = fences.length ? fences.join("\n") : text;
  const { objects, truncated, open } = topLevelObjects(body);
  const data: Record<string, unknown[]> = { entities: [], memories: [], links: [] };
  const warnings: string[] = [];
  let parsed = 0, broken = 0, ours = false;
  const others: Json[] = [];
  /** A whole answer, or one thing out of an answer that lost its outside. */
  const take = (part: Json) => {
    if (["entities", "memories", "links"].some((k) => Array.isArray(part[k]))) { ours = true; for (const k of ["entities", "memories", "links"]) if (Array.isArray(part[k])) data[k].push(...(part[k] as unknown[])); }
    else if (typeof part.text === "string") data.memories.push(part);
    else if (typeof part.label === "string") data.entities.push(part);
    else if (typeof part.from === "string" && typeof part.to === "string") data.links.push(part);
    else others.push(part);
  };
  const read = (o: string) => {
    if (broken > MAX_BROKEN || parsed > MAX.memories + MAX.entities + MAX.links) return;
    try { const part = parseLenient(o); if (isObject(part)) { parsed++; take(part); } } catch { broken++; }
  };
  objects.forEach(read);
  if (parsed && parsed < objects.length) warnings.push(`${objects.length - parsed} of ${objects.length} parts couldn't be read and were left out.`);
  // Cut off in the middle: what is whole inside the part that never closes is still good.
  let inside = open;
  for (let depth = 0; inside && depth < 5; depth++) { const r = topLevelObjects(inside.slice(1)); r.objects.forEach(read); inside = r.open; }
  if (truncated && (data.memories.length || data.entities.length)) warnings.push(STOPS);
  if (!data.memories.some((m) => isObject(m) && typeof m.text === "string" && m.text.trim()) && !data.entities.length) {
    if (truncated && /"(memories|entities|kind|text)"\s*:/.test(open)) throw new PasteError(CUT_OFF);
    // Another shape of JSON; not a few braces in the middle of an answer in words.
    const shaped = others.length > 0 && objects.join("").length * 2 > body.length;
    let whole: unknown = shaped ? others : [];
    if (!shaped) try { whole = JSON.parse(body); } catch { /* words */ }
    if (ours && !data.memories.length && !others.length) throw new PasteError(KNOWS_NOTHING);     // the form we asked for, with nothing in it
    // JSON that is broken all over still has its sentences.
    const said = [...valuesOf(whole), ...(shaped ? [] : [...body.matchAll(/"(?:text|memory|content|fact|note)"\s*:\s*"((?:[^"\\\n]|\\.)+)"/g)].map((m) => m[1].replace(/\\(.)/g, "$1")))];
    const notes = plainNotes(said.length ? said.join("\n") : text);
    if (!notes.length) throw new PasteError("There is nothing to save in that. Paste the AI's whole answer.");
    if (notes.length > MAX_NOTES) warnings.push(`These are the first ${MAX_NOTES} notes. Bring in the rest after this.`);
    return { entities: [], memories: notes.slice(0, MAX_NOTES).map((n) => ({ kind: "fact", about: [], ...n })), links: [], warnings, plain: true };
  }
  const list = (k: string) => (Array.isArray(data[k]) ? (data[k] as unknown[]) : []);
  const str = (v: unknown, max = LIMITS.max_text_chars) => (typeof v === "string" ? stripUnseen(v).trim().slice(0, max) : "");

  const entities: PastedContext["entities"] = [];
  const handles = new Set<string>();
  for (const e of list("entities").slice(0, MAX.entities)) {
    const o = (e ?? {}) as Record<string, unknown>;
    const label = str(o.label, 200), handle = str(o.handle, 40) || `e${entities.length + 1}`;
    if (!label || handles.has(handle) || handle === "me") continue;
    handles.add(handle);
    // Nothing but what the page shows: other names, which we don't ask for, are left out.
    entities.push({ handle, type: str(o.type, 40) || "concept", label, description: str(o.description, 500) || undefined });
  }
  const ref = (r: unknown) => { const s = str(r, 200); return s === "me" || handles.has(s) ? s : ""; };

  const memories: PastedContext["memories"] = [];
  for (const m of list("memories").slice(0, MAX.memories)) {
    const o = (m ?? {}) as Record<string, unknown>;
    const said = str(o.kind, 20).toLowerCase(), text = str(o.text);
    if (!text) continue;
    const kind = KINDS.has(said) ? said : "fact";                       // a kind we don't know is information
    const about = (Array.isArray(o.about) ? o.about : o.about ? [o.about] : []).map(ref).filter(Boolean);
    memories.push({ kind, text, about: [...new Set(about)], detail: str(o.detail, LIMITS.max_detail_chars) || undefined });
  }

  const links: PastedContext["links"] = [];
  for (const l of list("links").slice(0, MAX.links)) {
    const o = (l ?? {}) as Record<string, unknown>;
    const from = ref(o.from), to = ref(o.to), type = str(o.type, 40);
    if (from && to && type && from !== to) links.push({ from, type, to });
  }
  for (const [k, max] of Object.entries(MAX)) if (list(k).length > max) warnings.push(`These are the first ${max.toLocaleString("en")} ${{ entities: "people and projects", memories: "memories", links: "connections between them" }[k]}. The rest is left out.`);
  return { entities, memories, links, warnings };
}

/** Something that looks like a password or key is never saved, so nobody is offered to. */
export const isSecret = (t: { text: string; detail?: string }) => !!(findSecret(t.text) || (t.detail && findSecret(t.detail)));

const SAYS: Record<string, [one: string, you: string]> = { partner_of: ["is the partner of", "are the partner of"], parent_of: ["is a parent of", "are a parent of"], sibling_of: ["is a sibling of", "are a sibling of"],
  relative_of: ["is related to", "are related to"], friend_of: ["is a friend of", "are a friend of"], works_at: ["works at", "work at"], member_of: ["is a member of", "are a member of"], part_of: ["is part of", "are part of"],
  collaborates_with: ["works with", "work with"], related_to: ["is related to", "are related to"], owns: ["owns", "own"],
  reports_to: ["reports to", "report to"], depends_on: ["depends on", "depend on"], references: ["refers to", "refer to"], replaced_by: ["was replaced by", "were replaced by"], deployed_from: ["is deployed from", "are deployed from"], derived_from: ["comes from", "come from"] };
/** A connection in words: "You are the partner of Alex". `null`: the reader. */
export const linkWords = (from: string | null, type: string, to: string | null) => { const says = SAYS[type]?.[from === null ? 1 : 0]; return `${from ?? "You"}${says ? ` ${says} ` : `: ${type.replace(/_/g, " ")} `}${to ?? "you"}`; };
/** Those of an import, for the person to read before they are saved. */
export const linksInWords = (ctx: PastedContext) => {
  const names = new Map(ctx.entities.map((e) => [e.handle, e.label]));
  const name = (h: string) => (h === "me" ? null : names.get(h) ?? "");
  return ctx.links.map(({ from, type, to }) => ({ from, to, text: linkWords(name(from), type, name(to)) }));
};

/** What the person left ticked. A memory about somebody they left out goes too, and so do links to them. */
export function without(ctx: PastedContext, leave: { memories: Set<number>; entities: Set<number> }): PastedContext {
  const entities = ctx.entities.filter((_, i) => !leave.entities.has(i)), kept = new Set(["me", ...entities.map((e) => e.handle)]);
  return { ...ctx, entities, memories: ctx.memories.filter((m, i) => !leave.memories.has(i) && !isSecret(m) && m.about.every((h) => kept.has(h))),
           links: ctx.links.filter((l) => kept.has(l.from) && kept.has(l.to)) };
}

/**
 * Takes back what an import made. What somebody changed or accepted since stays, and so does a person or project that
 * something else is about by now. Goes through forget, which knows who may. `spaces`: personal ones it made, which go when
 * nothing is in them.
 */
export function undoImport(cf: CF, user: string, made: [id: string, updated_at: string][], spaces: string[] = []): { gone: number; stayed: number } {
  const ctx = cf.ctx({ user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "web" });
  const at = new Map(made), out = { gone: 0, stayed: 0 }, all = [...ctx.access.byId.keys()];
  const same = (id: string) => (cf.store.get(id) as { updated_at?: string } | undefined)?.updated_at === at.get(id);
  return cf.store.tx(() => {
    const drop = (ids: string[]) => { for (const ref of ids) { try { forget(ctx, { ref, mode: "delete" }); out.gone++; } catch (e) { if (!(e instanceof CFError)) throw e; out.stayed++; } } };
    const there = [...at.keys()].filter((id) => cf.store.get(id)), of = (prefix: string) => there.filter((id) => id.startsWith(prefix));
    out.stayed += there.filter((id) => !same(id)).length;
    drop(of("lnk_").filter(same)); drop(of("mem_").filter(same));
    const used = new Set([...cf.store.memories(all).flatMap((m) => [...m.about, ...m.scope]), ...cf.store.links(all).flatMap((l) => [l.from, l.to])]);
    const people = of("ent_").filter(same);
    out.stayed += people.filter((id) => used.has(id)).length;
    drop(people.filter((id) => !used.has(id)));
    for (const id of [...spaces].reverse()) dropEmpty(cf, user, id, ctx.access.path(id));      // the innermost was made last
    if (spaces.length) settleGrants(cf, user);
    return out;
  });
}

/** Deletes a personal space of theirs that holds nothing at all. */
function dropEmpty(cf: CF, user: string, id: string, path: string) {
  const db = cf.store.db, s = cf.store.spaces().find((x) => x.id === id);
  if (s?.kind !== "personal" || !s.parent || new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" }).role(user, id) !== "owner") return;
  const holds = (table: string, column: string, value: string) => { try { return !!db.prepare(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`).get(value); } catch { return false; /* no such table on this server */ } };
  if (cf.store.spaces().some((x) => x.parent === id) || holds("records", "space", id) || holds("kn_documents", "space", id) || holds("kn_sources", "space", id) || holds("pending_moves", "to_space", id)
    || holds("lib_sessions", "space", id) || !!path && holds("lib_sessions", "space", path)) return;
  db.prepare("DELETE FROM spaces WHERE id = ?").run(id);
}

export interface PasteResult {
  /** Ids of what is new. */
  made: string[];
  created: { entities: number; memories: number; links: number };
  merged: number;
  proposed_rules: number;
  skipped: { item: string; reason: string }[];
}

/** Saves pasted context through `remember`, in batches, mapping entity handles to ids across batches. */
export async function importPaste(cf: CF, user: string, ctx: PastedContext, tool = "another AI"): Promise<PasteResult> {
  const conn: Connection = { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~",
                             elicitation: false, trusted_for_rules: false, client: "paste-import" };
  const source = { kind: "import", note: `pasted from ${tool}` };
  const out: PasteResult = { made: [], created: { entities: 0, memories: 0, links: 0 }, merged: 0, proposed_rules: 0, skipped: [] };
  const ids = new Map<string, string>([["me", "me"]]);
  const chunk = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / LIMITS.max_batch_items) }, (_, i) => xs.slice(i * LIMITS.max_batch_items, (i + 1) * LIMITS.max_batch_items));

  type Report = { created: { path: string; id: string; kind: string; state?: string }[]; merged: { path: string; id: string }[]; skipped: { path: string; message: string }[] };
  const call = async (args: Record<string, unknown>): Promise<Report | undefined> => {
    const r: ToolResult = await cf.callTool(conn, "remember", { ...args, source });
    if (r.isError) {
      const err = (r.structuredContent as { error?: { message?: string } }).error;
      out.skipped.push({ item: "batch", reason: err?.message ?? "refused" });
      return undefined;
    }
    const report = r.structuredContent as unknown as Report;
    out.made.push(...report.created.map((c) => c.id));
    return report;
  };
  const index = (path: string) => Number(path.split("/")[2]);

  // AIs often list the person themself as an entity: that's "me", not a second person with the same name.
  const myName = (cf.store.user(user)?.label ?? "").trim().toLowerCase();
  const others = ctx.entities.filter((e) => {
    const isMe = !!myName && e.label.trim().toLowerCase() === myName && ["person", ""].includes(e.type.toLowerCase());
    if (isMe) ids.set(e.handle, "me");
    return !isMe;
  });
  for (const batch of chunk(others)) {
    const r = await call({ entities: batch.map(({ handle, ...e }) => ({ handle, ...e })) });
    if (!r) continue;
    for (const c of r.created) { ids.set(batch[index(c.path)].handle, c.id); out.created.entities++; }
    for (const m of r.merged) { if (m.path.startsWith("/entities/")) { ids.set(batch[index(m.path)].handle, m.id); out.merged++; } }
    for (const s of r.skipped) out.skipped.push({ item: batch[index(s.path)]?.label ?? s.path, reason: s.message });
  }
  const mapRefs = (refs: string[]) => refs.map((h) => ids.get(h)).filter((x): x is string => !!x);

  // A status is "where X stands now", and a new one about the same thing ends the one before (spec §4.3.2). AIs often
  // write several about one project that are really its history, and what another AI remembers may be older than what is
  // here. Bringing things in never ends anything: where there is more than one, they are saved as facts.
  const u = cf.store.user(user)!, holds = ["status", "handoff"], places = new Map<string, number>();
  const placed = (kind: string, id = u.me) => { const k = `${kind} ${id}`; places.set(k, (places.get(k) ?? 0) + 1); return k; };
  for (const m of cf.store.memories([u.root_space])) if (isCurrent(m) && holds.includes(m.kind)) placed(m.kind, m.about[0]);
  const want = ctx.memories.map(({ chat: _, ...m }) => { const about = mapRefs(m.about); return { m: { ...m, about }, place: holds.includes(m.kind) ? placed(m.kind, about[0] === "me" ? u.me : about[0]) : "" }; });
  const memories = want.map(({ m, place }) => (place && places.get(place)! > 1 ? { ...m, kind: "fact" } : m));

  for (const batch of chunk(memories)) {
    const r = await call({ memories: batch });
    if (!r) continue;
    for (const c of r.created) { out.created.memories++; if (c.state === "proposed") out.proposed_rules++; }
    out.merged += r.merged.length;
    for (const s of r.skipped) out.skipped.push({ item: batch[index(s.path)]?.text.slice(0, 80) ?? s.path, reason: s.message });
  }
  const links = ctx.links.map((l) => ({ ...l, from: ids.get(l.from), to: ids.get(l.to) })).filter((l) => l.from && l.to);
  for (const batch of chunk(links)) {
    const r = await call({ links: batch });
    if (!r) continue;
    out.created.links += r.created.length;
    out.merged += r.merged.length;
  }
  return out;
}
