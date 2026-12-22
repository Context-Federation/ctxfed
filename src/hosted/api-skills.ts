// Shared skills over HTTP (the Shared Skills spec §4, §7.5):
// - for sync clients, under /skills/v1 with a device key (Bearer cfd_…): the index of confirmed skills, their files,
//   and uploads of a new version (always proposed);
// - for the web app, under /api/v1 (session cookie + CSRF): list, detail, the review diff, confirm, reject, end, delete.
import express, { type Express, type NextFunction, type Request, type Response, type Router } from "express";
import { rateLimit } from "express-rate-limit";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { convert } from "../knowledge/convert.js";
import { ReadError } from "../knowledge/normalise.js";
import type { Library } from "../library/store.js";
import { count } from "../metrics.js";
import { SKILL_LIMITS, isUtf8 } from "../skills/format.js";
import { blob, canConfirmSkill, confirmedFile, confirmedOf, confirmSkill, pendingSkillsFor, proposedOf, rejectSkill, reviewVersion, type SaveSkillIn,
         skillIndex, skillRecord, skillRecords, versions } from "../skills/store.js";
import { isDiskFull } from "../storage.js";
import { type AnyRecord, CFError, type Connection } from "../types.js";
import { isCurrent } from "../util.js";
import { spacesForUser } from "./accounts.js";
import { writerLabel } from "./review.js";

const status = (e: CFError) => (isDiskFull(e) ? 507 : ({ not_found: 404, forbidden_space: 403, limit_exceeded: 413, conflict: 409, secret_detected: 422, rate_limited: 429 } as Record<string, number>)[e.code] ?? 400);
const fail = (res: Response, e: unknown) => {
  if (e instanceof CFError) { res.status(status(e)).json({ error: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) }); return; }
  res.status(500).json({ error: "internal_error", message: "Something went wrong." });
};

/** Who wrote a version, as for a memory: "Rob Diaz, with Claude" for a colleague's, the tool for your own. */
const writer = (cf: CF, access: Access, p: AnyRecord["provenance"], space: string) =>
  writerLabel(cf, access, { space, provenance: { ...p, actor: { ...p.actor, ...(p.actor.client === "cli" ? { client: "web" } : { client: p.actor.client?.replace(/^device:/, "") }) } } } as Pick<AnyRecord, "provenance" | "space">);

/** The files of a ZIP upload, unpacked with the limits of a skill in a process of its own (skills/zip.ts). */
export async function filesFromZip(data: Buffer, who?: string): Promise<SaveSkillIn["files"]> {
  try {
    const files = await convert({ kind: "zip", data: new Uint8Array(data), limits: { files: SKILL_LIMITS.max_files, fileBytes: SKILL_LIMITS.max_file_bytes, totalBytes: SKILL_LIMITS.max_version_bytes } }, { who });
    return files.map((f) => ({ path: f.path, base64: Buffer.from(f.data).toString("base64") }));
  } catch (e) {
    throw e instanceof ReadError ? new CFError(e.code === "limit_exceeded" ? "limit_exceeded" : "invalid_input", e.message) : e;
  }
}

/** Sync client endpoints with a device key (§7.5). Needs the session library, which owns device keys. */
export function mountSkillsDeviceApi(app: Express, cf: CF, lib: Library, baseUrl: URL) {
  const router = express.Router();
  router.use(rateLimit({ windowMs: 60_000, limit: 240, standardHeaders: "draft-7", legacyHeaders: false }), (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const d = lib.deviceForKey(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    if (!d) { res.status(401).json({ error: "unauthorized", message: "This device key isn't valid. Create a new one in the app: Settings, Chat library." }); return; }
    // The key's spaces, while the person can still read them.
    const readable = new Set(spacesForUser(cf, d.user).map((s) => s.path));
    const granted = d.spaces.filter((p) => readable.has(p));
    const conn: Connection = { user: d.user, granted, default_write_space: granted[0] ?? "~", elicitation: false, trusted_for_rules: false, client: `device:${d.label}` };
    res.locals.conn = conn;
    next();
  });
  const conn = (res: Response) => res.locals.conn as Connection;
  router.get("/index", (_req, res) => { res.json({ server: baseUrl.origin, skills: skillIndex(cf.store, conn(res)) }); });
  router.get("/skills/:id/versions/:version/files/{*path}", (req, res) => {
    const path = ([] as string[]).concat((req.params as { path?: string | string[] }).path ?? []).join("/");
    const f = confirmedFile(cf.store, conn(res), String(req.params.id), Number(req.params.version), path);
    if (!f) { res.status(404).json({ error: "not_found", message: "No such file in a confirmed version you can read." }); return; }
    res.set("Content-Type", "application/octet-stream").set("X-Content-Type", f.media_type).send(f.data);
  });
  const upload = rateLimit({ windowMs: 10 * 60_000, limit: 30, standardHeaders: "draft-7", legacyHeaders: false });
  const body = async (req: Request, res: Response): Promise<SaveSkillIn> => {
    if (Buffer.isBuffer(req.body)) {
      const q = req.query as Record<string, string | undefined>;
      return { space: q.space, files: await filesFromZip(req.body, conn(res).user), ...(q.base_version ? { base_version: Number(q.base_version) } : {}), ...(q.note ? { note: q.note } : {}) };
    }
    const b = (req.body ?? {}) as Record<string, unknown>;
    return { space: typeof b.space === "string" ? b.space : undefined, files: b.files as never,
             ...(b.base_version !== undefined && b.base_version !== null ? { base_version: b.base_version as number } : {}),
             ...(typeof b.note === "string" ? { note: b.note } : {}) };
  };
  // Whether this key may add a skill at all, before up to 8 MB of it is read: a space it can write, and room for it.
  const mayAdd = (req: Request, res: Response, next: NextFunction) => {
    try {
      const d = conn(res), a = new Access(cf.store, d), path = req.query.space;
      const space = typeof path === "string" ? a.byPath(path) : undefined;
      if (path !== undefined && (!space || !a.readable.has(space.id))) throw new CFError("not_found", "That space doesn't exist or this key can't see it.");
      if (space ? !a.writable.has(space.id) : !a.writable.size) throw new CFError("forbidden_space", "This key can't save to " + (space ? "that space." : "any space."));
      cf.beforeStore({ kind: "skill", user: d.user, bytes: 0 });
    } catch (e) { res.set("Connection", "close"); fail(res, e); return; }
    next();
  };
  router.post("/skills", upload, mayAdd, express.json({ limit: "8mb" }), express.raw({ type: ["application/zip", "application/x-zip-compressed"], limit: SKILL_LIMITS.max_version_bytes + 1024 * 1024 }),
    async (req, res) => {
      try {
        const d = conn(res);
        // A device key never confirms: what it uploads waits for the space owner (§7.5).
        const r = await cf.saveSkill(d, await body(req, res), { actor: { kind: "human", client: d.client } });
        count(cf.store.db, "saving", "skill_upload");
        res.status(r.merged ? 200 : 201).json(r);
      } catch (e) { fail(res, e); }
    });
  app.use("/skills/v1", router);
}

/** Web app endpoints, mounted on the /api/v1 router (signed in). */
export function mountSkillsApi(router: Router, cf: CF, me: (res: Response) => string) {
  const json = express.json({ limit: "16kb" });
  const webConn = (user: string): Connection => ({ user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false,
                                                   trusted_for_rules: false, client: "web" });
  const access = (res: Response) => new Access(cf.store, webConn(me(res)));
  const label = (id?: string) => (id && cf.store.user(id)?.label) || "someone";

  router.get("/skills", (_req, res) => {
    const a = access(res), user = me(res);
    const skills = skillRecords(cf.store, a.readable).filter((s) => isCurrent(s)).map((s) => {
      const vs = versions(cf.store, s.id), c = confirmedOf(vs);
      return { id: s.id, name: s.name, description: s.description, space: a.path(s.space), writable: a.writable.has(s.space), can_confirm: canConfirmSkill(cf.store, user, s),
               confirmed: c ? { version: c.version, by: label(c.provenance.confirmed_by?.user), at: c.provenance.confirmed_by?.at ?? c.created_at } : null,
               pending: proposedOf(vs).map((v) => ({ version: v.version, at: v.created_at, by: writer(cf, a, v.provenance, s.space), warnings: v.warnings.map((w) => w.code) })),
               updated_at: s.updated_at };
    }).sort((x, y) => x.name.localeCompare(y.name) || x.space.localeCompare(y.space));
    res.json({ skills });
  });

  router.get("/skills/:id", (req, res) => {
    const a = access(res);
    const s = skillRecord(cf.store, String(req.params.id));
    if (!s || !isCurrent(s) || !a.readable.has(s.space)) { res.status(404).json({ error: "not_found", message: "That skill is gone." }); return; }
    const vs = versions(cf.store, s.id), c = confirmedOf(vs);
    const shown = c ?? vs[vs.length - 1];
    const files = shown.files.map((f) => {
      const data = blob(cf.store, s.id, f.sha256);
      const text = data && isUtf8(data) && f.bytes <= 256 * 1024 ? data.toString("utf8") : null;
      return { ...f, text };
    });
    res.json({
      skill: { id: s.id, name: s.name, description: s.description, space: a.path(s.space), writable: a.writable.has(s.space), can_confirm: canConfirmSkill(cf.store, me(res), s) },
      shown: { version: shown.version, state: shown.state }, files,
      versions: [...vs].reverse().map((v) => ({ version: v.version, state: v.state, hash: v.hash, at: v.created_at, by: writer(cf, a, v.provenance, s.space), note: v.note ?? null,
        warnings: v.warnings.map((w) => w.code), confirmed_by: v.provenance.confirmed_by ? { by: label(v.provenance.confirmed_by.user), at: v.provenance.confirmed_by.at } : null })),
    });
  });

  router.get("/skills/:id/versions/:version", (req, res) => {
    const a = access(res);
    const r = reviewVersion(cf.store, a, String(req.params.id), Number(req.params.version));
    if (!r) { res.status(404).json({ error: "not_found", message: "That version is gone." }); return; }
    const s = skillRecord(cf.store, r.skill.id)!;
    res.json({ ...r, version: { ...r.version, by: writer(cf, a, { actor: r.version.by, sources: [], confirmed_by: null }, s.space) }, can_confirm: canConfirmSkill(cf.store, me(res), s) });
  });

  router.post("/skills/:id/versions/:version", json, (req, res) => {
    const action = (req.body as { action?: unknown } | undefined)?.action;
    const id = String(req.params.id), v = Number(req.params.version);
    if (action !== "confirm" && action !== "reject") { res.status(400).json({ error: "invalid_input", message: "action is confirm or reject" }); return; }
    const ok = action === "confirm" ? confirmSkill(cf.store, me(res), id, v) : rejectSkill(cf.store, me(res), id, v);
    if (!ok) { res.status(409).json({ error: "conflict", message: "That version isn't waiting for your review anymore, or only an owner of its space can decide." }); return; }
    count(cf.store.db, "saving", `skill_${action}`);
    res.json({ ok: true });
  });

  const forget = (mode: "end" | "delete") => async (req: Request, res: Response) => {
    const r = await cf.callTool(webConn(me(res)), "forget", { ref: String(req.params.id), mode });
    if (r.isError) { const e = (r.structuredContent as { error: { code: string; message: string } }).error; res.status(e.code === "not_found" ? 404 : 400).json({ error: e.code, message: e.message }); return; }
    res.json({ ok: true });
  };
  router.post("/skills/:id/end", forget("end"));
  router.delete("/skills/:id", forget("delete"));
}

/** Skill versions waiting for this person's decision, for Needs you. */
export function skillsForReview(cf: CF, user: string) {
  const a = new Access(cf.store, { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" });
  return pendingSkillsFor(cf.store, a, user).map(({ by, ...p }) => ({ ...p, by: writer(cf, a, by, a.byPath(p.space)!.id) }));
}
