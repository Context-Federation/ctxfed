// Record shapes from spec 0.2 §4. Unknown fields are kept (records are stored as JSON).

export type MemoryKind = "rule" | "preference" | "fact" | "decision" | "status" | "handoff";
export const MEMORY_KINDS: MemoryKind[] = ["rule", "preference", "fact", "decision", "status", "handoff"];
export type Role = "reader" | "editor" | "owner";

export interface Provenance {
  actor: { kind: "agent" | "human" | "import" | "system"; client: string; name?: string;
    /** Whose connection wrote it: the record's author (§4.5). Missing on records from before 0.2 (2026-12-22). */
    user?: string };
  sources: Source[];
  confirmed_by: null | { kind: "human"; via: "elicitation" | "review_ui" | "trusted_connection"; at: string; user?: string };
}
export interface Source { kind: string; locator?: string; note?: string; id?: string }

export interface Space {
  id: string;
  name: string;
  slug: string;
  parent: string | null;
  kind: "personal" | "shared";
  inherit_members: boolean;
  description?: string;
  owner_user?: string; // personal roots only
  created_at: string;
  updated_at: string;
  extensions: Record<string, unknown>;
}

export interface Entity {
  id: string;
  type: string;
  label: string;
  slug?: string;
  aliases: string[];
  description?: string;
  attributes: Record<string, string | number | boolean>;
  scope: string[];
  space: string;
  provenance: Provenance;
  created_at: string;
  updated_at: string;
  valid_to: string | null;
  extensions: Record<string, unknown>;
}

export interface Memory {
  id: string;
  kind: MemoryKind;
  text: string;
  detail: string | null;
  key: string | null;
  about: string[];
  scope: string[];
  space: string;
  state: "proposed" | "confirmed";
  valid_from: string | null;
  valid_to: string | null;
  supersedes: string | null;
  usage: { helpful_count: number; last_helpful_at: string | null };
  provenance: Provenance;
  created_at: string;
  updated_at: string;
  extensions: Record<string, unknown>;
}

export interface Link {
  id: string;
  type: string;
  from: string;
  to: string;
  label: string | null;
  valid_from: string | null;
  valid_to: string | null;
  space: string;
  provenance: Provenance;
  created_at: string;
  updated_at: string;
  extensions: Record<string, unknown>;
}

export type AnyRecord = Entity | Memory | Link;
export type RecordType = "entity" | "memory" | "link";

export interface User { id: string; label: string; me: string; root_space: string }

/** One authorised client of a user (spec §2, §4.7.3). */
export interface Connection {
  user: string;
  /** Space paths as the user sees them, e.g. "~", "novapay". */
  granted: string[];
  /** A space path, or "ask". */
  default_write_space: string;
  elicitation: boolean;
  trusted_for_rules: boolean;
  /** From the authenticated client (OAuth client id or local config name), never from a tool argument. */
  client: string;
  /**
   * Set by the server itself, never by a client: writes through this connection are the server's own (actor `system`
   * with this display name), such as proposals a product drafts from documents (Knowledge Library §9.1). They follow
   * the connection user's access, and they are never treated as the person's own.
   */
  system_actor?: { name: string };
}

/** Clients where a person acts directly (the web app, the review page, the terminal), not an AI tool. Only these can
 *  end or replace a confirmed rule outright (spec §8.1). */
export const PERSON_CLIENTS = new Set(["web", "review_ui", "cli", "admin"]);
const isConfirmedRule = (r: unknown) => (r as { kind?: string; state?: string } | undefined)?.kind === "rule" && (r as { state?: string }).state === "confirmed";
export { isConfirmedRule };

export interface ElicitRequest { message: string; field: string; options: string[]; suggested?: string }
export interface ElicitResponse { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }
export type Elicit = (req: ElicitRequest) => Promise<ElicitResponse>;

export interface ToolResult {
  isError?: boolean;
  structuredContent: Record<string, unknown>;
  content: { type: "text"; text: string }[];
  _meta?: Record<string, unknown>;
}

export type ErrorCode =
  | "not_found" | "ambiguous" | "invalid_input" | "conflict" | "forbidden_space" | "needs_space"
  | "secret_detected" | "limit_exceeded" | "rate_limited" | "unsupported" | "internal_error";

export class CFError extends Error {
  constructor(public code: ErrorCode, message: string, public details?: Record<string, unknown>) {
    super(message);
  }
}

export const LIMITS = {
  max_batch_items: 100,
  max_text_chars: 2000,
  max_detail_chars: 8000,
  max_source_chars: 2000,
  max_tokens_ceiling: 4000,
  max_space_depth: 8,
  max_bulk_records: 500,
  max_dossier_tokens: 16000,
};
export const AUTO_CONFIRM_KINDS: MemoryKind[] = ["preference", "fact", "decision", "status", "handoff"];
export const SPEC_VERSION = "0.2";
