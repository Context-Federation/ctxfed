// What a connection may use (spec §4.7.3): the choices a person has, what a stored grant gives them now, and the one
// check for what they picked. The Allow page, a connection's Change sheet and a computer's key all go through here.
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { byPlace, spaceWords } from "../names.js";
import type { Connection } from "../types.js";

export interface GrantOption {
  path: string;
  /** Its name in words. */
  name: string;
  description: string;
  /** The person can save there (editor or owner, or their own space). */
  writable: boolean;
  /** Only its own members see it: never included with the space around it, always ticked by itself. */
  restricted: boolean;
  /** Spaces that bring this one with them when they are granted. */
  comes_with: string[];
  /** Someone else is in it: they see what is saved there, and may have written rules. */
  others: boolean;
}

/** A space the way the person says it: "~" is their Personal space. */
export const placeName = (p: string) => (p === "~" ? "Personal" : p.startsWith("~/") ? `Personal, ${p.slice(2)}` : p);
/** "Personal, novapay and family" */
export const placeList = (paths: string[], and = "and") => paths.map(placeName).join(", ").replace(/, ([^,]*)$/, ` ${and} $1`);

export interface Grants {
  /** The spaces this person is a member of now, their own first. */
  options: GrantOption[];
  /** What a grant gives now: the outermost spaces it opens. What a card shows is what the tool can read. */
  current: (granted: string[]) => string[];
  /** Whether a connection with this grant reads that space. */
  canRead: (granted: string[], path: string) => boolean;
  /** Whether a connection with this grant could save there. "ask" always works: the tool asks where, each time. */
  canSave: (granted: string[], savesTo: string) => boolean;
  /**
   * Checks what a person picked. Refuses spaces they aren't in (nothing is dropped silently), an empty choice, and a
   * place to save that this connection couldn't write to. Spaces that come with another one are left out of the result.
   */
  check: (spaces: string[], savesTo: string) => { granted: string[]; saves_to: string } | { error: string };
}

/** One look at the space tree, for any number of this person's connections. */
export function grantsFor(cf: CF, user: string): Grants {
  const access = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" } as Connection);
  const peopled = new Set(cf.store.members().filter((m) => m.user !== user).map((m) => m.space));
  const opened = new Map<string, string[]>();                                                // path -> paths whose grant opens it
  const options: GrantOption[] = [];
  for (const s of access.byId.values()) {
    const role = access.role(user, s.id);
    if (!role) continue;
    const by = access.openedBy(s.id), path = access.path(s.id);
    opened.set(path, by.map((id) => access.path(id)));
    options.push({ path, name: spaceWords(s), description: s.description ?? "", writable: role !== "reader", restricted: s.kind === "shared" && !s.inherit_members,
      comes_with: by.slice(1).filter((id) => access.role(user, id)).map((id) => access.path(id)), others: s.kind === "shared" && by.some((id) => peopled.has(id)) });
  }
  options.sort((a, b) => byPlace(a.path, b.path));
  const byPath = new Map(options.map((o) => [o.path, o]));

  const reads = (granted: string[]) => { const g = new Set(granted); return options.filter((o) => opened.get(o.path)!.some((p) => g.has(p))); };
  const current = (granted: string[]) => { const r = reads(granted), has = new Set(r.map((o) => o.path)); return r.filter((o) => !o.comes_with.some((p) => has.has(p))).map((o) => o.path); };
  const canRead = (granted: string[], path: string) => granted.some((p) => opened.get(path)?.includes(p));
  const canSave = (granted: string[], savesTo: string) => savesTo === "ask" || reads(granted).some((o) => o.path === savesTo && o.writable);
  const check: Grants["check"] = (spaces, savesTo) => {
    const picked = [...new Set(spaces)];
    if (!picked.length) return { error: "Choose at least one space." };
    const gone = picked.filter((p) => !byPath.has(p));
    if (gone.length) return { error: `You can't see ${placeList(gone.slice(0, 5).map((p) => p.slice(0, 80)))} any more. Reload the page and choose again.` };
    const granted = current(picked), places = reads(granted).filter((o) => o.writable).map((o) => o.path);
    if (!places.length) return { granted, saves_to: "ask" };                                 // only reads: no question about saving
    if (canSave(granted, savesTo)) return { granted, saves_to: savesTo };
    const to = byPath.get(savesTo), instead = `choose ${placeList(places.length > 4 ? [...places.slice(0, 3), "another one you ticked"] : places, "or")}`;
    return { error: !to ? "Choose where new things are saved." : !to.writable ? `You can only read ${placeName(savesTo)}. For new things, ${instead}.`
      : `New things can't be saved in ${placeName(savesTo)}, because you didn't tick it. Tick it too, or ${instead}.` };
  };
  return { options, current, canRead, canSave, check };
}

/**
 * Takes the spaces this person can no longer see out of everything that acts for them: connections, Claude Code keys and
 * chat keys. Called when they lose a space, and before they join one, so that nothing gets a space back by itself.
 */
export function settleGrants(cf: CF, user: string) {
  const db = cf.store.db, g = grantsFor(cf, user), mine = new Set(g.options.map((o) => o.path));
  for (const row of db.prepare("SELECT id, json FROM oauth_connections WHERE revoked_at IS NULL AND json_extract(json, '$.user') = ?").all(user) as { id: string; json: string }[]) {
    const c = JSON.parse(row.json) as { granted: string[]; default_write_space: string };
    const granted = g.current(c.granted), to = g.canSave(granted, c.default_write_space) ? c.default_write_space : "ask";
    const next = JSON.stringify({ ...c, granted, default_write_space: to });
    if (next !== row.json) db.prepare("UPDATE oauth_connections SET json = ? WHERE id = ?").run(next, row.id);
  }
  const lists = (table: "hook_keys" | "lib_devices", keep: (spaces: string[]) => string[]) => {
    for (const row of db.prepare(`SELECT id, spaces FROM ${table} WHERE user = ?`).all(user) as { id: string; spaces: string }[]) {
      const next = JSON.stringify(keep(JSON.parse(row.spaces) as string[]));
      if (next !== row.spaces) db.prepare(`UPDATE ${table} SET spaces = ? WHERE id = ?`).run(next, row.id);
    }
  };
  lists("hook_keys", g.current);
  lists("lib_devices", (spaces) => spaces.filter((p) => mine.has(p)));                       // chats only go where the person said, not to a space inside it
}

/** The people whose connections or keys name one of these spaces, or a space inside it. */
export function grantees(cf: CF, paths: string[]): Set<string> {
  const db = cf.store.db, hit = (list: string[]) => list.some((p) => paths.some((d) => p === d || p.startsWith(`${d}/`)));
  const out = new Set<string>();
  for (const r of db.prepare("SELECT json FROM oauth_connections WHERE revoked_at IS NULL").all() as { json: string }[]) {
    const c = JSON.parse(r.json) as { user: string; granted: string[]; default_write_space: string };
    if (hit([...c.granted, c.default_write_space])) out.add(c.user);
  }
  for (const r of db.prepare("SELECT user, spaces FROM hook_keys UNION ALL SELECT user, spaces FROM lib_devices").all() as { user: string; spaces: string }[])
    if (hit(JSON.parse(r.spaces) as string[])) out.add(r.user);
  return out;
}
