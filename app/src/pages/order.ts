/** The order of a list while a person works in it. Saving, ending and undoing never move the rows around: what is new comes
 *  first, one that takes the place of another stands where that one stood, and what comes back finds its old place. */
export interface Order { all: string[]; there: Set<string> }
export function keepOrder(before: Order | null, ids: string[]): Order {
  const there = new Set(ids);
  if (!before) return { all: ids, there };
  const known = new Set(before.all), added = ids.filter((id) => !known.has(id)), gone = [...before.there].filter((id) => !there.has(id));
  const all = added.length === 1 && gone.length === 1 ? before.all.map((id) => (id === gone[0] ? added[0] : id)) : [...added, ...before.all];
  return { all, there };
}
