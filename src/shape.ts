// What a stored record may hold, whoever writes it: an AI tool (remember, §5.4.4) or a file (import, §11.1). Every page
// and every tool reads these fields without asking again, so nothing of another type is ever stored.
import { LIMITS, type Source } from "./types.js";

export const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
export const optStr = (v: unknown, max: number) => v === undefined || v === null || str(v, max);
export const plain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A date as text, or none. */
export const when = (v: unknown) => v === undefined || v === null || (str(v, 40) && !Number.isNaN(Date.parse(v)));

/** All sources of one record together, in characters: saving it again from yet another place adds no more than this. */
const MAX_SOURCES = 8000;
export const roomForSources = (all: Source[]) => all.length <= 50 && JSON.stringify(all).length <= MAX_SOURCES;

/** Why this can't be where something came from; undefined when it can. */
export function sourceProblem(s: unknown): string | undefined {
  if (!plain(s) || !str(s.kind, 100) || !["locator", "note", "id"].every((k) => s[k] === undefined || typeof s[k] === "string")) return "a source is an object with a kind, and text for locator, note and id";
  if (JSON.stringify(s).length > LIMITS.max_source_chars) return `source is longer than ${LIMITS.max_source_chars} characters: name where it came from, and don't copy it in`;
  return undefined;
}
