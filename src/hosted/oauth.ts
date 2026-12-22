// OAuth 2.1 authorization server for hosted / self-hosted mode (spec §9.2).
// - Client registration: Client ID Metadata Documents (CIMD) first, Dynamic Client Registration as fallback.
// - Authorization: login + consent page that sets the connection's granted spaces and default write space.
// - Tokens: opaque, stored as SHA-256 hashes, bound to this resource (audience), refresh tokens rotate.
import { createHash, randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { CF } from "../cf.js";
import type { Connection } from "../types.js";
import { errorFields, log } from "../log.js";
import { count } from "../metrics.js";
import { LAST_USED_MIGRATION } from "../migrations.js";
import { clock, nowIso } from "../util.js";
import { guardedGetText } from "./netguard.js";
import { renderLogin } from "./pages.js";

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_S = 600;
const TXN_TTL_S = 900;
/** A rotated refresh token presented again within this many seconds is a retry, not theft. */
const REUSE_GRACE_S = 60;

const sha = (s: string) => createHash("sha256").update(s).digest("base64url");
const token = () => randomBytes(32).toString("base64url");
const nowS = () => Math.floor(Date.now() / 1000);

/** Which kind of app a client is, for setup instructions and counts. */
export type ClientFamily = "claude" | "claude-code" | "chatgpt" | "codex" | "cursor" | "other";
export function clientFamily(clientId: string, name = ""): ClientFamily {
  const s = `${clientId} ${name}`.toLowerCase();
  if (/claude[ -]?code/.test(s)) return "claude-code";
  if (/claude|anthropic/.test(s)) return "claude";
  if (/\bcodex/.test(s)) return "codex";
  if (/chatgpt|openai/.test(s)) return "chatgpt";
  if (/\bcursor/.test(s)) return "cursor";
  return "other";
}

/** An app chooses its own name: one short line, without control or text-direction characters that could hide what follows. */
export function cleanName(name: string | undefined): string {
  const s = [...(name ?? "").replace(/[\p{C}\p{Z}]+/gu, " ").trim()];
  return s.length > 60 ? `${s.slice(0, 59).join("")}…` : s.join("") || "An app without a name";
}

export interface StoredConnection {
  id: string;
  user: string;
  client_id: string;
  client_name: string;
  granted: string[];
  default_write_space: string;
}

/** A connection with what we saw it do. */
export interface ListedConnection extends StoredConnection {
  created_at: string;
  /** When it last read context and last saved something, to the minute. */
  last_read_at: string | null;
  last_save_at: string | null;
  /** It was made before this server kept those times, so "never read" would be a guess. */
  untracked: boolean;
}

/** Times are kept to about a minute, so a busy connection doesn't write on every request. */
const USE_EVERY_MS = 60_000;

export interface PendingAuthorization {
  id: string;
  client_id: string;
  client_name: string;
  params: { state?: string; scopes?: string[]; codeChallenge: string; redirectUri: string; resource?: string };
  user?: string;
  /** They signed in for this very authorization, rather than having a session already. */
  signed_in?: boolean;
  /** Hash of a secret kept in the starting browser's cookie: every later step must come from that browser. */
  browser?: string;
}

/** The cookie that ties an authorization transaction to the browser that started it. */
export const txnCookieName = (txnId: string) => `cf_txn_${txnId.slice(0, 16).replace(/[^A-Za-z0-9_-]/g, "")}`;
export function txnFromBrowser(txn: PendingAuthorization, cookieHeader: string | undefined): boolean {
  const name = txnCookieName(txn.id);
  const v = cookieHeader?.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
  return !!v && !!txn.browser && sha(v) === txn.browser;
}

/** Recent client lookups that failed and why, newest first (shown to server admins; no secrets in here). */
export const clientLookupFailures: { at: string; client_id: string; reason: string }[] = [];
function noteFailure(client_id: string, reason: string) {
  const id = client_id.slice(0, 300).replace(/[\u0000-\u001f\u007f]/g, "?");        // attacker-chosen: one short line
  clientLookupFailures.unshift({ at: new Date().toISOString(), client_id: id, reason });
  clientLookupFailures.length = Math.min(clientLookupFailures.length, 50);
  console.error(`client lookup failed for ${id}: ${reason}`);
}

export class CFOAuthProvider implements OAuthServerProvider {
  private cimdCache = new Map<string, { client: OAuthClientInformationFull | undefined; until: number }>();

  constructor(
    private cf: CF,
    readonly resourceUrl: URL,
    private opts: { allowInsecureCimd?: boolean; fetchImpl?: typeof fetch; /** The first page of an authorization: sign-in, or the Allow page for someone who is signed in already. */
      startPage?: (txn: PendingAuthorization, req: Request) => string } = {},
  ) {
  }

  // ---- clients -------------------------------------------------------------
  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id) => this.getClient(id),
      registerClient: (meta) => {
        const client = { ...meta, client_name: cleanName(meta.client_name), client_id: `dcr_${token()}`, client_id_issued_at: nowS(), token_endpoint_auth_method: "none" } as OAuthClientInformationFull;
        delete (client as { client_secret?: string }).client_secret;
        this.cf.store.db.prepare("INSERT INTO oauth_clients (client_id, json, created_at) VALUES (?, ?, ?)").run(client.client_id, JSON.stringify(client), nowIso());
        return client;
      },
    };
  }

  /** The registered or metadata-document client with this id. */
  async getClientInfo(id: string): Promise<OAuthClientInformationFull | undefined> {
    return this.getClient(id);
  }

  private async getClient(id: string): Promise<OAuthClientInformationFull | undefined> {
    if (this.isCimdUrl(id)) return this.fetchCimd(id);
    const row = this.cf.store.db.prepare("SELECT json FROM oauth_clients WHERE client_id = ?").get(id) as { json: string } | undefined;
    if (!row) noteFailure(id, id.startsWith("http") ? "not an https URL, so not a client metadata document" : "no registered client with this id (DCR)");
    return row && JSON.parse(row.json);
  }

  /** Bounded: at most 1000 documents, oldest dropped first. */
  private remember(id: string, client: OAuthClientInformationFull | undefined, ttlMs: number) {
    this.cimdCache.delete(id);
    this.cimdCache.set(id, { client, until: Date.now() + ttlMs });
    while (this.cimdCache.size > 1000) this.cimdCache.delete(this.cimdCache.keys().next().value!);
  }

  private isCimdUrl(id: string) {
    if (id.startsWith("https://")) return true;
    return !!this.opts.allowInsecureCimd && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(id);
  }

  /** Client ID Metadata Document: the client_id is an HTTPS URL serving the client's metadata. */
  private async fetchCimd(id: string): Promise<OAuthClientInformationFull | undefined> {
    const hit = this.cimdCache.get(id);
    if (hit && hit.until > Date.now()) return hit.client;
    // Failures are cached for a minute too, so repeated requests can't make the server fetch a URL over and over (M5).
    const fail = (reason: string) => { noteFailure(id, reason); this.remember(id, undefined, 60_000); return undefined; };
    try {
      let text: string;
      if (this.opts.fetchImpl || this.opts.allowInsecureCimd) {
        // Tests and local development only: loopback URLs are allowed here.
        const res = await (this.opts.fetchImpl ?? fetch)(id, { redirect: "error", signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
        if (!res.ok) return fail(`metadata document answered HTTP ${res.status}`);
        text = await res.text();
      } else {
        // Production: refuse private/internal destinations and redirects (SSRF), cap time and size.
        const res = await guardedGetText(id, { timeoutMs: 5000, maxBytes: 64_000 });
        if (!res) return fail("couldn't fetch the metadata document (network error, timeout, redirect, too large, or a non-public address)");
        if (res.status !== 200) return fail(`metadata document answered HTTP ${res.status}`);
        text = res.text;
      }
      let doc: Record<string, unknown>;
      try { doc = JSON.parse(text); } catch { return fail("metadata document isn't JSON"); }
      if (doc.client_id !== id) return fail(`metadata document's client_id (${String(doc.client_id).slice(0, 200)}) doesn't match its URL`);
      if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.every((u: unknown) => typeof u === "string")) return fail("metadata document has no redirect_uris list");
      const method = doc.token_endpoint_auth_method ?? "none";
      // No shared secrets in a public document: either a public client ("none"), or one that signs a JWT with a key
      // it publishes ("private_key_jwt", e.g. ChatGPT), checked at the token endpoint.
      const jwksUri = typeof doc.jwks_uri === "string" && (doc.jwks_uri.startsWith("https://") || this.isCimdUrl(doc.jwks_uri)) ? doc.jwks_uri : undefined;
      const jwks = doc.jwks && typeof doc.jwks === "object" && Array.isArray((doc.jwks as { keys?: unknown }).keys) ? doc.jwks : undefined;
      if (method === "private_key_jwt" && !jwksUri && !jwks) return fail("private_key_jwt without jwks_uri or jwks");
      if (method !== "none" && method !== "private_key_jwt") return fail(`token_endpoint_auth_method "${String(method)}" isn't supported (none or private_key_jwt)`);
      const client = {
        client_id: id, client_name: cleanName(typeof doc.client_name === "string" ? doc.client_name : new URL(id).host),
        redirect_uris: doc.redirect_uris, token_endpoint_auth_method: method,
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
        ...(method === "private_key_jwt" ? { jwks_uri: jwksUri, jwks } : {}),
      } as OAuthClientInformationFull;
      this.remember(id, client, 10 * 60_000);
      return client;
    } catch (e) {
      return fail(`unexpected error: ${(e as Error).message}`);
    }
  }

  // ---- authorization: login + consent ----------------------------------------
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const secret = token();
    const txn: PendingAuthorization = {
      id: token(), client_id: client.client_id, client_name: cleanName(client.client_name),
      params: { state: params.state, scopes: params.scopes, codeChallenge: params.codeChallenge, redirectUri: params.redirectUri, resource: params.resource?.href },
      browser: sha(secret),
    };
    this.saveTxn(txn);
    const secure = this.resourceUrl.protocol === "https:" ? "; Secure" : "";
    res.append("Set-Cookie", `${txnCookieName(txn.id)}=${secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TXN_TTL_S}${secure}`);
    res.status(200).type("html").send(this.opts.startPage ? this.opts.startPage(txn, res.req) : renderLogin(txn));
  }

  saveTxn(txn: PendingAuthorization) {
    this.cf.store.db.prepare("INSERT OR REPLACE INTO oauth_txns (id, json, expires) VALUES (?, ?, ?)").run(txn.id, JSON.stringify(txn), nowS() + TXN_TTL_S);
  }
  getTxn(id: string): PendingAuthorization | undefined {
    const row = this.cf.store.db.prepare("SELECT json, expires FROM oauth_txns WHERE id = ?").get(id) as { json: string; expires: number } | undefined;
    if (!row || row.expires < nowS()) return undefined;
    return JSON.parse(row.json);
  }
  dropTxn(id: string) {
    this.cf.store.db.prepare("DELETE FROM oauth_txns WHERE id = ?").run(id);
  }

  /** Called after login and consent: stores the connection and returns the redirect with a code. */
  approve(txn: PendingAuthorization, granted: string[], defaultWriteSpace: string, issuer: string): string {
    if (!txn.user) throw new Error("not logged in");
    const conn: StoredConnection = { id: `con_${token()}`, user: txn.user, client_id: txn.client_id, client_name: txn.client_name, granted, default_write_space: defaultWriteSpace };
    this.cf.store.db.prepare("INSERT INTO oauth_connections (id, json, created_at) VALUES (?, ?, ?)").run(conn.id, JSON.stringify(conn), nowIso());
    count(this.cf.store.db, "onboarding", `connected_${clientFamily(conn.client_id, conn.client_name)}`);
    const code = token();
    this.cf.store.db.prepare("INSERT INTO oauth_codes (hash, connection, client_id, redirect_uri, challenge, resource, expires) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(sha(code), conn.id, txn.client_id, txn.params.redirectUri, txn.params.codeChallenge, txn.params.resource ?? null, nowS() + CODE_TTL_S);
    this.dropTxn(txn.id);
    const url = new URL(txn.params.redirectUri);
    url.searchParams.set("code", code);
    if (txn.params.state) url.searchParams.set("state", txn.params.state);
    url.searchParams.set("iss", issuer); // RFC 9207
    return url.href;
  }

  deny(txn: PendingAuthorization, issuer: string): string {
    this.dropTxn(txn.id);
    const url = new URL(txn.params.redirectUri);
    url.searchParams.set("error", "access_denied");
    if (txn.params.state) url.searchParams.set("state", txn.params.state);
    url.searchParams.set("iss", issuer);
    return url.href;
  }

  // ---- tokens -----------------------------------------------------------------
  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const row = this.codeRow(code, client.client_id);
    return row.challenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const row = this.codeRow(code, client.client_id);
    this.cf.store.db.prepare("UPDATE oauth_codes SET used_at = ? WHERE hash = ?").run(nowS(), sha(code)); // single use
    if (redirectUri && redirectUri !== row.redirect_uri) throw new InvalidGrantError("redirect_uri does not match");
    if (resource && row.resource && resource.href !== row.resource) throw new InvalidGrantError("resource does not match");
    return this.issue(row.connection, client.client_id, row.resource ?? this.resourceUrl.href);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refresh: string): Promise<OAuthTokens> {
    const row = this.cf.store.db.prepare("SELECT * FROM oauth_tokens WHERE hash = ? AND kind = 'refresh'").get(sha(refresh)) as
      { connection: string; client_id: string; resource: string; expires: number; used_at: number | null } | undefined;
    if (!row || row.client_id !== client.client_id || row.expires < nowS()) throw new InvalidGrantError("Invalid refresh token");
    if (row.used_at !== null) {
      // A rotated refresh token came back. Within a short grace period that's a client retrying after a dropped
      // response; later, someone else holds a copy: end the whole connection (refresh token reuse detection).
      if (nowS() - row.used_at > REUSE_GRACE_S) this.revokeConnection(row.connection);
      throw new InvalidGrantError("Refresh token already used");
    }
    this.cf.store.db.prepare("UPDATE oauth_tokens SET used_at = ? WHERE hash = ?").run(nowS(), sha(refresh)); // rotate
    return this.issue(row.connection, client.client_id, row.resource);
  }

  async verifyAccessToken(access: string): Promise<AuthInfo> {
    const row = this.cf.store.db.prepare("SELECT * FROM oauth_tokens WHERE hash = ? AND kind = 'access' AND used_at IS NULL").get(sha(access)) as
      { connection: string; client_id: string; resource: string; expires: number } | undefined;
    if (!row || row.expires < nowS()) throw new InvalidTokenError("Invalid or expired token");
    const conn = this.connection(row.connection);
    if (!conn) throw new InvalidTokenError("Connection revoked");
    return { token: access, clientId: row.client_id, scopes: ["context"], expiresAt: row.expires, resource: new URL(row.resource),
             extra: { connection: conn.id } };
  }

  async revokeToken(client: OAuthClientInformationFull, req: OAuthTokenRevocationRequest): Promise<void> {
    // Only the client the token was issued to can revoke it (RFC 7009 §2.1); others get the same empty success.
    this.cf.store.db.prepare("DELETE FROM oauth_tokens WHERE hash = ? AND client_id = ?").run(sha(req.token), client.client_id);
  }

  /** The MCP connection for a verified token (spec §4.7.3). */
  connectionFor(auth: AuthInfo): Connection {
    const conn = this.connection(String(auth.extra?.connection));
    if (!conn) throw new InvalidTokenError("Connection revoked");
    return { user: conn.user, granted: conn.granted, default_write_space: conn.default_write_space, elicitation: false,
             trusted_for_rules: false, client: conn.client_id };
  }

  connection(id: string): StoredConnection | undefined {
    const row = this.cf.store.db.prepare("SELECT json FROM oauth_connections WHERE id = ? AND revoked_at IS NULL").get(id) as { json: string } | undefined;
    return row && JSON.parse(row.json);
  }

  listConnections(user: string): ListedConnection[] {
    const since = this.usesKeptSince();
    return (this.cf.store.db.prepare("SELECT json, created_at, last_read_at, last_save_at FROM oauth_connections WHERE revoked_at IS NULL ORDER BY created_at DESC").all() as
      { json: string; created_at: string; last_read_at: string | null; last_save_at: string | null }[])
      .map((r) => ({ ...(JSON.parse(r.json) as StoredConnection), created_at: r.created_at, last_read_at: r.last_read_at, last_save_at: r.last_save_at,
        untracked: !r.last_read_at && r.created_at < since })).filter((c) => c.user === user);
  }

  /** When this database started keeping last read and last save: the time of that migration. */
  private usesKeptSince(): string {
    return (this.cf.store.db.prepare("SELECT applied_at FROM schema_migrations WHERE namespace = 'core' AND name = ?").get(LAST_USED_MIGRATION) as { applied_at: string } | undefined)?.applied_at ?? "";
  }

  /**
   * Notes that a connection read or saved something, at most once a minute. The first read means its setup works.
   * It is only for show: when it can't be written (a full disk, say), the read or the save still counts.
   */
  noteUse(id: string, kind: "read" | "save") {
    try { this.writeUse(id, kind); } catch (e) { log("WARNING", "couldn't note when a tool was used", { event: "note_use_failed", ...errorFields(e) }); }
  }
  private writeUse(id: string, kind: "read" | "save") {
    const column = kind === "read" ? "last_read_at" : "last_save_at";
    const row = this.cf.store.db.prepare(`SELECT ${column} AS at FROM oauth_connections WHERE id = ? AND revoked_at IS NULL`).get(id) as { at: string | null } | undefined;
    if (!row || (row.at && clock.now().getTime() - Date.parse(row.at) < USE_EVERY_MS)) return;
    this.cf.store.db.prepare(`UPDATE oauth_connections SET ${column} = ? WHERE id = ?`).run(nowIso(), id);
    const conn = kind === "read" && !row.at ? this.connection(id) : undefined;
    if (conn) count(this.cf.store.db, "onboarding", `setup_done_${clientFamily(conn.client_id, conn.client_name)}`);
  }

  /** Changes what a connection may use. It applies to tokens already issued, which name the connection, not its spaces. */
  setGrant(id: string, granted: string[], savesTo: string) {
    this.cf.store.db.prepare("UPDATE oauth_connections SET json = json_set(json, '$.granted', json(?), '$.default_write_space', ?) WHERE id = ? AND revoked_at IS NULL")
      .run(JSON.stringify(granted), savesTo, id);
  }

  revokeConnection(id: string) {
    this.cf.store.db.prepare("UPDATE oauth_connections SET revoked_at = ? WHERE id = ?").run(nowIso(), id);
    this.cf.store.db.prepare("DELETE FROM oauth_tokens WHERE connection = ?").run(id);
  }

  private codeRow(code: string, clientId: string) {
    const row = this.cf.store.db.prepare("SELECT * FROM oauth_codes WHERE hash = ?").get(sha(code)) as
      { connection: string; client_id: string; redirect_uri: string; challenge: string; resource: string | null; expires: number; used_at: number | null } | undefined;
    if (!row || row.client_id !== clientId || row.expires < nowS()) throw new InvalidGrantError("Invalid authorization code");
    // A code used twice means it leaked: revoke what the first use issued (OAuth 2.1 §4.1.3).
    if (row.used_at !== null) { this.revokeConnection(row.connection); throw new InvalidGrantError("Invalid authorization code"); }
    return row;
  }

  private issue(connection: string, clientId: string, resource: string): OAuthTokens {
    const access = token(), refresh = token();
    const ins = this.cf.store.db.prepare("INSERT INTO oauth_tokens (hash, kind, connection, client_id, resource, expires) VALUES (?, ?, ?, ?, ?, ?)");
    ins.run(sha(access), "access", connection, clientId, resource, nowS() + ACCESS_TTL_S);
    ins.run(sha(refresh), "refresh", connection, clientId, resource, nowS() + REFRESH_TTL_S);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: "context" };
  }
}
