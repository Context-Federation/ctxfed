// Chat app exports (spec §5.4) read with bounded memory: the upload goes to a temporary file, the ZIP's central
// directory is read from the end of that file, only the conversations files are inflated, as streams, and their JSON is
// split into one conversation at a time. So the memory an import needs depends on the largest conversation, not on the
// size of the export.
import { createReadStream, createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
import { fromChatGpt, fromClaude, ImportError } from "./imports.js";
import { LibraryError } from "./store.js";
import type { ReadSession } from "./types.js";

export interface StreamImportLimits {
  /** Largest upload (default 100 MB). */
  maxUploadBytes?: number;
  /** Most bytes of conversations JSON, once unpacked (default 150 MB). */
  maxUnpackedBytes?: number;
  /** Largest single conversation (default 32 MB). */
  maxConversationBytes?: number;
  /** Conversations handed over at a time (default 100). */
  batchSize?: number;
}

const DEFAULTS: Required<StreamImportLimits> = { maxUploadBytes: 100 * 1024 * 1024, maxUnpackedBytes: 150e6, maxConversationBytes: 32 * 1024 * 1024, batchSize: 100 };
const CONVERSATIONS = /(^|\/)conversations(-\d+)?\.json$/;

/**
 * Writes an upload to a new private temporary directory, refusing it once past `maxBytes` (or before reading, when the
 * declared size is already past it). The caller removes the directory with `done()`.
 */
export async function receiveUpload(body: AsyncIterable<Uint8Array>, maxBytes: number, declaredBytes?: number): Promise<{ path: string; bytes: number; done: () => void }> {
  const tooBig = () => new LibraryError(`That file is over ${Math.round(maxBytes / 1024 / 1024)} MB. Split the export, or import the newest conversations first.`, 413);
  if (declaredBytes !== undefined && declaredBytes > maxBytes) throw tooBig();
  const dir = mkdtempSync(join(tmpdir(), "cf-import-"));
  const done = () => rmSync(dir, { recursive: true, force: true });
  const path = join(dir, "upload");
  let bytes = 0;
  const meter = new Transform({ transform(chunk: Buffer, _e, cb) { bytes += chunk.length; cb(bytes > maxBytes ? tooBig() : null, chunk); } });
  try { await pipeline(body, meter, createWriteStream(path, { mode: 0o600 })); }
  catch (e) { done(); throw e; }
  return { path, bytes, done };
}

interface ZipEntry { name: string; method: number; flags: number; compressed: number; size: number; offset: number }

/** Reads a ZIP's central directory from the end of the file (classic ZIP only; exports this size never need ZIP64). */
async function zipEntries(path: string): Promise<ZipEntry[]> {
  const bad = () => new ImportError("That ZIP couldn't be opened.");
  const fh = await open(path, "r");
  try {
    const size = (await fh.stat()).size;
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw bad();
    const count = tail.readUInt16LE(eocd + 10), cdSize = tail.readUInt32LE(eocd + 12), cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize > size || cdSize > 32 * 1024 * 1024) throw bad();
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const out: ZipEntry[] = [];
    for (let p = 0, n = 0; n < count; n++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw bad();
      const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
      out.push({ name: cd.toString("utf8", p + 46, p + 46 + nameLen), flags: cd.readUInt16LE(p + 8), method: cd.readUInt16LE(p + 10),
                 compressed: cd.readUInt32LE(p + 20), size: cd.readUInt32LE(p + 24), offset: cd.readUInt32LE(p + 42) });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  } finally { await fh.close(); }
}

/** Where an entry's data starts (after its local header), checked against the file. */
async function dataStart(path: string, e: ZipEntry, fileSize: number): Promise<number> {
  const fh = await open(path, "r");
  try {
    const h = Buffer.alloc(30);
    const { bytesRead } = await fh.read(h, 0, 30, e.offset);
    if (bytesRead < 30 || h.readUInt32LE(0) !== 0x04034b50) throw new ImportError("That ZIP couldn't be opened.");
    const start = e.offset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
    if (start + e.compressed > fileSize) throw new ImportError("That ZIP couldn't be opened.");
    return start;
  } finally { await fh.close(); }
}

/**
 * Splits a stream of JSON into its top-level values: the elements of a top-level array, or the one top-level object.
 * Works on bytes (every structural character is ASCII, so UTF-8 text passes through untouched) and holds one value at
 * a time, up to `maxValueBytes`.
 */
export class JsonValueSplitter {
  private depth = 0;
  private inString = false;
  private escape = false;
  private mode: "start" | "array" | "value" | "end" = "start";
  private parts: Buffer[] = [];
  private partBytes = 0;
  private collecting = false;

  constructor(private readonly onValue: (v: unknown) => void, private readonly maxValueBytes: number) {}

  write(chunk: Buffer) {
    let from = -1;                                                   // start of the current value within this chunk
    if (this.collecting) from = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (this.mode === "end") return;
      const c = chunk[i];
      if (this.inString) {
        if (this.escape) this.escape = false;
        else if (c === 0x5c) this.escape = true;                     // backslash
        else if (c === 0x22) this.inString = false;
        continue;
      }
      if (this.mode === "start") {
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0xef || c === 0xbb || c === 0xbf) continue;   // whitespace, BOM
        if (c === 0x5b) { this.mode = "array"; this.depth = 1; continue; }
        if (c === 0x7b) { this.mode = "value"; this.depth = 1; this.collecting = true; from = i; continue; }
        throw new ImportError("That file isn't a ZIP or JSON export.");
      }
      if (this.mode === "array" && this.depth === 1) {
        if (c === 0x2c || c === 0x5d) {                              // , or ]: the end of an element
          if (this.collecting) { this.finish(chunk.subarray(from, i)); from = -1; }
          if (c === 0x5d) { this.depth = 0; this.mode = "end"; }
          continue;
        }
        if (!this.collecting) {
          if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) continue;
          this.collecting = true; from = i;
        }
      }
      if (c === 0x22) this.inString = true;
      else if (c === 0x7b || c === 0x5b) this.depth++;
      else if (c === 0x7d || c === 0x5d) {
        this.depth--;
        if (this.mode === "value" && this.depth === 0) { this.finish(chunk.subarray(from, i + 1)); from = -1; this.mode = "end"; }
      }
    }
    if (this.collecting && from >= 0) this.keep(chunk.subarray(from));
  }

  /** Checks the input ended where a value could end. */
  end() {
    if (this.mode !== "end") throw new ImportError(this.mode === "start" ? "That file is empty." : "That export ends part-way through. Download it again.");
  }

  private keep(b: Buffer) {
    this.partBytes += b.length;
    if (this.partBytes > this.maxValueBytes) throw new ImportError(`One conversation is over ${Math.round(this.maxValueBytes / 1024 / 1024)} MB, too large to import.`);
    this.parts.push(Buffer.from(b));                                 // a copy: the chunk's memory is reused by the stream
  }

  private finish(last: Buffer) {
    this.keep(last);
    const text = Buffer.concat(this.parts).toString("utf8");
    this.parts = []; this.partBytes = 0; this.collecting = false;
    let v: unknown;
    try { v = JSON.parse(text); } catch { throw new ImportError("That export isn't valid JSON. Download it again."); }
    this.onValue(v);
  }
}

/**
 * Reads an export from a file (the ZIP from ChatGPT or Claude, or the conversations JSON inside it) and hands its
 * conversations to `sink` in batches, as they are read. Returns which app it came from and how many there were.
 */
export async function importExportFile(path: string, sink: (sessions: ReadSession[]) => void, limits: StreamImportLimits = {}):
    Promise<{ source: "chatgpt" | "claude"; conversations: number }> {
  const l = { ...DEFAULTS, ...limits };
  const size = (await stat(path)).size;
  const head = Buffer.alloc(2);
  { const fh = await open(path, "r"); try { await fh.read(head, 0, 2, 0); } finally { await fh.close(); } }

  let source: "chatgpt" | "claude" | undefined;
  let conversations = 0;
  let batch: ReadSession[] = [];
  const flush = () => { if (batch.length) { const b = batch; batch = []; sink(b); } };
  const onValue = (d: unknown) => {
    if (!d || typeof d !== "object") return;
    const r = d as Record<string, unknown>;
    if (!source) {
      if (r.mapping) source = "chatgpt";
      else if (r.chat_messages) source = "claude";
      else throw new ImportError("This doesn't look like a ChatGPT or Claude export.");
    }
    const s = source === "chatgpt" ? fromChatGpt(r) : fromClaude(r);
    if (s) { batch.push(s); conversations++; }
    if (batch.length >= l.batchSize) flush();
  };

  if (head[0] === 0x50 && head[1] === 0x4b) {                      // "PK": a ZIP
    const entries = (await zipEntries(path)).filter((e) => CONVERSATIONS.test(e.name)).sort((a, b) => (a.name < b.name ? -1 : 1));
    if (!entries.length) throw new ImportError("No conversations.json in that ZIP. Upload the export from ChatGPT or Claude.");
    const overMessage = `That export is over ${l.maxUnpackedBytes / 1e6} MB unpacked. Split it, or import the newest conversations first.`;
    if (entries.reduce((n, e) => n + e.size, 0) > l.maxUnpackedBytes) throw new ImportError(overMessage);   // as claimed …
    let unpacked = 0;
    for (const e of entries) {
      if (e.flags & 1) throw new ImportError("That ZIP is encrypted. Upload the export as downloaded.");
      if (e.method !== 0 && e.method !== 8) throw new ImportError("That ZIP couldn't be opened.");
      const start = await dataStart(path, e, size);
      const splitter = new JsonValueSplitter(onValue, l.maxConversationBytes);
      const meter = new Transform({ transform(chunk: Buffer, _e, cb) {                         // … and as it really unpacks
        unpacked += chunk.length;
        if (unpacked > l.maxUnpackedBytes) { cb(new ImportError(overMessage)); return; }
        try { splitter.write(chunk); cb(); } catch (err) { cb(err as Error); }
      } });
      if (!e.compressed) continue;                                             // an empty file holds no conversations
      const raw = createReadStream(path, { start, end: start + e.compressed - 1 });
      try {
        await (e.method === 8 ? pipeline(raw, createInflateRaw(), meter) : pipeline(raw, meter));
        splitter.end();
      } catch (err) {
        if (/^Z_/.test(String((err as { code?: unknown }).code ?? ""))) throw new ImportError("That ZIP couldn't be opened.");   // corrupt data
        throw err;
      }
    }
  } else {
    const splitter = new JsonValueSplitter(onValue, l.maxConversationBytes);
    const sink2 = new Transform({ transform(chunk: Buffer, _e, cb) { try { splitter.write(chunk); cb(); } catch (err) { cb(err as Error); } } });
    await pipeline(createReadStream(path), sink2);
    splitter.end();
  }
  flush();
  if (!source) throw new ImportError("This doesn't look like a ChatGPT or Claude export.");
  return { source, conversations };
}
