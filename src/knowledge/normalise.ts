// Knowledge Library §4.1 and §4.2: normalised text (Markdown, UTF-8, NFC, \n line ends, no control characters but \n
// and \t, no invisible formatting characters) and secret redaction, before anything is chunked or stored.
//
// Originals are read as a stream: bytes are hashed as they arrive (the upload profile's version is the SHA-256 of the
// original) and only up to a bounded amount of normalised text is kept, so a large file never sits in memory whole.
import { createHash } from "node:crypto";
import { redactText } from "../library/redact.js";
import type { Asker } from "./convert.js";

// Zero-width characters, bidirectional marks and overrides, the word joiner, the BOM, and Unicode tag characters.
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿؜᠎]|\uDB40[\uDC00-\uDC7F]/g;
// C0 and C1 controls other than \t and \n (\r is turned into \n first).
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

// More than 30 combining marks in a row (no language has them): NFC sorts such a run in time squared, so it is broken up
// with U+034F as Unicode's Stream-Safe Text Format says (UAX #15, section 13). The marks stay.
const MARKS = /[^\P{M}\u034F]{31,}/gu;
const streamSafe = (s: string) => s.replace(MARKS, (run) => { const m = [...run]; let out = ""; for (let i = 0; i < m.length; i += 30) out += (i ? "\u034F" : "") + m.slice(i, i + 30).join(""); return out; });

export interface Normalised { text: string; invisible_removed: number }

/** Normalises one complete piece of text (§4.1). Deterministic. */
export function normalise(s: string): Normalised {
  let invisible = 0;
  const text = streamSafe(s.replace(/\r\n?/g, "\n")).normalize("NFC")
    .replace(INVISIBLE, () => { invisible++; return ""; })
    .replace(CONTROL, "");
  return { text, invisible_removed: invisible };
}

export type MediaType = "text/markdown" | "text/plain" | "text/html" | "application/pdf";

const BY_EXT: Record<string, MediaType> = { md: "text/markdown", markdown: "text/markdown", mdx: "text/markdown", txt: "text/plain", text: "text/plain",
  html: "text/html", htm: "text/html", xhtml: "text/html", pdf: "application/pdf" };
const BY_TYPE: Record<string, MediaType> = { "text/markdown": "text/markdown", "text/x-markdown": "text/markdown", "text/plain": "text/plain",
  "text/html": "text/html", "application/xhtml+xml": "text/html", "application/pdf": "application/pdf" };

/** The media type of an upload from its file name, else its declared type; undefined when it isn't supported. */
export function mediaType(name: string, declared?: string): MediaType | undefined {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1].toLowerCase();
  if (ext && BY_EXT[ext]) return BY_EXT[ext];
  return BY_TYPE[(declared ?? "").split(";")[0].trim().toLowerCase()];
}

/** Why a file can't be added, in words a person can act on. */
export function unsupportedMessage(name: string): string {
  if (/\.(docx?|pptx?|xlsx?|odt|odp|ods|rtf|pages|key|numbers)$/i.test(name))
    return "Word, PowerPoint, Excel and other office files aren't read yet. Save it as PDF (or Markdown), then add that.";
  return "Only Markdown (.md), plain text (.txt), HTML (.html) and PDF (.pdf) files can be added.";
}

export class ReadError extends Error {
  constructor(readonly code: "limit_exceeded" | "conversion_failed" | "too_slow", message: string) { super(message); }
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
    if (buf.includes(0)) throw new ReadError("conversion_failed", "This looks like a binary file. Only Markdown, plain text, HTML and PDF files can be added.");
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

export interface ReadOriginal extends ReadText {
  /** For a PDF: one text per page ("" for a page without text); `text` is then empty. */
  pages?: string[];
}

/**
 * Reads an upload of a supported media type (§4.1): Markdown and text as they are, HTML converted to Markdown, PDF as
 * its text layer page by page. PDF and HTML are converted in a process of their own (convert.ts). Throws ReadError with a
 * message for people, or a CFError (rate_limited) when too many files are waiting.
 */
export async function readOriginal(mime: MediaType, stream: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>, opts: { maxBytes: number; keepChars: number } & Asker): Promise<ReadOriginal> {
  if (mime === "application/pdf") {
    const { readPdf } = await import("./pdf.js");
    const p = await readPdf(stream, opts);
    return { text: "", pages: p.pages, cut: p.cut, bytes: p.bytes, sha256: p.sha256, invisible_removed: 0 };
  }
  if (mime === "text/html") {
    // The page's source is kept up to 4 times the text limit: markup is mostly tags.
    const r = await readText(stream, { maxBytes: opts.maxBytes, keepChars: opts.keepChars * 4 });
    const { convert } = await import("./convert.js");
    const c = await convert({ kind: "html", text: r.text, keepChars: opts.keepChars }, opts);
    return { ...r, text: c.text, cut: r.cut || c.cut, invisible_removed: r.invisible_removed + c.invisible_removed };
  }
  return readText(stream, opts);
}
