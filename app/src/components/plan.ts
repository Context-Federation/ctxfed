import type { Closed } from "../api";
import { list, plural } from "./ui";

/** What stands beside something a plan doesn't have: "Team plan". */
export const planOf = (c: Closed) => { if (c.details?.note) return c.details.note; const p = c.details?.upgrade_to; return p ? `${p.charAt(0).toUpperCase()}${p.slice(1)} plan` : "Not included"; };

/** What goes with something that is deleted: "This deletes 4 memories and 1 document." `also`: what has no number. */
export function goes(n: { memories: number; documents: number; skills: number }, also: string[] = []) {
  const all = [...(n.memories ? [plural(n.memories, "memory", "memories")] : []), ...(n.documents ? [plural(n.documents, "document")] : []), ...(n.skills ? [plural(n.skills, "skill")] : []), ...also];
  return all.length ? `This deletes ${list(all)}.` : "";
}
