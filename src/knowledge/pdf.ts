// PDF uploads for the knowledge library (Knowledge Library §4.1, §4.3.7): written to a temporary file as they arrive
// and read by the conversion process, so the server never holds one. Pages without text are kept as "" so page
// numbers stay true. No OCR: a PDF with no text on any page is refused with a clear message.
import { createHash } from "node:crypto";
import { createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type Asker, convert, refuseWhenBusy } from "./convert.js";
import { ReadError } from "./normalise.js";
import type { PdfPages } from "./pdf-text.js";

export interface PdfText extends PdfPages { bytes: number; sha256: string }

/** Reads a PDF from a byte stream: at most `maxBytes`, at most `keepChars` of text. */
export async function readPdf(stream: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>, opts: { maxBytes: number; keepChars: number } & Asker): Promise<PdfText> {
  refuseWhenBusy(opts.who);                                              // before the upload is taken in, not after
  const dir = mkdtempSync(join(tmpdir(), "cf-pdf-"));
  try {
    const path = join(dir, "upload.pdf");
    const hash = createHash("sha256");
    let bytes = 0;
    const meter = new Transform({ transform(chunk: Buffer, _enc, done) {
      bytes += chunk.length;
      if (bytes > opts.maxBytes) { done(new ReadError("limit_exceeded", `The file is larger than ${Math.round(opts.maxBytes / 1048576)} MB.`)); return; }
      hash.update(chunk);
      done(null, chunk);
    } });
    await pipeline(Readable.from(stream, { objectMode: false }), meter, createWriteStream(path, { mode: 0o600 }));
    return { ...await convert({ kind: "pdf", path, keepChars: opts.keepChars }, opts), bytes, sha256: `sha256:${hash.digest("hex")}` };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
