# Retrieval and storage quality

How `search` finds things, how writes handle duplicates and collisions, and how we measure it.
Ranking is not normative in the spec; this is what this server does.

## Search (`src/search.ts`, `src/text.ts`)

- **Words:** text is lowercased and accents are removed (`Kraków` = `Krakow`, `Grünerløkka` = `Grunerlokka`), split on
  anything that isn't a letter or digit (any script), stop words dropped, light stemming (plurals, -ing, -ed, -ies,
  final e: "live", "lived", "living" all match).
- **Score per query word:** 1 for the word, 0.6 for a one-letter typo of a word of 5+ letters ("vegeterian"),
  0.5 for a related word from a small table ("wife" finds "partner", "dietary" finds "vegetarian").
- **Memories** also match their subject's name, aliases and description at half weight.
- **Bonuses:** +10 when the query is exactly an entity's name, slug, alias or repo; +1 when the query asks for a kind
  ("status", "decisions", "rules", "next"); +3 for decisions on "why…" questions; +2 / +1 for the focus entity / its space.
- **Ties:** the most recently updated record wins, then id (stable).
- Ended records only with `include_past`; records in spaces the connection wasn't granted are counted in `hidden`, never shown.

## Storage (`src/write.ts`)

- **Exact duplicates** (same kind, subject, scope and text, ignoring case and spacing) are merged: no new memory, the
  new source is added to the existing one, reported in `merged` (spec §7.3).
- **Near-duplicates** (same space, kind and main subject, ≥ 60% of words shared) are saved, with a warning naming the
  existing memory and suggesting `supersedes`. They also show under Needs you, Tidy up ("These say nearly the same"),
  where keeping one ends the other (kept in history, `replaced_by` extension) and "Keep both" hides the pair.
- **Slots:** status, handoff and keyed facts hold one current value per subject; a new one ends the old (`slot_replaced`).
- **Collisions:** each `remember` call runs in one SQLite transaction, so parallel writes are serialized: ten identical
  writes give one memory with ten sources; five status updates leave one current status.
- **Timestamps:** `created_at` and `updated_at` are ISO 8601 UTC. A merge bumps `updated_at`, never `created_at`. Ending
  sets `valid_to`; nothing is deleted unless a person deletes it.

## The benchmark (`test/retrieval.test.ts`)

A seeded store (20 entities, ~60 memories, ended items, a shared space) and 49 real-style questions covering
paraphrases, inflections, related words, typos, accents, aliases, decision questions, past items, spaces and focus.
CI fails below recall@5 0.95, recall@1 0.80, MRR 0.85.

| | recall@1 | recall@5 | MRR |
|---|---|---|---|
| Before (24 Nov) | 0.59 | 0.80 | 0.68 |
| Now | 0.84 | 1.00 | 0.91 |

The questions were written alongside the changes, so the numbers flatter us; add a question whenever real use finds a miss.
