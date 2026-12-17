// PDF text for the knowledge library (Knowledge Library §4.1, §4.3.7): the text layer, page by page, with pages without
// text kept as "" so page numbers stay true. No OCR: a PDF with no text on any page is refused with a clear message.
//
// The reader is unpdf (MIT; a serverless build of Mozilla's pdf.js, no dependencies), imported only when a PDF arrives,
// so servers that never see one never load it. Memory stays bounded: the original is read as a stream up to the size
// limit (a PDF needs random access, so it is held once, as bytes), pages are read one at a time and released, and text
// stops being collected at the document limit. Nothing is rendered or run (pdf.js 5 no longer compiles fonts to code),
// and nothing the file links to is fetched.
import { createHash } from "node:crypto";
import { ReadError } from "./normalise.js";

export interface PdfText {
  /** One text per page, "" for a page without a text layer. Pages after the text limit are left out (`cut`). */
  pages: string[];
  total_pages: number;
  without_text: number;
  cut: boolean;
  bytes: number;
  sha256: string;
}

const MAX_PAGES = 5000;
const MAX_SECONDS = 120;

/** Reads a PDF from a byte stream: at most `maxBytes`, at most `keepChars` of text. */
export async function readPdf(stream: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>, opts: { maxBytes: number; keepChars: number }): Promise<PdfText> {
  const hash = createHash("sha256");
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const c of stream) {
    const buf = typeof c === "string" ? Buffer.from(c, "utf8") : Buffer.from(c.buffer, c.byteOffset, c.byteLength);
    bytes += buf.length;
    if (bytes > opts.maxBytes) throw new ReadError("limit_exceeded", `The file is larger than ${Math.round(opts.maxBytes / 1048576)} MB.`);
    hash.update(buf);
    parts.push(Buffer.from(buf));
  }
  const data = Buffer.concat(parts);
  parts.length = 0;
  if (data.subarray(0, 1024).indexOf("%PDF-") === -1) throw new ReadError("conversion_failed", "This file doesn't look like a PDF.");
  const sha256 = `sha256:${hash.digest("hex")}`;

  let unpdf: typeof import("unpdf");
  try { unpdf = await import("unpdf"); }
  catch { throw new ReadError("conversion_failed", "PDF files can't be read on this server (the PDF reader isn't installed)."); }

  type Doc = Awaited<ReturnType<typeof unpdf.getDocumentProxy>>;
  let doc: Doc | undefined;
  try {
    doc = await unpdf.getDocumentProxy(new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      { disableFontFace: true, useSystemFonts: false, stopAtErrors: false, verbosity: 0 });
  } catch (e) {
    const name = (e as { name?: string }).name ?? "";
    if (name === "PasswordException") throw new ReadError("conversion_failed", "This PDF is protected with a password. Save a copy without one, then add it.");
    throw new ReadError("conversion_failed", "This PDF couldn't be read: the file looks damaged.");
  }
  const started = Date.now();
  const pages: string[] = [];
  let chars = 0, without = 0, cut = false;
  const total = doc.numPages;
  try {
    for (let n = 1; n <= total; n++) {
      if (n > MAX_PAGES || chars > opts.keepChars) { cut = true; break; }
      if (Date.now() - started > MAX_SECONDS * 1000) throw new ReadError("conversion_failed", "This PDF took too long to read. Try splitting it into smaller files.");
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent();
        let text = "";
        for (const it of content.items) {
          if (!("str" in it)) continue;
          text += it.str;
          if (it.hasEOL) text += "\n";
        }
        text = tidy(text);
        if (!text) without++;
        pages.push(text);
        chars += text.length;
      } finally { page.cleanup(); }
    }
  } catch (e) {
    if (e instanceof ReadError) throw e;
    throw new ReadError("conversion_failed", "This PDF couldn't be read: a page is damaged.");
  } finally {
    await (doc as unknown as { destroy?: () => Promise<void> }).destroy?.().catch(() => undefined);
  }
  if (!pages.some(Boolean))
    throw new ReadError("conversion_failed", `This PDF has no text layer${total > 1 ? ` on any of its ${total} pages` : ""}: it looks scanned. Text recognition (OCR) isn't supported, so run OCR on it first (most scanners and PDF apps can), then add it again.`);
  return { pages, total_pages: total, without_text: without, cut, bytes, sha256 };
}

/** Spaces and line ends as a person reads them: runs of spaces collapsed, lines trimmed, at most one blank line. */
function tidy(s: string): string {
  return s.replace(/[ \t\u00a0]+/g, " ").split("\n").map((l) => l.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
