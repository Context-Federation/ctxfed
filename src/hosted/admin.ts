// The Admin page's data for a self-hosted server: people (with how much they keep and how many tools they connected),
// pending invites, and recent connection problems. Products that run their own admin (plans, billing) turn this off
// with `coreAdmin: false` and serve /api/v1/admin themselves.
import express, { type Response, type Router } from "express";
import type { CF } from "../cf.js";
import { isCurrent } from "../util.js";
import { addUser, inviteEmail } from "./accounts.js";
import { clientLookupFailures, type CFOAuthProvider } from "./oauth.js";
import { newUserId, primaryEmail } from "./signin.js";

export function mountCoreAdminApi(router: Router, cf: CF, opts: { me: (res: Response) => string; isAdmin: (user: string) => boolean; provider?: CFOAuthProvider }) {
  const json = express.json({ limit: "4kb" });
  const only = (res: Response) => { if (opts.isAdmin(opts.me(res))) return true; res.status(404).json({ error: "not_found", message: "No such API." }); return false; };
  const db = cf.store.db;

  router.get("/admin", (_req, res) => {
    if (!only(res)) return;
    const signedIn = new Set((db.prepare("SELECT DISTINCT user FROM identities UNION SELECT user FROM credentials").all() as { user: string }[]).map((r) => r.user));
    const pending = db.prepare("SELECT email, user, created_at FROM invites ORDER BY created_at DESC").all() as { email: string; user: string; created_at: string }[];
    const invitedOnly = new Set(pending.map((i) => i.user).filter((u) => !signedIn.has(u)));
    const counts = new Map<string, number>();
    for (const s of cf.store.spaces()) if (s.kind === "personal" && !s.parent) counts.set(s.owner_user ?? "", 0);
    const roots = new Map(cf.store.spaces().map((s) => [s.id, s]));
    const ownerOf = (space: string) => { let s = roots.get(space); while (s?.parent) s = roots.get(s.parent); return s?.kind === "personal" ? s.owner_user : undefined; };
    for (const r of db.prepare("SELECT type, space, json FROM records").all() as { type: string; space: string; json: string }[]) {
      const o = ownerOf(r.space); if (!o) continue;
      const rec = JSON.parse(r.json) as { valid_to?: string | null };
      if (isCurrent(rec)) counts.set(o, (counts.get(o) ?? 0) + 1);
    }
    const tools = new Map<string, number>();
    for (const u of cf.store.users()) tools.set(u.id, opts.provider?.listConnections(u.id).length ?? 0);
    const since = (user: string) => (db.prepare("SELECT MIN(created_at) AS t FROM identities WHERE user = ?").get(user) as { t: string | null }).t ?? "";
    const users = cf.store.users().filter((u) => !invitedOnly.has(u.id))
      .map((u) => ({ id: u.id, label: u.label, email: primaryEmail(cf, u.id) ?? null, since: since(u.id), items: counts.get(u.id) ?? 0, tools: tools.get(u.id) ?? 0 }));
    const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
    res.json({
      summary: { users: users.length, newThisWeek: users.filter((u) => u.since >= weekAgo).length, items: users.reduce((a, u) => a + u.items, 0), tools: users.reduce((a, u) => a + u.tools, 0) },
      users,
      invites: pending.map((i) => ({ email: i.email, invited_by: "", created_at: i.created_at, accepted_at: null })),
      problems: clientLookupFailures.slice(0, 20).map((p) => ({ at: p.at, client_id: p.client_id, reason: p.reason })),
    });
  });

  // An invite reserves an account for an email: it becomes theirs when they sign in with a provider that verified it.
  router.post("/admin/invites", json, (req, res) => {
    if (!only(res)) return;
    const email = String((req.body as { email?: unknown } | undefined)?.email ?? "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { res.status(400).json({ error: "invalid_input", message: "That doesn't look like an email address." }); return; }
    if (db.prepare("SELECT 1 FROM identities WHERE email = ?").get(email)) { res.status(400).json({ error: "invalid_input", message: `${email} already has an account.` }); return; }
    const existing = db.prepare("SELECT user FROM invites WHERE email = ?").get(email) as { user: string } | undefined;
    if (!existing) { const user = newUserId(); addUser(cf, user, email.split("@")[0]); inviteEmail(cf, user, email); }
    res.json({ ok: true, message: `${email} can now join. No email was sent: send them this server's address and ask them to sign in with that email.` });
  });
  router.delete("/admin/invites/:email", (req, res) => {
    if (!only(res)) return;
    const email = String(req.params.email).toLowerCase();
    const row = db.prepare("SELECT user FROM invites WHERE email = ?").get(email) as { user: string } | undefined;
    if (!row) { res.status(404).json({ error: "not_found", message: "No open invite for that email." }); return; }
    db.prepare("DELETE FROM invites WHERE email = ?").run(email);
    // The reserved account goes too if nobody ever signed in to it.
    const used = db.prepare("SELECT 1 FROM identities WHERE user = ? UNION SELECT 1 FROM credentials WHERE user = ?").get(row.user, row.user);
    if (!used) { db.prepare("DELETE FROM members WHERE user = ?").run(row.user); }
    res.json({ ok: true, message: "Invite removed." });
  });
}
