// Knowledge Library §4.3: chunks are contiguous and complete, start at headings of level 1 to 3, fit the token limit,
// and carry a hash of their whitespace-collapsed text so citations survive re-syncs. Deterministic.
import { createHash } from "node:crypto";

export interface Chunk {
  anchor: string;
  heading_path: string[];
  /** Code point offsets into the normalised text. */
  start: number;
  end: number;
  hash: string;
  tokens: number;
  text: string;
}

const HEADING = /^(#{1,3})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE = /^[ \t]{0,3}(```|~~~)/;

/** "sha256:" + the first 16 hex of the SHA-256 of the text with whitespace runs collapsed and trimmed (§4.3.5). */
export function chunkHash(text: string): string {
  return `sha256:${createHash("sha256").update(text.replace(/\s+/g, " ").trim(), "utf8").digest("hex").slice(0, 16)}`;
}

const codePoints = (s: string) => { let n = 0; for (const _ of s) n++; return n; };

interface Line { start: number; end: number; text: string; heading?: { level: number; title: string }; fence: boolean; inFence: boolean }

function lines(text: string): Line[] {
  const out: Line[] = [];
  let pos = 0, inFence = false, fenceMark = "";
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? text.length : nl + 1;
    const t = text.slice(pos, nl === -1 ? text.length : nl);
    const f = FENCE.exec(t);
    let heading: Line["heading"];
    let fence = false;
    if (f && (!inFence || f[1] === fenceMark)) { fence = true; if (inFence) inFence = false; else { inFence = true; fenceMark = f[1]; } }
    else if (!inFence) { const h = HEADING.exec(t); if (h) heading = { level: h[1].length, title: h[2].trim() }; }
    out.push({ start: pos, end, text: t, heading, fence, inFence: inFence && !fence });
    pos = end;
  }
  return out;
}

/** Splits normalised text into chunks of at most `maxTokens` (chars/4 estimator). */
export function chunkText(text: string, maxTokens = 800): Chunk[] {
  const maxChars = maxTokens * 4;
  const ls = lines(text);
  // Section starts: every heading line, plus 0. A section with nothing but whitespace after its heading (or before the
  // first heading) joins the next one (§4.3, item 2).
  const starts: number[] = [];
  for (let i = 0; i < ls.length; i++) if (i === 0 || ls[i].heading) starts.push(i);
  const keep: number[] = [];
  for (let k = 0; k < starts.length; k++) {
    const from = starts[k], to = k + 1 < starts.length ? starts[k + 1] : ls.length;
    const empty = ls.slice(from, to).every((l) => !!l.heading || !l.text.trim());
    if (empty && k + 1 < starts.length) { starts[k + 1] = from; continue; }   // join the next section
    keep.push(from);
  }
  // Fenced code ranges (UTF-16 offsets), to avoid cutting inside one.
  const fences: [number, number][] = [];
  { let open = -1; for (const l of ls) { if (l.fence) { if (open === -1) open = l.start; else { fences.push([open, l.end]); open = -1; } } } if (open !== -1) fences.push([open, text.length]); }
  const inFence = (p: number) => fences.some(([a, b]) => p > a && p < b);

  const pieces: { start: number; end: number }[] = [];
  for (let k = 0; k < keep.length; k++) {
    const s = ls[keep[k]].start;
    const e = k + 1 < keep.length ? ls[keep[k + 1]].start : text.length;
    let p = s;
    while (e - p > maxChars) {
      const cut = cutPoint(text, p, Math.min(e, p + maxChars), maxChars, inFence);
      pieces.push({ start: p, end: cut });
      p = cut;
    }
    if (e > p || pieces.length === 0) pieces.push({ start: p, end: e });
  }

  // Heading path: the stack of headings at the chunk's first content line (or its end, for a chunk of headings only).
  const out: Chunk[] = [];
  let stack: { level: number; title: string }[] = [];
  let li = 0, cpAt = 0;
  for (const [i, pc] of pieces.entries()) {
    // A chunk that starts inside a line (a long line was split) starts with content.
    let path: string[] | undefined = li > 0 && ls[li - 1].end > pc.start ? stack.map((h) => h.title) : undefined;
    for (; li < ls.length && ls[li].start < pc.end; li++) {
      const l = ls[li];
      if (l.heading) { stack = stack.filter((h) => h.level < l.heading!.level); stack.push(l.heading); }
      else if (!path && l.text.trim()) path = stack.map((h) => h.title);
    }
    const t = text.slice(pc.start, pc.end);
    const n = codePoints(t);
    out.push({ anchor: `c${i + 1}`, heading_path: path ?? stack.map((h) => h.title), start: cpAt, end: cpAt + n, hash: chunkHash(t),
               tokens: Math.ceil(n / 4), text: t });
    cpAt += n;
  }
  return out;
}

/** The latest boundary in (from, to] that fits, preferring a blank line, a list item, a sentence end, a line end,
 *  whitespace (§4.3, item 3); never inside a fenced code block when another boundary exists. */
function cutPoint(text: string, from: number, to: number, maxChars: number, inFence: (p: number) => boolean): number {
  const window = text.slice(from, to);
  const min = Math.floor(maxChars / 2);
  const finders: ((w: string) => number[])[] = [
    (w) => [...w.matchAll(/\n[ \t]*\n/g)].map((m) => m.index! + m[0].length),
    (w) => [...w.matchAll(/\n(?=[ \t]*(?:[-*+]|\d+[.)])[ \t])/g)].map((m) => m.index! + 1),
    (w) => [...w.matchAll(/[.!?]["')\]]*[ \t\n]+/g)].map((m) => m.index! + m[0].length),
    (w) => [...w.matchAll(/\n/g)].map((m) => m.index! + 1),
    (w) => [...w.matchAll(/\s+/g)].map((m) => m.index! + m[0].length),
  ];
  const ok = (rel: number) => rel > 0 && rel < window.length + 1 && !isLowSurrogateAt(text, from + rel);
  for (const allowFence of [false, true]) {
    for (const minimum of [min, 1]) {
      for (const f of finders) {
        const c = f(window).filter((r) => r >= minimum && ok(r) && (allowFence || !inFence(from + r)));
        if (c.length) return from + c[c.length - 1];
      }
    }
  }
  let hard = to;
  if (isLowSurrogateAt(text, hard)) hard--;
  return hard > from ? hard : to;
}

const isLowSurrogateAt = (s: string, i: number) => { const c = s.charCodeAt(i); return c >= 0xdc00 && c <= 0xdfff; };
