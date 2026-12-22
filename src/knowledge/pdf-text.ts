// The text layer of a PDF, page by page (Knowledge Library §4.1, §4.3.7). Runs in the conversion process only
// (convert-worker.ts): pdf.js reads whatever a person uploads, and a small file can ask for gigabytes.
//
// The reader is unpdf (MIT; a serverless build of Mozilla's pdf.js, no dependencies). Nothing is rendered or run
// (pdf.js 5 no longer compiles fonts to code), and nothing the file links to is fetched.
import { ReadError } from "./normalise.js";

export interface PdfPages {
  /** One text per page, "" for a page without a text layer. Pages after the text limit are left out (`cut`). */
  pages: string[];
  total_pages: number;
  without_text: number;
  cut: boolean;
}

const MAX_PAGES = 5000;
/** Most bytes the streams of one page may unpack to (its content, fonts and forms). A page of text is a few KB. */
const MAX_PAGE_BYTES = 64 * 1024 * 1024;

const tooComplex = () => new ReadError("conversion_failed", "This PDF couldn't be read: one of its pages is too large once unpacked. Print it to a new PDF, or add its text as a .md or .txt file.");

/**
 * Counts what pdf.js unpacks. pdf.js turns an error in its decompression into a slower attempt of its own, so going
 * over the limit is remembered in `over` and ends the reading from outside.
 */
class Meter {
  private used = 0;
  readonly over: Promise<never>;
  private fail!: (e: Error) => void;
  constructor() { this.over = new Promise<never>((_, no) => { this.fail = no; }); this.over.catch(() => undefined); }
  nextPage() { this.used = 0; }
  install() {
    const Native = globalThis.DecompressionStream, meter = this;
    globalThis.DecompressionStream = class {
      readonly readable: ReadableStream; readonly writable: WritableStream;
      constructor(format: CompressionFormat) {
        const s = new Native(format);
        this.writable = s.writable;
        this.readable = s.readable.pipeThrough(new TransformStream({ transform(chunk: Uint8Array, c) {
          if ((meter.used += chunk.byteLength) > MAX_PAGE_BYTES) { meter.fail(tooComplex()); return new Promise(() => undefined); }   // stops here: `over` ends it
          c.enqueue(chunk);
        } }));
      }
    } as unknown as typeof DecompressionStream;
  }
}

/** Reads the text of a PDF, at most about `keepChars` of it. Throws a ReadError with a message for people. */
export async function pdfText(data: Uint8Array, keepChars: number): Promise<PdfPages> {
  if (Buffer.from(data.buffer, data.byteOffset, Math.min(data.length, 1024)).indexOf("%PDF-") === -1) throw new ReadError("conversion_failed", "This file doesn't look like a PDF.");
  let unpdf: typeof import("unpdf");
  try { unpdf = await import("unpdf"); }
  catch { throw new ReadError("conversion_failed", "PDF files can't be read on this server (the PDF reader isn't installed)."); }
  const meter = new Meter();
  meter.install();
  const within = <T>(p: Promise<T>) => Promise.race([p, meter.over]);

  let doc: Awaited<ReturnType<typeof unpdf.getDocumentProxy>>;
  try {
    doc = await within(unpdf.getDocumentProxy(data, { disableFontFace: true, useSystemFonts: false, stopAtErrors: false, verbosity: 0 }));
  } catch (e) {
    if (e instanceof ReadError) throw e;
    if ((e as { name?: string }).name === "PasswordException") throw new ReadError("conversion_failed", "This PDF is protected with a password. Save a copy without one, then add it.");
    throw new ReadError("conversion_failed", "This PDF couldn't be read: the file looks damaged.");
  }
  const pages: string[] = [];
  let chars = 0, without = 0, cut = false;
  const total = doc.numPages;
  try {
    for (let n = 1; n <= total; n++) {
      if (n > MAX_PAGES || chars > keepChars) { cut = true; break; }
      meter.nextPage();
      const page = await within(doc.getPage(n));
      // Piece by piece, so one page with millions of pieces of text stops at the limit too.
      const reader = page.streamTextContent().getReader();
      let text = "";
      for (;;) {
        const { value, done } = await within(reader.read());
        if (done) break;
        for (const it of value.items as { str?: string; hasEOL?: boolean }[]) {
          if (it.str === undefined) continue;
          text += it.str;
          if (it.hasEOL) text += "\n";
        }
        if (chars + text.length > keepChars) { cut = true; await reader.cancel(new Error("enough")).catch(() => undefined); break; }
      }
      text = tidy(text);
      if (!text) without++;
      pages.push(text);
      chars += text.length;
      page.cleanup();
      if (cut) break;
    }
  } catch (e) {
    if (e instanceof ReadError) throw e;
    throw new ReadError("conversion_failed", "This PDF couldn't be read: a page is damaged.");
  }
  if (!pages.some(Boolean))
    throw new ReadError("conversion_failed", `This PDF has no text layer${total > 1 ? ` on any of its ${total} pages` : ""}: it looks scanned. Text recognition (OCR) isn't supported, so run OCR on it first (most scanners and PDF apps can), then add it again.`);
  return { pages, total_pages: total, without_text: without, cut };
}

/** Spaces and line ends as a person reads them: runs of spaces collapsed, lines trimmed, at most one blank line. */
function tidy(s: string): string {
  return s.replace(/[ \t\u00a0]+/g, " ").split("\n").map((l) => l.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
