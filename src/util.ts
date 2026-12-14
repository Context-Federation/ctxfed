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

/** One line, no forged headings (§6.1, §8.2). */
export function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim().replace(/^(#+)/, "\\$1");
}

export const normText = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export function cutAtSentence(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
  return (end > max / 3 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "")) + "…";
}
