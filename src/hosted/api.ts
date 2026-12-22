// JSON API for the web app (/app). Same session cookie as the server-rendered pages; every change needs the
// session's CSRF token in the X-CSRF-Token header. Everything goes through the same tools AI clients use, so the
// same rules apply (spaces, secrets guard, review). Writes from here are the person's own: a rule they write in a
// personal space is confirmed, like a rule from a trusted connection.
import express, { type Express, type Request, type Response, type Router } from "express";
import { rateLimit } from "express-rate-limit";
import { timingSafeEqual } from "node:crypto";
import { Access } from "../access.js";
import { CF } from "../cf.js";
import { CFError, type Connection, type Entity, type Memory } from "../types.js";
import { isCurrent } from "../util.js";
import { invitesForUser, spacesForUser } from "./accounts.js";
import { grantsFor } from "./grants.js";
import { mountSettingsApi, type SettingsApiOptions } from "./api-settings.js";
import { graphData } from "./graph.js";
import { active, count, health } from "../metrics.js";
import { schemaVersions } from "../migrations.js";
import { timeline } from "./timeline.js";
import { type Back, bringBack, endSeveral, Past, putBack, type Same, undoEdit } from "./back.js";
import { moveSuggestions, STALE_DAYS, describeSpace, spaceOverview } from "./overview.js";
import { mountLibraryApi } from "./api-library.js";
import { mountKnowledgeApi } from "./api-knowledge.js";
import { mountSourcesApi } from "./api-sources.js";
import { mountCoreAdminApi } from "./admin.js";
import { mountSkillsApi, skillsForReview } from "./api-skills.js";
import { skillRecords } from "../skills/store.js";
import { fold, oneEdit, tokens } from "../text.js";

/**
 * The web app's filter box: every word of the query must appear, ignoring accents, case and word endings; words of
 * five letters or more also match with one letter wrong. A plain substring still matches (e.g. part of a word).
 * Only the first 200 characters count: each word is looked up in everything the person can read.
 */
function matcher(query: string): (text: string) => boolean {
  const q = fold(query.length > 200 ? query.slice(0, 200).replace(/\s+\S*$/, "") : query), want = [...new Set(tokens(q))];
  return (text) => {
    if (fold(text).includes(q)) return true;
    const words = new Set(tokens(text));
    return want.length > 0 && want.every((w) => words.has(w) || (w.length >= 5 && [...words].some((x) => x.length >= 5 && oneEdit(w, x))));
  };
}
import { askAgain, dismissDuplicate, duplicates, keepMemory, mergeEntities } from "./merge.js";
import { answersFor, clientLabel, pendingFor, reviewer, suggestedBy, waitingMemories, waitingMoves, writerLabel } from "./review.js";
import { Policy } from "../policy.js";
import { listHookKeys } from "./hookkeys.js";
import { confirmMoves, lookAtMove, moveNow, moveOutcomes } from "./moving.js";
import { markSourceChecked, sourceChanged } from "../knowledge/freshness.js";
import type { Sessions, WebSession } from "./sessions.js";
import { primaryEmail } from "./signin.js";

/** A line on Home from the product. `once`: the person can put it away; it doesn't come back with the same id. */
export interface AppNotice { id: string; text: string; link?: { to: string; label: string }; tone?: "info" | "error"; once?: boolean }

export interface ApiOptions extends Partial<SettingsApiOptions> {
  /** Serve the built-in /admin data (self-hosted); off when the product serves its own. */
  coreAdmin?: boolean;
  /** Whether this person sees the Admin page (its data comes from the product's own /api/v1/admin). */
  isAdmin?: (user: string) => boolean;
  /** Extra menu links for one person. */
  linksFor?: (user: string) => { href: string; label: string }[];
  /** This person's plan in a few words, for the row in Settings that leads to it. */
  planFor?: (user: string) => string | undefined;
  /** What a product has to say on Home before anything else. */
  noticesFor?: (user: string) => AppNotice[];
  documentsNote?: string;
  /** Features the app shows when the product provides them, e.g. "plan" for a product that serves /api/v1/plan. */
  features?: string[];
  /** Requests a minute from one person (default 300: a page asks for a handful). */
  apiRateLimit?: number;
  /** A product's own JSON endpoints, mounted under /api/v1 with the same session and CSRF checks. */
  extend?: (router: Router, user: (res: Response) => string) => void;
}

function conn(cf: CF, user: string): Connection {
  return { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false,
           trusted_for_rules: true, client: "web" };
}

/** The subjects of a memory that this person can't read. */
const hiddenAbout = (access: Access, m: Memory) => m.about.filter((id) => { const e = access.store.get(id); return !!e && !access.readable.has(e.space); });
/** The subjects a person picked, with the ones they couldn't see kept; the main subject stays first when it's hidden. */
function keepHidden(access: Access, old: Memory, picked: string[]) {
  const hidden = hiddenAbout(access, old);
  return [...new Set(hidden.includes(old.about[0]) ? [...hidden, ...picked] : [...picked, ...hidden])];
}

export function mountApi(app: Express, cf: CF, sessions: Sessions, opts: ApiOptions = {}) {
  const json = express.json({ limit: "64kb" });
  const router = express.Router();

  // Session required; JSON 401 instead of a redirect. Changes also need the CSRF header.
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const s = sessions.get(req);
    if (!s) { res.status(401).json({ error: "signed_out", message: "Sign in again." }); return; }
    if (!["GET", "HEAD"].includes(req.method)) {
      const sent = Buffer.from(String(req.headers["x-csrf-token"] ?? ""));
      const want = Buffer.from(s.csrf);
      if (sent.length !== want.length || !timingSafeEqual(sent, want)) { res.status(403).json({ error: "csrf", message: "Reload the page and try again." }); return; }
    }
    res.locals.session = s;
    active(cf.store.db, s.user, "web");
    next();
  });
  // Many of these pages read everything a person has, on the one thread that serves everybody.
  router.use(rateLimit({ windowMs: 60_000, limit: opts.apiRateLimit ?? 300, standardHeaders: "draft-7", legacyHeaders: false, keyGenerator: (_req, res) => me(res), validate: { keyGeneratorIpFallback: false },
    handler: (_req, res) => { res.status(429).json({ error: "rate_limited", message: "That was a lot at once. Wait a minute and try again." }); } }));
  const me = (res: Response) => (res.locals.session as WebSession).user;
  const fail = (res: Response, status: number, message: string, error = "invalid_input") => res.status(status).json({ error, message });
  const tool = async (res: Response, name: string, args: Record<string, unknown>, as: Partial<Connection> = {}) => {
    const r = await cf.callTool({ ...conn(cf, me(res)), ...as }, name, args);
    return r as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: { text?: string }[] };
  };

  /** The newest moment one of this person's AI tools read their context. */
  const lastRead = (user: string) => [
    ...(opts.provider?.listConnections(user) ?? []).map((c) => ({ name: c.client_name || clientLabel(cf, c.client_id), at: c.last_read_at })),
    ...listHookKeys(cf, user).map((k) => ({ name: `Claude Code on ${k.label}`, at: k.last_used })),
  ].filter((t): t is { name: string; at: string } => !!t.at).sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;

  /** The moves that wait for this person, one entry for each question: what an AI tool asked for in one go is one. */
  const asksOf = (user: string, moves: ReturnType<typeof waitingMoves>) => {
    const groups = new Map<string, typeof moves>();
    for (const m of moves) groups.set(m.group ?? m.id, [...(groups.get(m.group ?? m.id) ?? []), m]);
    const list = [...groups], outcomes = moveOutcomes(cf, user, list.map(([, ms]) => ({ ids: ms.map((m) => m.record), to: ms[0].to })), toolsOf(user));
    return list.map(([id, ms], i) => {
      const { dest, items } = outcomes[i], byId = new Map(items.map((x) => [x.id, x]));
      return { id, to: ms[0].to, by: ms[0].by === user ? null : cf.store.user(ms[0].by)?.label ?? "someone", tool: ms[0].tool,
               more: dest.more, fewer: dest.fewer, invited: dest.invited, rules: dest.rules, one_way: dest.one_way, tools_lose: dest.tools_lose, seen: dest.seen,
               items: ms.flatMap((m) => { const x = byId.get(m.record); return x ? [{ ...x, move: m.id, from: m.from }] : []; }) };
    });
  };

  /** Left out when a product can't say it right now: the app opens all the same. */
  const said = <T>(what: string, f: () => T) => { try { return f(); } catch (e) { console.error(`The ${what} failed: ${(e as Error).message}`); return undefined; } };
  router.get("/me", (_req, res) => {
    const user = me(res);
    const u = cf.store.user(user)!;
    const access = new Access(cf.store, conn(cf, user));
    const items = cf.store.current(access.readable).length;
    const v = reviewer(cf, user), waiting = waitingMemories(cf, v), moves = waitingMoves(cf, v), rules = waiting.filter((m) => m.kind === "rule").length;
    const skillsWaiting = skillsForReview(cf, user).length;
    const changedSources = sourceChanged(cf, access).filter((x) => x.writable).length;
    const { documents } = cf.knowledge.usage(access.readable), tidy = duplicates(cf, user);
    res.json({
      user, label: u.label, email: primaryEmail(cf, user) ?? null, csrf: (res.locals.session as WebSession).csrf,
      counts: { memories: items, review: waiting.length + moves.length + skillsWaiting + changedSources,
                // The same, by kind, so the app can say "1 rule and 4 moves".
                waiting: { rules, memories: waiting.length - rules, moves: moves.length, skills: skillsWaiting, sources: changedSources },
                skills: skillRecords(cf.store, access.readable).filter((s) => isCurrent(s)).length, duplicates: tidy.suggestions.length + tidy.memories.length,
                // One for each question on the Needs you page: what the badge on Home says. Tidying up isn't one.
                decisions: waiting.length + new Set(moves.map((m) => m.group ?? m.id)).size + skillsWaiting,
                documents, chats: opts.library?.list(user, { limit: 1 }).sessions.length ?? 0,
                setup: (opts.provider?.listConnections(user) ?? []).filter((c) => !c.last_read_at && !c.untracked).length },
      // Where the Documents tab opens: Personal when it has any, else the first space that does.
      documents_in: documents ? spacesForUser(cf, user).map((s) => s.path).sort((a, b) => Number(b.startsWith("~")) - Number(a.startsWith("~")) || a.localeCompare(b)).find((p) => cf.knowledge.usage([access.byPath(p)!.id]).documents) ?? null : null,
      documents_note: opts.documentsNote,
      documents_closed: cf.knowledgeClosed(user, access.byPath("~")!.id),
      // For the one next step on Home.
      suggested: suggestedBy(cf, v), answers: answersFor(cf, access),
      invitations: invitesForUser(cf, user), last_read: lastRead(user),
      tools: (opts.provider?.listConnections(user) ?? []).length + listHookKeys(cf, user).length,
      brought: cf.store.memories(access.readable).some((m) => m.provenance.actor.user === user && m.provenance.sources.some((s) => s.kind === "import" || s.kind === "bundle")),
      spaces: spacesForUser(cf, user).map((s) => ({ path: s.path, name: s.path.startsWith("~") ? s.name : access.called(access.byPath(s.path)!.id), writable: s.writable, description: s.description, personal: s.path.startsWith("~") })),
      features: [...(opts.features ?? []), "knowledge", ...(opts.library ? ["library"] : [])], links: opts.linksFor?.(user) ?? [], admin: opts.isAdmin?.(user) ?? false, plan: said("plan line", () => opts.planFor?.(user)), notices: said("notices", () => opts.noticesFor?.(user)) ?? [],
    });
  });

  router.get("/brief", async (req, res) => {
    // ?paste=1: to copy by hand where a tool can't be connected. Only from their own space, so that nothing shared or
    // restricted leaves unnoticed; without the lines that only a connected tool can act on. "" when nothing is saved yet.
    if (req.query.paste === "1") {
      const b = (await tool(res, "get_context_brief", {}, { granted: ["~"], default_write_space: "~" })).structuredContent as { markdown: string; sections: { name: string }[] };
      const says = b.sections.some((s) => !["owner", "spaces", "skills"].includes(s.name));
      res.json({ markdown: says ? b.markdown.split("\n").filter((l) => !/^(Spaces you can save to: |Skills you can load with get_skill|_.*Use search for more; )/.test(l)).join("\n").trim() : "" });
      return;
    }
    const focus = typeof req.query.focus === "string" && req.query.focus.trim() ? req.query.focus.trim().slice(0, 200) : undefined;
    const r = await tool(res, "get_context_brief", focus ? { focus } : {});
    const b = r.structuredContent as { markdown?: string; focus?: { id: string; type: string; label: string; space: string } | null; omitted?: { count: number };
      sections?: { name: string; items: { id: string; kind?: string; text: string; space: string }[] }[] } | undefined;
    // For Home: the same memories in the same order, as a person reads them. What only tells a tool how to use the server
    // (spaces to save to, skills by name) is left out, and every line can be opened and changed by its id.
    const user = me(res), meId = cf.store.user(user)!.me, access = new Access(cf.store, conn(cf, user));
    const label = (id?: string) => { const e = id && id !== meId ? cf.store.get(id) as Entity | undefined : undefined; return e && access.readable.has(e.space) ? e.label : null; };
    const groups: Record<"rules" | "you" | "now" | "more", { id: string; kind: string; text: string; space: string; about: string | null }[]> = { rules: [], you: [], now: [], more: [] };
    const add = (to: keyof typeof groups, m: Memory | undefined, text?: string) => {
      if (m && !Object.values(groups).some((g) => g.some((x) => x.id === m.id))) groups[to].push({ id: m.id, kind: m.kind, text: text ?? m.text, space: access.path(m.space), about: text ? null : label(m.about[0]) });
    };
    const role = b?.sections?.some((s) => s.name === "owner") ? cf.store.current(access.readable).find((m) => m.kind === "fact" && m.key === "role" && m.about[0] === meId && m.state === "confirmed") : undefined;
    add("you", role);
    for (const s of b?.sections ?? []) if (["rules", "focus", "preferences", "active"].includes(s.name)) for (const i of s.items) {
      const m = i.id.startsWith("mem_") ? cf.store.get(i.id) as Memory | undefined : undefined, now = m?.kind === "status" || m?.kind === "handoff";
      // For a space, one line holds the status and the next step of one project.
      add(m?.kind === "rule" ? "rules" : now ? "now" : s.name === "preferences" ? "you" : "more", m, now && b?.focus?.type === "space" ? i.text : undefined);
    }
    res.json({ markdown: String(b?.markdown ?? r.content?.[0]?.text ?? ""), focus: b?.focus ?? null, sections: groups, omitted: b?.omitted?.count ?? 0 });
  });

  // Everything current this person can read, optionally filtered. Small enough to filter here for a person's context.
  router.get("/context", (req, res) => {
    const user = me(res);
    const access = new Access(cf.store, conn(cf, user));
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "", matches = matcher(q);
    const kind = typeof req.query.kind === "string" ? req.query.kind : "";
    const space = typeof req.query.space === "string" ? req.query.space : "";
    const about = typeof req.query.about === "string" ? req.query.about : "";
    // One memory by id; or only what needs an update: a "where it stands" that nobody touched for a while.
    const id = typeof req.query.id === "string" ? req.query.id : "";
    const old = req.query.old === "1" ? new Date(Date.now() - STALE_DAYS * 86_400_000).toISOString() : "";
    // What was brought in from another AI since a moment: "See them", right after.
    const brought = typeof req.query.brought === "string" ? req.query.brought : "";
    const entities = cf.store.entities(access.readable).filter((e: Entity) => isCurrent(e));
    const byId = new Map(entities.map((e) => [e.id, e]));
    const meId = cf.store.user(user)!.me;
    const inSpace = (id: string) => !space || access.path(id) === space || access.path(id).startsWith(`${space}/`);
    const label = (id: string) => (id === meId ? "You" : byId.get(id)?.label ?? "");
    const asked = new Map(waitingMoves(cf, reviewer(cf, user)).map((m) => [m.record, { move_to: m.to, move_ask: m.group ?? m.id, move_by: m.tool }]));
    const memories = cf.store.current(access.readable)
      .filter((m) => (!kind || m.kind === kind) && inSpace(m.space) && (!about || m.about.includes(about) || m.scope.includes(about)))
      .filter((m) => (!id || m.id === id) && (!old || (m.kind === "status" && m.state === "confirmed" && m.updated_at < old)))
      .filter((m) => !brought || (m.created_at >= brought && m.provenance.sources.some((s) => s.kind === "import")))
      .filter((m) => !q || matches(`${m.text} ${m.about.map(label).join(" ")}`))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 500)
      .map((m) => ({
        id: m.id, kind: m.kind, text: m.text, detail: m.detail, space: access.path(m.space), state: m.state,
        writable: access.writable.has(m.space), about: m.about.filter((a) => byId.has(a)).map((a) => ({ id: a, label: label(a), me: a === meId })),
        from: writerLabel(cf, access, m), created_at: m.created_at, updated_at: m.updated_at, ...(m.state === "proposed" ? { yours_to_accept: cf.mayDecide(user, m, access) } : {}), ...asked.get(m.id),
      }));
    const counts = new Map<string, number>();
    for (const m of cf.store.current(access.readable)) for (const a of m.about) counts.set(a, (counts.get(a) ?? 0) + 1);
    res.json({
      memories,
      entities: entities.filter((e) => inSpace(e.space) && (!q || e.label.toLowerCase().includes(q) || e.aliases.some((a) => a.toLowerCase().includes(q))))
        .map((e) => ({ id: e.id, label: e.id === meId ? "You" : e.label, type: e.id === meId ? "you" : e.type, space: access.path(e.space),
                       aliases: e.aliases, description: e.description ?? null, memories: counts.get(e.id) ?? 0, writable: access.writable.has(e.space) }))
        .sort((a, b) => b.memories - a.memories || a.label.localeCompare(b.label)),
    });
  });

  // ?space=<path>: only that space and its readable sub-spaces, with neighbours one link away marked `outside`.
  router.get("/graph", (req, res) => {
    if (typeof req.query.space !== "string" || !req.query.space) { res.json(graphData(cf, me(res))); return; }
    const g = graphData(cf, me(res), { space: req.query.space });
    if (!g) return fail(res, 404, "That space doesn't exist or you can't see it.", "not_found");
    res.json(g);
  });

  // What was saved, and whether it is in force or waits for an answer (a rule in a shared space, saved by a non-owner).
  type Answer = Awaited<ReturnType<typeof tool>>;
  /** Refused as a whole (a plan's limit, a full disk): says so, in the server's words. */
  const refused = (res: Response, r: Answer) => { if (!r.isError) return false;
    const e = (r.structuredContent as { error: { code: string; message: string } }).error; fail(res, e.code === "limit_exceeded" ? 413 : 400, e.message, e.code); return true; };
  const saved = (sc: { created?: { id: string }[]; merged?: { id: string }[] }) => {
    const id = sc.created?.[0]?.id ?? sc.merged?.[0]?.id ?? null;
    return { id, state: id ? (cf.store.get(id) as Memory | undefined)?.state ?? null : null };
  };

  router.post("/memories", json, async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.text !== "string" || typeof b.kind !== "string") return fail(res, 400, "Write something first.");
    const item: Record<string, unknown> = { kind: b.kind, text: b.text };
    if (typeof b.space === "string" && b.space) item.space = b.space;
    if (Array.isArray(b.about) && b.about.length) item.about = b.about.filter((x) => typeof x === "string").slice(0, 10);
    const r = await tool(res, "remember", { memories: [item] });
    if (refused(res, r)) return;
    const sc = (r.structuredContent ?? {}) as { created?: { id: string }[]; merged?: { id: string }[]; skipped?: { message: string }[] };
    if (sc.skipped?.length) return fail(res, 400, sc.skipped[0].message);
    res.status(201).json(saved(sc));
  });

  // A suggestion this person can accept is answered with what the page showed (POST /review/:id). Saving it like any other
  // memory would put it in force, for everyone in a shared space, without having said so.
  const unanswered = (user: string, m: Memory) => m.state === "proposed" && cf.mayDecide(user, m);

  // Edit = a new version that supersedes the old one, so the history is kept and the AI tools see the change.
  router.patch("/memories/:id", json, async (req, res) => {
    const user = me(res);
    const access = new Access(cf.store, conn(cf, user));
    const old = cf.store.get(String(req.params.id)) as Memory | undefined;
    if (!old || !old.id.startsWith("mem_") || !access.readable.has(old.space) || !isCurrent(old)) return fail(res, 404, "That memory is gone.", "not_found");
    if (!access.writable.has(old.space)) return fail(res, 403, `You can't change things in ${access.path(old.space)}.`, "forbidden_space");
    if (unanswered(user, old)) return fail(res, 409, "This waits for your answer. Accept it or dismiss it first.", "waiting");
    const b = (req.body ?? {}) as Record<string, unknown>;
    const text = typeof b.text === "string" ? b.text : old.text;
    const kind = typeof b.kind === "string" ? b.kind : old.kind;
    const detail = typeof b.detail === "string" ? b.detail.trim() : old.detail ?? "";
    // Subjects this person can't see (a colleague's own entry, for one) aren't in what the page sent: they stay.
    const about = Array.isArray(b.about) ? keepHidden(access, old, b.about.filter((x): x is string => typeof x === "string").slice(0, 10)) : old.about;
    if (text.trim() === old.text && kind === old.kind && detail === (old.detail ?? "") && JSON.stringify(about) === JSON.stringify(old.about)) { res.json({ id: old.id, unchanged: true }); return; }
    const r = await tool(res, "remember", { memories: [{ kind, text, ...(detail ? { detail } : {}), about: about.length ? about : ["me"], scope: old.scope, space: access.path(old.space),
                                                          ...(old.key ? { key: old.key } : {}), supersedes: old.id }] });
    if (refused(res, r)) return;
    const sc = (r.structuredContent ?? {}) as { created?: { id: string }[]; merged?: { id: string }[]; skipped?: { message: string }[] };
    if (sc.skipped?.length) return fail(res, 400, sc.skipped[0].message);
    const now = saved(sc);
    res.json({ ...now, ...(now.id ? { undo: undoEdit(cf, user, old.id, { id: now.id, created: !!sc.created?.length }) } : {}) });
  });

  // Split one memory that mixes subjects into several: the first part is the new version (history kept), the rest are new.
  router.post("/memories/:id/split", json, async (req, res) => {
    const user = me(res);
    const access = new Access(cf.store, conn(cf, user));
    const old = cf.store.get(String(req.params.id)) as Memory | undefined;
    if (!old || !old.id.startsWith("mem_") || !access.readable.has(old.space) || !isCurrent(old)) return fail(res, 404, "That memory is gone.", "not_found");
    if (!access.writable.has(old.space)) return fail(res, 403, `You can't change things in ${access.path(old.space)}.`, "forbidden_space");
    if (unanswered(user, old)) return fail(res, 409, "This waits for your answer. Accept it or dismiss it first.", "waiting");
    const parts = (Array.isArray((req.body as { parts?: unknown })?.parts) ? (req.body as { parts: unknown[] }).parts : [])
      .map((p) => (p ?? {}) as Record<string, unknown>)
      .map((p) => ({ text: typeof p.text === "string" ? p.text.trim() : "", kind: typeof p.kind === "string" ? p.kind : old.kind,
                     about: Array.isArray(p.about) ? p.about.filter((x): x is string => typeof x === "string").slice(0, 10) : [] }))
      .filter((p) => p.text);
    if (parts.length < 2) return fail(res, 400, "Write at least two parts.");
    if (parts.length > 10) return fail(res, 400, "At most 10 parts.");
    // Said before anything is saved: the parts would be there while the rule they replace stays.
    const no = new Policy(cf.store, access, { user, person: true }).retireRecordRefusal(old);
    if (no) return fail(res, 403, no, "forbidden_space");
    const space = access.path(old.space);
    const r = await tool(res, "remember", { memories: parts.map((p, i) => ({ kind: p.kind, text: p.text, about: i === 0 ? keepHidden(access, old, p.about.length ? p.about : ["me"]) : p.about.length ? p.about : ["me"], scope: old.scope, space,
      ...(old.key && i === 0 ? { key: old.key } : {}), ...(i === 0 ? { supersedes: old.id } : {}) })) });
    if (refused(res, r)) return;
    const sc = (r.structuredContent ?? {}) as { created?: { id: string }[]; skipped?: { message: string }[] };
    if (sc.skipped?.length) return fail(res, 400, sc.skipped[0].message);
    if (isCurrent(cf.store.get(old.id) as Memory)) await tool(res, "forget", { ref: old.id, mode: "end", reason: "split in the web app" });
    res.json({ ids: (sc.created ?? []).map((c) => c.id) });
  });

  // One memory and its earlier versions, newest first, also when it ended: what it says, what replaced it, and for each
  // what bringing it back would do (`back`), for people who may write there.
  router.get("/memories/:id/history", (req, res) => {
    const user = me(res), past = new Past(cf, user), { access } = past, id = String(req.params.id);
    const versions: { id: string; kind: string; text: string; detail: string | null; from: string; space: string; created_at: string; ended_at: string | null; in_force: boolean; back?: Back; why?: string; same?: Same }[] = [];
    const top = cf.store.get(id) as Memory | undefined, seen = new Set<string>();
    for (let cur = top; cur && cur.id.startsWith("mem_") && access.readable.has(cur.space) && !seen.has(cur.id) && versions.length < 50; cur = cur.supersedes ? cf.store.get(cur.supersedes) as Memory | undefined : undefined) {
      seen.add(cur.id);
      // Of one that counts now, its earlier versions can take its place; of one that ended, only itself.
      const x = access.writable.has(cur.space) && (isCurrent(top!) ? cur.id !== id : cur.id === id) ? past.offer(cur.id, isCurrent(top!) ? id : undefined) : undefined;
      versions.push({ id: cur.id, kind: cur.kind, text: cur.text, detail: cur.detail ?? null, from: writerLabel(cf, access, cur), space: access.path(cur.space),
                      created_at: cur.created_at, ended_at: cur.valid_to ?? null, in_force: isCurrent(cur) && cur.state === "confirmed", ...(x ? "why" in x ? { why: x.why, ...(x.same ? { same: x.same } : {}) } : { back: x } : {}) });
    }
    if (!versions.length) return fail(res, 404, "That memory is gone.", "not_found");
    const newer = isCurrent(top!) ? undefined : past.newest(top!);
    res.json({ versions, newer: newer && isCurrent(newer) ? { id: newer.id, text: newer.text } : null });
  });

  // "Undo" after ending or editing, "Bring it back" and "Use this version" (§8.1): for exactly what the page showed (`seen`).
  router.post("/memories/:id/reopen", json, async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      const r = await bringBack(cf, conn(cf, me(res)), String(req.params.id), { ...(typeof b.over === "string" ? { over: b.over } : {}), seen: String(b.seen ?? "") });
      if ("why" in r) return fail(res, r.code === "not_found" ? 404 : r.code === "forbidden_space" ? 403 : 409, r.why, r.code);
      res.json(r);
    } catch (e) { if (e instanceof CFError) return fail(res, 400, e.message, e.code); throw e; }
  });

  const forget = (mode: "end" | "delete") => async (req: Request, res: Response) => {
    const r = await tool(res, "forget", { ref: String(req.params.id), mode, reason: mode === "end" ? "ended in the web app" : "deleted in the web app" });
    if (r.isError) return fail(res, 400, String(r.content?.[0]?.text ?? "Couldn't do that.").replace(/^[a-z_]+: /, ""));
    // The way back, for the message: not after deleting, which is final.
    const undo = mode === "end" && String(req.params.id).startsWith("mem_") ? new Past(cf, me(res)).undo(String(req.params.id)) : undefined;
    res.json({ ok: true, ...(undo ? { undo } : {}) });
  };
  // Several at once, and their "Undo".
  const some = (req: Request, res: Response) => {
    const x = (req.body as { ids?: unknown } | undefined)?.ids, ids = Array.isArray(x) ? x.filter((i): i is string => typeof i === "string") : [];
    if (ids.length && ids.length <= 500) return ids;
    return void fail(res, 400, ids.length ? "At most 500 at a time." : "Select something first.");
  };
  router.post("/items/end", json, (req, res) => { const ids = some(req, res); if (ids) res.json(endSeveral(cf, me(res), ids)); });
  router.post("/items/back", json, async (req, res) => {
    const ids = some(req, res);
    if (!ids) return;
    try { res.json({ back: await putBack(cf, conn(cf, me(res)), ids) }); }
    catch (e) { if (e instanceof CFError) return fail(res, e.code === "limit_exceeded" ? 413 : 400, e.message, e.code); throw e; }
  });
  router.post("/items/:id/end", forget("end"));
  router.delete("/items/:id", forget("delete"));

  // ?id=<memory>: only that suggestion, as Context opens it.
  router.get("/review", (req, res) => {
    if (typeof req.query.id === "string" && req.query.id) { res.json({ proposed: pendingFor(cf, me(res), req.query.id).proposed, moves: [] }); return; }
    const p = pendingFor(cf, me(res));
    // Confirmed memories whose cited passage changed or went (Knowledge Library §9.5), for the people who can act on them.
    const source_changed = sourceChanged(cf, new Access(cf.store, conn(cf, me(res))), { limit: 200 }).filter((x) => x.writable);
    res.json({ proposed: p.proposed, moves: asksOf(me(res), p.moves), skills: skillsForReview(cf, me(res)), source_changed });
  });
  // What became of something this person suggested: read, so it goes.
  router.delete("/review/answers/:id", (req, res) => { cf.store.deleteAnswer(String(req.params.id), me(res)); res.json({ ok: true }); });
  // "Still true": checked against the document as it is now; the citation moves to the current passage. Never automatic.
  router.post("/review/source-changed/:id", json, (req, res) => {
    if ((req.body as Record<string, unknown> | undefined)?.action !== "still_true") return fail(res, 400, "action is still_true");
    if (!markSourceChecked(cf, new Access(cf.store, conn(cf, me(res))), String(req.params.id))) return fail(res, 404, "This was already answered.", "not_found");
    res.json({ ok: true });
  });
  router.post("/review/:id", json, async (req, res) => {
    const user = me(res);
    const id = String(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>, action = body.action;
    // "Undo", right after accepting: it waits again, and what it had replaced is back.
    if (action === "undo") {
      if (!cf.undoConfirm(user, id)) return fail(res, 409, "This changed since, so it can't be undone here. Open it in Context to change it.", "changed");
      res.json({ ok: true }); return;
    }
    const GONE = "This was already answered.";
    // An answer counts for what the page showed (§8.1). Checked in the same step as the answer itself: nothing awaits in between.
    const changed = (seen: string) => body.seen !== seen && !!fail(res, 409, "This changed since you looked, so nothing was decided. Check it, then answer again.", "changed");
    // A review group (one bulk move, spec §5.4.4.1): confirmed or rejected as a whole; `except` lists the moves the
    // person deselected, which stay where they are.
    if (id.startsWith("rvg_") || id.startsWith("mov_")) {
      const waiting = () => asksOf(user, waitingMoves(cf, reviewer(cf, user)).filter((m) => m.group === id || m.id === id))[0], ask = waiting();
      if (!ask) return fail(res, 404, GONE, "not_found");
      if (action !== "confirm" && action !== "reject") return fail(res, 400, "action is confirm or reject");
      if (changed(ask.seen)) return;
      if (action === "reject") { for (const x of ask.items) cf.store.deletePendingMove(x.move); res.json({ ok: true }); return; }
      const ex = Array.isArray(body.except) ? body.except.filter((x): x is string => typeof x === "string").slice(0, 1000) : [];
      const going = ask.items.filter((x) => !ex.includes(x.move) && !ex.includes(x.id));
      try {
        // The product's own check first, as for a move by hand: what comes into somebody's space counts there.
        const moved = await cf.decideNow(conn(cf, user), { moves: going.map((x) => ({ ref: x.id, space: ask.to })) }, () => {
          // Again, now that nothing can happen in between: it may have been answered, or changed, while that ran.
          const now = waiting();
          return !now ? "gone" as const : now.seen !== ask.seen ? "changed" as const : confirmMoves(cf, user, id, ask.items, ex, ask.to);
        });
        if (moved === "gone") return fail(res, 404, GONE, "not_found");
        if (moved === "changed") return void changed("");
        res.json(moved ? { ok: true, moved } : { ok: false });
      } catch (e) { if (e instanceof CFError) return fail(res, 400, e.message, e.code); throw e; }
      return;
    }
    const rule = pendingFor(cf, user, id).proposed[0];
    if (!rule) return fail(res, 404, GONE, "not_found");
    if (changed(rule.seen)) return;
    if (action === "confirm") {
      // The person may change the wording first (Knowledge Library §9.5): their own write, then their confirmation.
      if (body.text !== undefined || body.detail !== undefined) {
        try { cf.editProposal(user, id, { text: body.text, detail: body.detail }); }
        catch (e) { return fail(res, 400, e instanceof CFError ? e.message : "Couldn't save that wording.", e instanceof CFError ? e.code : undefined); }
      }
      if (!cf.confirmMemory(user, id)) return fail(res, 403, "You can't confirm this one.", "forbidden_space");
      res.json({ ok: true }); return;
    }
    // Rejected proposals are deleted; one from a document isn't offered again (Knowledge Library §9.4).
    if (action === "reject") {
      if (!cf.reject(user, id)) return fail(res, 400, "Couldn't reject it.");
      res.json({ ok: true }); return;
    }
    // Keep the confirmed memory it resembles, and add this proposal's citation to it (Knowledge Library §9.4).
    if (action === "keep_existing") {
      if (typeof body.existing !== "string" || !cf.keepExisting(user, id, body.existing)) return fail(res, 400, "Couldn't keep the existing memory.");
      res.json({ ok: true }); return;
    }
    // An assistant saved a liking as a rule: keep it, as a preference (a new version; the rule ends, history kept).
    if (action === "as_preference") {
      const m = cf.store.get(id) as Memory;
      const access = new Access(cf.store, conn(cf, user));
      if (!access.writable.has(m.space)) return fail(res, 403, `You can't change things in ${access.path(m.space)}.`, "forbidden_space");
      const r = await tool(res, "remember", { memories: [{ kind: "preference", text: m.text, ...(m.detail ? { detail: m.detail } : {}), about: m.about.length ? m.about : ["me"],
        scope: m.scope, space: access.path(m.space), supersedes: m.id }] });
      const sc = (r.structuredContent ?? {}) as { created?: { id: string }[]; skipped?: { message: string }[] };
      if (sc.skipped?.length) return fail(res, 400, sc.skipped[0].message);
      cf.answer(user, m, "preference");
      count(cf.store.db, "saving", "review_rule_to_preference");
      res.json({ ok: true, id: sc.created?.[0]?.id ?? null }); return;
    }
    fail(res, 400, "action is confirm, reject, undo, keep_existing or as_preference");
  });
  // Several suggestions from one document at once (Knowledge Library §9.5): exactly the ones the page listed, each with its
  // `seen`. Rules are never accepted this way. Anything else from that document keeps waiting for its own look.
  router.post("/review/documents/:doc", json, (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.action !== "confirm" && b.action !== "reject") return fail(res, 400, "action is confirm or reject");
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 1000).map((x) => (x ?? {}) as { id?: unknown; seen?: unknown });
    const doc = String(req.params.doc), waiting = new Map(pendingFor(cf, me(res)).proposed.map((p) => [p.id, p]));
    const cited = items.flatMap((x) => { const p = waiting.get(String(x.id)); return p && (b.action === "reject" || p.kind !== "rule") && CF.citedDocuments(cf.store.get(p.id) as Memory).includes(doc) ? [{ id: p.id, same: p.seen === x.seen }] : []; });
    if (cited.length && (cited.length < items.length || cited.some((x) => !x.same))) return fail(res, 409, "These changed since you looked, so nothing was decided. Check them, then answer again.", "changed");
    const n = cf.decideDocument(me(res), doc, b.action, [], cited.map((x) => x.id));
    if (!n) return fail(res, 404, "These were already answered.", "not_found");
    res.json({ ok: true, count: n });
  });

  // This person's AI tools and the spaces each may see: connected apps, and the keys Claude Code on a computer uses.
  const toolsOf = (user: string) => [
    ...(opts.provider?.listConnections(user) ?? []).map((c) => ({ name: c.client_name || clientLabel(cf, c.client_id), granted: c.granted })),
    ...listHookKeys(cf, user).map((k) => ({ name: k.label, granted: k.spaces })),
  ];
  // Before moving: every space these could go to, who would see them there, and what happens to the rules among them.
  // `offer: true` also lists what belongs with them (the project they are about, what is known about a project).
  router.post("/move/preview", json, (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === "string") : [];
    if (!ids.length) return fail(res, 400, "Select something first.");
    if (ids.length > 500) return fail(res, 400, "At most 500 at a time.");
    const look = lookAtMove(cf, me(res), ids, { offer: b.offer === true, tools: toolsOf(me(res)) });
    if (!look.ids.length) return fail(res, 404, "Those memories are gone.", "not_found");
    res.json(look);
  });

  // Many items at once (spec §5.4.4.1): move to a space and/or file under more people or projects. Same rules as an
  // AI tool's bulk call: moves that let more people see something wait for review. With `confirm: true` and the `seen`
  // of a preview, the move is proposed and confirmed in this request (§8.1, "A move made by hand").
  router.post("/bulk", json, async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === "string") : [];
    if (!ids.length) return fail(res, 400, "Select something first.");
    if (ids.length > 500) return fail(res, 400, "At most 500 at a time.");
    const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 20) : []);
    const item: Record<string, unknown> = { select: { ids }, max: ids.length };
    if (b.confirm !== undefined) {
      if (b.confirm !== true || typeof b.seen !== "string" || typeof b.move_to !== "string" || b.add_about || b.remove_about || b.dry_run) return fail(res, 400, "To confirm a move, send ids, move_to and the preview's seen.");
      try {
        const restore = Array.isArray(b.restore) ? b.restore.filter((x): x is string => typeof x === "string").slice(0, 500) : [];
        const moved = await moveNow(cf, conn(cf, me(res)), { ids, move_to: b.move_to, seen: b.seen, restore }, toolsOf(me(res)));
        if (moved.changed) { res.status(409).json({ error: "changed", ...moved }); return; }
        res.json(moved);
      } catch (e) { if (e instanceof CFError) return fail(res, 400, e.message, e.code); throw e; }
      return;
    }
    if (typeof b.move_to === "string" && b.move_to) item.move_to = b.move_to;
    if (strs(b.add_about).length) item.add_about = strs(b.add_about);
    if (strs(b.remove_about).length) item.remove_about = strs(b.remove_about);
    const r = await tool(res, "remember", { bulk: [item], ...(b.dry_run === true ? { dry_run: true } : {}) });
    const sc = (r.structuredContent ?? {}) as { bulk?: Record<string, unknown>[]; skipped?: { message: string }[]; warnings?: { message: string }[] };
    if (r.isError) return fail(res, 400, String(r.content?.[0]?.text ?? "Couldn't do that.").replace(/^[a-z_]+: /, ""));
    if (sc.skipped?.length) return fail(res, 400, sc.skipped[0].message);
    res.json({ ...(sc.bulk?.[0] ?? {}), warnings: (sc.warnings ?? []).map((w) => w.message) });
  });

  router.get("/dossier", async (req, res) => {
    const topic = typeof req.query.topic === "string" ? req.query.topic.trim().slice(0, 500) : "";
    if (!topic) return fail(res, 400, "Say what it's about.");
    const budget = Number(req.query.budget ?? 4000);
    const r = await tool(res, "get_dossier", { topic, budget_tokens: Number.isInteger(budget) ? budget : 4000 });
    if (r.isError) return fail(res, 400, String(r.content?.[0]?.text ?? "Couldn't do that.").replace(/^[a-z_]+: /, ""));
    res.json(r.structuredContent);
  });

  router.get("/timeline", (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    res.json(timeline(cf, me(res), { before: q.before, space: q.space, limit: q.limit ? Number(q.limit) : undefined }));
  });

  // One space at a glance (the space overview page) and its description (owners).
  router.get("/spaces/:path/overview", (req, res) => {
    try {
      const o = spaceOverview(cf, me(res), String(req.params.path)), g = grantsFor(cf, me(res));
      // Whether any of their AI tools gets this space: the page says what those read.
      res.json({ ...o, tools: toolsOf(me(res)).filter((t) => g.canRead(t.granted, o.space.path)).length });
    } catch (e) {
      if (e instanceof CFError) return fail(res, e.code === "not_found" ? 404 : 400, e.message, e.code);
      throw e;
    }
  });
  // Personal items that look as if they belong in a shared space, for its owners to pick and move (nothing moves here).
  router.get("/spaces/:path/move-suggestions", (req, res) => {
    try { res.json(moveSuggestions(cf, me(res), String(req.params.path))); }
    catch (e) {
      if (e instanceof CFError) return fail(res, e.code === "not_found" ? 404 : e.code === "forbidden_space" ? 403 : 400, e.message, e.code);
      throw e;
    }
  });
  router.patch("/spaces/:path", json, (req, res) => {
    try { res.json({ ok: true, ...describeSpace(cf, me(res), String(req.params.path), (req.body ?? {}) as { name?: unknown; description?: unknown }), message: "Saved." }); }
    catch (e) {
      if (e instanceof CFError) return fail(res, e.code === "not_found" ? 404 : e.code === "forbidden_space" ? 403 : 400, e.message, e.code);
      throw e;
    }
  });

  router.get("/duplicates", (_req, res) => { res.json(duplicates(cf, me(res))); });
  router.post("/duplicates", json, (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const keep = String(b.keep ?? ""), drop = String(b.drop ?? "");
    if (b.action === "ask_again") { askAgain(cf, me(res), keep, drop); res.json({ ok: true }); return; }
    if (b.action === "dismiss") { dismissDuplicate(cf, me(res), keep, drop); res.json({ ok: true }); return; }
    if (b.action === "keep_memory") { try { keepMemory(cf, me(res), keep, drop); res.json({ ok: true }); } catch (e) { fail(res, 400, (e as Error).message); } return; }
    if (b.action !== "merge") return fail(res, 400, "action is merge, keep_memory, dismiss or ask_again");
    try { res.json(mergeEntities(cf, me(res), keep, drop, { share: b.share === true })); } catch (e) { fail(res, 400, (e as Error).message); }
  });

  // Health for admins: requests, errors and tool calls per hour, busiest routes and tools, sign-ins. No content.
  router.get("/admin/health", (_req, res) => {
    if (!opts.isAdmin?.(me(res))) return fail(res, 404, "No such API.", "not_found");
    res.json({ ...health(cf.store.db, 48), schema: schemaVersions(cf.store.db), uptime_s: Math.round(process.uptime()), node: process.version });
  });
  mountSkillsApi(router, cf, me);
  if (opts.provider && opts.baseUrl) mountSettingsApi(router, cf, sessions, opts as SettingsApiOptions);
  if (opts.library && opts.baseUrl) mountLibraryApi(router, cf, opts.library, me, opts.baseUrl);
  mountKnowledgeApi(router, cf, me);
  mountSourcesApi(router, cf, me, opts.isAdmin);
  if (opts.isAdmin && opts.coreAdmin !== false) mountCoreAdminApi(router, cf, { me, isAdmin: opts.isAdmin, provider: opts.provider });
  opts.extend?.(router, me);
  router.use((_req, res) => { res.status(404).json({ error: "not_found", message: "No such API." }); });
  app.use("/api/v1", router);
}
