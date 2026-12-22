// The people in all the shared spaces one person owns, together: for a product's page about the people someone pays for
// (the hosted service's "Plan and people"). Only what an owner sees on each space's own page, and only spaces they own:
// never the name of another space, nor whether an invited address has an account.
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { ownWords } from "../names.js";
import { CFError, type Role } from "../types.js";
import { nowIso } from "../util.js";
import { EMAIL, withdrawInvites } from "./accounts.js";
import { settleGrants } from "./grants.js";
import { primaryEmail, verifiedEmails } from "./signin.js";

export interface OwnedSpace { path: string; name: string; /** The space of theirs whose people are in this one too. */ comes_with: string | null }
export interface PersonIn { path: string; name: string; role: Role; /** Invited, and didn't join yet. */ waiting: boolean; /** Who invited them, by name, when it wasn't this owner. */ invited_by?: string }
/** `user` and `label` are null for an address that is only invited. `emails`: every address somebody who is in signs in with,
 *  so that a product finds them by the one it knows. Never show them all: `email` is the one the owner used, or else the newest. */
export interface Person { user: string | null; label: string | null; email: string | null; emails: string[]; spaces: PersonIn[] }

/** What went with somebody's role as an owner, said after it: the invitations they sent. */
export const invitesGone = (n: number, you = false) => (!n ? "" : ` The ${n === 1 ? "invitation" : `${n} invitations`} ${you ? "you" : "they"} sent ${n === 1 ? "is" : "are"} cancelled.`);

const accessOf = (cf: CF, user: string) => new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" });

function look(cf: CF, owner: string) {
  const access = accessOf(cf, owner), owns = (id: string | null | undefined): id is string => !!id && access.byId.get(id)?.kind === "shared" && access.role(owner, id) === "owner";
  const own = [...access.byId.values()].filter((s) => owns(s.id)), words = ownWords(own);
  const mine = own.map((s) => ({ id: s.id, path: access.path(s.id), name: access.called(s.id, words), outer: s.inherit_members && owns(s.parent) ? s.parent : null })).sort((a, b) => a.name.localeCompare(b.name));
  // Only whoever is a member of one of them, or of a space around one, can be in: not everybody on the server.
  const near = new Set(mine.flatMap((s) => access.openedBy(s.id))), users = new Set(cf.store.members().filter((m) => m.user !== owner && near.has(m.space)).map((m) => m.user));
  const people: Person[] = [], byEmail = new Map<string, Person>();
  for (const user of users) {
    const spaces = mine.flatMap((s) => { const role = access.role(user, s.id); return role && !(s.outer && access.role(user, s.outer) === role) ? [{ path: s.path, name: s.name, role, waiting: false }] : []; });
    if (!spaces.length) continue;
    const p: Person = { user, label: cf.store.user(user)?.label ?? user, email: primaryEmail(cf, user)?.toLowerCase() ?? null, emails: verifiedEmails(cf, user), spaces };
    people.push(p); for (const e of p.emails) byEmail.set(e, p);
  }
  const byId = new Map(mine.map((s) => [s.id, s])), asked = mine.length ? cf.store.db.prepare("SELECT email, space, role, invited_by FROM space_invites ORDER BY created_at").all() as { email: string; space: string; role: Role; invited_by: string }[] : [];
  for (const i of asked) {
    const s = byId.get(i.space);
    if (!s) continue;
    let p = byEmail.get(i.email);
    if (!p) { p = { user: null, label: null, email: i.email, emails: [i.email], spaces: [] }; byEmail.set(i.email, p); people.push(p); }
    if (p.user && access.role(p.user, s.id)) continue;
    p.email = i.email;
    if (!p.spaces.some((x) => x.path === s.path)) p.spaces.push({ path: s.path, name: s.name, role: i.role, waiting: true, ...(i.invited_by === owner ? {} : { invited_by: cf.store.user(i.invited_by)?.label ?? i.invited_by }) });
  }
  return { access, mine, byEmail, people: people.sort((a, b) => (a.label ?? a.email ?? "").localeCompare(b.label ?? b.email ?? "")) };
}

/** The shared spaces this person owns, and everyone else in them or invited, by name. A space someone is in only because of
 *  one around it that is listed already isn't repeated. */
export function peopleOf(cf: CF, owner: string): { spaces: OwnedSpace[]; people: Person[] } {
  const { access, mine, people } = look(cf, owner);
  return { spaces: mine.map((s) => ({ path: s.path, name: s.name, comes_with: s.outer ? access.path(s.outer) : null })), people };
}

/**
 * Invites one address to several spaces this person owns, to read and add: all of them, or none and an error. Where they
 * are in it already, or will be with a space around it, nothing changes: an invitation nobody can see would let them back
 * in later. One that waits is renewed. Returns the names of the spaces invited to.
 */
export function inviteToSpaces(cf: CF, by: string, email: string, paths: string[]): string[] {
  const { access, mine, byEmail } = look(cf, by), e = email.trim().toLowerCase(), p = byEmail.get(e), all = new Set(paths);
  for (const path of all) if (!mine.some((s) => s.path === path)) throw new CFError("forbidden_space", "You can only add people to spaces you own.");
  if (all.size && !EMAIL.test(e)) throw new Error("That doesn't look like an email address");
  const byId = new Map(mine.map((s) => [s.id, s])), waits = new Map(p?.spaces.filter((s) => s.waiting).map((s) => [s.path, s.role]));
  const comes = (outer: string | null): boolean => { const o = outer && byId.get(outer); return !!o && (all.has(o.path) || waits.has(o.path) || comes(o.outer)); };
  const picked = mine.filter((s) => all.has(s.path) && !(p?.user && access.role(p.user, s.id)) && !comes(s.outer));
  cf.store.tx(() => { const add = cf.store.db.prepare("INSERT OR REPLACE INTO space_invites (email, space, role, invited_by, created_at) VALUES (?, ?, ?, ?, ?)");
    for (const s of picked) add.run(e, s.id, waits.get(s.path) ?? "editor", by, nowIso()); });
  return picked.map((s) => s.name);
}

/**
 * Takes one person, by any address of theirs that peopleOf knows, out of every space `by` owns: all, or none and an error.
 * Every invitation to those spaces goes too, also one that isn't listed because they were in already, and the ones they sent
 * as an owner (`withdrawn`: how many of those). `still`: spaces they are in through one that someone else owns.
 */
export function takeOutOfSpaces(cf: CF, by: string, email: string): { out: string[]; still: string[]; withdrawn: number } {
  const { mine, byEmail } = look(cf, by), e = email.trim().toLowerCase(), p = byEmail.get(e);
  if (!p) return { out: [], still: [], withdrawn: 0 };
  const { user } = p, ids = JSON.stringify(mine.map((s) => s.id)), db = cf.store.db;
  const emails = user ? (db.prepare("SELECT DISTINCT lower(email) AS email FROM identities WHERE user = ? AND email IS NOT NULL").all(user) as { email: string }[]).map((r) => r.email) : [e];
  let withdrawn = 0;
  cf.store.tx(() => {
    db.prepare("DELETE FROM space_invites WHERE space IN (SELECT value FROM json_each(?)) AND email IN (SELECT value FROM json_each(?))").run(ids, JSON.stringify(emails));
    // `by` owns each of these without them, so none is left without an owner.
    if (!user) return;
    db.prepare("DELETE FROM members WHERE user = ? AND space IN (SELECT value FROM json_each(?))").run(user, ids); settleGrants(cf, user);
    withdrawn = withdrawInvites(cf, user).filter((id) => mine.some((s) => s.id === id)).length;
  });
  const after = accessOf(cf, by), still = user ? mine.filter((s) => after.role(user, s.id) && !(s.outer && after.role(user, s.outer))).map((s) => s.name) : [];
  return { out: p.spaces.map((s) => s.name).filter((n) => !still.includes(n)), still, withdrawn };
}
