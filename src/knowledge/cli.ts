// `ctxfed knowledge …`: add Markdown and text files to a space's knowledge library from the terminal, list and delete
// documents. Works on the store directly (local mode, or a self-hosted store with --db and --as). Files are read one at
// a time as streams; only files whose content changed are stored again (the upload profile's version is the file's
// SHA-256, Knowledge Library §6.1).
import { createReadStream, readdirSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { spacesForUser } from "../hosted/accounts.js";
import type { Connection } from "../types.js";
import { mediaType, ReadError, readOriginal } from "./normalise.js";
import type { RunReport, UpstreamItem } from "./types.js";

const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "build"]);

/** Supported files under a path: the file itself, or every .md, .txt, .html and .pdf file in a folder (hidden folders and dependencies skipped). */
export function listFiles(path: string): { file: string; itemId: string }[] {
  const st = statSync(path);
  if (st.isFile()) return [{ file: path, itemId: basename(path) }];
  const out: { file: string; itemId: string }[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".")) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p); continue; }
      if (e.isFile() && mediaType(e.name)) out.push({ file: p, itemId: relative(path, p).split(sep).join("/") });
    }
  };
  walk(path);
  return out;
}

function connFor(cf: CF, user: string): Connection {
  return { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "cli" };
}

export function writableSpace(cf: CF, user: string, path: string) {
  const access = new Access(cf.store, connFor(cf, user));
  const s = access.byPath(path);
  if (!s || !access.readable.has(s.id)) throw new Error(`No space "${path}" that ${user} can see.`);
  if (!access.writable.has(s.id)) throw new Error(`Only editors and owners of ${path} can add documents.`);
  return s;
}

export async function importPath(cf: CF, user: string, path: string, spacePath: string, opts: { mirror?: boolean } = {}): Promise<RunReport> {
  const space = writableSpace(cf, user, spacePath);
  const files = listFiles(path);
  if (!files.length) throw new Error(`No Markdown, text, HTML or PDF files in ${path}. Office files aren't read yet: save them as PDF first.`);
  const k = cf.knowledge;
  const src = k.uploadSource(space.id, user);
  async function* items(): AsyncGenerator<UpstreamItem> {
    for (const f of files) {
      try {
        const mime = mediaType(f.itemId);
        if (!mime) throw new ReadError("conversion_failed", "Office files aren't read yet: save it as PDF first.");
        const r = await readOriginal(mime, createReadStream(f.file), { maxBytes: k.limits.max_original_bytes, keepChars: k.limits.max_document_chars + 1 });
        yield { item_id: f.itemId, title: basename(f.itemId).replace(/\.(md|markdown|mdx|txt|text|html?|xhtml|pdf)$/i, ""), mime, version: r.sha256,
                text: r.text, ...(r.pages ? { pages: r.pages } : {}), bytes: r.bytes, cut: r.cut, invisible_removed: r.invisible_removed };
      } catch (e) {
        // A file that can't be read is reported as skipped, the rest carry on.
        yield { item_id: f.itemId, error: e instanceof ReadError ? { code: e.code, message: e.message } : { code: "conversion_failed", message: "The file could not be read." } };
      }
    }
  }
  return k.sync(src.id, items(), { by: user, fullListing: !!opts.mirror });
}

export function listDocuments(cf: CF, user: string, spacePath?: string) {
  const access = new Access(cf.store, connFor(cf, user));
  const s = spacePath ? access.byPath(spacePath) : undefined;
  if (spacePath && (!s || !access.readable.has(s.id))) throw new Error(`No space "${spacePath}" that ${user} can see.`);
  return cf.knowledge.documents(s ? [s.id] : access.readable).map((d) => ({ ...d, space: access.path(d.space) }));
}

export function deleteDocument(cf: CF, user: string, id: string) {
  const access = new Access(cf.store, connFor(cf, user));
  const d = cf.knowledge.document(id);
  if (!d || !access.readable.has(d.space)) throw new Error(`No document ${id}.`);
  if (!access.writable.has(d.space)) throw new Error(`Only editors and owners of ${access.path(d.space)} can delete documents.`);
  cf.knowledge.deleteDocument(id, user);
}
