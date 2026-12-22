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
// it in another order than the one an AI tool reads (spec §8.2). One zero-width joiner or non-joiner between two letters
// or emoji stays: Persian, Hindi and emoji such as a woman at a laptop are written with them, and one can't carry a text.
const UNSEEN = /(?!(?<=(?!\p{ASCII})[\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}])[\u200C\u200D](?!\p{ASCII})[\p{L}\p{Extended_Pictographic}])[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u061C\u180E\u{E0000}-\u{E007F}]/gu;
export const stripUnseen = (s: string) => s.replace(UNSEEN, "");

/** One line, no forged headings, nothing invisible (§6.1, §8.2). */
export function oneLine(s: string): string {
  return stripUnseen(s).replace(/\s+/g, " ").trim().replace(/^(#+)/, "\\$1");
}

export const normText = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

interface Said { space: string; kind: string; text: string }
/** Finds memories of the same space and kind with the same words (§7.3). A text is only read in full, once, when another begins the same way. */
export function sameWords<T extends Said>(all: Iterable<T>): (m: Said) => T[] {
  const key = (m: Said) => `${m.space}|${m.kind}|${normText(m.text.slice(0, 200)).slice(0, 40)}`;
  const group = (xs: Iterable<T>, by: (m: T) => string) => { const g = new Map<string, T[]>(); for (const m of xs) { const k = by(m), there = g.get(k); if (there) there.push(m); else g.set(k, [m]); } return g; };
  const starts = group(all, key), whole = new Map<string, Map<string, T[]>>();
  return (m) => {
    const k = key(m), there = starts.get(k);
    if (!there) return [];
    let words = whole.get(k); if (!words) whole.set(k, words = group(there, (o) => normText(o.text)));
    return words.get(normText(m.text)) ?? [];
  };
}

export function cutAtSentence(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
  return (end > max / 3 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "")) + "…";
}

/** The address of a server that is about to be sent a key: https, or plain http on this computer only. */
export function serverUrl(address: string): URL {
  let url: URL;
  try { url = new URL(address); } catch { throw new Error(`${address} isn't a full address. It looks like https://app.example.com.`); }
  const here = /^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname);
  if (url.protocol === "https:" || (url.protocol === "http:" && here)) return url;
  if (url.protocol === "http:") throw new Error(`${url.origin} isn't encrypted: anyone on the way could read your key and what you send. Use https://${url.host}. Plain http works only for a server on this computer (localhost).`);
  throw new Error(`${address} isn't a web address. It starts with https://.`);
}
