// The session library's records (the session library spec §3–§4).

export type Tool = string;          // claude-code, codex, gemini-cli, chatgpt, claude, …

export interface IndexEntry {
  id?: string;
  source: { tool: Tool; native_id: string; tool_version?: string; surface?: string; import?: string; native_path?: string };
  title?: string | null;
  summary?: string | null;
  created_at: string;
  updated_at: string;
  collected_at?: string;
  status?: "active" | "ended" | "unknown";
  workspace?: { cwd?: string; dirs?: string[]; repo?: string; branch?: string; commit?: string } | null;
  project?: string | null;
  models?: string[];
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_tokens?: number; cost_usd?: number | null };
  counts?: { user_turns?: number; assistant_turns?: number; tool_calls?: number; subagents?: number };
  devices?: { id: string; label: string; last_seen: string }[];
  parent?: { session: string; call_id?: string } | null;
  continues?: { session: string; via: "fork" | "handoff" | "native-copy" } | null;
  levels?: { transcript: boolean; native_archive: boolean };
  space?: string;
  privacy?: { redactions: number; excluded_parts?: number };
  resume?: unknown;
  extensions?: Record<string, unknown>;
}

export type Part =
  | { type: "text"; text: string }
  | { type: "reasoning"; text?: string; redacted?: boolean }
  | { type: "tool_call"; call_id: string; name: string; arguments: unknown }
  | { type: "tool_result"; call_id: string; output: unknown; is_error?: boolean; truncated?: boolean; bytes?: number }
  | { type: "file"; name?: string; path?: string; media_type?: string; bytes?: number }
  | { type: "code_change"; path: string; change: "edit" | "create" | "delete"; diff?: string }
  | { type: "citation"; url: string; title?: string; text?: string }
  | { type: "event"; name: string; data?: Record<string, unknown> }
  | { type: string; [k: string]: unknown };

export interface Entry {
  id: string;
  parent: string | null;
  at: string;
  role: "user" | "assistant" | "system" | "tool" | "event";
  model?: string | null;
  cwd?: string;
  parts: Part[];
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_tokens?: number } | null;
}

/** What a reader produces for one session. */
export interface ReadSession { index: IndexEntry; entries: Entry[]; head: string | null; nativeFiles: string[] }

export const TOOL_RESULT_MAX = 8 * 1024;

/** Shortens a tool result to the limit, keeping the start and the end. */
export function clip(output: unknown): { output: unknown; truncated?: boolean; bytes?: number } {
  const text = typeof output === "string" ? output : JSON.stringify(output ?? "");
  if (text.length <= TOOL_RESULT_MAX) return { output };
  const half = TOOL_RESULT_MAX / 2;
  return { output: `${text.slice(0, half)}\n… [${text.length - TOOL_RESULT_MAX} characters left out] …\n${text.slice(-half)}`, truncated: true, bytes: text.length };
}
