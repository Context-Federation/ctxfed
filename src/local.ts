// Local mode (spec §9.1): one user, personal spaces only, no auth. Development convenience.
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CF } from "./cf.js";
import { Store } from "./store.js";
import type { Connection } from "./types.js";
import { newId, nowIso } from "./util.js";

export const DEFAULT_HOME = join(homedir(), ".context-federation");
export const defaultDbPath = () => process.env.CF_DB ?? join(DEFAULT_HOME, "cf.db");

export function openLocal(dbPath = defaultDbPath()) {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const cf = new CF(new Store(dbPath));
  // Your context is private: only you can read the store, on shared machines too.
  if (dbPath !== ":memory:") for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (existsSync(f)) try { chmodSync(f, 0o600); } catch { /* not ours to change */ }
  if (!cf.store.user("local")) {
    const now = nowIso();
    const root = newId("spc"), me = newId("ent");
    cf.loadSeed({
      users: [{ id: "local", label: process.env.CF_USER_LABEL ?? "Me", me, root_space: root }],
      spaces: [{ id: root, name: "Personal", slug: "~", parent: null, kind: "personal", inherit_members: true, owner_user: "local",
                 description: "Personal: everything about me", created_at: now, updated_at: now, extensions: {} }],
      entities: [{ id: me, type: "person", label: process.env.CF_USER_LABEL ?? "Me", slug: "me", aliases: [], attributes: {}, scope: [],
                   space: root, provenance: { actor: { kind: "system", client: "local" }, sources: [], confirmed_by: null },
                   created_at: now, updated_at: now, valid_to: null, extensions: {} }],
    });
  }
  const connection: Connection = {
    user: "local", granted: ["~"], default_write_space: process.env.CF_DEFAULT_SPACE ?? "~",
    elicitation: true, trusted_for_rules: process.env.CF_TRUST_RULES === "1", client: process.env.CF_CLIENT ?? "local",
  };
  return { cf, connection, dbPath };
}
