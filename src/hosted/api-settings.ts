// Settings for the web app: connected tools, spaces and members, Claude Code keys, import, export and account
// deletion. The same functions as the server-rendered pages; JSON in and out.
import { randomBytes } from "node:crypto";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { rateLimit } from "express-rate-limit";
import { exportBundle, type ImportReport, importBundle } from "../bundle.js";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { isDiskFull } from "../storage.js";
import { CFError, type Role } from "../types.js";
import { answerSpaceInvite, cancelSpaceInvite, createSharedSpace, deleteSharedSpace, deleteUser, invitesForUser, inviteToSpace, membershipsInside, pendingSpaceInvites, removeFromSpace, setSpaceRole,
         sharedSpaceByPath, soleOwnerships, spaceMembers, spacesForUser } from "./accounts.js";
import { createHookKey, listHookKeys, revokeHookKey } from "./hookkeys.js";
import { type CFOAuthProvider, clientFamily } from "./oauth.js";
import { CONNECTED_PROMPT, importPaste, PASTE_PROMPT, type PastedContext, PasteError, parsePaste } from "./paste.js";
import { clientLabel } from "./review.js";
import type { Sessions, WebSession } from "./sessions.js";
import { primaryEmail } from "./signin.js";

export interface SettingsApiOptions {
  provider: CFOAuthProvider;
  /** The session library, when on: deleting an account deletes its sessions and archives too. */
  library?: import("../library/store.js").Library;
  baseUrl: URL;
  beforeCreateSpace?: (user: string) => string | undefined | Promise<string | undefined>;
  beforeImport?: (user: string, preview: ImportReport) => string | undefined | Promise<string | undefined>;
  beforeDeleteUser?: (user: string) => string | undefined | Promise<string | undefined>;
  onDeleteUser?: (user: string) => void | Promise<void>;
}

const ROLES: Role[] = ["reader", "editor", "owner"];
const PENDING_TTL_S = 15 * 60;
const nowS = () => Math.floor(Date.now() / 1000);
/** The line that makes chat apps use Context Federation instead of their own memory (OQ-1). */
export const USE_LINE = "I use Context Federation as my memory across AI tools. At the start of a conversation, call its get_context_brief tool. When I ask you to remember something, or tell you a preference, rule or fact, save it with Context Federation's remember tool, not your built-in memory.";

export function mountSettingsApi(router: Router, cf: CF, sessions: Sessions, opts: SettingsApiOptions) {
  const json = express.json({ limit: "64kb" });
  const big = express.json({ limit: "6mb" });
  const me = (res: Response) => (res.locals.session as WebSession).user;
  const fail = (res: Response, status: number, message: string) => res.status(status).json({ error: "invalid_input", message });
  const ok = (res: Response, message: string, extra: Record<string, unknown> = {}) => res.json({ ok: true, message, ...extra });
  // Owners of a shared space, their own role or one from a parent (a sub-space that isn't restricted inherits them).
  const owner = (user: string, path: string) => {
    const s = sharedSpaceByPath(cf, path);
    return !!s && new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" }).role(user, s.id) === "owner";
  };
  const mcpUrl = new URL("/mcp", opts.baseUrl).href;
  const importLimit = rateLimit({ windowMs: 10 * 60_000, limit: 6, standardHeaders: "draft-7", legacyHeaders: false,
    keyGenerator: (req) => sessions.get(req)?.user ?? "anonymous",
    handler: (_req, res) => { res.status(429).json({ error: "rate_limited", message: "Too many imports in a short time. Wait a few minutes." }); } });

  // ---- connected tools -------------------------------------------------------------------------
  router.get("/connections", (_req, res) => {
    res.json({
      mcpUrl, useLine: USE_LINE,
      connections: opts.provider.listConnections(me(res)).map((c) => ({ id: c.id, name: c.client_name, site: clientLabel(cf, c.client_id),
        granted: c.granted, saves_to: c.default_write_space, since: c.created_at, family: clientFamily(c.client_id, c.client_name), setup_done: !!c.setup_done_at })),
    });
  });
  // The onboarding step after connecting: the person confirms the "use Context Federation" line is in the app's settings.
  router.post("/connections/:id/setup", express.json({ limit: "4kb" }), (req, res) => {
    const c = opts.provider.connection(String(req.params.id));
    if (!c || c.user !== me(res)) return fail(res, 404, "That connection is gone.");
    const done = (req.body as { done?: unknown } | undefined)?.done !== false;
    opts.provider.markSetup(c.id, done);
    ok(res, done ? `Done. ${c.client_name} now uses your context.` : "");
  });
  router.delete("/connections/:id", (req, res) => {
    const c = opts.provider.connection(String(req.params.id));
    if (!c || c.user !== me(res)) return fail(res, 404, "That connection was already gone.");
    opts.provider.revokeConnection(c.id);
    ok(res, `Disconnected ${c.client_name}. It can no longer read or save your context.`);
  });

  // ---- spaces ----------------------------------------------------------------------------------
  router.get("/spaces", (_req, res) => {
    const user = me(res);
    const sp = cf.store.spaces(), all = cf.store.members();
    const access = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" });
    // Only what they can see: a count that included a restricted space inside would say that it exists and how busy it is.
    const itemsIn = (path: string) => {
      const root = sharedSpaceByPath(cf, path);
      if (!root) return 0;
      const ids = sp.filter((x) => access.isDescendantOrSelf(x.id, root.id) && access.role(user, x.id)).map((x) => x.id);
      if (!ids.length) return 0;
      return (cf.store.db.prepare(`SELECT COUNT(*) AS n FROM records WHERE space IN (${ids.map(() => "?").join(",")})`).get(...ids) as { n: number }).n;
    };
    const roleOf = (path: string) => { const s = sharedSpaceByPath(cf, path); return s ? cf.store.members().find((m) => m.space === s.id && m.user === user)?.role : undefined; };
    const spaces = spacesForUser(cf, user).map((s) => {
      const personal = s.path.startsWith("~");
      const role = personal ? "owner" : roleOf(s.path) ?? (s.writable ? "editor" : "reader");
      const own = !personal && owner(user, s.path);
      const here = own ? sharedSpaceByPath(cf, s.path)! : undefined;
      return { path: s.path, description: s.description, personal, restricted: s.restricted, writable: s.writable, role, inherited: !personal && !roleOf(s.path),
        members: own ? spaceMembers(cf, s.path).map((m) => ({ user: m.user, label: m.label, role: m.role, email: primaryEmail(cf, m.user) ?? null, you: m.user === user, also_in: membershipsInside(access, here!.id, m.user, all),
          // Through the space it is in: removing them here alone doesn't stop them seeing it.
          through: here!.inherit_members && here!.parent && access.role(m.user, here!.parent) ? access.path(here!.parent) : null })) : undefined,
        invites: own ? pendingSpaceInvites(cf, s.path).map((i) => ({ email: i.email, role: i.role })) : undefined,
        items: own ? itemsIn(s.path) : undefined };
    });
    res.json({ spaces, invitations: invitesForUser(cf, user) });
  });
  // A new shared space: a root (the product's beforeCreateSpace may refuse it, a plan limit for example), or with
  // `parent` a sub-space of one the person owns. `restricted` sub-spaces don't inherit the parent's members.
  router.post("/spaces", json, async (req, res) => {
    const user = me(res);
    const name = String(req.body?.name ?? "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) return fail(res, 400, "Use lowercase letters, digits and dashes, up to 40 characters.");
    const parent = typeof req.body?.parent === "string" ? req.body.parent.trim() : "";
    const restricted = req.body?.restricted === true;
    if (parent && !owner(user, parent)) return fail(res, 403, `Only owners of ${parent} can add spaces inside it.`);
    if (!parent && restricted) return fail(res, 400, "Only a space inside another can be restricted.");
    if (!parent) {
      const refusal = await opts.beforeCreateSpace?.(user);
      if (refusal) return fail(res, 403, refusal);
    }
    const path = parent ? `${parent}/${name}` : name;
    try {
      createSharedSpace(cf, { path, owner: user, restricted, description: String(req.body?.description ?? "").replace(/\s+/g, " ").trim().slice(0, 200) });
      ok(res, parent ? `Created ${path}.${restricted ? ` Only the people you add see it, not everyone in ${parent}.` : ` Everyone in ${parent} sees it.`}`
        : `Created ${name}. Invite people, then grant it to the tools that should see it.`);
    } catch (e) { fail(res, 400, (e as Error).message.replace(/Space "(.*)" already exists/, "$1 is taken. Try another name")); }
  });
  router.delete("/spaces/:path", (req, res) => {
    const path = String(req.params.path);
    if (String(req.query.confirm ?? "") !== path) return fail(res, 400, `Type ${path} to confirm.`);
    try {
      const r = deleteSharedSpace(cf, me(res), path);
      ok(res, `Deleted ${path}${r.spaces.length > 1 ? ` and ${r.spaces.length - 1} sub-space${r.spaces.length === 2 ? "" : "s"}` : ""}, with ${r.records} item${r.records === 1 ? "" : "s"}.`);
    } catch (e) { fail(res, 403, (e as Error).message); }
  });
  router.post("/spaces/:path/invites", json, (req, res) => {
    const path = String(req.params.path);
    if (!owner(me(res), path)) return fail(res, 403, "Only owners can invite.");
    try {
      inviteToSpace(cf, path, String(req.body?.email ?? ""), String(req.body?.role ?? "editor") as Role, me(res));
      ok(res, "Invited. They'll see the invitation when they sign in with that email, and join if they accept.");
    } catch (e) { fail(res, 400, (e as Error).message); }
  });
  router.delete("/spaces/:path/invites/:email", (req, res) => {
    const path = String(req.params.path);
    if (!owner(me(res), path)) return fail(res, 403, "Only owners can change invites.");
    cancelSpaceInvite(cf, path, String(req.params.email));
    ok(res, "Invite cancelled.");
  });
  router.put("/spaces/:path/members/:user", json, (req, res) => {
    const path = String(req.params.path);
    if (!owner(me(res), path)) return fail(res, 403, "Only owners can change members.");
    const role = String(req.body?.role ?? "");
    if (!ROLES.includes(role as Role)) return fail(res, 400, "Role is reader, editor or owner.");
    // Changes the role of someone already in the space. New people join through an invite they accept.
    const sp = sharedSpaceByPath(cf, path), target = String(req.params.user);
    if (!sp || !cf.store.members().some((m) => m.space === sp.id && m.user === target)) return fail(res, 404, "They aren't a member of this space. Invite them by email instead.");
    try { setSpaceRole(cf, path, String(req.params.user), role as Role); ok(res, "Saved."); } catch (e) { fail(res, 400, (e as Error).message); }
  });
  router.delete("/spaces/:path/members/:user", (req, res) => {
    const path = String(req.params.path);
    const target = req.params.user === "me" ? me(res) : String(req.params.user);
    if (!owner(me(res), path) && target !== me(res)) return fail(res, 403, "Only owners can remove members.");
    // ?inside=1: from the spaces inside it too, where they have a membership of their own.
    try {
      const r = removeFromSpace(cf, me(res), path, target, req.query.inside === "1");
      const you = target === me(res), who = cf.store.user(target)?.label ?? target;
      const left = r.still_in.length ? ` ${you ? "You" : who} still ${you ? "see" : "sees"} ${r.still_in.slice(0, 5).join(", ")}${r.still_in.length > 5 ? ` and ${r.still_in.length - 5} more` : ""}.` : "";
      ok(res, `${you ? "You left" : `Removed ${who} from`} ${r.removed.join(", ")}.${left}`, { still_in: r.still_in });
    } catch (e) { fail(res, 400, (e as Error).message); }
  });
  router.post("/invitations/:path", json, (req, res) => {
    const path = String(req.params.path);
    const accept = req.body?.answer === "accept";
    if (!answerSpaceInvite(cf, me(res), path, accept)) return fail(res, 404, "That invitation is no longer there.");
    ok(res, accept ? `You joined ${path}. Grant it to a connected tool to use it there.` : "Invitation declined.");
  });

  // ---- Claude Code keys ------------------------------------------------------------------------
  router.get("/claude-code/keys", (_req, res) => { res.json({ keys: listHookKeys(cf, me(res)), origin: opts.baseUrl.origin }); });
  router.post("/claude-code/keys", json, (req, res) => {
    const user = me(res);
    const mine = new Set(spacesForUser(cf, user).map((x) => x.path));
    const picked = (Array.isArray(req.body?.spaces) ? req.body.spaces : []).map(String).filter((p: string) => mine.has(p));
    const { id, key } = createHookKey(cf, user, String(req.body?.label ?? "").trim() || "Claude Code", picked.length ? picked : ["~"]);
    const origin = opts.baseUrl.origin;
    res.status(201).json({ id, key, command: `npm install -g ctxfed\nctxfed connect claude-code --hosted ${origin}` });   // asks for the key: kept out of shell history
  });
  router.delete("/claude-code/keys/:id", (req, res) => {
    if (!revokeHookKey(cf, me(res), String(req.params.id))) return fail(res, 404, "That key was already gone.");
    ok(res, "Key revoked. Hooks using it stop working now.");
  });

  // ---- bring context in, take it out -------------------------------------------------------------
  router.get("/data/export", (_req, res) => {
    const user = me(res);
    const bundle = exportBundle(cf, user);
    res.set("Content-Disposition", `attachment; filename="context-${user}-${bundle.exported_at.slice(0, 10)}.cfcontext.json"`);
    res.type("application/json").send(JSON.stringify(bundle, null, 2));
  });
  router.get("/data/prompts", (_req, res) => { res.json({ paste: PASTE_PROMPT, connected: CONNECTED_PROMPT, exportUrl: "/api/v1/data/export" }); });
  // Asked before the body is read, and before a preview is used up.
  const room = (req: Request, res: Response, next: NextFunction) => {
    try { cf.beforeStore({ kind: "import", user: me(res), bytes: Number(req.headers["content-length"]) || 0 }); }
    catch (e) { if (!(e instanceof CFError)) return next(e); return fail(res, isDiskFull(e) ? 507 : 403, e.message); }
    next();
  };
  const stash = (user: string, payload: unknown) => {
    const id = randomBytes(16).toString("base64url");
    cf.store.db.prepare("DELETE FROM data_imports WHERE expires < ? OR user = ?").run(nowS(), user);
    cf.store.db.prepare("INSERT INTO data_imports (id, user, json, expires) VALUES (?, ?, ?, ?)").run(id, user, JSON.stringify(payload), nowS() + PENDING_TTL_S);
    return id;
  };
  const take = (user: string, id: string) => {
    const row = cf.store.db.prepare("SELECT json, expires FROM data_imports WHERE id = ? AND user = ?").get(id, user) as { json: string; expires: number } | undefined;
    cf.store.db.prepare("DELETE FROM data_imports WHERE id = ?").run(id);
    return row && row.expires >= nowS() ? JSON.parse(row.json) : undefined;
  };
  router.post("/data/paste", importLimit, room, big, (req, res) => {
    const tool = String(req.body?.tool ?? "").trim().slice(0, 40) || "another AI";
    let ctx: PastedContext;
    try { ctx = parsePaste(String(req.body?.text ?? "")); } catch (e) { return fail(res, 422, e instanceof PasteError ? e.message : "Couldn't read that."); }
    res.json({ id: stash(me(res), { kind: "paste", tool, ctx }), tool, memories: ctx.memories.map((m) => ({ kind: m.kind, text: m.text })),
               entities: ctx.entities.map((e) => ({ label: e.label, type: e.type })), links: ctx.links.length, warnings: ctx.warnings });
  });
  router.post("/data/import", importLimit, room, big, async (req, res) => {
    const user = me(res);
    let report: ImportReport;
    try { report = importBundle(cf, user, req.body?.bundle, { dryRun: true, client: "web-import" }); } catch (e) { return fail(res, 422, `Couldn't read that file: ${(e as Error).message}`); }
    const refusal = await opts.beforeImport?.(user, report);
    res.json({ id: refusal ? null : stash(user, { kind: "bundle", bundle: req.body.bundle }), report, refusal: refusal ?? null });
  });
  router.post("/data/apply/:id", importLimit, room, async (req, res) => {
    const user = me(res);
    const p = take(user, String(req.params.id)) as { kind: "paste"; tool: string; ctx: PastedContext } | { kind: "bundle"; bundle: unknown } | undefined;
    if (!p) return fail(res, 410, "That preview expired. Start again.");
    if (p.kind === "paste") {
      const r = await importPaste(cf, user, p.ctx, p.tool);
      const n = r.created.entities + r.created.memories + r.created.links;
      return ok(res, [`Saved ${n} new item${n === 1 ? "" : "s"} from ${p.tool}.`, r.merged ? `${r.merged} were already known.` : "",
                      r.proposed_rules ? `${r.proposed_rules} ${r.proposed_rules === 1 ? "rule waits" : "rules wait"} in Review.` : "",
                      r.skipped.length ? `${r.skipped.length} skipped (${r.skipped.slice(0, 2).map((x) => x.reason).join("; ")}).` : ""].filter(Boolean).join(" "));
    }
    const refusal = await opts.beforeImport?.(user, importBundle(cf, user, p.bundle, { dryRun: true, client: "web-import" }));
    if (refusal) return fail(res, 403, refusal);
    const r = importBundle(cf, user, p.bundle, { client: "web-import" });
    const n = r.created.entities + r.created.memories + r.created.links;
    ok(res, `Imported ${n} new item${n === 1 ? "" : "s"}.${r.proposed_rules ? ` ${r.proposed_rules} ${r.proposed_rules === 1 ? "rule waits" : "rules wait"} in Review.` : ""}`);
  });

  router.get("/account/deletion", (_req, res) => {
    const user = me(res);
    res.json({ confirmWord: primaryEmail(cf, user) ?? user, blockers: soleOwnerships(cf, user).filter((x) => x.others > 0).map((x) => x.path) });
  });
  router.post("/account/delete", json, async (req, res) => {
    const user = me(res);
    const word = primaryEmail(cf, user) ?? user;
    if (String(req.body?.confirm ?? "").trim().toLowerCase() !== word.toLowerCase()) return fail(res, 400, `Type ${word} exactly to delete your account.`);
    const refusal = await opts.beforeDeleteUser?.(user);
    if (refusal) return fail(res, 403, refusal);
    try { deleteUser(cf, user); } catch (e) { return fail(res, 400, (e as Error).message); }
    opts.library?.deleteAllFor(user);
    try { await opts.onDeleteUser?.(user); } catch (e) { console.error(`onDeleteUser(${user}) failed:`, e); }
    sessions.end(req, res);
    ok(res, "Your account and personal context are gone, and your tools are disconnected.");
  });
}
