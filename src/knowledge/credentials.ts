// Credentials of knowledge sources (Knowledge Library §3.4): a source record holds a reference only (crd_…); the
// secret lives in a credential store. The default store keeps it in this database encrypted with AES-256-GCM under a
// server key that is not in the database file (CF_SOURCES_KEY, or a file named by CF_SOURCES_KEY_FILE). Products plug in
// their own store (a cloud KMS or secret manager) through the same interface.
//
// Secrets are never logged, returned by the web API or MCP, or exported. Without a key, sources stay off.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { monotonicFactory } from "ulid";
import { nowIso } from "../util.js";

const ulid = monotonicFactory();
export const credentialId = () => `crd_${ulid()}`;

/** Where source secrets are kept. Every method may be async, so a store can call out to a key service. */
export interface CredentialStore {
  /** Stores a secret for a source and returns its reference (crd_…). `target` is the host, account or repository it
   *  is for; a store should bind the secret to it. */
  put(c: { source: string; owner_user: string; secret: string; target?: string }): Promise<string> | string;
  /** The secret, or undefined when it is gone (deleted, or the key changed) or was saved for another target. */
  get(id: string, target?: string): Promise<string | undefined> | string | undefined;
  delete(id: string): Promise<void> | void;
  /** Deletes every credential of these sources (a space or account was deleted). */
  deleteForSources?(sources: string[]): Promise<void> | void;
  /** Deletes every credential this person saved (their account was deleted). Without it, sources delete theirs by id. */
  deleteForOwner?(user: string): Promise<void> | void;
}

export class SourcesKeyError extends Error {}

/**
 * The server key for the default store: 32 bytes, base64 (as `openssl rand -base64 32` prints) or 64 hex characters,
 * from CF_SOURCES_KEY or the file named by CF_SOURCES_KEY_FILE. Undefined when neither is set (sources stay off);
 * throws when one is set but isn't a valid key, so a typo never silently turns sources off.
 */
export function sourcesKeyFromEnv(env: NodeJS.ProcessEnv = process.env): Buffer | undefined {
  let raw = env.CF_SOURCES_KEY?.trim();
  if (!raw && env.CF_SOURCES_KEY_FILE) {
    try { raw = readFileSync(env.CF_SOURCES_KEY_FILE, "utf8").trim(); }
    catch { throw new SourcesKeyError("CF_SOURCES_KEY_FILE names a file that can't be read."); }
  }
  if (!raw) return undefined;
  return parseSourcesKey(raw);
}

export function parseSourcesKey(raw: string): Buffer {
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new SourcesKeyError("The sources key must be 32 bytes, base64 or hex encoded. Make one with: openssl rand -base64 32");
  return key;
}

interface Sealed { iv: Uint8Array; tag: Uint8Array; data: Uint8Array }
const aad = (id: string, target?: string) => Buffer.from(target === undefined ? id : `${id}\n${target}`);

/**
 * The default store: AES-256-GCM, a fresh 12-byte IV per secret, and as additional data the credential's id and what it
 * is for. So even if a source's settings change some other way, its key can't be read for another host or repository.
 */
export class EncryptedCredentialStore implements CredentialStore {
  constructor(private readonly db: DatabaseSync, private readonly key: Buffer) {
    if (key.length !== 32) throw new SourcesKeyError("The sources key must be 32 bytes.");
  }

  private encrypt(id: string, secret: string, target?: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(aad(id, target));
    const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return { iv, tag: cipher.getAuthTag(), data };
  }

  private decrypt(id: string, r: Sealed, target?: string): string | undefined {
    try {
      const d = createDecipheriv("aes-256-gcm", this.key, r.iv);
      d.setAAD(aad(id, target));
      d.setAuthTag(r.tag);
      return Buffer.concat([d.update(r.data), d.final()]).toString("utf8");
    } catch {
      return undefined;                       // another key or target: the person reconnects the source
    }
  }

  put(c: { source: string; owner_user: string; secret: string; target?: string }): string {
    const id = credentialId();
    const s = this.encrypt(id, c.secret, c.target);
    this.db.prepare("INSERT INTO kn_credentials (id, source, owner_user, iv, tag, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, c.source, c.owner_user, s.iv, s.tag, s.data, nowIso());
    return id;
  }

  get(id: string, target?: string): string | undefined {
    const r = this.db.prepare("SELECT iv, tag, data FROM kn_credentials WHERE id = ?").get(id) as unknown as Sealed | undefined;
    if (!r) return undefined;
    const secret = this.decrypt(id, r, target);
    if (secret !== undefined || target === undefined) return secret;
    // Saved before secrets were bound to a target: bind it to the one it is used for now.
    const old = this.decrypt(id, r);
    if (old !== undefined) {
      const s = this.encrypt(id, old, target);
      this.db.prepare("UPDATE kn_credentials SET iv = ?, tag = ?, data = ? WHERE id = ?").run(s.iv, s.tag, s.data, id);
    }
    return old;
  }

  delete(id: string) { this.db.prepare("DELETE FROM kn_credentials WHERE id = ?").run(id); }

  deleteForOwner(user: string) { this.db.prepare("DELETE FROM kn_credentials WHERE owner_user = ?").run(user); }

  deleteForSources(sources: string[]) {
    for (const s of sources) this.db.prepare("DELETE FROM kn_credentials WHERE source = ?").run(s);
  }
}
