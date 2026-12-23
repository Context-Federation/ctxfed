// Settings for the web app: connected tools, spaces and members, Claude Code keys, import, export and account
// deletion. The same functions as the server-rendered pages; JSON in and out.
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { once } from "node:events";
import { rateLimit } from "express-rate-limit";
import { exportBundle, type ImportReport, importBundle } from "../bundle.js";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { download } from "../download.js";
import { spaceWords } from "../names.js";
import { isDiskFull } from "../storage.js";
import { CFError, type Role } from "../types.js";
import { nowIso } from "../util.js";
import { answerSpaceInvite, cancelSpaceInvite, deleteSharedSpace, deleteUser, invitesForUser, inviteToSpace, NameTaken, removeFromSpace,
         setSpaceRole, sharedSpaceByPath, shareSpace, soleOwnerships, spaceMembers, spacesForUser, WrongField, goesWith } from "./accounts.js";
import { createHookKey, listHookKeys, renewHookKey, revokeHookKey, setHookKeySpaces } from "./hookkeys.js";
import { type Grants, grantsFor, placeList } from "./grants.js";
import { type CFOAuthProvider, cleanName, clientFamily, type ListedConnection } from "./oauth.js";
import { importPaste, isSecret, linksInWords, PASTE_PROMPT, type PastedContext, PasteError, parsePaste, undoImport, without } from "./paste.js";
import { needsYou } from "./overview.js";
import { invitesGone } from "./people.js";
import { keep, kept, MAX_UNDO, type UndoImport, useUp } from "./previews.js";
import { clientLabel } from "./review.js";
import type { Sessions, WebSession } from "./sessions.js";
import { primaryEmail } from "./signin.js";

/** A refusal in words for the person, with links to where they can do something about it. */
export type Refusal = string | { message: string; links?: { href: string; label: string }[] };
export type BeforeConnect = (user: string, clientId?: string) => Refusal | undefined | Promise<Refusal | undefined>;
export const asRefusal = (r: Refusal | undefined) => (typeof r === "string" ? { message: r, links: undefined } : r);

/** How many downloads of everything run at once, how long one may stand still or last, how often its session is looked at, and
 *  how slow one may be (bytes in a millisecond) while others wait. */
export const DOWNLOAD = { atOnce: 6, idleMs: 60_000, longestMs: 60 * 60_000, checkMs: 2000, slowest: 100 };

export interface SettingsApiOptions {
  provider: CFOAuthProvider;
  /** The session library, when on: deleting an account deletes its sessions and archives too. */
  library?: import("../library/store.js").Library;
  baseUrl: URL;
  beforeConnect?: BeforeConnect;
  beforeCreateSpace?: (user: string) => string | undefined | Promise<string | undefined>;
  beforeImport?: (user: string, preview: ImportReport) => string | undefined | Promise<string | undefined>;
  beforeDeleteUser?: (user: string) => string | undefined | Promise<string | undefined>;
  onDeleteUser?: (user: string) => void | Promise<void>;
  /** Somebody (`user`) was just taken out of a space by `by`, or left it (the same person). What a product answers is added to
   *  what the owner reads. */
  onMemberGone?: (e: { by: string; user: string; space: string }) => { text: string; link?: { to: string; label: string } } | undefined;
}

const ROLES: Role[] = ["reader", "editor", "owner"];
/** The line that makes chat apps use Context Federation instead of their own memory (OQ-1). */
export const USE_LINE = "I use Context Federation as my memory across AI tools. At the start of a conversation, call its get_context_brief tool. When I ask you to remember something, or tell you a preference, rule or fact, save it with Context Federation's remember tool, not your built-in memory.";

const NOT_OURS = "That isn't a Context Federation file. It is the ZIP from Download everything in Settings, or the .cfcontext.json in it.";
/** Why part of a file can't be saved here, for a person. */
const whyNot = (reason: string, one: boolean, short: string[]) => /^(no space|space not|you can't write)/.test(reason) ? `${one ? "it belongs" : "they belong"} to a shared space that isn't here, or that you can't add to. Make it first, with the same short name${short.length ? `: ${short.slice(0, 5).join(", ")}${short.length > 5 ? ` and ${short.length - 5} more` : ""}` : ""}` : /secret/.test(reason) ? one ? "it looks like a password or key" : "they look like passwords or keys"
  : /wasn't imported|not imported/.test(reason) ? `what ${one ? "it is" : "they are"} about can't be saved here either` : "the file has a mistake there";

export function mountSettingsApi(router: Router, cf: CF, sessions: Sessions, opts: SettingsApiOptions) {
  const json = express.json({ limit: "64kb" });
  const big = express.json({ limit: "6mb" });
  const me = (res: Response) => (res.locals.session as WebSession).user;
  const fail = (res: Response, status: number, message: string, error = "invalid_input") => res.status(status).json({ error, message });
  const ok = (res: Response, message: string, extra: Record<string, unknown> = {}) => res.json({ ok: true, message, ...extra });
  // Owners of a shared space, their own role or one from a parent (a sub-space that isn't restricted inherits them).
  const owner = (user: string, path: string) => {
    const s = sharedSpaceByPath(cf, path);
    return !!s && new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" }).role(user, s.id) === "owner";
  };
  /** A space by its name, for a message to this person. */
  const words = (user: string, path: string) => {
    const s = sharedSpaceByPath(cf, path);
    return s ? new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" }).called(s.id) : path;
  };
  const mcpUrl = new URL("/mcp", opts.baseUrl).href;
  /** Who downloads everything right now. What they delete meanwhile would be missing in it. */
  const downloading = new Map<string, AbortController>();
  const STILL = "Your download is still running, and this would be missing in it. Wait until your browser has saved it, or cancel it there. Then delete.";
  const importLimit = rateLimit({ windowMs: 10 * 60_000, limit: 12, standardHeaders: "draft-7", legacyHeaders: false,
    keyGenerator: (req) => sessions.get(req)?.user ?? "anonymous",
    handler: (_req, res) => { res.status(429).json({ error: "rate_limited", message: "Too many imports in a short time. Wait a few minutes." }); } });

  // ---- connected tools -------------------------------------------------------------------------
  const connectionView = (c: ListedConnection, g: Grants) => ({ id: c.id, name: cleanName(c.client_name), site: cleanName(clientLabel(cf, c.client_id)), granted: g.current(c.granted),
    saves_to: g.canSave(c.granted, c.default_write_space) ? c.default_write_space : null, since: c.created_at, family: clientFamily(c.client_id, c.client_name), last_read: c.last_read_at, last_save: c.last_save_at, untracked: c.untracked });
  /** The spaces a request asks for: the whole list, or what is there plus one. */
  const pickedSpaces = (req: Request, now: string[]): string[] | undefined => {
    const b = (req.body ?? {}) as { spaces?: unknown; add?: unknown };
    if (typeof b.add === "string") return [...now, b.add];
    return Array.isArray(b.spaces) && b.spaces.length && b.spaces.length <= 500 && b.spaces.every((x) => typeof x === "string") ? b.spaces as string[] : undefined;
  };
  router.get("/connections", async (_req, res) => {
    const g = grantsFor(cf, me(res));
    res.json({ no_more: asRefusal(await opts.beforeConnect?.(me(res)))?.message ?? null, mcpUrl, useLine: USE_LINE, spaces: g.options, connections: opts.provider.listConnections(me(res)).map((c) => connectionView(c, g)) });
  });
  // Change what a connected tool can use. Only its signed-in owner, here in the app: a tool has no way to widen its own
  // access, and its token doesn't work on this API. It applies at once to the tokens the tool already has.
  // { spaces, saves_to? } sets the whole choice; { add } gives it one more space and leaves the rest alone.
  router.patch("/connections/:id", json, (req, res) => {
    const c = opts.provider.connection(String(req.params.id));
    if (!c || c.user !== me(res)) return fail(res, 404, "That tool isn't connected any more.");
    const g = grantsFor(cf, c.user), spaces = pickedSpaces(req, g.current(c.granted));
    if (!spaces) return fail(res, 400, "Choose at least one space.");
    const wants = (req.body as { saves_to?: unknown }).saves_to;
    let r = g.check(spaces, typeof wants === "string" ? wants : c.default_write_space);
    // Adding a space to a tool whose old place to save is gone: it asks, rather than saving somewhere by itself.
    if ("error" in r && wants === undefined && "add" in req.body) r = g.check(spaces, "ask");
    if ("error" in r) return fail(res, 400, r.error);
    opts.provider.setGrant(c.id, r.granted, r.saves_to);
    ok(res, `${cleanName(c.client_name)} can now use ${placeList(r.granted)}.`);
  });
  router.delete("/connections/:id", (req, res) => {
    const c = opts.provider.connection(String(req.params.id));
    if (!c || c.user !== me(res)) return fail(res, 404, "That connection was already gone.");
    opts.provider.revokeConnection(c.id);
    ok(res, `Disconnected ${cleanName(c.client_name)}. It can no longer read or save your context.`);
  });

  // ---- spaces ----------------------------------------------------------------------------------
  router.get("/spaces", async (_req, res) => {
    const user = me(res);
    // Asked first, so that nobody fills in a new space to hear at the end that their plan has no room for it.
    const noMore = await opts.beforeCreateSpace?.(user) ?? null;
    const waiting = needsYou(cf, user), users = cf.store.users(), direct = new Map(cf.store.members().filter((m) => m.user === user).map((m) => [m.space, m.role]));
    const access = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" });
    const byPath = new Map([...access.byId.values()].filter((s) => s.kind === "shared").map((s) => [access.path(s.id), s]));
    const invited = new Map((cf.store.db.prepare("SELECT space, COUNT(*) AS n FROM space_invites GROUP BY space").all() as { space: string; n: number }[]).map((r) => [r.space, r.n]));
    const spaces = spacesForUser(cf, user).map((s) => {
      const personal = s.path.startsWith("~"), here = personal ? undefined : byPath.get(s.path)!;
      const role = here ? access.role(user, here.id)! : "owner";
      const others = here ? users.filter((u) => u.id !== user && access.role(u.id, here.id)).map((u) => u.label).sort((a, b) => a.localeCompare(b)) : [];
      return { path: s.path, name: s.name, description: s.description, personal, restricted: s.restricted, writable: s.writable, role, inherited: !!here && !direct.has(here.id),
        people: { count: others.length, names: others.slice(0, 3) }, invited: here && role === "owner" ? invited.get(here.id) ?? 0 : 0, needs_you: waiting(s.path) };
    });
    res.json({ spaces, invitations: invitesForUser(cf, user), no_more: noMore });
  });
  // A new shared space: a root (the product's beforeCreateSpace may refuse it, a plan limit for example), or with
  // `parent` a sub-space of one the person owns. `restricted` sub-spaces don't inherit the parent's members. `name` is what
  // the person typed, and the short name comes from it unless `slug` says. `areas` (spaces inside it) and `invite`
  // (addresses, as editors) are made with it: when anything can't be, nothing is.
  router.post("/spaces", json, async (req, res) => {
    const user = me(res), b = (req.body ?? {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === "string" ? v : undefined);
    const space = (x: Record<string, unknown>) => ({ name: text(x.name) ?? "", slug: text(x.slug), description: text(x.description), restricted: x.restricted === true });
    const rows = b.areas ?? [], invite = b.invite ?? [];
    if (!Array.isArray(rows) || !rows.every((x) => x && typeof x === "object") || !Array.isArray(invite) || !invite.every((x) => typeof x === "string")) return fail(res, 400, "areas is a list of spaces, invite a list of email addresses.");
    const parent = text(b.parent)?.trim() ?? "", restricted = b.restricted === true;
    if (parent && !owner(user, parent)) return fail(res, 403, "Only owners of a space can add spaces inside it.");
    if (!parent && restricted) return fail(res, 400, "Only a space inside another can be restricted.");
    if (!parent) {
      const refusal = await opts.beforeCreateSpace?.(user);
      if (refusal) return fail(res, 403, refusal);
    }
    try {
      const r = shareSpace(cf, user, { ...space(b), parent: parent || undefined, areas: rows.map(space), invite });
      const who = r.invited.length ? ` ${r.invited.length === 1 ? "1 person is" : `${r.invited.length} people are`} invited.` : "";
      ok(res, `Created ${r.name}.${who || (parent ? restricted ? ` Only the people you add see it, not everyone in ${words(me(res), parent)}.` : ` Everyone in ${words(me(res), parent)} sees it.` : " Only you are in it so far.")}`, r);
    } catch (e) {
      if (e instanceof NameTaken) { res.status(400).json({ error: "taken", message: e.message, ...(e.suggestion ? { suggestion: e.suggestion } : {}) }); return; }
      if (e instanceof WrongField) { res.status(400).json({ error: "invalid_input", field: e.field, message: e.message }); return; }
      fail(res, 400, (e as Error).message);
    }
  });
  router.delete("/spaces/:path", (req, res) => {
    const path = String(req.params.path);
    if (String(req.query.confirm ?? "") !== path) return fail(res, 400, `Type ${path} to confirm.`);
    if (downloading.has(me(res))) return fail(res, 409, STILL);
    try {
      const name = words(me(res), path), inside = deleteSharedSpace(cf, me(res), path).spaces.length - 1;
      ok(res, `Deleted ${name}${inside > 0 ? ` and the ${inside === 1 ? "space" : `${inside} spaces`} inside it` : ""}.`);
    } catch (e) { fail(res, 403, (e as Error).message); }
  });
  router.post("/spaces/:path/invites", json, (req, res) => {
    const path = String(req.params.path);
    if (!owner(me(res), path)) return fail(res, 403, "Only owners can invite.");
    const email = String(req.body?.email ?? "").trim().toLowerCase(), already = spaceMembers(cf, path).find((m) => primaryEmail(cf, m.user)?.toLowerCase() === email);
    if (already) return fail(res, 400, `${already.user === me(res) ? "You're" : `${already.label} is`} in it already.`);
    try {
      inviteToSpace(cf, path, email, String(req.body?.role ?? "editor") as Role, me(res));
      ok(res, `${email} is invited. We don't send emails: copy the invitation and send it to them.`);
    } catch (e) { fail(res, 400, (e as Error).message); }
  });
  router.delete("/spaces/:path/invites/:email", (req, res) => {
    const path = String(req.params.path);
    if (!owner(me(res), path)) return fail(res, 403, "Only owners can change invites.");
    const email = String(req.params.email).toLowerCase();
    cancelSpaceInvite(cf, path, email);
    ok(res, `The invitation for ${email} is cancelled.`);
  });
  router.put("/spaces/:path/members/:user", json, (req, res) => {
    const path = String(req.params.path);
    if (!owner(me(res), path)) return fail(res, 403, "Only owners can change members.");
    const role = String(req.body?.role ?? "");
    if (!ROLES.includes(role as Role)) return fail(res, 400, "Role is reader, editor or owner.");
    // Changes the role of someone already in the space. New people join through an invite they accept.
    const sp = sharedSpaceByPath(cf, path), target = String(req.params.user);
    if (!sp || !cf.store.members().some((m) => m.space === sp.id && m.user === target)) return fail(res, 404, "They aren't a member of this space. Invite them by email instead.");
    try {
      const gone = setSpaceRole(cf, path, target, role as Role);
      // What they can do now: more than was picked, when the space around it gives them more.
      const now = new Access(cf.store, { user: target, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" }).role(target, sp.id)!, you = target === me(res), here = spaceWords(sp);
      const who = you ? "You" : cf.store.user(target)?.label ?? target, more = now === role ? undefined : sp.parent;
      const can = now === "owner" ? `${you ? "are" : "is"}${more ? " still" : ""} an owner of ${here}` : `can ${more ? "still " : ""}${now === "editor" ? "add and edit in" : "read"} ${here}`;
      ok(res, (more ? `${who} ${can}, through ${words(me(res), path.slice(0, path.lastIndexOf("/")))}.` : `${who} ${can} now.`) + invitesGone(gone, you));
    } catch (e) { fail(res, 400, (e as Error).message); }
  });
  router.delete("/spaces/:path/members/:user", (req, res) => {
    const path = String(req.params.path);
    const target = req.params.user === "me" ? me(res) : String(req.params.user);
    if (!owner(me(res), path) && target !== me(res)) return fail(res, 403, "Only owners can remove members.");
    // The same answer for a space that isn't there and one they aren't in: leaving doesn't tell which spaces exist.
    if (!spacesForUser(cf, me(res)).some((s) => s.path === path)) return fail(res, 404, "That space doesn't exist or you can't see it.");
    // ?inside=1: from the spaces inside it too, where they have a membership of their own.
    try {
      const r = removeFromSpace(cf, me(res), path, target, req.query.inside === "1");
      const you = target === me(res), who = cf.store.user(target)?.label ?? target;
      const left = r.still_in.length ? ` ${you ? "You" : who} still ${you ? "see" : "sees"} ${r.still_in.slice(0, 5).map((p) => words(me(res), p)).join(", ")}${r.still_in.length > 5 ? ` and ${r.still_in.length - 5} more` : ""}.` : "";
      const said = opts.onMemberGone?.({ by: me(res), user: target, space: sharedSpaceByPath(cf, path)!.id }), more = you ? undefined : said;
      ok(res, `${you ? "You left" : `Removed ${who} from`} ${r.removed.map((p) => words(me(res), p)).join(", ")}.${left}${invitesGone(r.withdrawn, you)}${more ? ` ${more.text}` : ""}`, { still_in: r.still_in, ...(more?.link ? { link: more.link } : {}) });
    } catch (e) { fail(res, 400, (e as Error).message); }
  });
  router.post("/invitations/:path", json, (req, res) => {
    const path = String(req.params.path);
    const accept = req.body?.answer === "accept";
    if (!answerSpaceInvite(cf, me(res), path, accept)) return fail(res, 404, "That invitation is no longer there.");
    ok(res, accept ? `You joined ${words(me(res), path)}.` : "Invitation declined.");
  });

  // ---- Claude Code keys ------------------------------------------------------------------------
  const ccCommand = `npm install -g ctxfed\nctxfed connect claude-code --hosted ${opts.baseUrl.origin}`;   // asks for the key: kept out of shell history
  router.get("/claude-code/keys", (_req, res) => { const g = grantsFor(cf, me(res)); res.json({ keys: listHookKeys(cf, me(res)).map((k) => ({ ...k, spaces: g.current(k.spaces) })), origin: opts.baseUrl.origin }); });
  router.post("/claude-code/keys", json, (req, res) => {
    const user = me(res);
    const r = grantsFor(cf, user).check(Array.isArray(req.body?.spaces) && req.body.spaces.length ? req.body.spaces.map(String) : ["~"], "ask");
    if ("error" in r) return fail(res, 400, r.error);
    const { id, key } = createHookKey(cf, user, String(req.body?.label ?? "").trim() || "Claude Code", r.granted);
    res.status(201).json({ id, key, command: ccCommand });
  });
  // A set-up that wasn't finished: a new key for the same computer, with what it may use. The old one stops working.
  router.post("/claude-code/keys/:id/renew", (req, res) => {
    const key = renewHookKey(cf, me(res), String(req.params.id));
    if (!key) return fail(res, 404, "That computer isn't connected any more.");
    res.json({ id: String(req.params.id), key, command: ccCommand });
  });
  // What Claude Code on one computer can read: the same choices and checks as a connected tool, reading only.
  router.patch("/claude-code/keys/:id", json, (req, res) => {
    const user = me(res), k = listHookKeys(cf, user).find((x) => x.id === String(req.params.id));
    if (!k) return fail(res, 404, "That computer isn't connected any more.");
    const g = grantsFor(cf, user), spaces = pickedSpaces(req, g.current(k.spaces));
    if (!spaces) return fail(res, 400, "Choose at least one space.");
    const r = g.check(spaces, "ask");
    if ("error" in r) return fail(res, 400, r.error);
    setHookKeySpaces(cf, user, k.id, r.granted);
    ok(res, `Claude Code on ${k.label} can now read ${placeList(r.granted)}.`);
  });
  router.delete("/claude-code/keys/:id", (req, res) => {
    if (!revokeHookKey(cf, me(res), String(req.params.id))) return fail(res, 404, "That computer was already removed.");
    ok(res, "Removed. Claude Code on that computer no longer gets your context by itself.");
  });

  // ---- bring context in, take it out -------------------------------------------------------------
  router.get("/data/export", (_req, res) => {
    const user = me(res);
    const bundle = exportBundle(cf, user);
    res.set("Content-Disposition", `attachment; filename="context-${user}-${bundle.exported_at.slice(0, 10)}.cfcontext.json"`);
    res.type("application/json").send(JSON.stringify(bundle, null, 2));
  });
  // Everything, as one ZIP that is written while it is read. One for each person: starting again ends the one before. Only a
  // few at a time; the others wait with their download begun. It ends when nobody takes it, or when they are signed out.
  const TOO_MANY = "Too many downloads in a short time. Wait a few minutes.", MOST_TRIES = 10;
  const downloadLimit = rateLimit({ windowMs: 10 * 60_000, limit: MOST_TRIES, standardHeaders: "draft-7", legacyHeaders: false, keyGenerator: (_req, res) => me(res), validate: { keyGeneratorIpFallback: false },
    handler: (_req, res) => { res.status(429).json({ error: "rate_limited", message: TOO_MANY }); } });
  const waiting: (() => void)[] = [];
  let running = 0;
  // The page asks before it starts one, so that it can say what is going on.
  router.get("/data/download/ready", async (_req, res) => {
    const user = me(res), tries = (await downloadLimit.getKey(user))?.totalHits ?? 0;
    if (tries >= MOST_TRIES) return fail(res, 429, TOO_MANY);
    res.json({ running: downloading.has(user) });
  });
  // Only from our own pages or typed in: a link elsewhere would end the download that is running.
  const ours = (req: Request, res: Response, next: NextFunction) => {
    const from = req.headers["sec-fetch-site"];
    if (from !== undefined && from !== "same-origin" && from !== "none") return fail(res, 403, "Start the download from Settings.");
    if (req.method === "HEAD") { res.type("application/zip").end(); return; }
    next();
  };
  router.get("/data/download", ours, downloadLimit, async (req, res) => {
    const user = me(res), stop = new AbortController();
    downloading.get(user)?.abort();
    downloading.set(user, stop);
    res.on("close", () => stop.abort());
    const timers: Record<string, NodeJS.Timeout> = {}, after = (name: string, ms: number) => { clearTimeout(timers[name]); timers[name] = setTimeout(() => stop.abort(), ms); };
    let mine = false;
    try {
      res.set({ "Content-Type": "application/zip", "X-Accel-Buffering": "no", "Content-Disposition": `attachment; filename="context-federation-${nowIso().slice(0, 10)}.zip"` });
      res.flushHeaders();
      after("longest", DOWNLOAD.longestMs);
      if (running < DOWNLOAD.atOnce) running++;
      else await new Promise<void>((go, no) => {
        waiting.push(go);
        stop.signal.addEventListener("abort", () => { const i = waiting.indexOf(go); if (i >= 0) { waiting.splice(i, 1); no(new Error("left")); } }, { once: true });
      });
      mine = true;
      after("longest", DOWNLOAD.longestMs); after("idle", DOWNLOAD.idleMs);
      let checked = 0, since = Date.now(), sent = 0, stood = 0;
      for await (const piece of download(cf, user, opts.library)) {
        const now = Date.now();
        // Checked at the first piece too: they can have been signed out while they waited.
        if (now - checked >= DOWNLOAD.checkMs) { checked = now; if (sessions.get(req)?.user !== user) stop.abort(); }
        // Somebody waits, and this one mostly stood still for its reader in the last minute: the place goes to who waits.
        if (now - since > DOWNLOAD.idleMs) {
          if (waiting.length && stood > (now - since) / 2 && sent / (now - since) < DOWNLOAD.slowest) stop.abort();
          since = now; sent = stood = 0;
        }
        if (stop.signal.aborted) break;
        sent += piece.length;
        if (!res.write(piece)) { const from = Date.now(); await once(res, "drain", { signal: stop.signal }); stood += Date.now() - from; }
        after("idle", DOWNLOAD.idleMs);
      }
      if (stop.signal.aborted) res.destroy(); else res.end();
    } catch (e) {
      // Cut off, so that what arrived doesn't pass for the whole.
      if (!stop.signal.aborted) console.error(JSON.stringify({ severity: "ERROR", event: "download_failed", message: `A download broke off: ${(e as Error).message}` }));
      res.destroy();
    } finally {
      for (const t of Object.values(timers)) clearTimeout(t);
      if (downloading.get(user) === stop) downloading.delete(user);
      if (mine) { const next = waiting.shift(); if (next) next(); else running--; }
    }
  });
  router.get("/data/prompts", (_req, res) => { res.json({ paste: PASTE_PROMPT, exportUrl: "/api/v1/data/export", downloadUrl: "/api/v1/data/download" }); });
  // Asked before the body is read, and before a preview is used up.
  const room = (req: Request, res: Response, next: NextFunction) => {
    try { cf.beforeStore({ kind: "import", user: me(res), bytes: Number(req.headers["content-length"]) || 0 }); }
    catch (e) { if (!(e instanceof CFError)) return next(e); return fail(res, isDiskFull(e) ? 507 : 403, e.message); }
    next();
  };
  router.post("/data/paste", importLimit, room, big, (req, res) => {
    const tool = String(req.body?.tool ?? "").trim().slice(0, 40) || "another AI";
    let ctx: PastedContext;
    try { ctx = parsePaste(String(req.body?.text ?? "")); } catch (e) { return fail(res, 422, e instanceof PasteError ? e.message : "We couldn't read that. Paste the AI's whole answer."); }
    res.json({ id: keep(cf, me(res), { kind: "paste", tool, ctx }), plain: !!ctx.plain, warnings: ctx.warnings,
      memories: ctx.memories.map((m) => ({ kind: m.kind, text: m.text, detail: m.detail ?? null, about: m.about, ...(m.chat ? { chat: true } : {}), ...(isSecret(m) ? { secret: true } : {}) })),
      entities: ctx.entities.map((e) => ({ handle: e.handle, label: e.label, type: e.type, description: e.description ?? null })), links: linksInWords(ctx) });
  });
  router.post("/data/import", importLimit, room, big, async (req, res) => {
    const user = me(res), version = (req.body?.bundle as { spec_version?: unknown } | null | undefined)?.spec_version;
    let report: ImportReport;
    if (typeof version !== "string") return fail(res, 422, NOT_OURS);
    if (!version.startsWith("0.2")) return fail(res, 422, "This file comes from a different version of Context Federation, and this server can't read it.");
    try { report = importBundle(cf, user, req.body?.bundle, { dryRun: true, client: "web-import" }); } catch (e) { return fail(res, 422, `Couldn't read that file: ${(e as Error).message}`); }
    const refusal = await opts.beforeImport?.(user, report);
    // Where it goes, in words, and who else sees it there: a file made with "Download everything" can hold shared things.
    const access = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" }), users = cf.store.userIds();
    const into = Object.entries(report.into).map(([path, count]) => { const s = access.byPath(path); return { path, name: path === "~" ? "Personal" : path.startsWith("~/") ? `Personal, ${path.slice(2)}` : s ? access.called(s.id) : path, count, others: s ? [...access.audience(s.id, users)].filter((u) => u !== user).length : 0 }; });
    const cant = report.skipped.filter((x) => !x.id.startsWith("spc_"));
    // The shared spaces those are in, by the short names the app shows (the last part of an address says which is inside which).
    const left = new Set(cant.map((x) => x.id)), b = req.body.bundle as Record<"memories" | "entities" | "links", { id?: unknown; space?: unknown }[]>;
    const from = new Set([b.memories, b.entities, b.links].flatMap((l) => (Array.isArray(l) ? l : [])).filter((x) => left.has(String(x?.id))).map((x) => String(x.space)));
    const short = [...new Set(report.skipped.flatMap((x) => (from.has(x.id) ? /^(?:no space|you can't write to) "([^"]{1,200})"/.exec(x.reason)?.[1] ?? [] : [])))].sort();
    res.json({ id: refusal ? null : keep(cf, user, { kind: "bundle", bundle: req.body.bundle }), report: { ...report, made: undefined }, into, refusal: refusal ?? null, cant: { count: cant.length, why: [...new Set(cant.map((x) => whyNot(x.reason, cant.length === 1, short)))] } });
  });
  const counted = ({ created: c }: { created: { entities: number; memories: number; links: number } }) => [c.memories ? `${c.memories.toLocaleString("en")} ${c.memories === 1 ? "memory" : "memories"}` : "",
    c.entities ? `${c.entities.toLocaleString("en")} ${c.entities === 1 ? "person or project" : "people or projects"}` : "",
    !c.memories && !c.entities && c.links ? `${c.links} ${c.links === 1 ? "connection" : "connections"} between people and projects` : ""].filter(Boolean).join(" and ");
  const waits = (n: number) => (n ? `${n} ${n === 1 ? "rule waits" : "rules wait"} for you to accept.` : "");
  /** How to take it back: what it made, as it is now. Not for a whole library of thousands. */
  const back = (user: string, ids: string[], spaces: string[] = []) => {
    const made = ids.flatMap((id) => { const r = cf.store.get(id) as { updated_at?: string } | undefined; return r?.updated_at ? [[id, r.updated_at] as [string, string]] : []; });
    return made.length && made.length <= MAX_UNDO ? keep(cf, user, { kind: "undo", made, spaces }) : null;
  };
  // { leave: { memories: [places], entities: [places] } }: what the person unticked in the preview of a pasted answer.
  router.post("/data/apply/:id", importLimit, room, express.json({ limit: "64kb" }), async (req, res) => {
    const user = me(res), id = String(req.params.id), from = nowIso();
    const p = kept<{ kind: "paste"; tool: string; ctx: PastedContext } | { kind: "bundle"; bundle: unknown } | UndoImport>(cf, user, id);
    if (!p || p.kind === "undo") return fail(res, 410, "This was saved already, or the page was open for too long. If it isn't in Context, start again.");
    if (p.kind === "paste") {
      const places = (k: string) => { const v = (req.body as { leave?: Record<string, unknown> } | undefined)?.leave?.[k]; return new Set(Array.isArray(v) ? v.map(Number) : []); };
      const ctx = without(p.ctx, { memories: places("memories"), entities: places("entities") });
      if (!ctx.memories.length && !ctx.entities.length) return fail(res, 400, "Tick at least one thing to save.");
      // All of it, or nothing: a full plan says so before anything is saved, and the preview is still there to untick more.
      const refusal = await opts.beforeImport?.(user, { dry_run: true, spaces_created: [], into: {}, made: [], created: { entities: ctx.entities.length, memories: ctx.memories.length, links: ctx.links.length },
        merged: { entities: 0, memories: 0, links: 0 }, proposed_rules: 0, skipped: [] });
      if (refusal) return fail(res, 403, refusal, "limit");
      if (!useUp(cf, user, id)) return fail(res, 410, "This was saved already.");
      const r = await importPaste(cf, user, ctx, p.tool), keys = r.skipped.filter((x) => /looks like a credential/.test(x.reason)), no = r.skipped.filter((x) => !keys.includes(x));
      return ok(res, [counted(r) ? `Saved ${counted(r)} to Personal.` : "Nothing new was saved.", r.merged ? `${r.merged} ${r.merged === 1 ? "was" : "were"} here already.` : "", waits(r.proposed_rules),
                      keys.length ? `${keys.length} looked like a password or key and ${keys.length === 1 ? "wasn't" : "weren't"} saved.` : "",
                      no.length ? `${no.length} couldn't be saved (${[...new Set(no.map((x) => x.reason))].slice(0, 2).join("; ")}).` : ""].filter(Boolean).join(" "),
                { undo: back(user, r.made), saved: r.created.memories + r.created.entities, since: from });
    }
    const refusal = await opts.beforeImport?.(user, importBundle(cf, user, p.bundle, { dryRun: true, client: "web-import" }));
    if (refusal) return fail(res, 403, refusal);
    if (!useUp(cf, user, id)) return fail(res, 410, "This was saved already.");
    const r = importBundle(cf, user, p.bundle, { client: "web-import" }), now = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" });
    ok(res, [counted(r) ? `Saved ${counted(r)}.` : "Nothing new was saved. Everything was here already.", waits(r.proposed_rules)].filter(Boolean).join(" "), { undo: back(user, r.made, r.spaces_created.flatMap((x) => now.byPath(x)?.id ?? [])), saved: r.created.memories + r.created.entities, since: null });
  });
  // "Undo", right after: takes away what that import made, unless it was changed or accepted since.
  router.post("/data/undo/:id", (req, res) => {
    const user = me(res), id = String(req.params.id), p = kept<{ kind: string } | UndoImport>(cf, user, id);
    if (!p || p.kind !== "undo" || !useUp(cf, user, id)) return fail(res, 410, "It's too late to undo this here. You can delete what you don't want in Context.");
    const { made, chats, spaces } = p as UndoImport;
    if (chats) { for (const c of chats) opts.library?.delete(user, c); return ok(res, "Undone. The chats are gone from here; ChatGPT and Claude still have them."); }
    const r = undoImport(cf, user, made ?? [], spaces);
    ok(res, r.stayed ? `Undone. ${r.stayed} ${r.stayed === 1 ? "thing" : "things"} changed since or in use stayed.` : "Undone. Nothing from it is left.");
  });

  router.get("/account/deletion", (_req, res) => {
    const user = me(res);
    res.json({ confirmWord: primaryEmail(cf, user) ?? user, blockers: soleOwnerships(cf, user).filter((x) => x.others > 0).map((x) => x.path), lost: goesWith(cf, user) });
  });
  router.post("/account/delete", json, async (req, res) => {
    const user = me(res);
    const word = primaryEmail(cf, user) ?? user;
    if (String(req.body?.confirm ?? "").trim().toLowerCase() !== word.toLowerCase()) return fail(res, 400, `Type ${word} exactly to delete your account.`);
    if (downloading.has(user)) return fail(res, 409, STILL);
    const refusal = await opts.beforeDeleteUser?.(user);
    if (refusal) return fail(res, 403, refusal);
    try { deleteUser(cf, user); } catch (e) { return fail(res, 400, (e as Error).message); }
    opts.library?.deleteAllFor(user);
    try { await opts.onDeleteUser?.(user); } catch (e) { console.error(`onDeleteUser(${user}) failed:`, e); }
    sessions.end(req, res);
    ok(res, "Your account and personal context are gone, and your tools are disconnected.");
  });
}
