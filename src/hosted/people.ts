// The people in all the shared spaces one person owns, together: for a product's page about the people someone pays for
// (the hosted service's "Plan and people"). Only what an owner sees on each space's own page, and only spaces they own:
// never the name of another space, nor whether an invited address has an account.
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { CFError, type Role } from "../types.js";
import { cancelSpaceInvite, inviteToSpace, pendingSpaceInvites, removeFromSpace } from "./accounts.js";
import { primaryEmail } from "./signin.js";

export interface OwnedSpace { path: string; name: string; /** The space of theirs whose people are in this one too. */ comes_with: string | null }
export interface PersonIn { path: string; name: string; role: Role; /** Invited, and didn't join yet. */ waiting: boolean }
/** `user` and `label` are null for an address that is only invited. */
export interface Person { user: string | null; label: string | null; email: string | null; spaces: PersonIn[] }

const accessOf = (cf: CF, user: string) => new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" });

/** The shared spaces this person owns, and everyone else in them or invited, by name. A space someone is in only because of
 *  one around it that is listed already isn't repeated. */
export function peopleOf(cf: CF, owner: string): { spaces: OwnedSpace[]; people: Person[] } {
  const access = accessOf(cf, owner), owns = (id: string | null | undefined): id is string => !!id && access.byId.get(id)?.kind === "shared" && access.role(owner, id) === "owner";
  const mine = [...access.byId.values()].filter((s) => owns(s.id))
    .map((s) => ({ id: s.id, path: access.path(s.id), name: access.called(s.id), outer: s.inherit_members && owns(s.parent) ? s.parent : null })).sort((a, b) => a.name.localeCompare(b.name));
  const people: Person[] = [], byEmail = new Map<string, Person>();
  for (const u of mine.length ? cf.store.users() : []) {
    if (u.id === owner) continue;
    const spaces = mine.flatMap((s) => { const role = access.role(u.id, s.id); return role && !(s.outer && access.role(u.id, s.outer) === role) ? [{ path: s.path, name: s.name, role, waiting: false }] : []; });
    if (!spaces.length) continue;
    const email = primaryEmail(cf, u.id)?.toLowerCase() ?? null, p = { user: u.id, label: u.label, email, spaces };
    people.push(p); if (email) byEmail.set(email, p);
  }
  for (const s of mine) for (const i of pendingSpaceInvites(cf, s.path)) {
    let p = byEmail.get(i.email);
    if (!p) { p = { user: null, label: null, email: i.email, spaces: [] }; byEmail.set(i.email, p); people.push(p); }
    if (!p.user || !access.role(p.user, s.id)) p.spaces.push({ path: s.path, name: s.name, role: i.role, waiting: true });
  }
  return { spaces: mine.map((s) => ({ path: s.path, name: s.name, comes_with: s.outer ? access.path(s.outer) : null })), people: people.sort((a, b) => (a.label ?? a.email ?? "").localeCompare(b.label ?? b.email ?? "")) };
}

/**
 * Invites one address to several spaces this person owns, to read and add: all of them, or none and an error. Where they
 * are in it already nothing changes; an invitation that waits is renewed. Returns the names of the spaces invited to.
 */
export function inviteToSpaces(cf: CF, by: string, email: string, paths: string[]): string[] {
  const { spaces, people } = peopleOf(cf, by), e = email.trim().toLowerCase(), there = people.find((p) => p.email === e)?.spaces ?? [];
  const all = [...new Set(paths)];
  for (const path of all) if (!spaces.some((s) => s.path === path)) throw new CFError("forbidden_space", "You can only add people to spaces you own.");
  const inside = (path: string) => there.some((t) => t.path === path && !t.waiting);
  const picked = spaces.filter((s) => all.includes(s.path) && !inside(s.path) && !(s.comes_with && (all.includes(s.comes_with) || inside(s.comes_with))));
  cf.store.tx(() => { for (const s of picked) inviteToSpace(cf, s.path, e, there.find((t) => t.path === s.path)?.role ?? "editor", by); });
  return picked.map((s) => s.name);
}

/** Takes one person, by the address peopleOf shows, out of every space `by` owns, invitations too: all, or none and an
 *  error. `still`: spaces they are in through one that someone else owns. */
export function takeOutOfSpaces(cf: CF, by: string, email: string): { out: string[]; still: string[] } {
  const e = email.trim().toLowerCase(), find = () => peopleOf(cf, by).people.find((p) => p.email === e)?.spaces ?? [], before = find();
  cf.store.tx(() => { for (const s of before) {
    const now = peopleOf(cf, by).people.find((p) => p.email === e);
    if (!now?.spaces.some((x) => x.path === s.path)) continue;       // went with a space around it
    if (s.waiting) cancelSpaceInvite(cf, s.path, e); else removeFromSpace(cf, by, s.path, now.user!, true);
  } });
  const still = find().map((s) => s.name);
  return { out: before.map((s) => s.name).filter((n) => !still.includes(n)), still };
}
