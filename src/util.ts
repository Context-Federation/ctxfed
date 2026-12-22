import { monotonicFactory } from "ulid";

const ulid = monotonicFactory();
export const newId = (prefix: "ent" | "mem" | "lnk" | "spc" | "mov" | "rvg" | "skl") => `${prefix}_${ulid()}`;

/** Injectable clock, so fixtures and tests can pin "now". */
export const clock = { now: () => new Date() };
export const nowIso = () => clock.now().toISOString();

export function isCurrent(r: { valid_to?: string | null; valid_from?: string | null }, at = clock.now()) {
  if (r.valid_to && new Date(r.valid_to) <= at) return false;
  if (r.valid_from && new Date(r.valid_from) > at) return false;
  return true;
}

/** The chars/4 estimator (§6.3): Unicode code points / 4, rounded up. */
export const estimateTokens = (s: string) => Math.ceil([...s].length / 4);

// Characters nobody sees: controls other than white space, zero-width and directional marks and overrides, tag characters
// (the same set as the knowledge library's normaliser). They can hide words from the person confirming a text, or show
// it in another order than the one an AI tool reads (spec §8.2).
const UNSEEN = /[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u061C\u180E]|\uDB40[\uDC00-\uDC7F]/g;
export const stripUnseen = (s: string) => s.replace(UNSEEN, "");

/** One line, no forged headings, nothing invisible (§6.1, §8.2). */
export function oneLine(s: string): string {
  return stripUnseen(s).replace(/\s+/g, " ").trim().replace(/^(#+)/, "\\$1");
}

export const normText = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export function cutAtSentence(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
  return (end > max / 3 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "")) + "…";
}
