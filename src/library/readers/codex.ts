// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl, lines {timestamp, type, payload} with OpenAI
// Responses items. Reads session_meta, turn_context, response_item, event_msg token counts and compactions.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { clip, type Entry, type Part, type ReadSession } from "../types.js";

type Rec = Record<string, any>;
const textOf = (content: Rec[] | undefined) => (content ?? []).map((c) => c.text ?? "").join("").trim();

export function readCodex(file: string): ReadSession | undefined {
  const raw = file.endsWith(".gz") ? gunzipSync(readFileSync(file)).toString("utf8") : readFileSync(file, "utf8");
  let meta: Rec = {}, model = "", prev: string | null = null, first = "";
  const entries: Entry[] = [];
  const counts = { user_turns: 0, assistant_turns: 0, tool_calls: 0, subagents: 0 };
  let usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 };
  raw.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let r: Rec; try { r = JSON.parse(line); } catch { return; }
    const p = r.payload ?? {}, at = String(r.timestamp ?? "");
    if (r.type === "session_meta") { meta = { ...p, ...(p.meta ?? {}) }; return; }
    if (r.type === "turn_context") { if (p.model) model = p.model; return; }
    if (r.type === "event_msg" && p.type === "token_count" && p.info?.total_token_usage) {
      const t = p.info.total_token_usage; usage = { input_tokens: t.input_tokens ?? 0, output_tokens: (t.output_tokens ?? 0) + (t.reasoning_output_tokens ?? 0), cache_read_tokens: t.cached_input_tokens ?? 0 }; return;
    }
    const push = (role: Entry["role"], parts: Part[]) => { const id = `e_${r.ordinal ?? i}`; entries.push({ id, parent: prev, at, role, ...(role === "assistant" ? { model: model || null } : {}), parts }); prev = id; };
    if (r.type === "compacted") { push("event", [{ type: "event", name: "compaction", data: { summary: p.message ?? "" } }]); return; }
    if (r.type !== "response_item") return;
    if (p.type === "message") {
      const t = textOf(p.content);
      if (!t || p.role === "developer" || p.role === "system" || /^<(environment_context|user_instructions|permissions)/.test(t)) return;
      if (p.role === "user") { counts.user_turns++; first ||= t.replace(/\s+/g, " ").slice(0, 80); push("user", [{ type: "text", text: t }]); }
      else { counts.assistant_turns++; push("assistant", [{ type: "text", text: t }]); }
    } else if (p.type === "reasoning") {
      const t = (p.summary ?? []).map((s: Rec) => s.text ?? "").join("\n");
      push("assistant", [{ type: "reasoning", ...(t ? { text: t } : { redacted: true }) }]);
    } else if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") {
      let args: unknown = p.arguments ?? p.input ?? p.action ?? {};
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* keep the string */ } }
      counts.tool_calls++;
      push("assistant", [{ type: "tool_call", call_id: p.call_id ?? p.id ?? `c${i}`, name: p.name ?? (p.type === "local_shell_call" ? "shell" : "tool"), arguments: args }]);
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const out = typeof p.output === "string" ? p.output : p.output?.content ?? p.output;
      push("tool", [{ type: "tool_result", call_id: p.call_id, ...clip(out ?? "") }]);
    }
  });
  const id = meta.id ?? meta.session_id;
  if (!id || !counts.user_turns) return undefined;
  const git = meta.git ?? {};
  return {
    index: {
      source: { tool: "codex", native_id: String(id), tool_version: meta.cli_version, surface: /vscode|ide/i.test(meta.originator ?? "") ? "ide" : /desktop|app/i.test(meta.originator ?? "") ? "desktop" : "cli", import: "collector", native_path: file },
      title: first || null, created_at: entries[0]?.at ?? meta.timestamp, updated_at: entries[entries.length - 1]?.at ?? meta.timestamp,
      workspace: { cwd: meta.cwd, repo: git.repository_url, branch: git.branch, commit: git.commit_hash?.slice(0, 12) },
      models: model ? [`${meta.model_provider ?? "openai"}/${model}`] : [], usage, counts,
      continues: meta.forked_from_id ? { session: `codex:${meta.forked_from_id}`, via: "fork" } : null,
      parent: meta.parent_thread_id ? { session: `codex:${meta.parent_thread_id}` } : null,
    },
    entries, head: prev, nativeFiles: [file],
  };
}
