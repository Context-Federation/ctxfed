// The knowledge library over HTTP for the web app and scripts, under /api/v1 (session cookie + CSRF), version 1:
//
//   GET    /knowledge?space=<path>&q=<words>     documents in a space (newest first), or passages matching q
//   GET    /knowledge/documents/:id              one document with every chunk
//   PUT    /knowledge/documents?space=&name=     upload a file as the request body (streamed, never held whole)
//   POST   /knowledge/documents                  upload JSON { space, name, title?, mime?, text }
//   DELETE /knowledge/documents/:id              delete a document, its chunks and index entries
//   POST   /knowledge/documents/:id/draft        draft memories from it now (editors and owners; servers that draft)
//
// Access is the space's (Knowledge Library §10): readers read, editors and owners add and delete. Products refuse or
// count through CFHooks.beforeKnowledge (plans, storage).
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { inTime } from "../knowledge/convert.js";
import { mediaType, ReadError, readOriginal, unsupportedMessage } from "../knowledge/normalise.js";
import { searchKnowledge } from "../knowledge/tools.js";
import { pageOf, type RunReport } from "../knowledge/types.js";
import { count } from "../metrics.js";
import { isDiskFull } from "../storage.js";
import { CFError, type Connection } from "../types.js";
import { spacesForUser } from "./accounts.js";
import { draftReply } from "./api-sources.js";

const STATUS: Record<string, number> = { not_found: 404, invalid_input: 400, forbidden_space: 403, limit_exceeded: 413, conflict: 409, unsupported: 403, rate_limited: 429 };

function send(res: Response, e: unknown) {
  if (isDiskFull(e)) { res.status(507).json({ error: e.code, message: e.message, details: e.details }); return; }
  if (e instanceof CFError) { res.status(STATUS[e.code] ?? 400).json({ error: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) }); return; }
  if (e instanceof ReadError) { res.status(e.code === "limit_exceeded" ? 413 : e.code === "too_slow" ? 408 : 400).json({ error: e.code, message: e.message }); return; }
  res.status(500).json({ error: "internal_error", message: "Something went wrong. Try again." });
}

/** A file name or relative folder path as an item id: no leading slash, no "..", at most 300 characters. */
export function itemIdFromName(name: string): string {
  const parts = name.replace(/\\/g, "/").split("/").map((p) => p.trim()).filter((p) => p && p !== "." && p !== "..");
  const id = parts.join("/").replace(/[\u0000-\u001F\u007F]/g, "");
  if (!id) throw new CFError("invalid_input", "The file needs a name.");
  if (id.length > 300) throw new CFError("invalid_input", "The file name is longer than 300 characters.");
  return id;
}

const titleFromName = (id: string) => id.split("/").pop()!.replace(/\.(md|markdown|mdx|txt|text|html?|xhtml|pdf)$/i, "").replace(/[-_]+/g, " ").trim() || id;

export function mountKnowledgeApi(router: Router, cf: CF, me: (res: Response) => string) {
  const k = cf.knowledge;
  const conn = (user: string): Connection => ({ user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false,
    trusted_for_rules: true, client: "web" });
  const writableSpace = (user: string, path: unknown) => {
    const access = new Access(cf.store, conn(user));
    const s = typeof path === "string" ? access.byPath(path) : undefined;
    if (!s || !access.readable.has(s.id)) throw new CFError("not_found", "That space doesn't exist or you can't see it.");
    if (!access.writable.has(s.id)) throw new CFError("forbidden_space", "Only editors and owners of this space can add or delete documents.");
    return s;
  };
  // Whether this person may add to the space, by role, plan and room on the server: asked before a file is read.
  const mayAdd = (user: string, path: unknown) => {
    const space = writableSpace(user, path);
    cf.hooks.beforeKnowledge?.({ action: "add", user, space: space.id, delta_bytes: 0 });
    cf.beforeStore({ kind: "knowledge", user, bytes: 0 });
    return space;
  };
  // Uploads are processed one at a time per person: the text of one document is in memory while it is chunked.
  const busy = new Set<string>();

  router.get("/knowledge", async (req, res) => {
    try {
      const user = me(res);
      cf.hooks.beforeKnowledge?.({ action: "read", user, via: "web" });
      const c = conn(user);
      const access = new Access(cf.store, c);
      const space = typeof req.query.space === "string" && req.query.space ? req.query.space : undefined;
      const s = space ? access.byPath(space) : undefined;
      if (space && (!s || !access.readable.has(s.id))) throw new CFError("not_found", "That space doesn't exist or you can't see it.");
      const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 500) : "";
      const closed = cf.knowledgeClosed(user, (s ?? access.byPath("~")!).id);
      if (q && closed) throw new CFError("unsupported", closed.message, closed.details);
      const ctx = cf.ctx(c);
      const spaces = s ? [s.id] : [...access.readable];
      const docs = (q ? [] : k.documents(spaces, { limit: 200 })).map((d) => ({ id: d.id, title: d.title, item_id: d.source.item_id, mime: d.mime,
        space: access.path(d.space), chars: d.chars, chunk_count: d.chunk_count, truncated: d.truncated, redactions: d.privacy.redactions,
        author: d.author?.name ?? null, updated_at: d.updated_at, source_kind: d.source.kind, source: d.source.id, url: d.source.url ?? null }));
      const results = q ? (await searchKnowledge(ctx, k, { query: q, ...(space ? { spaces: [space] } : {}), limit: 20, max_tokens: 8000 })).out.results : [];
      res.json({ documents: docs, results, usage: k.usage(spaces), limits: k.limits,
                 writable: s ? access.writable.has(s.id) : false, closed, total: k.usage(spaces).documents });
    } catch (e) { send(res, e); }
  });

  router.get("/knowledge/documents/:id", (req, res) => {
    try {
      const user = me(res);
      cf.hooks.beforeKnowledge?.({ action: "read", user, via: "web" });
      const access = new Access(cf.store, conn(user));
      const d = k.document(String(req.params.id));
      if (!d || !access.readable.has(d.space)) throw new CFError("not_found", "That document is gone, or you can't see it.");
      const chunks = k.chunks(d.id).map(({ anchor, heading_path, hash, tokens, text, start }) => ({ anchor, heading_path, hash, tokens, text, ...(pageOf(d, start) ? { page: pageOf(d, start) } : {}) }));
      const role = access.role(user, d.space);
      const can_draft = cf.serverProposals && cf.knowledgeReadable(user) && (role === "editor" || role === "owner") && k.source(d.source.id)?.propose !== "off";
      res.json({ document: { ...d, space: access.path(d.space) }, chunks, writable: access.writable.has(d.space), can_draft });
    } catch (e) { send(res, e); }
  });

  const upload = async (res: Response, user: string, spacePath: unknown, name: unknown, declared: string | undefined, body: AsyncIterable<Uint8Array | string> | Iterable<string>, title?: string) => {
    if (busy.has(user)) throw new CFError("rate_limited", "Another upload is still being read. Try again in a moment.");
    busy.add(user);
    // Somebody who left waits for nothing: their place in the queue is free again.
    const gone = new AbortController(), left = () => { if (!res.writableFinished) gone.abort(); };
    res.on("close", left);
    try {
      const space = mayAdd(user, spacePath);
      const itemId = itemIdFromName(String(name ?? ""));
      const mime = mediaType(itemId, declared);
      if (!mime) throw new CFError("unsupported", unsupportedMessage(itemId));
      const read = await readOriginal(mime, body, { maxBytes: k.limits.max_original_bytes, keepChars: k.limits.max_document_chars + 1, who: user, signal: gone.signal });
      const src = k.uploadSource(space.id, user);
      const report = await k.sync(src.id, [{ item_id: itemId, title: title?.trim() || titleFromName(itemId), mime, version: read.sha256, text: read.text,
        ...(read.pages ? { pages: read.pages } : {}), bytes: read.bytes, cut: read.cut, invisible_removed: read.invisible_removed }], { by: user });
      count(cf.store.db, "saving", "knowledge_upload");
      return summary(report);
    } finally { busy.delete(user); res.off("close", left); }
  };

  router.put("/knowledge/documents", async (req: Request, res) => {
    const declared = Number(req.headers["content-length"]);
    try {
      if (Number.isFinite(declared) && declared > k.limits.max_original_bytes)
        throw new CFError("limit_exceeded", `The file is larger than ${Math.round(k.limits.max_original_bytes / 1048576)} MB.`);
      const ct = String(req.headers["content-type"] ?? "");
      reply(res, await upload(res, me(res), req.query.space, req.query.name, ct === "application/octet-stream" ? undefined : ct, inTime(req),
        typeof req.query.title === "string" ? req.query.title : undefined));
    } catch (e) {
      if (!req.complete) res.set("Connection", "close");                  // don't read the rest of a refused upload
      send(res, e);
    }
  });

  const mayUse = (_req: Request, res: Response, next: NextFunction) => {
    try { const user = me(res); cf.hooks.beforeKnowledge?.({ action: "read", user }); cf.beforeStore({ kind: "knowledge", user, bytes: 0 }); } catch (e) { send(res, e); return; }
    next();
  };
  router.post("/knowledge/documents", mayUse, express.json({ limit: "2mb" }), async (req, res) => {
    try {
      const b = (req.body ?? {}) as { space?: unknown; name?: unknown; title?: unknown; mime?: unknown; text?: unknown };
      if (typeof b.text !== "string") throw new CFError("invalid_input", "text is required");
      reply(res, await upload(res, me(res), b.space, b.name, typeof b.mime === "string" ? b.mime : undefined, [b.text], typeof b.title === "string" ? b.title : undefined));
    } catch (e) { send(res, e); }
  });

  router.post("/knowledge/documents/:id/draft", (req, res) => {
    try { res.status(202).json(draftReply(cf.requestDrafting(me(res), { document: String(req.params.id) }))); } catch (e) { send(res, e); }
  });

  router.delete("/knowledge/documents/:id", (req, res) => {
    try {
      const user = me(res);
      const access = new Access(cf.store, conn(user));
      const d = k.document(String(req.params.id));
      if (!d || !access.readable.has(d.space)) throw new CFError("not_found", "That document was already gone.");
      if (!access.writable.has(d.space)) throw new CFError("forbidden_space", "Only editors and owners of this space can delete documents.");
      k.deleteDocument(d.id, user);
      res.json({ ok: true, message: "Deleted, with its passages. Memories that cite it now show it as deleted." });
    } catch (e) { send(res, e); }
  });
}

const reply = (res: Response, s: ReturnType<typeof summary>) =>
  res.status(s.ok ? 200 : s.error === "limit_exceeded" ? 413 : STATUS[s.error ?? ""] ?? 400).json(s);

/** What an upload did, from its run report. */
export function summary(r: RunReport) {
  const d = r.documents[0];
  const change = d?.change ?? (r.counts.unchanged ? "unchanged" : "failed");
  const id = d?.id ?? null;
  const message = change === "added" ? "Added." : change === "updated" ? "Updated: a new version replaced the old text." : change === "unchanged" ? "Already here, unchanged."
    : d?.message ?? "The file could not be read.";
  return { ok: change !== "skipped" && change !== "failed", change, id, redactions: d?.redactions ?? 0, ...(d?.code ? { error: d.code } : {}), message:
    `${message}${d?.redactions ? ` We took out ${d.redactions} ${d.redactions === 1 ? "password or key" : "passwords or keys"} before saving. Change ${d.redactions === 1 ? "it where it is" : "them where they are"} used, because ${d.redactions === 1 ? "it was" : "they were"} in a file.` : ""}` };
}
