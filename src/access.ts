// Space paths, roles, grants and readable/writable sets (spec §4.7.2–4.7.3).
import type { Connection, Role, Space } from "./types.js";
import type { Store } from "./store.js";
import { spaceWords } from "./names.js";

/** Spaces one root may hold, itself included: every request reads the whole tree (an implementation limit). */
const MAX_SPACES = 500;
const RANK: Record<Role, number> = { reader: 1, editor: 2, owner: 3 };

/** A per-request view of the space tree for one connection. */
export class Access {
  readonly byId = new Map<string, Space>();
  private readonly memberRoles = new Map<string, Map<string, Role>>(); // space -> user -> role
  readonly readable = new Set<string>();
  readonly writable = new Set<string>();
  /** Spaces the user is a member of but this connection is not granted (for hidden counts). */
  readonly ungranted = new Set<string>();

  constructor(readonly store: Store, readonly conn: Connection) {
    for (const s of store.spaces()) this.byId.set(s.id, s);
    for (const m of store.members()) {
      if (!this.memberRoles.has(m.space)) this.memberRoles.set(m.space, new Map());
      this.memberRoles.get(m.space)!.set(m.user, m.role);
    }
    const grantedIds = conn.granted.map((p) => this.byPath(p)).filter((s): s is Space => !!s).map((s) => s.id);
    for (const s of this.byId.values()) {
      const role = this.role(conn.user, s.id);
      if (!role) continue;
      if (this.isGranted(s.id, grantedIds)) {
        this.readable.add(s.id);
        if (RANK[role] >= RANK.editor) this.writable.add(s.id);
      } else {
        this.ungranted.add(s.id);
      }
    }
  }

  root(id: string): Space {
    let s = this.byId.get(id)!;
    while (s.parent) s = this.byId.get(s.parent)!;
    return s;
  }

  /** Whether no more spaces fit inside the tree this one belongs to. */
  full(id: string): boolean {
    const root = this.root(id).id;
    let n = 0;
    for (const s of this.byId.values()) if (this.isDescendantOrSelf(s.id, root) && ++n >= MAX_SPACES) return true;
    return false;
  }

  /** Ancestors from the space itself up to its root. */
  chain(id: string): string[] {
    const out: string[] = [];
    for (let s = this.byId.get(id); s; s = s.parent ? this.byId.get(s.parent) : undefined) out.push(s.id);
    return out;
  }

  isDescendantOrSelf(id: string, ancestor: string) {
    return this.chain(id).includes(ancestor);
  }

  /** Effective role of a user on a space: own members, plus inherited unless restricted. Highest wins. */
  role(user: string, spaceId: string): Role | undefined {
    const s = this.byId.get(spaceId);
    if (!s) return undefined;
    if (s.kind === "personal") return this.root(spaceId).owner_user === user ? "owner" : undefined;
    let best: Role | undefined = this.memberRoles.get(spaceId)?.get(user);
    if (s.inherit_members && s.parent) {
      const inherited = this.role(user, s.parent);
      if (inherited && (!best || RANK[inherited] > RANK[best])) best = inherited;
    }
    return best;
  }

  private audiences?: { users: string[]; bySpace: Map<string, Set<string>> };

  /** Users who can read a space (ignoring connection grants). Kept per space while the same list of users is asked about. */
  audience(spaceId: string, users: string[]): Set<string> {
    if (this.audiences?.users !== users) this.audiences = { users, bySpace: new Map() };
    let a = this.audiences.bySpace.get(spaceId);
    if (!a) this.audiences.bySpace.set(spaceId, a = new Set(users.filter((u) => this.role(u, spaceId))));
    return a;
  }

  /** An entity's label for people: "(hidden entity)" when it exists in a space this connection can't read (§4.7.5). */
  label(id: string | undefined): string | null {
    const e = id ? this.store.get(id) as { label?: string; space: string } | undefined : undefined;
    return !e ? null : this.readable.has(e.space) ? e.label ?? null : "(hidden entity)";
  }

  /** The spaces whose grant opens this one: itself, then those around it. A restricted one must be granted by itself. */
  openedBy(spaceId: string): string[] {
    const out: string[] = [];
    for (let s = this.byId.get(spaceId); s; s = s.parent && (s.kind !== "shared" || s.inherit_members) ? this.byId.get(s.parent) : undefined) out.push(s.id);
    return out;
  }

  private isGranted(spaceId: string, grantedIds: string[]): boolean {
    return this.openedBy(spaceId).some((id) => grantedIds.includes(id));
  }

  /** A space in words for a person: "Apollo Labs", or "Apollo Labs/Engineering" for one inside it, never the same for two
   *  spaces (spaceWords). A space around it they can't see goes by its short name. */
  called(spaceId: string, words = spaceWords): string {
    const s = this.byId.get(spaceId)!;
    if (s.kind !== "shared") return this.path(spaceId);
    return [...this.chain(spaceId)].reverse().map((id) => { const x = this.byId.get(id)!; return id === spaceId || this.role(this.conn.user, id) ? words(x) : x.slug; }).join("/");
  }
  /** Space path as this connection's user sees it: "~/travel", "novapay/engineering". */
  path(spaceId: string): string {
    const parts: string[] = [];
    let s = this.byId.get(spaceId);
    while (s) {
      if (!s.parent) {
        if (s.kind === "personal") parts.unshift(s.owner_user === this.conn.user ? "~" : `~${s.owner_user}`);
        else parts.unshift(s.slug);
        break;
      }
      parts.unshift(s.slug);
      s = this.byId.get(s.parent);
    }
    return parts.join("/");
  }

  /** Where this connection can save, for messages: "You can save to ~, novapay." */
  saveHint(): string {
    const w = [...this.writable].map((id) => this.path(id)).sort();
    return w.length ? ` You can save to ${w.slice(0, 12).join(", ")}${w.length > 12 ? ` and ${w.length - 12} more (cf://spaces)` : ""}.` : "";
  }

  /** Resolves a space path or id, as seen by this user. Returns undefined for other users' personal spaces. */
  byPath(pathOrId: string): Space | undefined {
    if (this.byId.has(pathOrId)) return this.byId.get(pathOrId);
    const p = pathOrId.trim().replace(/\/+$/, "");
    for (const s of this.byId.values()) {
      const root = this.root(s.id);
      if (root.kind === "personal" && root.owner_user !== this.conn.user) continue;
      if (this.path(s.id) === p) return s;
    }
    return undefined;
  }
}
