// What people call a shared space, and the short name its paths, links and AI tools use. The typed name is free, so more
// than one space can carry it and anyone can pick any words; the short name is unique. Wherever a person decides something
// by a space's name (where to move things, what to join, what a tool may use), `spaceWords` is what they read.
import type { Space } from "./types.js";
import { fold } from "./text.js";

const LETTERS: Record<string, string> = { ß: "ss", æ: "ae", œ: "oe", ø: "o", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" };
const latin = (s: string) => fold(s).replace(/[ßæœøłđðþı]/g, (c) => LETTERS[c]);
/** Only its letters and digits, for comparing: "Apollo Labs" → "apollolabs". */
export const bare = (s: string) => latin(s).replace(/[^\p{L}\p{N}]+/gu, "");

export const SHORT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The short name made from the one a person typed: "Apollo Labs" → "apollo-labs"; "" when nothing in it can be used. The
 *  web app shows the same while they type (app/src/components/slug.ts). */
export const shortName = (name: string) => latin(name).replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
/** A name as typed, on one line and without characters nobody sees. */
export const typedName = (name: string) => [...name.replace(/[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]+/gu, " ").trim()].slice(0, 60).join("").trim();

/** The app's own words for somewhere that isn't shared, or isn't one space. */
const OURS = new Set(["personal", "personalspace", "mypersonalspace", "yourpersonalspace", "onlyyou", "onlyme", "you", "me", "ownspace", "myownspace", "yourownspace", "everything", "allspaces", "newspace", "newsharedspace"]);
export const isOurs = (name: string) => OURS.has(bare(name));

/** Why a shared space can't be called this, or null. */
export function nameRefusal(name: string): string | null {
  if (!name) return "Give it a name.";
  if (name.includes("/")) return "Leave the / out of the name: it stands for a space inside another one.";
  if (name.startsWith("~")) return "Start the name with a letter or a digit.";
  if (!/[\p{L}\p{N}]/u.test(name)) return "Use letters or digits in the name.";
  return isOurs(name) ? `The app itself says "${name}" for something else. Choose another name.` : null;
}

/** Whether a name tells the space apart by itself: it is what its short name says, letter for letter. */
function clear(name: string, slug: string): boolean {
  if (nameRefusal(name) || shortName(name) !== slug || /\([a-z0-9-]+\)$/.test(name)) return false;
  const b = bare(name), s = slug.replaceAll("-", "");
  return b === s || (slug.length > 35 && b.startsWith(s));
}

/** A space's name for people: "Apollo Labs", or "novapay (novapay-2)" when another space could go by the same name. */
export function spaceWords(s: Pick<Space, "name" | "slug" | "kind">): string {
  if (s.kind !== "shared") return s.name;
  const name = typedName(s.name);
  return clear(name, s.slug) ? name : name ? `${name} (${s.slug})` : s.slug;
}

/** The same among spaces that are all somebody's own: the short name only where the typed ones don't tell them apart. */
export function ownWords(all: Pick<Space, "name" | "slug" | "kind">[]): typeof spaceWords {
  const times = new Map<string, number>(), key = (s: { name: string }) => bare(typedName(s.name));
  for (const s of all) times.set(key(s), (times.get(key(s)) ?? 0) + 1);
  return (s) => { const name = typedName(s.name); return times.get(key(s)) === 1 && !nameRefusal(name) && /^[ -~]+$/.test(latin(name)) && !/\([^)]*\)$/.test(name) ? name : spaceWords(s); };
}

/** Paths in the order of the tree: a space, then the ones inside it. As text, "novapay-2" would come between the two. */
export function byPlace(a: string, b: string): number {
  const x = a.split("/"), y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) { const c = Number(!x[i].startsWith("~")) - Number(!y[i].startsWith("~")) || x[i].localeCompare(y[i]); if (c) return c; }
  return x.length - y.length;
}
