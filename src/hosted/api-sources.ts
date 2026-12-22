// Knowledge sources over HTTP for the web app and scripts, under /api/v1 (session cookie + CSRF):
//
//   GET    /knowledge/sources?space=<path>       the space's sources, what can be connected, and who can read them
//   POST   /knowledge/sources                    connect one { space, kind, name?, config, secret?, every_minutes? } (owners)
//   PATCH  /knowledge/sources/:id                change { name?, config?, secret?, every_minutes?, propose? } (owners) or { state } (editors)
//   POST   /knowledge/sources/:id/sync           run now (editors and owners)
//   POST   /knowledge/sources/:id/draft          draft memories from its documents now (editors and owners; servers that draft)
//   GET    /knowledge/sources/:id/runs           the last 20 run reports (editors and owners)
//   DELETE /knowledge/sources/:id                remove it with its documents and credential (owners)
//
// Secrets go in once (POST or PATCH `secret`) and never come back: responses carry the account label and scopes only.
import express, { type Response, type Router } from "express";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { SCHEDULE_CHOICES } from "../knowledge/sources.js";
import { CFError } from "../types.js";
import { spacesForUser } from "./accounts.js";

const STATUS: Record<string, number> = { not_found: 404, invalid_input: 400, forbidden_space: 403, limit_exceeded: 403, conflict: 409, unsupported: 403, rate_limited: 429 };

function send(res: Response, e: unknown) {
  if (e instanceof CFError) { res.status(STATUS[e.code] ?? 400).json({ error: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) }); return; }
  res.status(500).json({ error: "internal_error", message: "Something went wrong. Try again." });
}

// How to turn them on is for the people who run the server, and nobody else.
const OFF = "This server can't keep documents up to date from other places.";
const SET_UP = "Sources are off on this server: it has no key to encrypt their credentials with. Set CF_SOURCES_KEY and restart it (see the guide).";

export function mountSourcesApi(router: Router, cf: CF, me: (res: Response) => string, isAdmin: (user: string) => boolean = () => false) {
  const json = express.json({ limit: "64kb" });
  const sources = () => {
    if (!cf.sources) throw new CFError("unsupported", OFF);
    return cf.sources;
  };

  router.get("/knowledge/sources", (req, res) => {
    try {
      const user = me(res);
      cf.hooks.beforeKnowledge?.({ action: "read", user });
      const access = new Access(cf.store, { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" });
      const s = typeof req.query.space === "string" ? access.byPath(req.query.space) : undefined;
      if (!s || !access.readable.has(s.id)) throw new CFError("not_found", "That space doesn't exist or you can't see it.");
      const role = access.role(user, s.id);
      if (!cf.sources) { res.json({ enabled: false, message: isAdmin(user) ? SET_UP : OFF, visible: isAdmin(user) && role === "owner", sources: [], kinds: [] }); return; }
      if (role === "reader") { res.json({ enabled: true, visible: false, sources: [], kinds: [] }); return; }
      const src = cf.sources;
      res.json({
        enabled: true, visible: true, can_manage: role === "owner", owners: cf.store.users().filter((u) => access.role(u.id, s.id) === "owner").map((u) => u.label ?? u.id).slice(0, 20), members: src.memberCount(s.id), space: access.path(s.id),
        min_every_minutes: src.minEvery, server_proposals: cf.serverProposals, schedules: SCHEDULE_CHOICES.filter((m) => m >= src.minEvery),
        kinds: [...src.profiles.values()].map((p) => ({ kind: p.kind, label: p.label, credential: p.credential ?? null })),
        sources: src.list(user, access.path(s.id)),
      });
    } catch (e) { send(res, e); }
  });

  router.post("/knowledge/sources", json, async (req, res) => {
    try {
      const user = me(res);
      const b = (req.body ?? {}) as Record<string, unknown>;
      const view = await sources().add(user, { space: b.space as string, kind: b.kind as string, name: b.name as string,
        config: (b.config && typeof b.config === "object" ? b.config : {}) as Record<string, unknown>, secret: typeof b.secret === "string" ? b.secret : undefined,
        every_minutes: b.every_minutes as number | null | undefined });
      res.status(201).json({ source: view, message: `Connected. Its documents appear under Documents as they are read.` });
    } catch (e) { send(res, e); }
  });

  router.patch("/knowledge/sources/:id", json, async (req, res) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const input: Record<string, unknown> = {};
      for (const k of ["name", "config", "secret", "every_minutes", "state", "propose"]) if (b[k] !== undefined) input[k] = b[k];
      if (input.state !== undefined && input.state !== "active" && input.state !== "paused") throw new CFError("invalid_input", "state is active or paused");
      const view = await sources().update(me(res), String(req.params.id), input);
      res.json({ source: view, message: input.state === "paused" ? "Paused. It won't sync until it's resumed." : input.state === "active" ? "Resumed."
        : input.propose === "on_change" ? "Turned on. After each sync, the assistant drafts memories from new and changed documents; they wait for you under Needs you."
        : input.propose !== undefined ? "Turned off. Nothing is drafted from this source."
        : input.secret !== undefined ? "Saved. It works, and the documents are being read now." : "Saved." });
    } catch (e) { send(res, e); }
  });

  router.post("/knowledge/sources/:id/sync", async (req, res) => {
    try {
      const user = me(res);
      if (req.query.wait === "1") {
        const report = await sources().syncNow(user, String(req.params.id), { wait: true });
        res.json({ report, message: "Synced." });
        return;
      }
      void sources().syncNow(user, String(req.params.id));
      res.status(202).json({ message: "Syncing now. This page updates when it's done." });
    } catch (e) { send(res, e); }
  });

  router.post("/knowledge/sources/:id/draft", (req, res) => {
    try { res.status(202).json(draftReply(cf.requestDrafting(me(res), { source: String(req.params.id) }))); } catch (e) { send(res, e); }
  });

  router.get("/knowledge/sources/:id/runs", (req, res) => {
    try { res.json({ runs: sources().runs(me(res), String(req.params.id)) }); } catch (e) { send(res, e); }
  });

  router.delete("/knowledge/sources/:id", async (req, res) => {
    try {
      const r = await sources().remove(me(res), String(req.params.id));
      res.json({ ok: true, message: `Removed, with its ${r.documents} document${r.documents === 1 ? "" : "s"}${r.credential ? " and its saved key" : ""}.` });
    } catch (e) { send(res, e); }
  });
}

/** The answer to "Draft now", for the web app. */
export function draftReply(a: { queued: number; skipped?: number; message?: string }) {
  const n = a.queued;
  return { queued: n, skipped: a.skipped ?? 0, message: a.message ??
    (n ? `Drafting from ${n} document${n === 1 ? "" : "s"}. The suggestions appear under Needs you in a few minutes.` : "Nothing new to draft: these versions were drafted from already.") };
}
