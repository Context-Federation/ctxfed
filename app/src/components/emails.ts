/** An address the server takes; not the brackets, quotes or names a mail app copies along, which could never match anyone. */
const EMAIL = /^[^@\s<>()",;:]+@[^@\s<>()",;:]+\.[^@\s<>()",;:.]+$/;
const ENTRY = /"[^"\n]*"\s*<[^<>\n]*>|[^,;<\n]*<[^<>\n]*>|[^,;\n]+/g;

/** The addresses in what somebody typed or pasted: one per line, or with commas, also as `Ana Vega <ana@example.com>`.
 *  `wrong`: what isn't one, the way it was written, so they can find it. `mine`: their own, left out. */
export function readEmails(text: string, mine?: string | null): { to: string[]; wrong: string[] } {
  const to = new Set<string>(), wrong: string[] = [];
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const bad: string[] = []; let good = 0;
    const add = (one: string) => { const e = one.toLowerCase(); if (!EMAIL.test(e)) return false; good++; if (e !== mine?.toLowerCase()) to.add(e); return true; };
    for (const entry of (line.match(ENTRY) ?? []).map((x) => x.trim()).filter(Boolean)) {
      const inside = /<([^<>]*)>$/.exec(entry)?.[1], words = entry.split(/\s+/);
      if (add((inside ?? entry).replace(/^\s*mailto:/i, "").trim())) continue;
      if (inside === undefined && words.length > 1 && words.every((w) => EMAIL.test(w))) words.forEach(add); else bad.push(entry);
    }
    // "ana@example,com" is one mistake, not two.
    if (bad.length || !good) wrong.push(...(good ? bad : [line]));
  }
  return { to: [...to], wrong };
}
/** What to say about them, naming each. */
export const checkEmails = (wrong: string[]) => `Check ${wrong.slice(0, 3).map((w) => `"${w.length > 60 ? `${w.slice(0, 57)}…` : w}"`).join(", ")}: an email address looks like name@example.com.`;
