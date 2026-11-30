// "Bring your context from another AI": a prompt people paste into ChatGPT, Claude, Gemini … that makes the AI
// write out what it knows about them as JSON in the shape of `remember`, and an importer for its answer.
// Everything goes through `remember` (spec §7), so the usual rules hold: agent rules arrive proposed, duplicates
// merge (§7.3), secrets are refused, and products' beforeTool hooks (plan limits) apply.
import type { CF } from "../cf.js";
import type { Connection, ToolResult } from "../types.js";
import { LIMITS } from "../types.js";
import { spacesForUser } from "./accounts.js";

/** For tools that are NOT connected: they answer with JSON the user pastes back. */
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

/** For tools that ARE connected over MCP: they can save directly. */
export const CONNECTED_PROMPT = `Look at everything you remember about me (your memory, my custom instructions and our past conversations) and save it to Context Federation with the remember tool, in batches. Use kind "rule" only for instructions I explicitly gave you (they'll wait for my confirmation), "preference" for my taste, "fact" for things that are true, "decision" for choices with the reason in detail, and "status" for where projects stand. Write one memory per idea, about one main subject (first in about); if something covers several people or projects, save one memory for each. Add the people and projects I mention as entities, and link them (partner_of, parent_of, sibling_of, relative_of, friend_of, works_at). Skip passwords, keys and sensitive health or financial details. Then tell me what you saved.`;

const MAX = { entities: 500, memories: 2000, links: 1000 };
const KINDS = new Set(["rule", "preference", "fact", "decision", "status", "handoff"]);

export interface PastedContext {
  entities: { handle: string; type: string; label: string; description?: string; aliases?: string[] }[];
  memories: { kind: string; text: string; about: string[]; detail?: string; key?: string }[];
  links: { from: string; type: string; to: string }[];
  warnings: string[];
}

export class PasteError extends Error {}

const CUT_OFF = "The answer looks cut off (the JSON never closes). Ask the AI to continue, or to answer in two parts, then paste the whole thing.";

/** Every complete top-level {...} in the text (braces inside strings ignored), and whether one was left open. */
export function topLevelObjects(text: string): { objects: string[]; truncated: boolean } {
  const objects: string[] = [];
  let depth = 0, start = -1, inStr = false, quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (c === "\\") i++; else if (c === quote) inStr = false; continue; }
    if (c === '"' || c === "\u201C") { inStr = true; quote = c === "\u201C" ? "\u201D" : '"'; continue; }
    if (c === "{") { if (depth === 0) start = i; depth++; }
    else if (c === "}" && depth > 0) { depth--; if (depth === 0) objects.push(text.slice(start, i + 1)); }
  }
  return { objects, truncated: depth > 0 };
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
  const named: Record<string, string> = { nbsp: " ", amp: "&", quot: '"', lt: "<", gt: ">", apos: "'" };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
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

/** Finds the JSON in an AI's answer (code fences and chatter around it are fine) and checks its shape. */
export function parsePaste(raw: string): PastedContext {
  let text = raw.trim();
  if (/&#x?[0-9a-f]+;|\\\r?\n/i.test(text)) text = unMarkdown(text);   // a rendered copy: undo it first
  // Long answers often come in several parts: read every code block (or the whole text if there are none),
  // take every complete top-level {...} in them, and combine.
  const fences = codeBlocks(text);
  const { objects, truncated } = topLevelObjects(fences.length ? fences.join("\n") : text);
  if (!objects.length) {
    if (truncated || text.includes("{")) throw new PasteError(CUT_OFF);
    throw new PasteError("No JSON found. Paste the AI's whole answer, starting with {.");
  }
  const data: Record<string, unknown[]> = { entities: [], memories: [], links: [] };
  const warnings: string[] = [];
  let firstError: Error | undefined, parsed = 0;
  for (const o of objects) {
    let part: Record<string, unknown>;
    try { part = parseLenient(o); } catch (e) { firstError ??= e as Error; continue; }
    if (!part || typeof part !== "object") continue;
    parsed++;
    for (const k of ["entities", "memories", "links"]) if (Array.isArray(part[k])) data[k].push(...(part[k] as unknown[]));
  }
  if (!parsed) throw new PasteError(`The JSON doesn't parse (${firstError?.message ?? "unknown error"}). Ask the AI to "output only valid JSON", then paste again.`);
  if (parsed < objects.length) warnings.push(`${objects.length - parsed} of ${objects.length} parts couldn't be read and were left out.`);
  if (truncated) warnings.push("The last part looks cut off; whatever it held is left out. Ask the AI to repeat it.");
  const list = (k: string) => (Array.isArray(data[k]) ? (data[k] as unknown[]) : []);
  const str = (v: unknown, max = LIMITS.max_text_chars) => (typeof v === "string" ? v.trim().slice(0, max) : "");

  const entities: PastedContext["entities"] = [];
  const handles = new Set<string>();
  for (const e of list("entities").slice(0, MAX.entities)) {
    const o = (e ?? {}) as Record<string, unknown>;
    const label = str(o.label, 200), handle = str(o.handle, 40) || `e${entities.length + 1}`;
    if (!label || handles.has(handle) || handle === "me") continue;
    handles.add(handle);
    entities.push({ handle, type: str(o.type, 40) || "concept", label, description: str(o.description, 500) || undefined,
                    aliases: Array.isArray(o.aliases) ? o.aliases.map((a) => str(a, 200)).filter(Boolean).slice(0, 10) : undefined });
  }
  const ref = (r: unknown) => { const s = str(r, 200); return s === "me" || handles.has(s) ? s : ""; };

  const memories: PastedContext["memories"] = [];
  let dropped = 0;
  for (const m of list("memories").slice(0, MAX.memories)) {
    const o = (m ?? {}) as Record<string, unknown>;
    const kind = str(o.kind, 20).toLowerCase(), text = str(o.text);
    if (!KINDS.has(kind) || !text) { dropped++; continue; }
    const about = (Array.isArray(o.about) ? o.about : o.about ? [o.about] : []).map(ref).filter(Boolean);
    memories.push({ kind, text, about: [...new Set(about)], detail: str(o.detail, LIMITS.max_detail_chars) || undefined });
  }
  if (dropped) warnings.push(`${dropped} memories were skipped: they had no text or an unknown kind.`);

  const links: PastedContext["links"] = [];
  for (const l of list("links").slice(0, MAX.links)) {
    const o = (l ?? {}) as Record<string, unknown>;
    const from = ref(o.from), to = ref(o.to), type = str(o.type, 40);
    if (from && to && type && from !== to) links.push({ from, type, to });
  }
  for (const [k, max] of Object.entries(MAX)) if (list(k).length > max) warnings.push(`Only the first ${max} ${k} are imported.`);
  if (!entities.length && !memories.length) throw new PasteError("That JSON has no memories or entities in it.");
  return { entities, memories, links, warnings };
}

export interface PasteResult {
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
  const out: PasteResult = { created: { entities: 0, memories: 0, links: 0 }, merged: 0, proposed_rules: 0, skipped: [] };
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
    return r.structuredContent as unknown as Report;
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

  // A status is "where X stands now", and a new one about the same thing ends the previous one (spec §4.3.2).
  // AIs often write several "statuses" about one project that are really its history; saving them as statuses
  // would end all but the last. So when several statuses share the same subject, they're saved as facts.
  const subject = (m: { about: string[] }) => [...m.about].sort().join(",");
  const statusCount = new Map<string, number>();
  for (const m of ctx.memories) if (m.kind === "status") statusCount.set(subject(m), (statusCount.get(subject(m)) ?? 0) + 1);
  const memories = ctx.memories.map((m) => (m.kind === "status" && (statusCount.get(subject(m)) ?? 0) > 1 ? { ...m, kind: "fact" } : m));

  for (const batch of chunk(memories)) {
    const r = await call({ memories: batch.map((m) => ({ ...m, about: mapRefs(m.about) })) });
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
