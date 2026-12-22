// Users, passwords and shared spaces for hosted / self-hosted mode.
// Membership is managed here (CLI, later an admin page), never through MCP (spec §1.2, §4.7.4).
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { log } from "../log.js";
import { CFError, type Role, type Space } from "../types.js";
import { newId, nowIso } from "../util.js";
import { withoutScope } from "../write.js";
import { verifiedEmails } from "./signin.js";


/** Lets the person with this (verified) email sign in as `user` with an identity provider. Used once, on first sign-in. */
export function inviteEmail(cf: CF, user: string, email: string) {
  if (!cf.store.user(user)) throw new Error(`No user "${user}"`);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("That doesn't look like an email address");
  cf.store.db.prepare("INSERT OR REPLACE INTO invites (email, user, created_at) VALUES (?, ?, ?)").run(email.toLowerCase(), user, nowIso());
}

/** Consumes the invite for a verified email, returning the invited user id. */
export function takeInvite(cf: CF, email: string): string | undefined {
  const row = cf.store.db.prepare("SELECT user FROM invites WHERE email = ?").get(email.toLowerCase()) as { user: string } | undefined;
  if (row) cf.store.db.prepare("DELETE FROM invites WHERE email = ?").run(email.toLowerCase());
  return row?.user;
}

const USER_ID = /^[a-z0-9][a-z0-9._-]{1,62}$/;

export function addUser(cf: CF, id: string, label: string) {
  if (!USER_ID.test(id)) throw new Error("User ids are lowercase letters, digits, dots, dashes or underscores (2-63 characters)");
  if (cf.store.user(id)) throw new Error(`User "${id}" already exists`);
  const now = nowIso();
  const root = newId("spc"), me = newId("ent");
  cf.loadSeed({
    users: [{ id, label, me, root_space: root }],
    spaces: [{ id: root, name: "Personal", slug: "~", parent: null, kind: "personal", inherit_members: true, owner_user: id,
               description: "Personal: everything about me", created_at: now, updated_at: now, extensions: {} }],
    entities: [{ id: me, type: "person", label, slug: "me", aliases: [], attributes: {}, scope: [], space: root,
                 provenance: { actor: { kind: "system", client: "admin" }, sources: [], confirmed_by: null },
                 created_at: now, updated_at: now, valid_to: null, extensions: {} }],
  });
}

/**
 * Sets a person's password. Changing an existing one ends all their web sessions, so whoever knew the old password
 * is signed out everywhere. Connected AI tools keep working (see `ctxfed connections` and `ctxfed revoke`).
 */
export function setPassword(cf: CF, user: string, password: string): { endedSessions: number } {
  if (!cf.store.user(user)) throw new Error(`No user "${user}"`);
  if (password.length < 12) throw new Error("Use at least 12 characters");
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  const db = cf.store.db;
  return cf.store.tx(() => {
    const changing = !!db.prepare("SELECT 1 FROM credentials WHERE user = ?").get(user);
    db.prepare("INSERT OR REPLACE INTO credentials (user, hash, updated_at) VALUES (?, ?, ?)")
      .run(user, `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`, nowIso());
    const endedSessions = changing ? Number(db.prepare("DELETE FROM web_sessions WHERE user = ?").run(user).changes) : 0;
    return { endedSessions };
  });
}

/** Constant-time password check. Unknown users cost the same as wrong passwords. */
export function checkPassword(cf: CF, user: string, password: string): boolean {
  const row = cf.store.db.prepare("SELECT hash FROM credentials WHERE user = ?").get(user) as { hash: string } | undefined;
  const [, saltB64, hashB64] = (row?.hash ?? `scrypt$${randomBytes(16).toString("base64")}$${randomBytes(64).toString("base64")}`).split("$");
  const actual = scryptSync(password, Buffer.from(saltB64, "base64"), 64, { N: 16384, r: 8, p: 1 });
  return timingSafeEqual(actual, Buffer.from(hashB64, "base64")) && !!row;
}

/** Creates a shared space. With no parent it is a new root, owned by `owner`. */
export function createSharedSpace(cf: CF, opts: { path: string; owner: string; description?: string; restricted?: boolean }): Space {
  const parts = opts.path.split("/").filter(Boolean);
  const slug = parts.pop()!;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("Space slugs are lowercase letters, digits and dashes");
  if (!cf.store.user(opts.owner)) throw new Error(`No user "${opts.owner}"`);
  let parent: Space | undefined;
  if (parts.length) {
    parent = findShared(cf, parts.join("/"));
    if (!parent) throw new Error(`No shared space "${parts.join("/")}"`);
  }
  if (findShared(cf, opts.path)) throw new Error(`Space "${opts.path}" already exists`);
  const now = nowIso();
  const s: Space = { id: newId("spc"), name: slug, slug, parent: parent?.id ?? null, kind: "shared", inherit_members: !opts.restricted,
                     description: opts.description ?? "", created_at: now, updated_at: now, extensions: {} };
  cf.store.putSpace(s);
  if (!parent || opts.restricted) cf.store.setMember(s.id, opts.owner, "owner");
  return s;
}

export function addMember(cf: CF, path: string, user: string, role: Role) {
  const s = findShared(cf, path);
  if (!s) throw new Error(`No shared space "${path}"`);
  if (!cf.store.user(user)) throw new Error(`No user "${user}"`);
  if (!["reader", "editor", "owner"].includes(role)) throw new Error("Role is reader, editor or owner");
  cf.store.setMember(s.id, user, role);
}

function findShared(cf: CF, path: string): Space | undefined {
  const access = new Access(cf.store, { user: "", granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "admin" });
  return [...access.byId.values()].find((s) => s.kind === "shared" && access.path(s.id) === path);
}

/** Every space path a user has a role on, for the consent screen. */
export function spacesForUser(cf: CF, user: string): { path: string; writable: boolean; restricted: boolean; description: string }[] {
  const probe = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "admin" });
  const out = [];
  for (const s of probe.byId.values()) {
    const role = probe.role(user, s.id);
    if (!role) continue;
    out.push({ path: probe.path(s.id), writable: role !== "reader", restricted: s.kind === "shared" && !s.inherit_members, description: s.description ?? "" });
  }
  return out.sort((a, b) => Number(!a.path.startsWith("~")) - Number(!b.path.startsWith("~")) || a.path.localeCompare(b.path));
}

// ---- members and invites for shared spaces -----------------------------------------


export function sharedSpaceByPath(cf: CF, path: string): Space | undefined {
  return findShared(cf, path);
}

/** Members with a role set directly on this space (inherited roles come from parents). */
export function spaceMembers(cf: CF, path: string): { user: string; label: string; role: Role }[] {
  const s = findShared(cf, path);
  if (!s) return [];
  return cf.store.members().filter((m) => m.space === s.id)
    .map((m) => ({ user: m.user, label: cf.store.user(m.user)?.label ?? m.user, role: m.role }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function pendingSpaceInvites(cf: CF, path: string): { email: string; role: Role; invited_by: string }[] {
  const s = findShared(cf, path);
  if (!s) return [];
  return cf.store.db.prepare("SELECT email, role, invited_by FROM space_invites WHERE space = ? ORDER BY created_at").all(s.id) as never;
}

/**
 * Invites someone to a shared space by email. They join only when they accept it on the Spaces page, signed in
 * with that email (verified by their provider). Never added straight away: a shared space can hold rules for
 * their AI tools, so joining one is their choice. Same answer whether or not the email has an account.
 */
export function inviteToSpace(cf: CF, path: string, email: string, role: Role, by: string): "invited" {
  const s = findShared(cf, path);
  if (!s) throw new Error(`No shared space "${path}"`);
  if (!["reader", "editor", "owner"].includes(role)) throw new Error("Role is reader, editor or owner");
  const addr = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr)) throw new Error("That doesn't look like an email address");
  cf.store.db.prepare("INSERT OR REPLACE INTO space_invites (email, space, role, invited_by, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(addr, s.id, role, by, nowIso());
  return "invited";
}

export function cancelSpaceInvite(cf: CF, path: string, email: string) {
  const s = findShared(cf, path);
  if (!s) return;
  cf.store.db.prepare("DELETE FROM space_invites WHERE email = ? AND space = ?").run(email.toLowerCase(), s.id);
}

/** Invitations waiting for this user: to any of their verified emails, for spaces they're not in yet. */
export function invitesForUser(cf: CF, user: string): { space: string; role: Role; invited_by: string }[] {
  let emails: string[] = [];
  try { emails = (cf.store.db.prepare("SELECT DISTINCT email FROM identities WHERE user = ? AND verified = 1 AND email IS NOT NULL").all(user) as { email: string }[]).map((r) => r.email.toLowerCase()); }
  catch { return []; }
  if (!emails.length) return [];
  const rows = cf.store.db.prepare(`SELECT space, role, invited_by FROM space_invites WHERE email IN (${emails.map(() => "?").join(",")}) ORDER BY created_at`)
    .all(...emails) as { space: string; role: Role; invited_by: string }[];
  const probe = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "admin" });
  const seen = new Set<string>();
  return rows.filter((r) => probe.byId.has(r.space) && !probe.role(user, r.space) && !seen.has(r.space) && seen.add(r.space))
    .map((r) => ({ space: probe.path(r.space), role: r.role, invited_by: cf.store.user(r.invited_by)?.label ?? r.invited_by }));
}

/** Accepts (joins) or declines an invitation shown by invitesForUser. Returns false if there was none. */
export function answerSpaceInvite(cf: CF, user: string, path: string, accept: boolean): boolean {
  const inv = invitesForUser(cf, user).find((i) => i.space === path);
  const s = findShared(cf, path);
  if (!inv || !s) return false;
  if (accept) cf.store.setMember(s.id, user, inv.role);
  const emails = (cf.store.db.prepare("SELECT DISTINCT email FROM identities WHERE user = ? AND verified = 1 AND email IS NOT NULL").all(user) as { email: string }[]).map((r) => r.email.toLowerCase());
  for (const e of emails) cf.store.db.prepare("DELETE FROM space_invites WHERE email = ? AND space = ?").run(e, s.id);
  return true;
}

/** Changes or removes a direct membership. Refuses to leave a space without an owner. */
export function setSpaceRole(cf: CF, path: string, user: string, role: Role | null) {
  const s = findShared(cf, path);
  if (!s) throw new Error(`No shared space "${path}"`);
  if (role !== "owner" && !otherOwner(cf, s.id, user)) throw new Error("A space needs at least one owner. Make someone else owner first.");
  if (role === null) cf.store.removeMember(s.id, user);
  else cf.store.setMember(s.id, user, role);
}

/** Whether someone besides this user owns the space, directly or through a parent it inherits from. When this user
 *  isn't a direct owner, taking their role away changes nothing about that, so it is fine too. */
function otherOwner(cf: CF, space: string, user: string): boolean {
  const members = cf.store.members();
  if (!members.some((m) => m.space === space && m.user === user && m.role === "owner")) return true;
  const access = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "admin" });
  return [...new Set(members.map((m) => m.user))].some((u) => u !== user && access.role(u, space) === "owner");
}

/** Where a member of `space` also has a place of their own: direct memberships in spaces inside it that this viewer can see. */
export function membershipsInside(access: Access, space: string, user: string, members = access.store.members()): string[] {
  return members.filter((m) => m.user === user && m.space !== space && access.isDescendantOrSelf(m.space, space) && access.role(access.conn.user, m.space))
    .map((m) => access.path(m.space)).sort();
}

/**
 * Removes someone from a shared space, and with `inside` from the spaces inside it too, wherever `by` may: their
 * membership of an inner space is their own, so it outlives the outer one. Invitations of theirs that are still open for
 * the same spaces go too. `still_in` says where they can still read, as far as `by` can see.
 */
export function removeFromSpace(cf: CF, by: string, path: string, user: string, inside: boolean): { removed: string[]; still_in: string[] } {
  const s = findShared(cf, path);
  if (!s) throw new Error(`No shared space "${path}"`);
  const access = () => new Access(cf.store, { user: by, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "admin" });
  let emails: string[] = [];
  try { emails = (cf.store.db.prepare("SELECT DISTINCT email FROM identities WHERE user = ? AND email IS NOT NULL").all(user) as { email: string }[]).map((r) => r.email.toLowerCase()); }
  catch { /* no provider sign-in on this server */ }
  const removed: string[] = [];
  cf.store.tx(() => {
    const before = access();
    const inner = !inside ? [] : cf.store.members()
      .filter((m) => m.user === user && m.space !== s.id && before.isDescendantOrSelf(m.space, s.id) && (user === by || before.role(by, m.space) === "owner"));
    setSpaceRole(cf, path, user, null);
    removed.push(path);
    for (const m of inner) if (otherOwner(cf, m.space, user)) { cf.store.removeMember(m.space, user); removed.push(before.path(m.space)); }
    for (const p of removed) for (const e of emails) cancelSpaceInvite(cf, p, e);
  });
  const after = access();
  const still = [...after.byId.values()].filter((x) => x.kind === "shared" && after.isDescendantOrSelf(x.id, s.id) && after.role(by, x.id) && after.role(user, x.id));
  return { removed, still_in: still.map((x) => after.path(x.id)).sort() };
}

// ---- deleting an account ---------------------------------------------------------------

/** Shared spaces this user is the only owner of, and whether anyone else is a member. */
export function soleOwnerships(cf: CF, user: string): { path: string; id: string; others: number }[] {
  const access = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "admin" });
  const members = cf.store.members();
  const out = [];
  for (const s of access.byId.values()) {
    if (s.kind !== "shared") continue;
    const here = members.filter((m) => m.space === s.id);
    const owners = here.filter((m) => m.role === "owner");
    if (owners.length === 1 && owners[0].user === user) {
      // Others who can reach it: direct members here plus members of ancestors it inherits from.
      const others = new Set(here.filter((m) => m.user !== user).map((m) => m.user));
      let p = s.inherit_members ? s.parent : null;
      while (p) {
        for (const m of members) if (m.space === p && m.user !== user) others.add(m.user);
        const parent = access.byId.get(p);
        p = parent?.inherit_members ? parent.parent : null;
      }
      out.push({ path: access.path(s.id), id: s.id, others: others.size });
    }
  }
  return out;
}

/**
 * Deletes a user: personal spaces and their records, shared spaces where they are the only member,
 * memberships, sign-in links, password, invites, sessions and connections. Refuses while they are the
 * only owner of a shared space other people use (hand it over first). Records they wrote in shared
 * spaces stay: shared context belongs to the space.
 */
export function deleteUser(cf: CF, user: string): { deletedSpaces: string[] } {
  const u = cf.store.user(user);
  if (!u) throw new Error(`No user "${user}"`);
  const sole = soleOwnerships(cf, user);
  const blocking = sole.filter((s) => s.others > 0);
  if (blocking.length) {
    throw new Error(`You're the only owner of ${blocking.map((s) => s.path).join(", ")}, which other people use. Make someone else an owner first.`);
  }
  const spaces = cf.store.spaces();
  const children = (id: string): string[] => spaces.filter((s) => s.parent === id).flatMap((s) => [s.id, ...children(s.id)]);
  const personalRoots = spaces.filter((s) => s.kind === "personal" && !s.parent && s.owner_user === user).map((s) => s.id);
  const doomed = new Set([...personalRoots, ...sole.map((s) => s.id)].flatMap((id) => [id, ...children(id)]));
  const access = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "admin" });
  const othersInside = cf.store.members().filter((m) => doomed.has(m.space) && m.user !== user);
  if (othersInside.length) {
    throw new Error(`Other people are members of ${[...new Set(othersInside.map((m) => access.path(m.space)))].join(", ")}, inside a space only you own. Hand it over first.`);
  }
  const deletedSpaces = [...doomed].map((id) => access.path(id));
  const db = cf.store.db;
  const tryRun = (sql: string, ...args: (string | number)[]) => { try { db.prepare(sql).run(...args); } catch { /* table not created on this server */ } };

  cf.store.tx(() => {
    try { cf.hooks.onUserDeleting?.({ user, emails: verifiedEmails(cf, user) }); }     // while their identities still exist
    catch (e) {
      if (e instanceof CFError) throw e;                                  // a reason meant for the person
      log("ERROR", "account not deleted: the product's hook failed", { event: "user_deleting_failed", user, error: (e as Error)?.message });
      throw new Error("Your account couldn't be deleted because of a problem on our side, and nothing was removed. Try again later, or contact us.", { cause: e });
    }
    cf.knowledge.forgetUser(user);
    const ids = [...doomed];
    if (ids.length) {
      const q = ids.map(() => "?").join(",");
      db.prepare(`DELETE FROM records WHERE space IN (${q})`).run(...ids);
      cf.knowledge.deleteSpaces(ids);                                    // documents, chunks, sources (Knowledge Library §11.1)
      db.prepare(`DELETE FROM members WHERE space IN (${q})`).run(...ids);
      db.prepare(`DELETE FROM pending_moves WHERE to_space IN (${q})`).run(...ids);
      tryRun(`DELETE FROM space_invites WHERE space IN (${q})`, ...ids);
      db.prepare(`DELETE FROM spaces WHERE id IN (${q})`).run(...ids);
    }
    db.prepare("DELETE FROM members WHERE user = ?").run(user);
    db.prepare("DELETE FROM pending_moves WHERE by_user = ?").run(user);
    // Their records in shared spaces stay, without a known author: someone who later gets the same id isn't them.
    db.prepare("UPDATE records SET json = json_remove(json, '$.provenance.actor.user') WHERE json_extract(json, '$.provenance.actor.user') = ?").run(user);
    tryRun("DELETE FROM credentials WHERE user = ?", user);
    tryRun("DELETE FROM invites WHERE user = ?", user);
    tryRun("DELETE FROM identities WHERE user = ?", user);
    tryRun("DELETE FROM web_sessions WHERE user = ?", user);
    tryRun("DELETE FROM data_imports WHERE user = ?", user);
    tryRun("DELETE FROM hook_keys WHERE user = ?", user);
    tryRun("DELETE FROM oauth_tokens WHERE connection IN (SELECT id FROM oauth_connections WHERE json_extract(json, '$.user') = ?)", user);
    tryRun("DELETE FROM oauth_codes WHERE connection IN (SELECT id FROM oauth_connections WHERE json_extract(json, '$.user') = ?)", user);
    tryRun("DELETE FROM oauth_connections WHERE json_extract(json, '$.user') = ?", user);
    // Leftovers that still named the person: sign-ins in progress, invites they sent,
    // dismissed duplicate pairs, and their daily activity rows.
    tryRun("DELETE FROM oauth_txns WHERE json_extract(json, '$.user') = ?", user);
    tryRun("DELETE FROM space_invites WHERE invited_by = ?", user);
    tryRun("DELETE FROM merge_dismissed WHERE user = ?", user);
    tryRun("DELETE FROM activity_daily WHERE user = ?", user);
    db.prepare("DELETE FROM users WHERE id = ?").run(user);
  });
  return { deletedSpaces };
}

/**
 * Deletes a shared space, its sub-spaces and everything in them, for every member. Only an owner can.
 * Records elsewhere that pointed into it lose the reference (their content stays); connections and Claude Code keys
 * that were granted it stop seeing it. The spaces and records in the answer are the ones this owner could see: the space may
 * hold restricted spaces they aren't in, which go too.
 */
export function deleteSharedSpace(cf: CF, user: string, path: string): { spaces: string[]; records: number } {
  const access = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "admin" });
  const space = [...access.byId.values()].find((s) => s.kind === "shared" && access.path(s.id) === path);
  if (!space || access.role(user, space.id) !== "owner") throw new Error("Only an owner can delete this space.");
  const spaces = cf.store.spaces();
  const children = (id: string): string[] => spaces.filter((s) => s.parent === id).flatMap((s) => [s.id, ...children(s.id)]);
  const ids = [space.id, ...children(space.id)];
  const paths = ids.map((id) => access.path(id));
  const doomed = new Set(ids);
  const db = cf.store.db;
  const tryRun = (sql: string, ...args: (string | number)[]) => { try { db.prepare(sql).run(...args); } catch { /* table not created on this server */ } };
  const all = spaces.map((s) => s.id).filter((id) => !doomed.has(id));
  const gone = new Set((db.prepare(`SELECT id FROM records WHERE space IN (${ids.map(() => "?").join(",")})`).all(...ids) as { id: string }[]).map((r) => r.id));
  const seen = ids.filter((id) => access.role(user, id));
  const records = Number((db.prepare(`SELECT COUNT(*) AS n FROM records WHERE space IN (${seen.map(() => "?").join(",")})`).get(...seen) as { n: number }).n);
  const now = new Date().toISOString();
  cf.store.tx(() => {
    // Others' records that point into the space: drop the reference, keep the content.
    for (const m of cf.store.memories(all)) {
      if (m.about.some((x) => gone.has(x)) || m.scope.some((x) => gone.has(x)))
        cf.store.put("memory", { ...withoutScope(m, (x) => gone.has(x), now), updated_at: now });
    }
    for (const l of cf.store.links(all)) if (gone.has(l.from) || gone.has(l.to)) cf.store.delete(l.id);
    const q = ids.map(() => "?").join(",");
    db.prepare(`DELETE FROM records WHERE space IN (${q})`).run(...ids);
    cf.knowledge.deleteSpaces(ids);
    db.prepare(`DELETE FROM members WHERE space IN (${q})`).run(...ids);
    db.prepare(`DELETE FROM pending_moves WHERE to_space IN (${q})`).run(...ids);
    tryRun(`DELETE FROM space_invites WHERE space IN (${q})`, ...ids);
    db.prepare(`DELETE FROM spaces WHERE id IN (${q})`).run(...ids);
    // Grants by path: connections and hook keys forget the deleted paths.
    const keep = (p: string) => !paths.some((d) => p === d || p.startsWith(`${d}/`));
    try {
      for (const row of db.prepare("SELECT id, json FROM oauth_connections").all() as { id: string; json: string }[]) {
        const c = JSON.parse(row.json) as { granted?: string[]; default_write_space?: string };
        if (!c.granted?.some((p) => !keep(p)) && keep(c.default_write_space ?? "~")) continue;
        c.granted = (c.granted ?? []).filter(keep);
        if (!keep(c.default_write_space ?? "~")) c.default_write_space = "~";
        db.prepare("UPDATE oauth_connections SET json = ? WHERE id = ?").run(JSON.stringify(c), row.id);
      }
    } catch { /* no OAuth on this server */ }
    try {
      for (const row of db.prepare("SELECT id, spaces FROM hook_keys").all() as { id: string; spaces: string }[]) {
        const list = JSON.parse(row.spaces) as string[];
        if (list.every(keep)) continue;
        const next = list.filter(keep);
        db.prepare("UPDATE hook_keys SET spaces = ? WHERE id = ?").run(JSON.stringify(next.length ? next : ["~"]), row.id);
      }
    } catch { /* no hook keys yet */ }
  });
  return { spaces: seen.map((id) => access.path(id)), records };
}
