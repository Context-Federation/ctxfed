// Duplicate people, projects and organisations: suggestions, and a merge a person confirms in the web app.
// (The MCP tools already merge duplicate memories and exact-name entities as they're written; this catches the rest,
// such as "AATS" and "Asociatia Artistilor Tineri in Strainatate".)
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { isConfirmedRule, type Connection, type Entity, type Link, type Memory } from "../types.js";
import { ended, ENDED_REASON, Policy, REPLACED_BY } from "../policy.js";
import { tokens } from "../text.js";
import { isCurrent, nowIso } from "../util.js";
import { NEAR_DUPLICATE } from "../write.js";
import { spacesForUser } from "./accounts.js";

const norm = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const words = (s: string) => norm(s).split(" ").filter(Boolean);
/** Initials, with and without short words: "Asociatia Artistilor Tineri in Strainatate" → aatis, aats. */
const initials = (s: string) => {
  const w = words(s);
  return w.length < 2 ? [] : [w.map((x) => x[0]).join(""), w.filter((x) => x.length > 2).map((x) => x[0]).join("")];
};
function names(e: Entity) { return [e.label, ...e.aliases].map(norm).filter(Boolean); }

function why(a: Entity, b: Entity): string | null {
  const na = names(a), nb = names(b);
  if (na.some((x) => nb.includes(x))) return "same name";
  const compact = (xs: string[]) => xs.map((x) => x.replace(/ /g, ""));
  const ca = compact(na), cb = compact(nb);
  if (ca.some((x) => x.length >= 2 && initials(b.label).includes(x)) || cb.some((x) => x.length >= 2 && initials(a.label).includes(x))) return "one looks like the other's initials";
  // One name contains the other as whole words, e.g. "Acme" and "Acme Corp".
  const wa = words(a.label), wb = words(b.label);
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  if (short.length && short.join(" ").length >= 4 && long.join(" ").startsWith(short.join(" ") + " ")) return "one name starts with the other";
  return null;
}

const pair = (x: string, y: string) => (x < y ? [x, y] : [y, x]);

function conn(cf: CF, user: string): Connection {
  return { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" };
}

/** These run each time the app opens, so they compare only what can be alike, and at most this many pairs. */
const MOST_PAIRS = 200_000;

/** For each entity, the later ones `why` can say something about: found by name instead of by trying every pair. */
function* alikeNames(ents: Entity[]): Generator<[Entity, Entity]> {
  const at = new Map<string, number[]>();
  const add = (k: string, i: number) => { const xs = at.get(k); if (!xs) at.set(k, [i]); else if (xs.at(-1) !== i) xs.push(i); };
  const keys = ents.map((e) => {
    const n = names(e), c = n.map((x) => x.replace(/ /g, "")).filter((x) => x.length >= 2), w = words(e.label), label = w.join(" ");
    const starts = w.slice(1).map((_, k) => w.slice(0, k + 1).join(" ")).filter((x) => x.length >= 4);
    const t = (kind: string) => (x: string) => `${e.type}|${kind}|${x}`;
    // What it is found by, and what it looks for: a name finds the same name, short letters find initials, a name its longer form.
    return { is: [...n.map(t("n")), ...c.map(t("c")), ...initials(e.label).map(t("i")), ...(label ? [t("l")(label)] : []), ...starts.map(t("s"))],
             finds: [...n.map(t("n")), ...c.map(t("i")), ...initials(e.label).map(t("c")), ...(label ? [t("s")(label)] : []), ...starts.map(t("l"))] };
  });
  keys.forEach((k, i) => { for (const x of k.is) add(x, i); });
  let left = MOST_PAIRS;
  for (let i = 0; i < ents.length; i++) {
    const later = new Set<number>();
    for (const x of new Set(keys[i].finds)) for (const j of at.get(x) ?? []) { if (j > i) later.add(j); if (left-- <= 0) return; }
    for (const j of [...later].sort((a, b) => a - b)) yield [ents[i], ents[j]];
  }
}

export interface DuplicateSuggestion {
  reason: string;
  /** The first item is seen by more people than the second: keeping it shows them the second one's names only when the
   *  person asks for that (mergeEntities, `share`). */
  widens: boolean;
  items: { id: string; label: string; type: string; space: string; aliases: string[]; memories: number; links: number }[];
}

/** This many pairs at most: the answers bring the next ones. */
export const MOST_SHOWN = 50;

/** Pairs of current entities of the same type that look like the same thing, both writable by this person. */
export function duplicateSuggestions(cf: CF, user: string): DuplicateSuggestion[] {
  const access = new Access(cf.store, conn(cf, user));
  const me = cf.store.user(user)?.me;
  const ents = cf.store.entities(access.writable).filter((e: Entity) => isCurrent(e) && e.id !== me);
  const dismissed = new Set((cf.store.db.prepare("SELECT a, b FROM merge_dismissed WHERE user = ?").all(user) as { a: string; b: string }[]).map((r) => `${r.a}|${r.b}`));
  const users = cf.store.userIds();
  const mems = cf.store.memories(access.readable).filter((m: Memory) => isCurrent(m));
  const links = cf.store.links(access.readable).filter((l: Link) => isCurrent(l));
  const describe = (e: Entity) => ({ id: e.id, label: e.label, type: e.type, space: access.path(e.space), aliases: e.aliases,
    memories: mems.filter((m) => m.about.includes(e.id) || m.scope.includes(e.id)).length, links: links.filter((l) => l.from === e.id || l.to === e.id).length });
  const audiences = new Map<string, Set<string>>();
  const audience = (space: string) => { let a = audiences.get(space); if (!a) audiences.set(space, a = access.audience(space, users)); return a; };
  const out: DuplicateSuggestion[] = [];
  for (const [a, b] of alikeNames(ents)) {
    if (out.length > MOST_SHOWN) break;
    if (dismissed.has(pair(a.id, b.id).join("|"))) continue;
    const reason = why(a, b);
    if (!reason) continue;
    // Only one that everyone who sees the other can see too may be kept, or those people would lose it.
    const [aa, ab] = [audience(a.space), audience(b.space)];
    const canA = [...ab].every((u) => aa.has(u)), canB = [...aa].every((u) => ab.has(u));
    if (!canA && !canB) continue;
    // Then suggest keeping the one with more attached, then the longer (fuller) name.
    const [da, db] = [describe(a), describe(b)];
    const keepFirst = canA !== canB ? canA : da.memories + da.links !== db.memories + db.links ? da.memories + da.links > db.memories + db.links : a.label.length >= b.label.length;
    out.push({ reason, widens: canA !== canB, items: keepFirst ? [da, db] : [db, da] });
  }
  return out;
}

export function dismissDuplicate(cf: CF, user: string, a: string, b: string) {
  const [x, y] = pair(a, b);
  cf.store.db.prepare("INSERT OR IGNORE INTO merge_dismissed (user, a, b) VALUES (?, ?, ?)").run(user, x, y);
}

/** They can be asked about again: "Undo" of the answer above. */
export function askAgain(cf: CF, user: string, a: string, b: string) {
  cf.store.db.prepare("DELETE FROM merge_dismissed WHERE user = ? AND a = ? AND b = ?").run(user, ...pair(a, b));
}

/** What could be tidied up. `more`: there are more pairs than these. */
export function duplicates(cf: CF, user: string) {
  const suggestions = duplicateSuggestions(cf, user), memories = memoryDuplicates(cf, user);
  return { suggestions: suggestions.slice(0, MOST_SHOWN), memories: memories.slice(0, MOST_SHOWN), more: suggestions.length > MOST_SHOWN || memories.length > MOST_SHOWN };
}

/**
 * Merges `drop` into `keep`: the dropped name becomes an alias, memories and links that point at it (in spaces this
 * person can write) point at `keep`, and `drop` is ended with a pointer to `keep`, never deleted. Records in spaces
 * they can't write are left alone: they keep pointing at the ended entity, which still resolves.
 * When more people see `keep` than `drop`, the dropped names and description are private to fewer people: they are copied
 * only with `share`.
 */
export function mergeEntities(cf: CF, user: string, keepId: string, dropId: string, opts: { share?: boolean } = {}): { moved: number; not_shared?: true } {
  const access = new Access(cf.store, conn(cf, user));
  const keep = cf.store.get(keepId) as Entity | undefined, drop = cf.store.get(dropId) as Entity | undefined;
  const ok = (e: Entity | undefined): e is Entity => !!e && e.id.startsWith("ent_") && isCurrent(e) && access.writable.has(e.space);
  if (!ok(keep) || !ok(drop) || keep.id === drop.id) throw new Error("Both must be current things you can edit.");
  if (keep.id === cf.store.user(user)?.me || drop.id === cf.store.user(user)?.me) throw new Error("You can't merge yourself.");
  const users = cf.store.userIds();
  const seeKeep = access.audience(keep.space, users), seeDrop = access.audience(drop.space, users);
  if ([...seeDrop].some((u) => !seeKeep.has(u)))
    throw new Error(`Some people who see "${drop.label}" in ${access.path(drop.space)} can't see ${access.path(keep.space)}, so they would lose it. Keep the one in ${access.path(drop.space)} instead.`);
  // A merge moves the rules scoped to the dropped one: for confirmed rules of a shared space that's an owner's decision.
  const policy = new Policy(cf.store, access, { user, person: true }, users);
  // Whoever owns the space the dropped one is in may let go of it, but the rules they don't own stay as they are.
  if (!policy.ownsEntity(drop)) for (const m of policy.guards(drop.id)) { const no = policy.retireRecordRefusal(m); if (no) throw new Error(`Confirmed rules apply to "${drop.label}". ${no}`); }
  const wider = [...seeKeep].some((u) => !seeDrop.has(u)), copy = !wider || opts.share === true;
  const now = nowIso();
  let moved = 0;
  cf.store.tx(() => {
    const aliases = [...new Set([...keep.aliases, drop.label, ...drop.aliases].filter((x) => norm(x) !== norm(keep.label)))].slice(0, 50);
    if (copy) cf.store.put("entity", { ...keep, aliases, description: keep.description || drop.description, updated_at: now });
    const swap = (ids: string[]) => [...new Set(ids.map((x) => (x === drop.id ? keep.id : x)))];
    for (const m of cf.store.memories(access.writable).filter((x: Memory) => isCurrent(x) && (x.about.includes(drop.id) || x.scope.includes(drop.id)) && !policy.retireRecordRefusal(x))) {
      cf.store.put("memory", { ...m, about: swap(m.about), scope: swap(m.scope), updated_at: now }); moved++;
    }
    for (const l of cf.store.links(access.writable).filter((x: Link) => isCurrent(x) && (x.from === drop.id || x.to === drop.id))) {
      const from = l.from === drop.id ? keep.id : l.from, to = l.to === drop.id ? keep.id : l.to;
      if (from === to) cf.store.put("link", { ...l, valid_to: now, updated_at: now });
      else cf.store.put("link", { ...l, from, to, updated_at: now });
      moved++;
    }
    cf.store.put("entity", { ...drop, valid_to: now, updated_at: now, extensions: { ...drop.extensions, "dev.contextfederation/merged_into": keep.id } });
  });
  return { moved, ...(copy ? {} : { not_shared: true as const }) };
}

export interface MemoryDuplicate {
  similarity: number;
  /** Newest first: the suggestion is to keep the first and end the second. */
  items: { id: string; kind: string; text: string; space: string; about: string; updated_at: string }[];
}

/**
 * Pairs of current memories in spaces this person can edit that say nearly the same thing about the same subject
 * (same kind and main subject, at least NEAR_DUPLICATE word overlap). Exact duplicates never get here: they're
 * merged when written.
 */
export function memoryDuplicates(cf: CF, user: string): MemoryDuplicate[] {
  const access = new Access(cf.store, conn(cf, user));
  const dismissed = new Set((cf.store.db.prepare("SELECT a, b FROM merge_dismissed WHERE user = ?").all(user) as { a: string; b: string }[]).map((r) => `${r.a}|${r.b}`));
  const groups = new Map<string, Memory[]>();
  for (const m of cf.store.memories(access.writable)) {
    if (!isCurrent(m)) continue;
    const k = `${m.space}|${m.kind}|${m.about[0] ?? ""}`, g = groups.get(k);
    if (g) g.push(m); else groups.set(k, [m]);
  }
  const out: { sim: number; x: Memory; y: Memory }[] = [];
  let left = MOST_PAIRS;
  for (const ms of groups.values()) {
    if (ms.length < 2) continue;
    const toks = ms.map((m) => new Set(tokens(m.text)));
    // Two texts with this much in common share at least one of their rarest words, so only those are looked up.
    const often = new Map<string, number>();
    for (const t of toks) for (const w of t) often.set(w, (often.get(w) ?? 0) + 1);
    const seen = new Map<string, number[]>();
    for (let j = 0; j < ms.length && left > 0; j++) {
      const b = toks[j];
      const rare = [...b].sort((x, y) => often.get(x)! - often.get(y)! || (x < y ? -1 : 1)).slice(0, b.size - Math.ceil(NEAR_DUPLICATE * b.size - 1e-9) + 1);
      const maybe = new Set<number>();
      for (const w of rare) for (const i of seen.get(w) ?? []) { if (left-- <= 0) break; maybe.add(i); }
      for (const w of rare) { const xs = seen.get(w); if (xs) xs.push(j); else seen.set(w, [j]); }
      for (const i of maybe) {
        const a = toks[i];
        if (dismissed.has(pair(ms[i].id, ms[j].id).join("|"))) continue;
        let both = 0; for (const t of a) if (b.has(t)) both++;
        const sim = both / (a.size + b.size - both);
        if (sim < NEAR_DUPLICATE) continue;
        const [x, y] = ms[i].updated_at >= ms[j].updated_at ? [ms[i], ms[j]] : [ms[j], ms[i]];
        out.push({ sim, x, y });
      }
    }
  }
  const d = (m: Memory) => ({ id: m.id, kind: m.kind, text: m.text, space: access.path(m.space), about: access.label(m.about[0]) ?? "", updated_at: m.updated_at });
  return out.sort((p, q) => q.sim - p.sim).slice(0, MOST_SHOWN + 1).map(({ sim, x, y }) => ({ similarity: Math.round(sim * 100) / 100, items: [d(x), d(y)] }));
}

/** Keeps one of two near-duplicate memories: the other is ended (kept in history), marked as replaced by the first. */
export function keepMemory(cf: CF, user: string, keepId: string, dropId: string) {
  const access = new Access(cf.store, conn(cf, user));
  const keep = cf.store.get(keepId) as Memory | undefined, drop = cf.store.get(dropId) as Memory | undefined;
  const ok = (m: Memory | undefined): m is Memory => !!m && m.id.startsWith("mem_") && isCurrent(m) && access.writable.has(m.space);
  if (!ok(keep) || !ok(drop) || keep.id === drop.id) throw new Error("Both must be current memories you can edit.");
  const no = new Policy(cf.store, access, { user, person: true }).retireRecordRefusal(drop);
  if (no) throw new Error(no);
  if (isConfirmedRule(drop) && !isConfirmedRule(keep)) throw new Error("The one you'd keep isn't in force yet. Accept it first, or keep the other one.");
  if (isConfirmedRule(drop) && access.byId.get(drop.space)?.kind === "shared" && keep.space !== drop.space) throw new Error(`The rule you'd keep doesn't apply in ${access.path(drop.space)}, so the people there would lose it.`);
  const gone = ended(drop, nowIso(), { user, client: "web" });
  cf.store.tx(() => cf.store.put("memory", { ...gone, extensions: { ...gone.extensions, [ENDED_REASON]: "duplicate", [REPLACED_BY]: keep.id } }));
}
