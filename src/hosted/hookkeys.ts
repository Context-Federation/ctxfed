// Keys for Claude Code hooks on a hosted server. Hooks run as plain commands on the user's machine and can't do
// OAuth, so a person creates a key on the web page and `ctxfed connect claude-code --hosted` stores it locally.
// A key can only fetch the session-start brief and prompt context for its owner (read-only). Stored hashed.
import { createHash, randomBytes } from "node:crypto";
import type { CF } from "../cf.js";
import { clock, nowIso } from "../util.js";

const sha = (s: string) => createHash("sha256").update(s).digest("base64url");


/** Creates a key and returns it once; only its hash is kept. */
export function createHookKey(cf: CF, user: string, label: string, spaces: string[] = ["~"]): { id: string; key: string } {
  const id = `hk_${randomBytes(6).toString("hex")}`;
  const key = `cfk_${randomBytes(24).toString("base64url")}`;
  cf.store.db.prepare("INSERT INTO hook_keys (id, hash, user, label, created_at, spaces) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, sha(key), user, label.slice(0, 60) || "Claude Code", nowIso(), JSON.stringify(spaces.length ? spaces : ["~"]));
  return { id, key };
}

/** The key's owner and the spaces it was given (paths), or undefined for an unknown or revoked key. `used`: a real session asks. */
export function hookKeyGrant(cf: CF, key: string, used = true): { user: string; spaces: string[] } | undefined {
  if (!key.startsWith("cfk_")) return undefined;
  const row = cf.store.db.prepare("SELECT id, user, spaces, last_used FROM hook_keys WHERE hash = ?").get(sha(key)) as { id: string; user: string; spaces: string; last_used: string | null } | undefined;
  if (!row || !cf.store.user(row.user)) return undefined;
  // To about a minute: hooks call with every message, and one write a minute says as much.
  if (used && (!row.last_used || clock.now().getTime() - Date.parse(row.last_used) >= 60_000)) {
    try { cf.store.db.prepare("UPDATE hook_keys SET last_used = ? WHERE id = ?").run(nowIso(), row.id); } catch { /* only for show: the session still gets its context */ }
  }
  let spaces: string[] = ["~"];
  try { const v = JSON.parse(row.spaces); if (Array.isArray(v)) spaces = v.filter((x) => typeof x === "string"); } catch { /* keep ~ */ }
  return { user: row.user, spaces };
}

export function hookKeyUser(cf: CF, key: string): string | undefined {
  return hookKeyGrant(cf, key)?.user;
}

export function listHookKeys(cf: CF, user: string): { id: string; label: string; created_at: string; last_used: string | null; spaces: string[] }[] {
  return (cf.store.db.prepare("SELECT id, label, created_at, last_used, spaces FROM hook_keys WHERE user = ? ORDER BY created_at DESC").all(user) as { spaces: string }[])
    .map((r) => { let sp: string[] = ["~"]; try { sp = JSON.parse(r.spaces); } catch { /* keep */ } return { ...r, spaces: sp }; }) as never;
}

/** A new key in place of one whose set-up wasn't finished: the same computer and spaces, never used yet. */
export function renewHookKey(cf: CF, user: string, id: string): string | undefined {
  const key = `cfk_${randomBytes(24).toString("base64url")}`;
  return cf.store.db.prepare("UPDATE hook_keys SET hash = ?, last_used = NULL WHERE id = ? AND user = ?").run(sha(key), id, user).changes ? key : undefined;
}

/** Changes what a key can read. The caller checked the spaces (grants.ts). */
export function setHookKeySpaces(cf: CF, user: string, id: string, spaces: string[]): boolean {
  return cf.store.db.prepare("UPDATE hook_keys SET spaces = ? WHERE id = ? AND user = ?").run(JSON.stringify(spaces), id, user).changes > 0;
}

export function revokeHookKey(cf: CF, user: string, id: string): boolean {
  return cf.store.db.prepare("DELETE FROM hook_keys WHERE id = ? AND user = ?").run(id, user).changes > 0;
}

export function deleteHookKeysFor(cf: CF, user: string) {
  cf.store.db.prepare("DELETE FROM hook_keys WHERE user = ?").run(user);
}
