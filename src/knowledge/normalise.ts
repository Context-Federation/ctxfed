// Knowledge Library §4.1 and §4.2: normalised text (Markdown, UTF-8, NFC, \n line ends, no control characters but \n
// and \t, no invisible formatting characters) and secret redaction, before anything is chunked or stored.
//
// Originals are read as a stream: bytes are hashed as they arrive (the upload profile's version is the SHA-256 of the
// original) and only up to a bounded amount of normalised text is kept, so a large file never sits in memory whole.
import { createHash } from "node:crypto";
import { redactText } from "../library/redact.js";

// Zero-width characters, bidirectional marks and overrides, the word joiner, the BOM, and Unicode tag characters.
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿؜᠎]|\uDB40[\uDC00-\uDC7F]/g;
// C0 and C1 controls other than \t and \n (\r is turned into \n first).
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

export interface Normalised { text: string; invisible_removed: number }

/** Normalises one complete piece of text (§4.1). Deterministic. */
export function normalise(s: string): Normalised {
  let invisible = 0;
  const text = s.replace(/\r\n?/g, "\n").normalize("NFC")
    .replace(INVISIBLE, () => { invisible++; return ""; })
    .replace(CONTROL, "");
  return { text, invisible_removed: invisible };
}

/** Media types whose text is kept as is (after normalisation). HTML, PDF and Office files are not converted yet. */
const TEXT_TYPES = new Set(["text/markdown", "text/x-markdown", "text/plain"]);
const TEXT_EXT = /\.(md|markdown|mdx|txt|text)$/i;

/** The media type of an upload from its declared type and file name, or undefined when it isn't supported. */
export function mediaType(name: string, declared?: string): "text/markdown" | "text/plain" | undefined {
  const d = (declared ?? "").split(";")[0].trim().toLowerCase();
  if (/\.(md|markdown|mdx)$/i.test(name) || d === "text/markdown" || d === "text/x-markdown") return "text/markdown";
  if (/\.(txt|text)$/i.test(name) || d === "text/plain") return "text/plain";
  if (!TEXT_EXT.test(name) && TEXT_TYPES.has(d)) return d === "text/plain" ? "text/plain" : "text/markdown";
  return undefined;
}

export class ReadError extends Error {
  constructor(readonly code: "limit_exceeded" | "conversion_failed", message: string) { super(message); }
}

export interface ReadText {
  /** Normalised text, at most `keepChars` code units (more was read but not kept when `cut` is true). */
  text: string;
  cut: boolean;
  bytes: number;
  /** "sha256:" + hex of the original bytes. */
  sha256: string;
  invisible_removed: number;
}

/**
 * Reads an original from a byte stream: decodes UTF-8, normalises line by line, hashes every byte, refuses more than
 * `maxBytes`, and keeps at most `keepChars` of normalised text. Binary content (a NUL byte) is refused.
 */
export async function readText(stream: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>, opts: { maxBytes: number; keepChars: number }): Promise<ReadText> {
  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8");
  let bytes = 0, kept = "", carry = "", cut = false, invisible = 0;
  const take = (piece: string, final: boolean) => {
    let s = carry + piece;
    // Keep the last partial line for the next piece, so \r\n pairs and combining sequences are never split
    // (unless a single line is very long, when it is normalised as it is).
    if (!final) {
      const nl = s.lastIndexOf("\n");
      if (nl === -1 && s.length < 65536) { carry = s; return; }
      const at = nl === -1 ? s.length : nl + 1;
      carry = s.slice(at); s = s.slice(0, at);
    } else carry = "";
    if (cut) return;
    const n = normalise(s);
    invisible += n.invisible_removed;
    kept += n.text;
    if (kept.length > opts.keepChars) { kept = kept.slice(0, opts.keepChars); cut = true; }
  };
  for await (const c of stream) {
    const buf = typeof c === "string" ? Buffer.from(c, "utf8") : c;
    bytes += buf.length;
    if (bytes > opts.maxBytes) throw new ReadError("limit_exceeded", `The file is larger than ${Math.round(opts.maxBytes / 1048576)} MB.`);
    if (buf.includes(0)) throw new ReadError("conversion_failed", "This looks like a binary file. Only Markdown and plain text can be added so far.");
    hash.update(buf);
    take(decoder.decode(buf, { stream: true }), false);
  }
  take(decoder.decode(), true);
  return { text: kept, cut, bytes, sha256: `sha256:${hash.digest("hex")}`, invisible_removed: invisible };
}

/** Replaces secrets with [REDACTED:<kind>:<hash8>] (§4.2), returning how many and of which kinds. */
export function redact(text: string): { text: string; redactions: number; kinds: string[] } {
  const r = redactText(text);
  if (!r.count) return { text, redactions: 0, kinds: [] };
  const before = new Set(text.match(/\[REDACTED:[a-z_]+:[0-9a-f]{8}\]/g) ?? []);
  const kinds = new Set<string>();
  for (const m of r.text.matchAll(/\[REDACTED:([a-z_]+):[0-9a-f]{8}\]/g)) if (!before.has(m[0])) kinds.add(m[1]);
  return { text: r.text, redactions: r.count, kinds: [...kinds].sort() };
}

export const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
