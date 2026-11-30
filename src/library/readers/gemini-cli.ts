// Gemini CLI: ~/.gemini/tmp/<project>/chats/session-<ts>-<id8>.jsonl (older: .json). JSONL holds a header,
// messages, and mutations ($set, $patch, $rewindTo) that must be replayed to get the final conversation.
import { readFileSync } from "node:fs";
import { clip, type Entry, type Part, type ReadSession } from "../types.js";

type Rec = Record<string, any>;
const textOf = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x: Rec) => (typeof x === "string" ? x : x.text ?? "")).join("") : "");

export function readGeminiCli(file: string): ReadSession | undefined {
  const raw = readFileSync(file, "utf8");
  let header: Rec = {}; let msgs: Rec[] = [];
  const apply = (r: Rec) => {
    if (r.$set) { header = { ...header, ...r.$set }; return; }
    if (r.$rewindTo) { const i = msgs.findIndex((m) => m.id === r.$rewindTo); if (i >= 0) msgs = msgs.slice(0, i + 1); return; }
    if (r.$patch) {
      const p = r.$patch;
      if (p.removeIds) msgs = msgs.filter((m) => !p.removeIds.includes(m.id));
      if (p.id) msgs = msgs.map((m) => (m.id === p.id ? { ...m, ...(p.content !== undefined ? { content: p.content } : {}), ...(p.toolCalls ? { toolCalls: p.toolCalls } : {}), ...(p.updates ?? {}) } : m));
      if (p.orderIds) { const by = new Map(msgs.map((m) => [m.id, m])); msgs = p.orderIds.map((id: string) => by.get(id)).filter(Boolean); }
      return;
    }
    if (r.sessionId && (r.startTime || r.messages)) { header = { ...header, ...r }; if (Array.isArray(r.messages)) msgs = r.messages; return; }
    if (r.id && r.type) { const i = msgs.findIndex((m) => m.id === r.id); if (i >= 0) msgs[i] = { ...msgs[i], ...r }; else msgs.push(r); }
  };
  if (file.endsWith(".json")) { try { apply(JSON.parse(raw)); } catch { return undefined; } }
  else for (const line of raw.split("\n")) { if (!line.trim()) continue; try { apply(JSON.parse(line)); } catch { /* partial line */ } }
  if (!header.sessionId) return undefined;
  const entries: Entry[] = [];
  const counts = { user_turns: 0, assistant_turns: 0, tool_calls: 0, subagents: 0 };
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 };
  const models = new Set<string>();
  let prev: string | null = null, first = "";
  const push = (id: string, at: string, role: Entry["role"], parts: Part[], model?: string) => { entries.push({ id, parent: prev, at, role, ...(model ? { model } : {}), parts }); prev = id; };
  for (const m of msgs) {
    const at = String(m.timestamp ?? header.startTime ?? "");
    if (m.type === "user") { const t = textOf(m.content); if (!t) continue; counts.user_turns++; first ||= t.replace(/\s+/g, " ").slice(0, 80); push(m.id, at, "user", [{ type: "text", text: t }]); }
    else if (m.type === "gemini") {
      counts.assistant_turns++;
      if (m.model) models.add(`google/${m.model}`);
      if (m.tokens) { usage.input_tokens += m.tokens.input ?? 0; usage.output_tokens += (m.tokens.output ?? 0) + (m.tokens.thoughts ?? 0); usage.cache_read_tokens += m.tokens.cached ?? 0; }
      const parts: Part[] = [];
      for (const th of m.thoughts ?? []) parts.push({ type: "reasoning", text: [th.subject, th.description].filter(Boolean).join(": ") });
      const t = textOf(m.content); if (t) parts.push({ type: "text", text: t });
      for (const c of m.toolCalls ?? []) { counts.tool_calls++; parts.push({ type: "tool_call", call_id: c.id, name: c.name, arguments: c.args ?? {} }); }
      if (parts.length) push(m.id, at, "assistant", parts, m.model);
      const results = (m.toolCalls ?? []).filter((c: Rec) => c.result !== undefined).map((c: Rec) => ({ type: "tool_result", call_id: c.id, ...clip(c.resultDisplay ?? c.result), ...(c.status === "error" ? { is_error: true } : {}) }) as Part);
      if (results.length) push(`${m.id}:results`, at, "tool", results);
    }
  }
  if (!counts.user_turns) return undefined;
  return {
    index: {
      source: { tool: "gemini-cli", native_id: String(header.sessionId), import: "collector", native_path: file, surface: "cli" },
      title: (header.summary as string | undefined)?.slice(0, 80) || first || null,
      created_at: header.startTime ?? entries[0].at, updated_at: header.lastUpdated ?? entries[entries.length - 1].at,
      workspace: { cwd: header.directories?.[0], dirs: (header.directories ?? []).slice(1, 21) },
      models: [...models], usage, counts,
      parent: header.kind === "subagent" && header.parentSessionId ? { session: `gemini-cli:${header.parentSessionId}` } : null,
    },
    entries, head: prev, nativeFiles: [file],
  };
}
