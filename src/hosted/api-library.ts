// The session library over HTTP (the session library spec §5.3, §6, §7):
// - for the web app, under /api/v1 (session cookie + CSRF): list, read, hand off, delete, devices, export uploads;
// - for collectors, under /library/v1 with a device key (Bearer cfd_…): sync, upload and fetch native archives.
import express, { type Express, type NextFunction, type Request, type Response, type Router } from "express";
import { rateLimit } from "express-rate-limit";
import type { CF } from "../cf.js";
import { handoff } from "../library/handoff.js";
import { importExportFile, receiveUpload } from "../library/import-stream.js";
import { ImportError } from "../library/imports.js";
import { type Device, Library, LibraryError, MAX_ARCHIVE_BYTES, MAX_SYNC_BYTES } from "../library/store.js";
import { count } from "../metrics.js";
import { listHookKeys } from "./hookkeys.js";
import { keep, MAX_UNDO } from "./previews.js";

const fail = (res: Response, e: unknown) => {
  const status = e instanceof LibraryError ? e.status : e instanceof ImportError ? 400 : 500;
  res.status(status).json({ error: status === 500 ? "internal_error" : "invalid_input", message: status === 500 ? "Something went wrong." : (e as Error).message });
};
/** Largest chat export upload. */
const MAX_IMPORT_BYTES = 100 * 1024 * 1024;
const q = (req: Request, k: string) => (typeof req.query[k] === "string" ? String(req.query[k]) : undefined);

/** Web app endpoints, mounted on the /api/v1 router (signed in). */
export function mountLibraryApi(router: Router, cf: CF, lib: Library, me: (res: Response) => string, baseUrl: URL) {
  const json = express.json({ limit: "16kb" });
  const url = (id: string) => new URL(`/app/sessions/${id}`, baseUrl).href;
  router.get("/sessions", (req, res) => {
    res.json({ ...lib.list(me(res), { query: q(req, "q"), tool: q(req, "tool"), repo: q(req, "repo"), device: q(req, "device"), cursor: q(req, "cursor"), limit: Number(q(req, "limit") ?? 30), includeSubagents: q(req, "subagents") === "1" }),
      usage: lib.usage(me(res)), archives: lib.archivesEnabled });
  });
  router.get("/sessions/:id", (req, res) => {
    const s = lib.get(me(res), String(req.params.id));
    if (!s) { res.status(404).json({ error: "not_found", message: "That session is gone." }); return; }
    const all = lib.entries(s.id!);
    const from = Math.max(0, Number(q(req, "from") ?? 0)), limit = Math.min(Math.max(Number(q(req, "limit") ?? 200), 1), 1000);
    res.json({ session: s, entries: all.slice(from, from + limit), total: all.length, next: from + limit < all.length ? from + limit : null });
  });
  router.get("/sessions/:id/handoff", (req, res) => {
    const s = lib.get(me(res), String(req.params.id));
    if (!s) { res.status(404).json({ error: "not_found", message: "That session is gone." }); return; }
    count(cf.store.db, "saving", "session_handoff_web");
    res.json({ markdown: handoff(s, lib.entries(s.id!), { url: url(s.id!), maxTokens: Number(q(req, "max_tokens") ?? 4000) }) });
  });
  router.get("/sessions/:id/archive", (req, res) => {
    const a = lib.readArchive(me(res), String(req.params.id));
    if (!a) { res.status(404).json({ error: "not_found", message: "No original file for that session." }); return; }
    res.set("Content-Type", "application/octet-stream").set("Content-Disposition", `attachment; filename="${a.file_name.replace(/[^\w.-]/g, "_")}"`).send(a.data);
  });
  router.delete("/sessions/:id", (req, res) => {
    try { const ok = lib.delete(me(res), String(req.params.id)); res.status(ok ? 200 : 404).json(ok ? { ok: true, message: "Deleted, with its transcript and any original file." } : { error: "not_found", message: "That session was already gone." }); }
    catch (e) { fail(res, e); }
  });
  router.get("/devices", (_req, res) => { res.json({ devices: lib.devices(me(res)), archives: lib.archivesEnabled }); });
  router.post("/devices", json, (req, res) => {
    const b = (req.body ?? {}) as { label?: unknown; spaces?: unknown; computer?: unknown };
    const spaces = Array.isArray(b.spaces) ? b.spaces.filter((x): x is string => typeof x === "string").slice(0, 20) : ["~"];
    try {
      // `computer`: the person's own Claude Code key for the same computer, so that removing the computer ends both.
      const computer = typeof b.computer === "string" && listHookKeys(cf, me(res)).some((k) => k.id === b.computer) ? b.computer : null;
      const { id, key } = lib.createDevice(me(res), String(b.label ?? ""), spaces.length ? spaces : ["~"], null, computer);
      res.json({ id, key, command: `npx -y ctxfed sessions login --url ${baseUrl.origin}` });   // asks for the key: kept out of shell history
    } catch (e) { fail(res, e); }
  });
  router.delete("/devices/:id", (req, res) => {
    const ok = lib.revokeDevice(me(res), String(req.params.id));
    res.status(ok ? 200 : 404).json(ok ? { ok: true, message: "Removed. That computer can't send sessions anymore; what it sent stays." } : { error: "not_found", message: "Already removed." });
  });
  const uploadLimit = rateLimit({ windowMs: 10 * 60_000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false, keyGenerator: (_req, res) => me(res), validate: { keyGeneratorIpFallback: false } });
  // One import at a time on the whole server: an import reads a large file and writes many sessions, and the server
  // may be small. The upload goes to a temporary file and is read one conversation at a time (bounded memory).
  let importing = false;
  const oneAtATime = (_req: Request, res: Response, next: NextFunction) => {
    if (importing) { res.status(503).set("Retry-After", "30").json({ error: "busy", message: "Another import is running. Try again in a minute." }); return; }
    importing = true; res.on("close", () => { importing = false; }); next();
  };
  router.post("/sessions/import", uploadLimit, oneAtATime, async (req, res) => {
    const declared = req.headers["content-length"] === undefined ? undefined : Number(req.headers["content-length"]);
    let upload: Awaited<ReturnType<typeof receiveUpload>> | undefined;
    try {
      lib.beforeStore(me(res), Number.isFinite(declared) ? declared : 0);  // before the file fills the disk
      upload = await receiveUpload(req, MAX_IMPORT_BYTES, Number.isFinite(declared) ? declared : undefined);
      if (!upload.bytes) throw new ImportError("Choose the export file first.");
      const user = me(res), space = q(req, "space") ?? "~";
      const made: string[] = [], why = new Set<string>();
      let added = 0, skipped = 0;
      const { source, conversations } = await importExportFile(upload.path, (sessions) => {
        const results = lib.importSessions(user, sessions, space);
        added += results.filter((r) => r.accepted > 0).length; skipped += results.filter((r) => r.skipped_reason).length;
        for (const r of results) { if (r.created && r.id && made.length <= MAX_UNDO) made.push(r.id); if (r.skipped_reason && why.size < 2) why.add(r.skipped_reason); }
      });
      count(cf.store.db, "saving", `session_import_${source}`);
      res.json({ ok: true, source, conversations, updated: added, skipped, undo: made.length && made.length <= MAX_UNDO ? keep(cf, user, { kind: "undo", chats: made }) : null,
        message: [!added && skipped ? "No chats were saved." : !added ? "Nothing new." : `Saved ${added.toLocaleString("en")} ${source === "chatgpt" ? "ChatGPT" : "Claude"} ${added === 1 ? "chat" : "chats"} to ${space === "~" ? "Personal" : space}.`,
          conversations - added - skipped > 0 ? `${(conversations - added - skipped).toLocaleString("en")} were here already.` : "",
          skipped ? `${skipped.toLocaleString("en")} couldn't be saved. ${[...why].join(" ")}` : ""].filter(Boolean).join(" ") });
    } catch (e) {
      if (!req.complete) res.set("Connection", "close");                 // don't read the rest of a refused upload
      fail(res, e);
    } finally { upload?.done(); }
  });
}

/** Collector endpoints with a device key: sync, archives, handoff for the CLI. */
export function mountLibraryDeviceApi(app: Express, cf: CF, lib: Library, baseUrl: URL) {
  const router = express.Router();
  const limit = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false });
  router.use(limit, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const key = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const d = lib.deviceForKey(key);
    if (!d) { res.status(401).json({ error: "unauthorized", message: "This device key isn't valid. Create a new one in the app: Settings, Chat library." }); return; }
    res.locals.device = d; next();
  });
  const device = (res: Response) => res.locals.device as Device;
  router.get("/whoami", (_req, res) => { const d = device(res); res.json({ device: { id: d.id, label: d.label, spaces: d.spaces }, archives: lib.archivesEnabled }); });
  router.post("/sync", express.json({ limit: MAX_SYNC_BYTES }), (req, res) => {
    try { const results = lib.sync(device(res), req.body ?? {}); count(cf.store.db, "saving", "session_sync"); res.json({ results }); } catch (e) { fail(res, e); }
  });
  // Streamed to disk as it arrives (never held in memory); a declared size past the limit is refused before reading.
  router.put("/sessions/:id/archive", async (req, res) => {
    const declared = req.headers["content-length"] === undefined ? undefined : Number(req.headers["content-length"]);
    try {
      await lib.saveArchiveStream(device(res), String(req.params.id), req, String(req.headers["content-type"] ?? "application/octet-stream"),
        String(req.headers["x-file-name"] ?? "session"), { declaredBytes: Number.isFinite(declared) ? declared : undefined, maxBytes: MAX_ARCHIVE_BYTES });
      res.json({ ok: true });
    } catch (e) {
      if (!req.complete) res.set("Connection", "close");                 // don't read the rest of a refused upload
      fail(res, e);
    }
  });
  router.get("/sessions/:id/archive", (req, res) => {
    const a = lib.readArchive(device(res).user, String(req.params.id), device(res).spaces);
    if (!a) { res.status(404).json({ error: "not_found", message: "No original file for that session." }); return; }
    res.set("Content-Type", a.media_type).set("X-File-Name", a.file_name).send(a.data);
  });
  router.get("/sessions/:id", (req, res) => {
    const s = lib.get(device(res).user, String(req.params.id), device(res).spaces);
    if (!s) { res.status(404).json({ error: "not_found", message: "No such session." }); return; }
    res.json({ session: s });
  });
  router.get("/sessions/:id/handoff", (req, res) => {
    const s = lib.get(device(res).user, String(req.params.id), device(res).spaces);
    if (!s) { res.status(404).json({ error: "not_found", message: "No such session." }); return; }
    res.json({ markdown: handoff(s, lib.entries(s.id!), { url: new URL(`/app/sessions/${s.id}`, baseUrl).href }) });
  });
  app.use("/library/v1", router);
}
