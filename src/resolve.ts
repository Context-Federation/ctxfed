// Ref resolution (spec §7.2) and repo-key normalisation (§4.6).
import type { Access } from "./access.js";
import type { Store } from "./store.js";
import type { Entity, Space } from "./types.js";
import { CFError } from "./types.js";
import { fold, oneEdit } from "./text.js";
import { isCurrent, oneLine } from "./util.js";

const ID_RE = /^(ent|mem|lnk|spc)_[0-9A-HJKMNP-TV-Z]{26}$/;
export const isId = (s: string) => ID_RE.test(s);

/** Normalises a repo-like string to host/owner/repo. Returns undefined if it isn't repo-like. */
export function repoKey(input: string): string | undefined {
  let s = input.trim().toLowerCase();
  s = s.replace(/^[a-z+]+:\/\//, "").replace(/^git@([^:]+):/, "$1/").replace(/^[^@/]+@/, "");
  s = s.replace(/\/(pull|tree|blob|issues|commit|merge_requests|-)\/.*$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  const parts = s.split("/").filter(Boolean);
  if (parts.length === 2) return `github.com/${parts[0]}/${parts[1]}`;
  if (parts.length >= 3 && parts[0].includes(".")) return parts.join("/");
  return undefined;
}

/** Said in the message itself: many clients show the model only the text. */
export const didYouMean = (suggestions?: string[]) => (suggestions?.length ? ` Did you mean ${suggestions.slice(0, 3).map((s) => `"${oneLine(s).slice(0, 60)}"`).join(" or ")}?` : "");

const lastSegment = (s: string) => s.toLowerCase().replace(/\.git$/, "").split(/[/:]/).filter(Boolean).pop() ?? "";

export interface ResolveOptions {
  handles?: Map<string, string>;
  /** For writes: prefer matches in this space and its ancestors (§7.2). */
  writingSpace?: string;
  /** Entities created earlier in the same call but possibly in a rolled-back view. */
  extra?: Entity[];
}

export type Resolution =
  | { ok: true; entity: Entity }
  | { ok: false; code: "not_found" | "ambiguous"; candidates?: Entity[]; suggestions?: string[] };

/** What a brief's or a dossier's focus resolved to (spec §6.1): an entity or a space. */
export type FocusResolution =
  | { ok: true; entity: Entity; space?: undefined }
  | { ok: true; space: Space; entity?: undefined }
  | { ok: false; code: "not_found" | "ambiguous"; candidates?: Entity[]; suggestions?: string[] };

export class Resolver {
  constructor(private store: Store, private access: Access, private userMe: string) {}

  /** Current entities in readable spaces. */
  visibleEntities(includePast = false): Entity[] {
    return this.store.entities(this.access.readable).filter((e) => includePast || isCurrent(e));
  }

  entity(ref: string, opts: ResolveOptions = {}): Resolution {
    const r = ref.trim();
    // 1. local handle
    if (opts.handles?.has(r)) return this.byId(opts.handles.get(r)!);
    // 2. canonical id
    if (isId(r)) return this.byId(r);
    // 3. me
    if (r.toLowerCase() === "me") return this.byId(this.userMe);

    const all = this.visibleEntities();
    // 4. space-qualified: "space/path:slug-or-label"
    const colon = r.lastIndexOf(":");
    if (colon > 0) {
      const space = this.access.byPath(r.slice(0, colon));
      if (space) {
        if (!this.access.readable.has(space.id)) return { ok: false, code: "not_found" };
        const key = r.slice(colon + 1).toLowerCase();
        const hits = all.filter(
          (e) => e.space === space.id && (e.slug === key || e.label.toLowerCase() === key || e.aliases.some((a) => a.toLowerCase() === key)),
        );
        return this.pick(hits, opts);
      }
    }
    const low = r.toLowerCase();
    // 5. slug
    let hits = all.filter((e) => e.slug === low);
    // 6. label or alias
    if (!hits.length) hits = all.filter((e) => e.label.toLowerCase() === low || e.aliases.some((a) => a.toLowerCase() === low));
    // 7. repo key, then a bare final segment
    if (!hits.length) {
      const key = repoKey(r);
      if (key) hits = all.filter((e) => [e.slug ?? "", e.label, ...e.aliases].some((v) => repoKey(v) === key || v.toLowerCase() === key));
    }
    if (!hits.length && !r.includes(" ")) {
      const seg = lastSegment(r);
      hits = all.filter((e) => e.aliases.some((a) => a.includes("/") && lastSegment(a) === seg));
      if (hits.length > 1) return { ok: false, code: "ambiguous", candidates: hits };
    }
    if (!hits.length) return { ok: false, code: "not_found", suggestions: this.suggest(low, all) };
    return this.pick(hits, opts);
  }

  /**
   * A focus (spec §6.1): "space:<path or id>" tries only spaces; anything else is an entity ref first, and a space
   * only when no entity matches and it is exactly a readable space's path or id. Unreadable spaces are not found.
   */
  focus(ref: string): FocusResolution {
    const r = ref.trim();
    const readableSpace = (p: string) => {
      const s = this.access.byPath(p.trim());
      return s && this.access.readable.has(s.id) ? s : undefined;
    };
    if (/^space:/i.test(r)) {
      const s = readableSpace(r.slice(6));
      return s ? { ok: true, space: s } : { ok: false, code: "not_found", suggestions: [] };
    }
    const e = this.entity(r);
    if (e.ok || e.code === "ambiguous") return e;
    const s = readableSpace(r);
    return s ? { ok: true, space: s } : e;
  }

  /** Like entity(), but throws a CFError. */
  entityOrThrow(ref: string, opts: ResolveOptions = {}): Entity {
    const res = this.entity(ref, opts);
    if (res.ok) return res.entity;
    if (res.code === "ambiguous")
      throw new CFError("ambiguous", `"${ref}" matches more than one entity: ${this.whichOne(res.candidates!)}`, { candidates: res.candidates!.map((e) => this.skeleton(e)) });
    throw new CFError("not_found", `No entity matches "${ref}".${didYouMean(res.suggestions)} Call search to find it by other words.`, { suggestions: res.suggestions ?? [] });
  }

  /** How to pick one of several matches, in words. */
  whichOne(candidates: Entity[]): string {
    return `${candidates.slice(0, 4).map((e) => `${oneLine(e.label).slice(0, 60)} (${this.access.path(e.space)}, ${e.id})`).join(" or ")}. Use the id, or "space/path:name".`;
  }

  skeleton(e: Entity) {
    return { id: e.id, label: e.label, type: e.type, space: this.access.path(e.space), ...(e.slug ? { slug: e.slug } : {}) };
  }

  private byId(id: string): Resolution {
    const e = this.store.get(id) as Entity | undefined;
    if (!e || !id.startsWith("ent_") || !this.access.readable.has(e.space) || !isCurrent(e)) return { ok: false, code: "not_found" };
    return { ok: true, entity: e };
  }

  private pick(hits: Entity[], opts: ResolveOptions): Resolution {
    const unique = [...new Map(hits.map((h) => [h.id, h])).values()];
    if (unique.length === 1) return { ok: true, entity: unique[0] };
    if (unique.length === 0) return { ok: false, code: "not_found" };
    if (opts.writingSpace) {
      const chain = this.access.chain(opts.writingSpace);
      const preferred = unique.filter((e) => chain.includes(e.space));
      if (preferred.length === 1) return { ok: true, entity: preferred[0] };
    }
    return { ok: false, code: "ambiguous", candidates: unique };
  }

  /** Names that look like what was asked for: the same words, words that start alike, or one typing mistake away. Only
   *  from the entities passed in, which this connection can read. */
  private suggest(q: string, all: Entity[]): string[] {
    const split = (s: string) => fold(s).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2);
    const words = split(q);
    if (!words.length) return [];
    const score = (w: string, x: string) => (w === x ? 3 : x.includes(w) || (x.length > 3 && w.includes(x)) ? 2 : w.length > 3 && oneEdit(w, x) ? 1.5 : 0);
    const best = (e: Entity) => Math.max(...[e.label, e.slug ?? "", ...e.aliases].map((n) => {
      const xs = split(n);
      return xs.length ? words.reduce((t, w) => t + Math.max(...xs.map((x) => score(w, x))), 0) / Math.max(words.length, xs.length) : 0;
    }));
    return [...new Set(all.map((e) => ({ e, s: best(e) })).filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || a.e.label.localeCompare(b.e.label)).map((x) => x.e.slug ?? x.e.label))].slice(0, 5);
  }
}
