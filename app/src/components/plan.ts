import type { Closed } from "../api";

/** What stands beside something a plan doesn't have: "Team plan". */
export const planOf = (c: Closed) => { const p = c.details?.upgrade_to; return p ? `${p.charAt(0).toUpperCase()}${p.slice(1)} plan` : "Not included"; };
