// What a connection may use (spec §4.7.3): the choices a person has, and the one check for what they picked. The
// Allow page, a connection's Change sheet and a computer's key all go through here.
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import type { Connection } from "../types.js";

export interface GrantOption {
  path: string;
  description: string;
  /** The person can save there (editor or owner, or their own space). */
  writable: boolean;
  /** Only its own members see it: never included with the space around it, always ticked by itself. */
  restricted: boolean;
  /** Spaces that bring this one with them when they are granted. */
  comes_with: string[];
}

const view = (cf: CF, user: string, granted: string[] = []) =>
  new Access(cf.store, { user, granted, default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" } as Connection);

/** The spaces this person is a member of now, their own first. */
export function grantOptions(cf: CF, user: string): GrantOption[] {
  const access = view(cf, user);
  const out: GrantOption[] = [];
  for (const s of access.byId.values()) {
    const role = access.role(user, s.id);
    if (!role) continue;
    const comes_with: string[] = [];
    for (let x = s; x.parent && !(x.kind === "shared" && !x.inherit_members);) {
      const parent = access.byId.get(x.parent);
      if (!parent) break;
      if (access.role(user, parent.id)) comes_with.push(access.path(parent.id));
      x = parent;
    }
    out.push({ path: access.path(s.id), description: s.description ?? "", writable: role !== "reader", restricted: s.kind === "shared" && !s.inherit_members, comes_with });
  }
  return out.sort((a, b) => Number(!a.path.startsWith("~")) - Number(!b.path.startsWith("~")) || a.path.localeCompare(b.path));
}

/** A space the way the person says it: "~" is their Personal space. */
export const placeName = (p: string) => (p === "~" ? "Personal" : p.startsWith("~/") ? `Personal, ${p.slice(2)}` : p);
/** "Personal, novapay and family" */
export const placeList = (paths: string[]) => paths.map(placeName).join(", ").replace(/, ([^,]*)$/, " and $1");

/** Of the granted paths, those the person can still see. Someone who left a space has it in old grants. */
export function currentGrant(cf: CF, user: string, granted: string[]): string[] {
  const mine = new Set(grantOptions(cf, user).map((o) => o.path));
  return granted.filter((p) => mine.has(p));
}

/** Whether a connection with this grant could save there. "ask" always works: the tool asks where, each time. */
export function canSaveTo(cf: CF, user: string, granted: string[], savesTo: string): boolean {
  if (savesTo === "ask") return true;
  const access = view(cf, user, granted), space = access.byPath(savesTo);
  return !!space && access.path(space.id) === savesTo && access.writable.has(space.id);
}

/**
 * Checks what a person picked. Refuses spaces they aren't in (nothing is dropped silently), an empty choice, and a
 * place to save that this connection couldn't write to. Spaces that come with another one are left out of the result.
 */
export function checkGrant(cf: CF, user: string, spaces: string[], savesTo: string): { granted: string[]; saves_to: string } | { error: string } {
  const options = new Map(grantOptions(cf, user).map((o) => [o.path, o]));
  const picked = [...new Set(spaces)];
  if (!picked.length) return { error: "Choose at least one space." };
  const gone = picked.filter((p) => !options.has(p));
  if (gone.length) return { error: `You can't see ${placeList(gone.slice(0, 5).map((p) => p.slice(0, 80)))} any more. Reload the page and choose again.` };
  const granted = picked.filter((p) => !options.get(p)!.comes_with.some((q) => picked.includes(q)));
  const to = options.get(savesTo);
  if (!canSaveTo(cf, user, granted, savesTo)) {
    return { error: !to ? "Choose where new things are saved." : !to.writable ? `You can only read ${placeName(savesTo)}. Choose another place for new things.`
      : `New things can't be saved in ${placeName(savesTo)}, because you didn't tick it. Choose where to save them.` };
  }
  return { granted, saves_to: savesTo };
}
