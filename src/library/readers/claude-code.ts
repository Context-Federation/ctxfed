// Claude Code: ~/.claude/projects/<folder>/<session>.jsonl (+ <session>/subagents/agent-<id>.jsonl).
// The format is internal to Claude Code and changes between versions; this reader keeps only what's stable:
// user/assistant messages with Anthropic content blocks, uuid/parentUuid, cwd, gitBranch, version, timestamps, usage.
import { readFileSync } from "node:fs";
import { clip, type Entry, type Part, type ReadSession } from "../types.js";

type Rec = Record<string, any>;
// Claude Code wraps harness notes in <system-reminder> tags inside user text; they aren't part of the conversation.
const clean = (s: string) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
const title = (s: string) => s.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

export function readClaudeCode(file: string, opts: { parentNativeId?: string; spawnedBy?: string } = {}): ReadSession | undefined {
  const recs: Rec[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) { if (!line.trim()) continue; try { recs.push(JSON.parse(line)); } catch { /* a line being written */ } }
  const parentOf = new Map<string, string | null>();
  for (const r of recs) if (r.uuid) parentOf.set(r.uuid, r.parentUuid ?? r.logicalParentUuid ?? null);
  const entries: Entry[] = [];
  const kept = new Set<string>();
  const cwdCount = new Map<string, number>();
  let sessionId = "", version = "", branch = "", entrypoint = "", firstPrompt = "", head: string | null = null;
  const models = new Set<string>();
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 };
  const counts = { user_turns: 0, assistant_turns: 0, tool_calls: 0, subagents: 0 };
  let lastCwd = "";
  for (const r of recs) {
    if (r.sessionId) sessionId ||= r.sessionId;
    if (r.version) version = r.version;
    if (r.gitBranch) branch = r.gitBranch;
    if (r.entrypoint) entrypoint ||= r.entrypoint;
    if (r.type === "last-prompt" && r.leafUuid) head = r.leafUuid;
    if (r.cwd) cwdCount.set(r.cwd, (cwdCount.get(r.cwd) ?? 0) + 1);
    if ((r.type !== "user" && r.type !== "assistant") || !r.uuid || r.isMeta) continue;
    const content = r.message?.content;
    const at = String(r.timestamp ?? "");
    const parts: Part[] = [];
    let role: Entry["role"] = r.type;
    if (r.isCompactSummary) {
      parts.push({ type: "event", name: "compaction", data: { summary: clean(typeof content === "string" ? content : (content ?? []).map((b: Rec) => b.text ?? "").join("\n")) } });
      role = "event";
    } else if (typeof content === "string") {
      const t = clean(content);
      if (!t || /^<(local-command|command-name|command-message)/.test(t)) continue;
      parts.push({ type: "text", text: t });
    } else if (Array.isArray(content)) {
      for (const b of content as Rec[]) {
        if (b.type === "text" && b.text) { const t = clean(b.text); if (t) parts.push({ type: "text", text: t }); }
        else if (b.type === "thinking") parts.push({ type: "reasoning", text: b.thinking ?? "" });
        else if (b.type === "redacted_thinking") parts.push({ type: "reasoning", redacted: true });
        else if (b.type === "tool_use") { parts.push({ type: "tool_call", call_id: b.id, name: b.name, arguments: b.input ?? {} }); counts.tool_calls++; if (b.name === "Task" || b.name === "Agent") counts.subagents++; }
        else if (b.type === "tool_result") {
          const out = Array.isArray(b.content) ? b.content.map((x: Rec) => (x.type === "text" ? x.text : `[${x.type}]`)).join("\n") : b.content;
          parts.push({ type: "tool_result", call_id: b.tool_use_id, ...clip(out ?? ""), ...(b.is_error ? { is_error: true } : {}) });
          role = "tool";
        } else if (b.type === "image") parts.push({ type: "file", media_type: b.source?.media_type ?? "image" });
      }
    }
    if (!parts.length) continue;
    if (role === "user") { counts.user_turns++; firstPrompt ||= title(String((parts[0] as { text?: string }).text ?? "")); }
    if (role === "assistant") {
      counts.assistant_turns++;
      const m = r.message?.model; if (m && m !== "<synthetic>") models.add(`anthropic/${m}`);
      const u = r.message?.usage; if (u) { usage.input_tokens += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0); usage.output_tokens += u.output_tokens ?? 0; usage.cache_read_tokens += u.cache_read_input_tokens ?? 0; }
    }
    // Parent: the nearest earlier record that we kept (attachments and hook records in between are skipped).
    let p = parentOf.get(r.uuid) ?? null;
    while (p && !kept.has(p)) p = parentOf.get(p) ?? null;
    const cwd = r.cwd && r.cwd !== lastCwd ? r.cwd : undefined; if (r.cwd) lastCwd = r.cwd;
    entries.push({ id: r.uuid, parent: p, at, role, ...(role === "assistant" ? { model: r.message?.model ?? null } : {}), ...(cwd ? { cwd } : {}), parts });
    kept.add(r.uuid);
  }
  if (!sessionId || !entries.length || !counts.user_turns && !opts.parentNativeId) return undefined;
  while (head && !kept.has(head)) head = parentOf.get(head) ?? null;
  const dirs = [...cwdCount.entries()].sort((a, b) => b[1] - a[1]).map(([d]) => d);
  const startCwd = recs.find((r) => r.cwd)?.cwd ?? dirs[0];
  const native = opts.parentNativeId ? (recs.find((r) => r.agentId)?.agentId ?? file.replace(/^.*agent-|\.jsonl$/g, "")) : sessionId;
  return {
    index: {
      source: { tool: "claude-code", native_id: opts.parentNativeId ? `${sessionId}/${native}` : sessionId, tool_version: version, surface: surface(entrypoint), import: "collector", native_path: file },
      title: firstPrompt || null,
      created_at: entries[0].at, updated_at: entries[entries.length - 1].at,
      workspace: { cwd: startCwd, dirs: dirs.filter((d) => d !== startCwd).slice(0, 20), branch: branch && branch !== "HEAD" ? branch : undefined },
      models: [...models], usage, counts,
      parent: opts.parentNativeId ? { session: `claude-code:${opts.parentNativeId}`, call_id: opts.spawnedBy } : null,
    },
    entries, head: head ?? entries[entries.length - 1].id, nativeFiles: [file],
  };
}

const surface = (e: string) => (/vscode|jetbrains|ide/i.test(e) ? "ide" : /desktop/i.test(e) ? "desktop" : /remote|web/i.test(e) ? "remote" : e === "sdk-ts" || e === "sdk-py" ? "api" : e ? "cli" : undefined);
