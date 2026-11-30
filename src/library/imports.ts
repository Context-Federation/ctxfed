// Chat apps' official exports → sessions (spec §5.4). Accepts the export ZIP or the conversations JSON inside it.
import { strFromU8, unzipSync } from "fflate";
import type { Entry, Part, ReadSession } from "./types.js";

type Rec = Record<string, any>;
export class ImportError extends Error {}

const MAX_UNPACKED = 150e6;

const iso = (t: unknown) => (typeof t === "number" ? new Date(t * 1000).toISOString() : typeof t === "string" && t ? new Date(t).toISOString() : "");

/** Finds conversations in an upload: a ZIP from ChatGPT or Claude, or their conversations.json. */
export function parseExport(data: Buffer): { source: "chatgpt" | "claude"; sessions: ReadSession[] } {
  let docs: unknown[] = [];
  if (data[0] === 0x50 && data[1] === 0x4b) {                     // "PK": a ZIP
    let files: Record<string, Uint8Array>;
    // Only the conversations files, and only as much as fits: a small ZIP can claim gigabytes once unpacked.
    let total = 0;
    try {
      files = unzipSync(new Uint8Array(data), { filter: (f) => {
        if (!/(^|\/)conversations(-\d+)?\.json$/.test(f.name)) return false;
        total += f.originalSize;
        if (total > MAX_UNPACKED) throw new ImportError(`That export is over ${MAX_UNPACKED / 1e6} MB unpacked. Split it, or import the newest conversations first.`);
        return true;
      } });
    }
    catch (e) { throw e instanceof ImportError ? e : new ImportError("That ZIP couldn't be opened."); }
    const names = Object.keys(files).sort();
    if (!names.length) throw new ImportError("No conversations.json in that ZIP. Upload the export from ChatGPT or Claude.");
    for (const n of names) { const v = JSON.parse(strFromU8(files[n])); docs.push(...(Array.isArray(v) ? v : [v])); }
  } else {
    let v: unknown;
    try { v = JSON.parse(data.toString("utf8")); } catch { throw new ImportError("That file isn't a ZIP or JSON export."); }
    docs = Array.isArray(v) ? v : [v];
  }
  const sample = docs.find((d) => d && typeof d === "object") as Rec | undefined;
  if (sample?.mapping) return { source: "chatgpt", sessions: docs.map((d) => fromChatGpt(d as Rec)).filter((s): s is ReadSession => !!s) };
  if (sample?.chat_messages) return { source: "claude", sessions: docs.map((d) => fromClaude(d as Rec)).filter((s): s is ReadSession => !!s) };
  throw new ImportError("This doesn't look like a ChatGPT or Claude export.");
}

/** ChatGPT: a tree in `mapping`; `current_node` is the visible branch's leaf. All branches are kept. */
export function fromChatGpt(c: Rec): ReadSession | undefined {
  const id = c.conversation_id ?? c.id;
  if (!id || !c.mapping) return undefined;
  if (c.is_temporary || c.is_do_not_remember) return undefined;
  const nodes = c.mapping as Record<string, Rec>;
  const kept = new Map<string, Entry>();
  const models = new Set<string>();
  const counts = { user_turns: 0, assistant_turns: 0, tool_calls: 0, subagents: 0 };
  // Walk in tree order so parents come first.
  const roots = Object.values(nodes).filter((n) => !n.parent || !nodes[n.parent]);
  const order: Rec[] = [];
  // Iterative, and each node once: an export is untrusted input and may contain cycles.
  const seen = new Set<Rec>();
  for (const root of roots) {
    const stack = [root];
    while (stack.length) {
      const n = stack.pop()!;
      if (seen.has(n)) continue;
      seen.add(n); order.push(n);
      const kids = (Array.isArray(n.children) ? n.children : []).map((ch: string) => nodes[ch]).filter(Boolean);
      for (let k = kids.length - 1; k >= 0; k--) stack.push(kids[k]);
    }
  }
  const nearest = (nid: string | null | undefined): string | null => {
    const walked = new Set<string>();
    for (let p = nid; p && !walked.has(p); p = nodes[p]?.parent) { if (kept.has(p)) return p; walked.add(p); }
    return null;
  };
  for (const n of order) {
    const m = n.message; if (!m) continue;
    const role = m.author?.role;
    if (m.metadata?.is_visually_hidden_from_conversation || role === "system") continue;
    const ct = m.content?.content_type;
    const parts: Part[] = [];
    if (ct === "text" || ct === "multimodal_text") for (const p of m.content.parts ?? []) {
      if (typeof p === "string") { if (p.trim()) parts.push({ type: "text", text: p }); }
      else if (p?.content_type === "image_asset_pointer") parts.push({ type: "file", media_type: "image", bytes: p.size_bytes });
    }
    else if (ct === "code") parts.push({ type: "text", text: "```\n" + (m.content.text ?? "") + "\n```" });
    else if (ct === "execution_output" || ct === "tether_browsing_display") parts.push({ type: "text", text: String(m.content.text ?? m.content.result ?? "") });
    else if (ct === "thoughts") parts.push({ type: "reasoning", text: (m.content.thoughts ?? []).map((t: Rec) => t.content ?? t.summary ?? "").join("\n") });
    else if (ct === "reasoning_recap") parts.push({ type: "reasoning", text: String(m.content.content ?? "") });
    if (!parts.length) continue;
    const r: Entry["role"] = role === "user" ? "user" : role === "tool" ? "tool" : "assistant";
    if (r === "user") counts.user_turns++; else if (r === "assistant") counts.assistant_turns++;
    const slug = m.metadata?.model_slug; if (slug) models.add(`openai/${slug}`);
    kept.set(n.id, { id: n.id, parent: nearest(n.parent), at: iso(m.create_time) || iso(c.create_time), role: r, ...(slug ? { model: slug } : {}),
      parts: r === "tool" ? [{ type: "text", text: parts.map((p) => (p as { text?: string }).text ?? "").join("\n") }] : parts });
  }
  const entries = [...kept.values()];
  if (!counts.user_turns) return undefined;
  return {
    index: { source: { tool: "chatgpt", native_id: String(id), import: "export-file", surface: "web" }, title: c.title || null,
      created_at: iso(c.create_time) || entries[0].at, updated_at: iso(c.update_time) || entries[entries.length - 1].at,
      status: "ended", workspace: null, models: [...models], counts,
      extensions: { ...(c.gizmo_id ? { "com.openai.gizmo_id": c.gizmo_id } : {}), ...(c.is_archived ? { "com.openai.archived": true } : {}) } },
    entries, head: nearest(c.current_node) ?? entries[entries.length - 1].id, nativeFiles: [],
  };
}

/** Claude: a linear list of chat_messages with Anthropic-style content blocks. */
export function fromClaude(c: Rec): ReadSession | undefined {
  if (!c.uuid || !Array.isArray(c.chat_messages)) return undefined;
  const entries: Entry[] = [];
  const counts = { user_turns: 0, assistant_turns: 0, tool_calls: 0, subagents: 0 };
  let prev: string | null = null;
  for (const m of c.chat_messages as Rec[]) {
    const role: Entry["role"] = m.sender === "human" ? "user" : "assistant";
    const parts: Part[] = [];
    for (const b of (Array.isArray(m.content) && m.content.length ? m.content : [{ type: "text", text: m.text }]) as Rec[]) {
      if (b.type === "text" && b.text) parts.push({ type: "text", text: b.text });
      else if (b.type === "thinking") parts.push({ type: "reasoning", text: b.thinking ?? "" });
      else if (b.type === "tool_use") { counts.tool_calls++; parts.push({ type: "tool_call", call_id: b.id ?? `t${entries.length}`, name: b.name ?? "tool", arguments: b.input ?? {} }); }
      else if (b.type === "tool_result") parts.push({ type: "tool_result", call_id: b.tool_use_id ?? "", output: Array.isArray(b.content) ? b.content.map((x: Rec) => x.text ?? "").join("\n") : b.content ?? "", ...(b.is_error ? { is_error: true } : {}) });
    }
    for (const f of [...(m.attachments ?? []), ...(m.files ?? [])] as Rec[]) parts.push({ type: "file", name: f.file_name ?? f.name, media_type: f.file_type, bytes: f.file_size });
    if (!parts.length) continue;
    if (role === "user") counts.user_turns++; else counts.assistant_turns++;
    const id = String(m.uuid ?? `e_${entries.length}`);
    entries.push({ id, parent: prev, at: iso(m.created_at) || iso(c.created_at), role, parts });
    prev = id;
  }
  if (!counts.user_turns) return undefined;
  return {
    index: { source: { tool: "claude", native_id: String(c.uuid), import: "export-file", surface: "web" }, title: c.name || null, summary: c.summary || null,
      created_at: iso(c.created_at) || entries[0].at, updated_at: iso(c.updated_at) || entries[entries.length - 1].at, status: "ended", workspace: null, counts },
    entries, head: prev, nativeFiles: [],
  };
}
