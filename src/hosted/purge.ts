// Housekeeping: removes rows that have expired or outlived their retention, so the database doesn't grow without bound.
// Never touches context records: ending and deleting those is a person's decision.
import type { DatabaseSync } from "node:sqlite";
import { log } from "../log.js";

const DAY_S = 86_400;
/** Chats in a space that is gone go to the Personal space of whoever saved them: they are that person's own, and a chat
 *  nobody can see would still take up room. Also run when a space is deleted. */
export const CHATS_HOME = `UPDATE lib_sessions SET json = json_set(json, '$.space', '~'),
    space = (SELECT json_extract(u.json, '$.root_space') FROM users u WHERE u.id = lib_sessions.user)
  WHERE space NOT IN (SELECT id FROM spaces) AND user IN (SELECT id FROM users)`;

export interface PurgeOptions {
  /** Usage events (counts by client, no content). Default 365 days, as the privacy policy says. */
  usageDays?: number;
  /** Revoked connections, kept a while for the AI tools page and support. Default 90 days. */
  revokedConnectionDays?: number;
  /** Connections that never got a working token (sign-in abandoned after consent). Default 1 day. */
  unusedConnectionDays?: number;
  /** Dynamically registered clients (DCR) that no connection or sign-in in progress refers to. Default 7 days after registration. */
  unusedClientDays?: number;
}

/** Deletes expired and old rows; returns how many per table. Safe to run at any time, and repeatedly. */
export function purge(db: DatabaseSync, opts: PurgeOptions = {}, now = Date.now()): Record<string, number> {
  const s = Math.floor(now / 1000);
  const iso = (daysAgo: number) => new Date(now - daysAgo * DAY_S * 1000).toISOString();
  const out: Record<string, number> = {};
  const run = (name: string, sql: string, ...args: (string | number)[]) => {
    try { out[name] = (out[name] ?? 0) + Number(db.prepare(sql).run(...args).changes); } catch { /* table not in this database */ }
  };
  db.exec("BEGIN");
  try {
    run("oauth_txns", "DELETE FROM oauth_txns WHERE expires < ?", s);
    run("oauth_codes", "DELETE FROM oauth_codes WHERE expires < ?", s);
    run("oauth_tokens", "DELETE FROM oauth_tokens WHERE expires < ?", s);
    run("web_sessions", "DELETE FROM web_sessions WHERE expires < ?", s);
    run("signin_states", "DELETE FROM signin_states WHERE expires < ?", s);
    run("data_imports", "DELETE FROM data_imports WHERE expires < ?", s);
    // Accounts deleted before their source credentials went with them (Knowledge Library §3.4).
    run("source_credentials", "DELETE FROM kn_credentials WHERE owner_user NOT IN (SELECT id FROM users)");
    run("answers", "DELETE FROM answers WHERE at < ?", iso(30));
    run("chats_home", CHATS_HOME);
    run("usage", "DELETE FROM usage WHERE at < ?", iso(opts.usageDays ?? 365));
    // A connection with no live tokens and no pending code is dead: consent given but never exchanged, or the client
    // stopped refreshing. Mark it revoked so it leaves the AI tools page; delete long-revoked ones.
    run("connections_expired", `UPDATE oauth_connections SET revoked_at = ? WHERE revoked_at IS NULL AND created_at < ?
        AND id NOT IN (SELECT connection FROM oauth_tokens) AND id NOT IN (SELECT connection FROM oauth_codes)`,
      new Date(now).toISOString(), iso(opts.unusedConnectionDays ?? 1));
    run("connections_deleted", "DELETE FROM oauth_connections WHERE revoked_at IS NOT NULL AND revoked_at < ?", iso(opts.revokedConnectionDays ?? 90));
    // Anyone can register a client (DCR), so unused registrations would pile up. Keep a client while a connection
    // (revoked ones included, until they are deleted above), a code, a token or a sign-in in progress refers to it.
    run("dcr_clients", `DELETE FROM oauth_clients WHERE created_at < ?
        AND client_id NOT IN (SELECT json_extract(json, '$.client_id') FROM oauth_connections WHERE json_extract(json, '$.client_id') IS NOT NULL)
        AND client_id NOT IN (SELECT json_extract(json, '$.client_id') FROM oauth_txns WHERE json_extract(json, '$.client_id') IS NOT NULL)
        AND client_id NOT IN (SELECT client_id FROM oauth_codes) AND client_id NOT IN (SELECT client_id FROM oauth_tokens)`,
      iso(opts.unusedClientDays ?? 7));
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return out;
}

/** Runs purge now and then daily. The timer doesn't keep the process alive. */
export function schedulePurge(db: DatabaseSync, opts: PurgeOptions = {}): () => void {
  const once = () => {
    try {
      const n = purge(db, opts);
      const total = Object.values(n).reduce((a, b) => a + b, 0);
      log("INFO", "purge", { event: "purge", total, ...n });
    } catch (e) { log("ERROR", "purge failed", { event: "purge", error: (e as Error).message }); }
  };
  once();
  const t = setInterval(once, DAY_S * 1000);
  t.unref();
  return () => clearInterval(t);
}
