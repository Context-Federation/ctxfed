import type { Closed } from "../api";
import { list, plural } from "./ui";

/** What stands beside something a plan doesn't have: "Team plan". */
export const planOf = (c: Closed) => { if (c.details?.note) return c.details.note; const p = c.details?.upgrade_to; return p ? `${p.charAt(0).toUpperCase()}${p.slice(1)} plan` : "Not included"; };

/** What goes with something that is deleted, and how much of it the download keeps: "This deletes 4 memories and 1 document. The
 *  download has only the memories." `also`: what has no number. */
export function goes(n: { memories: number; documents: number; skills: number }, also: string[] = []) {
  const other = [...(n.documents ? [plural(n.documents, "document")] : []), ...(n.skills ? [plural(n.skills, "skill")] : []), ...also], all = [...(n.memories ? [plural(n.memories, "memory", "memories")] : []), ...other];
  return all.length ? `This deletes ${list(all)}.${other.length ? " The download has only the memories." : ""}` : "";
}
