// The shape of a source profile (Knowledge Library §6, §6.7): how a kind of upstream is configured, checked and read.
// Profiles are read-only (§7.1): they only send GET requests, or GraphQL queries, never mutations.
import { CFError } from "../../types.js";
import { SourceError, type UpstreamItem } from "../types.js";

export interface CredentialSpec {
  kind: "api_key";
  /** Required always, or only for some configs (a private GitHub repository). */
  required: boolean;
  /** The read-only scopes to ask for, shown before the person grants them (§3.4). */
  scopes: string[];
  /** What to create upstream, in one sentence. */
  hint: string;
}

export interface RunContext {
  source: string;
  config: Record<string, unknown>;
  secret?: string;
  /** The cursor committed by the last complete run, or null. */
  cursor: unknown;
  /** This run must list everything in scope (§7.2, item 2). */
  full: boolean;
  fetch: typeof fetch;
  signal: AbortSignal;
  /** The stored version of an item, if any: unchanged items need no fetch. */
  known(itemId: string): string | undefined;
  /** Every stored item id and version, in pages. */
  stored(): Iterable<{ item_id: string; version: string }>;
  /** The cursor to commit when the whole run completes. */
  commit(cursor: unknown): void;
  /** The listing turned out incomplete: remove nothing this run. */
  incomplete(error: { code: string; message: string }): void;
  /** Bytes to read at most from one item. */
  maxItemBytes: number;
}

export interface SourceProfile {
  kind: string;
  label: string;
  credential?: CredentialSpec;
  /** Validates a config from a person and fills defaults. Throws CFError invalid_input. */
  config(input: Record<string, unknown>): Record<string, unknown>;
  /** Whether this config needs a credential (e.g. a private repository). */
  needsCredential(config: Record<string, unknown>): boolean;
  /**
   * Where a credential for this config is sent and what it opens: the host, and the account or repository. A saved
   * credential is bound to it, so changing it always takes a new credential (§3.4).
   */
  target(config: Record<string, unknown>): string;
  /** A short summary of the scope for lists ("novapay/api, main, 11 patterns"). */
  summary(config: Record<string, unknown>): string;
  /** A default name for a new source. */
  defaultName(config: Record<string, unknown>): string;
  /** Checks the upstream is reachable with this config and secret, and returns a display label for the account. */
  check(ctx: Pick<RunContext, "config" | "secret" | "fetch" | "signal">): Promise<{ account: string; config?: Record<string, unknown> }>;
  /** The upstream's host is chosen by a person (a self-hosted CRM): requests go through a fetch that refuses private
   *  addresses and redirects, unless the server allows private hosts (§6.4). */
  userHosts?: boolean;
  /** Days between full listings (§7.2: at most 7). 0 means every run is a full listing. */
  fullEveryDays: number;
  /** One run: yields every item in scope (full) or every changed item, one at a time. */
  run(ctx: RunContext): AsyncGenerator<UpstreamItem>;
}

export const invalid = (message: string) => new CFError("invalid_input", message);

export function strings(v: unknown, name: string, opts: { max?: number; pattern?: RegExp } = {}): string[] {
  if (v === undefined || v === null || v === "") return [];
  const list = typeof v === "string" ? v.split(/[\n,]/) : v;
  if (!Array.isArray(list)) throw invalid(`${name} must be a list`);
  const out = [...new Set(list.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean))];
  if (out.length > (opts.max ?? 100)) throw invalid(`${name} has more than ${opts.max ?? 100} entries`);
  for (const x of out) {
    if (x.length > 300) throw invalid(`An entry of ${name} is longer than 300 characters`);
    if (opts.pattern && !opts.pattern.test(x)) throw invalid(`"${x}" isn't a valid entry for ${name}`);
  }
  return out;
}

/** An upstream HTTP answer turned into a SourceError, by status (§7.3 codes). Never includes the body or headers. */
export function statusError(name: string, status: number, retryAfter?: string | null): SourceError {
  if (status === 401) return new SourceError("source_auth", `${name} refused the credential (401). Reconnect the source with a new token.`);
  if (status === 403) return new SourceError("source_auth", `${name} refused access (403). Check that the token can read this, then reconnect.`);
  if (status === 404) return new SourceError("not_found", `${name} says it doesn't exist (404), or the token can't see it.`);
  if (status === 429) return new SourceError("upstream_rate_limited", `${name} asked us to slow down${retryAfter ? ` (retry after ${retryAfter} s)` : ""}. The next run continues.`);
  return new SourceError("upstream_unavailable", `${name} answered ${status}. The next run tries again.`);
}

/** Reads a response body as text, refusing more than maxBytes (streamed, so a huge answer is never held whole). */
export async function boundedText(res: Response, maxBytes: number): Promise<{ text: string; bytes: number } | { tooLarge: true }> {
  const len = Number(res.headers.get("content-length"));
  if (Number.isFinite(len) && len > maxBytes) { await res.body?.cancel(); return { tooLarge: true }; }
  if (!res.body) return { text: "", bytes: 0 };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > maxBytes) { await reader.cancel(); return { tooLarge: true }; }
    parts.push(value);
  }
  return { text: Buffer.concat(parts).toString("utf8"), bytes };
}

/** A fetch that turns network failures and timeouts into upstream_unavailable. */
export async function request(ctx: Pick<RunContext, "fetch" | "signal">, name: string, url: string, init: RequestInit): Promise<Response> {
  const stopped = () => new SourceError("upstream_unavailable", "The run took too long and was stopped. The next run continues.");
  if (ctx.signal.aborted) throw stopped();
  try {
    return await ctx.fetch(url, { ...init, signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]), redirect: "follow" });
  } catch (e) {
    if (ctx.signal.aborted) throw stopped();
    if ((e as Error)?.name === "BlockedAddressError")
      throw new SourceError("not_found", `${name} is at a private or local address, or isn't https, which this server doesn't reach. Use its public https address.`);
    throw new SourceError("upstream_unavailable", `${name} couldn't be reached. The next run tries again.`);
  }
}
