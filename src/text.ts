// Text matching for search and duplicate detection. Deterministic and dependency-free: accent folding, Unicode words,
// light stemming, a small table of related words, one-edit typo tolerance and token similarity.

const STOP = new Set(
  ("a an and are as at be by did do does for from how i in is it me my of on or our the this to was we what when where which who why with " +
   "you your about has have had will would can could should not no yes that these those there their they them its into than then so just").split(" "),
);

/** Lowercase, accents removed ("Artiștilor" → "artistilor"), so names match however they're typed. */
export function fold(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
}

/**
 * Light English stemming: plurals, -ing, -ed, -ies. Conservative on purpose: "engine" must not match "engineering",
 * so only common inflections are removed, and only when enough of the word remains.
 */
export function stem(w: string): string {
  return dropE(suffix(w));
}
function suffix(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 5 && w.endsWith("ing")) { const b = w.slice(0, -3); return /([^aeiou])\1$/.test(b) && !/(ll|ss|ff|zz)$/.test(b) ? b.slice(0, -1) : b; }
  if (w.length > 4 && w.endsWith("ed") && !w.endsWith("eed")) { const b = w.slice(0, -2); return /([^aeiou])\1$/.test(b) && !/(ll|ss|ff|zz)$/.test(b) ? b.slice(0, -1) : b; }
  if (w.length > 4 && w.endsWith("es") && /(sh|ch|x|z|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) return w.slice(0, -1);
  return w;
}
// "live", "lived" and "living" all become "liv"; "nurse" and "nursing" become "nurs".
const dropE = (w: string) => (w.length >= 4 && w.endsWith("e") && !w.endsWith("ee") ? w.slice(0, -1) : w);

/** Words in a text: folded, split on anything that isn't a letter or digit, stop words dropped, stemmed. */
export function tokens(s: string): string[] {
  return fold(s).replace(/['’]s\b/g, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w && !(w.length === 1 && /\p{L}/u.test(w)) && !STOP.has(w)).map(stem);
}

// Related words: a query for one finds memories that use another. Kept small and personal-context oriented.
const GROUPS = [
  "food eat eating diet dietary vegetarian vegan meat fish cook cooking meal dinner lunch breakfast recipe allergy allergic",
  "partner wife husband spouse girlfriend boyfriend fiance fiancee married",
  "brother sister sibling",
  "parent father dad mother mom mum",
  "child son daughter kid",
  "job work employer company colleague office career role position",
  "gift present birthday christmas",
  "trip travel vacation holiday flight hotel",
  "doctor health medical medicine",
  "music song band concert playlist",
  "code coding programming language developer",
  "money budget cost price expensive cheap",
];
const RELATED = new Map<string, Set<string>>();
for (const g of GROUPS) {
  const words = g.split(" ").map(stem);
  for (const w of words) RELATED.set(w, new Set([...(RELATED.get(w) ?? []), ...words.filter((x) => x !== w)]));
}
export const related = (token: string): Set<string> => RELATED.get(token) ?? new Set();

/** True when a and b differ by at most one edit (insert, delete, substitute, or swap of neighbours). */
export function oneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i++;
  if (la === lb) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** How alike two texts are, 0 to 1: shared words over all words (Jaccard), after folding and stemming. */
export const similarity = (a: string, b: string) => overlap(new Set(tokens(a)), new Set(tokens(b)));
/** The same for words that were taken apart before: for comparing one text with many. */
export function overlap(x: Set<string>, y: Set<string>): number {
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const t of x) if (y.has(t)) both++;
  return both / (x.size + y.size - both);
}
