// The access matrix: every endpoint of the web API, tried by everyone who shouldn't be allowed to use it.
// For each row: signed out, without the CSRF header, an outsider, and each role below the one needed must be refused,
// must learn nothing (no canary text in the answer) and must change nothing (the database is compared before and after).
// Then the least role that may do it must succeed. A new endpoint without a row fails the first test.
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { createHookKey, listHookKeys } from "../src/hosted/hookkeys.js";
import { endSeveral, Past } from "../src/hosted/back.js";
import { pendingFor } from "../src/hosted/review.js";
import { lookAtMove, moveOutcomes } from "../src/hosted/moving.js";
import { takeOutOfSpaces } from "../src/hosted/people.js";
import { createHostedApp } from "../src/hosted/server.js";
import { linkIdentity } from "../src/hosted/signin.js";
import { ended } from "../src/policy.js";
import type { Connection, Memory } from "../src/types.js";

const PW = "correct horse battery staple";
const CANARY = /CANARY-[a-z]+/;
type Role = "outsider" | "reader" | "editor" | "owner";
const WHO: Record<Role, string> = { outsider: "eve", reader: "mia", editor: "rob", owner: "sarah" };
const ORDER: Role[] = ["outsider", "reader", "editor", "owner"];
type Where = "team" | "board" | "personal";            // novapay (all roles), novapay/board (restricted: Sarah only), Sarah's ~
const PATH: Record<Where, string> = { team: "novapay", board: "novapay/board", personal: "~" };

let cf: CF, base = "", close = () => {}, hosted: ReturnType<typeof createHostedApp>, n = 0;
const cookie: Record<string, string> = {}, csrf: Record<string, string> = {};
const conn = (granted: string[]): Connection => ({ user: "sarah", granted: [...new Set([...granted, "~"])], default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });

const created = (r: unknown) => { const c = (r as { structuredContent: { created?: { id: string }[] } }).structuredContent.created; if (!c?.length) throw new Error(JSON.stringify(r).slice(0, 600)); return c; };
const memory = (kind: string) => async (w: Where) => {
  const r = await cf.callTool(conn([PATH[w]]), "remember", { memories: [{ kind, text: `CANARY-${w} ${kind} ${++n} ${["amber", "birch", "cedar", "delta", "ember"][n % 5]} ${n * 7919}` }] });
  return created(r)[0].id;
};
const entity = async (w: Where) => created(await cf.callTool(conn([PATH[w]]), "remember", { entities: [{ handle: "x", type: "project", label: `CANARY-${w} project ${++n}`, distinct: true }] }))[0].id;
const doc = async (w: Where) => {
  const space = cf.store.spaces().find((s) => (w === "personal" ? s.id === cf.store.user("sarah")!.root_space : w === "team" ? s.slug === "novapay" && !s.parent : s.slug === "board"))!;
  const src = cf.knowledge.uploadSource(space.id, "sarah");
  const item = `doc-${++n}.md`;
  await cf.knowledge.sync(src.id, [{ item_id: item, title: `CANARY-${w} ${n}`, mime: "text/markdown", text: `# CANARY-${w}\n\nParagraph ${n}.\n` }], { by: "sarah" });
  return cf.knowledge.documents([space.id], { limit: 500 }).find((d) => d.source.item_id === item)!.id;
};
const skill = async (w: Where) => {
  const name = `skill-${++n}`;
  const r = await cf.callTool(conn([PATH[w]]), "save_skill", { space: PATH[w], files: [{ path: "SKILL.md", text: `---\nname: ${name}\ndescription: CANARY-${w}. Use in tests.\n---\n\n# ${name}\n\nCANARY-${w}\n` }] });
  const m = JSON.stringify(r).match(/skl_[A-Za-z0-9]+/);
  if (!m) throw new Error(`save_skill: ${JSON.stringify(r).slice(0, 300)}`);
  return m[0];
};

const fact = memory("fact"), rule = memory("rule");
/** In force: confirmed by Sarah, who owns every space here. */
const confirmedRule = async (w: Where) => { const id = await rule(w); if (!cf.confirm("sarah", id)) throw new Error("not confirmed"); return id; };
const confirmedSkill = async (w: Where) => { const id = await skill(w); if (!cf.confirmSkill("sarah", id, 1)) throw new Error("not confirmed"); return id; };

/** An AI tool Sarah connected, allowed her own space. */
const connected = () => {
  const txn = { id: `t${++n}`, client_id: `app-${n}`, client_name: `CANARY-personal tool ${n}`, user: "sarah", params: { codeChallenge: "x", redirectUri: "http://127.0.0.1:9/cb" } };
  hosted.provider.approve(txn, ["~"], "~", "http://127.0.0.1:1/");
  return hosted.provider.listConnections("sarah").find((c) => c.client_id === `app-${n}`)!.id;
};

interface Row {
  method: string; route: string;
  /** What this row tries, when the route has more than one. */
  what?: string;
  /** The least role that may do it in a space; "any" is any signed-in person, who only ever sees their own things. */
  min: Role | "any" | "admin";
  /** What the request is about; made fresh for every try. Omit when the route names no object. */
  make?: (w: Where) => Promise<string>;
  url?: (id: string, w: Where) => string;
  body?: (id: string, w: Where) => unknown;
  /** Which places to try; a space's own routes can't be tried on "~". */
  where?: Where[];
  /** Refused item by item: the answer is 200 and says what was skipped. Still, nothing leaks or changes. */
  soft?: boolean;
  /** The least allowed role isn't tried (say why): everything that must be refused still is. */
  skipAllowed?: string;
}
const over = (id: string) => { cf.store.put("memory", ended(cf.store.get(id) as Memory)); return id; };
const shownBack = (user: string, id: string) => (new Past(cf, user).undo(id) as { seen: string } | undefined)?.seen ?? "";
const seenBy = (user: string, id: string, to: string) => lookAtMove(cf, user, [id]).spaces.find((s) => s.path === to)!.seen;
/** Sarah's own tool asked to move this to novapay: the waiting move, and what her page shows for it. */
const asked = (record: string) => {
  let m = cf.store.pendingMoves().find((x) => x.record === record);
  if (!m) { cf.store.addPendingMove({ id: `mov_matrix${++n}`, record, to_space: cf.store.spaces().find((s) => s.slug === "novapay" && !s.parent)!.id, by_user: "sarah", created_at: "2026-12-01T00:00:00.000Z" }); m = cf.store.pendingMoves().find((x) => x.record === record)!; }
  return { id: m.id, seen: moveOutcomes(cf, "sarah", [{ ids: [record], to: "novapay" }])[0].dest.seen };
};
const enc = encodeURIComponent;
const spaces: Where[] = ["team", "board"];
const at = (rest: string) => (_: string, w: Where) => `/spaces/${enc(PATH[w])}${rest}`;

const ROWS: Row[] = [
  // Only your own view, whoever you are.
  ...["/me", "/brief", "/context", "/graph", "/review", "/timeline", "/duplicates", "/spaces", "/connections", "/claude-code/keys", "/knowledge", "/skills",
    "/sessions", "/devices", "/data/export", "/data/download", "/data/download/ready", "/data/prompts", "/account/deletion"].map((route): Row => ({ method: "GET", route, min: "any" })),
  { method: "GET", route: "/dossier", min: "any", url: () => "/dossier?topic=CANARYtopic" },
  { method: "GET", route: "/knowledge/sources", min: "any" },
  // Things in a space.
  { method: "POST", route: "/memories", min: "editor", body: (_i, w) => ({ kind: "fact", text: `A new fact ${++n}`, space: PATH[w] }), where: spaces },
  { method: "PATCH", route: "/memories/:id", min: "editor", make: fact, body: () => ({ text: `Changed ${++n}` }) },
  { method: "POST", route: "/memories/:id/split", min: "editor", make: fact, body: () => ({ parts: [{ text: `One ${++n}` }, { text: `Two ${++n}` }] }) },
  { method: "GET", route: "/memories/:id/history", min: "reader", make: fact },
  { method: "POST", route: "/items/:id/end", min: "editor", make: fact },
  { method: "DELETE", route: "/items/:id", min: "editor", make: fact },
  { method: "POST", route: "/items/end", min: "editor", make: fact, body: (id) => ({ ids: [id] }), soft: true },
  { method: "POST", route: "/items/end", what: "a confirmed rule", min: "owner", make: confirmedRule, body: (id) => ({ ids: [id] }), soft: true },
  // Only what the person ended here themselves: for everybody else there is nothing to put back.
  { method: "POST", route: "/items/back", what: "what the owner ended", min: "owner", make: async (w) => { const id = await fact(w); endSeveral(cf, "sarah", [id]); return id; }, body: (id) => ({ ids: [id] }), soft: true },
  { method: "DELETE", route: "/review/answers/:id", min: "any", make: fact },
  // Bringing back what ended (§8.1): for those who may write there; what a rule needs besides is in back.test.ts.
  { method: "POST", route: "/memories/:id/reopen", min: "editor", make: async (w) => over(await fact(w)), body: (id, w) => ({ seen: shownBack(w === "team" ? "rob" : "sarah", id) }) },
  { method: "POST", route: "/memories/:id/reopen", what: "an ended rule, which waits for an owner then", min: "editor", make: async (w) => over(await confirmedRule(w)), body: (id, w) => ({ seen: shownBack(w === "team" ? "rob" : "sarah", id) }) },
  { method: "POST", route: "/memories/:id/reopen", what: "with what an owner's page showed", min: "owner", make: async (w) => over(await confirmedRule(w)), body: (id) => ({ seen: shownBack("sarah", id) }) },
  { method: "POST", route: "/review/:id", min: "owner", make: rule, body: (id) => ({ action: "confirm", seen: pendingFor(cf, "sarah").proposed.find((p) => p.id === id)!.seen }) },
  { method: "POST", route: "/review/:id", what: "a move an AI tool asked for", min: "owner", make: fact, where: ["personal"], url: (id) => `/review/${asked(id).id}`, body: (id) => ({ action: "confirm", seen: asked(id).seen }) },
  { method: "POST", route: "/review/:id", what: "taking an accepted rule back", min: "owner", make: confirmedRule, body: () => ({ action: "undo" }) },
  { method: "POST", route: "/review/source-changed/:id", min: "owner", make: fact, body: () => ({ action: "still_true" }), skipAllowed: "nothing changed; see drafting-freshness.test.ts" },
  { method: "POST", route: "/review/documents/:doc", min: "owner", make: doc, body: () => ({ action: "reject" }), skipAllowed: "no proposals; see proposals.test.ts" },
  { method: "POST", route: "/bulk", min: "editor", soft: true, make: async (w) => `${await fact(w)},${await entity(w)}`, body: (ids) => { const [id, about] = ids.split(","); return { ids: [id], add_about: [about] }; } },
  { method: "POST", route: "/duplicates", min: "editor", make: async (w) => `${await entity(w)},${await entity(w)}`, body: (ids) => { const [keep, drop] = ids.split(","); return { action: "merge", keep, drop }; } },
  // A rule or skill in force in a shared space is its owners' to end, delete, retype, split or replace (spec §8.1), and
  // taking someone else's shared record away from the others needs an owner too (§4.7.4).
  { method: "POST", route: "/items/:id/end", what: "a confirmed rule", min: "owner", make: confirmedRule },
  { method: "DELETE", route: "/items/:id", what: "a confirmed rule", min: "owner", make: confirmedRule },
  { method: "PATCH", route: "/memories/:id", what: "a confirmed rule into a preference", min: "owner", make: confirmedRule, body: () => ({ kind: "preference" }) },
  { method: "POST", route: "/memories/:id/split", what: "a confirmed rule", min: "owner", make: confirmedRule, body: () => ({ parts: [{ text: `One ${++n}` }, { text: `Two ${++n}` }] }) },
  { method: "POST", route: "/duplicates", what: "dropping a confirmed rule", min: "owner", make: async (w) => `${await confirmedRule(w)},${await confirmedRule(w)}`, body: (ids) => { const [keep, drop] = ids.split(","); return { action: "keep_memory", keep, drop }; } },
  { method: "POST", route: "/bulk", what: "moving a colleague's item out", min: "owner", soft: true, make: fact, body: (id) => ({ ids: [id], move_to: "~" }) },
  // Moving by hand (§8.1): looking needs only what the person can read already; the click counts as theirs alone, whatever
  // the page of somebody else had shown.
  { method: "POST", route: "/move/preview", min: "reader", make: fact, body: (id) => ({ ids: [id], offer: true }) },
  { method: "POST", route: "/bulk", what: "moving a colleague's item out at once", min: "owner", make: fact, where: spaces, body: (id) => ({ ids: [id], move_to: "~", confirm: true, seen: seenBy("sarah", id, "~") }) },
  { method: "POST", route: "/bulk", what: "sharing someone's personal item at once", min: "owner", make: fact, where: ["personal"], body: (id) => ({ ids: [id], move_to: "novapay", confirm: true, seen: seenBy("sarah", id, "novapay") }) },
  { method: "POST", route: "/skills/:id/end", what: "a confirmed skill", min: "owner", make: confirmedSkill },
  { method: "DELETE", route: "/skills/:id", what: "a confirmed skill", min: "owner", make: confirmedSkill },
  // Spaces.
  { method: "POST", route: "/spaces", min: "owner", body: (_i, w) => ({ name: `sub-${++n}`, parent: PATH[w] }), where: spaces },
  { method: "POST", route: "/spaces", what: "with spaces inside it and invitations", min: "owner", where: spaces,
    body: (_i, w) => ({ name: `Sub ${++n}`, parent: PATH[w], areas: [{ name: "Engineering" }, { name: "Leadership", restricted: true }], invite: [`q${n}@example.com`] }) },
  { method: "GET", route: "/spaces/:path/overview", min: "reader", url: at("/overview"), where: spaces },
  { method: "GET", route: "/spaces/:path/move-suggestions", min: "owner", url: at("/move-suggestions"), where: spaces },
  { method: "PATCH", route: "/spaces/:path", min: "owner", url: at(""), body: () => ({ description: `Described ${++n}` }), where: spaces },
  { method: "PATCH", route: "/spaces/:path", what: "its name", min: "owner", url: at(""), body: () => ({ name: `Nova ${++n}` }), where: spaces },
  { method: "DELETE", route: "/spaces/:path", min: "owner", url: (_i, w) => `/spaces/${enc(PATH[w])}?confirm=${enc(PATH[w])}`, where: spaces, skipAllowed: "would remove the world; see api.test.ts" },
  { method: "POST", route: "/spaces/:path/invites", min: "owner", url: at("/invites"), body: () => ({ email: `p${++n}@example.com`, role: "reader" }), where: spaces },
  { method: "DELETE", route: "/spaces/:path/invites/:email", min: "owner", url: at("/invites/x%40example.com"), where: spaces },
  { method: "PUT", route: "/spaces/:path/members/:user", min: "owner", url: at("/members/mia"), body: () => ({ role: "reader" }), where: ["team"] },
  { method: "DELETE", route: "/spaces/:path/members/:user", min: "owner", url: at("/members/zoe"), where: ["team"] },
  { method: "POST", route: "/invitations/:path", min: "owner", url: (_i, w) => `/invitations/${enc(PATH[w])}`, body: () => ({ answer: "accept" }), where: spaces, skipAllowed: "nobody is invited; see api.test.ts" },
  // Documents and sources.
  { method: "GET", route: "/knowledge/documents/:id", min: "reader", make: doc },
  { method: "PUT", route: "/knowledge/documents", min: "editor", url: (_i, w) => `/knowledge/documents?space=${enc(PATH[w])}&name=up.md`, body: () => ({ raw: true }), where: spaces, skipAllowed: "raw upload; see knowledge.test.ts" },
  { method: "POST", route: "/knowledge/documents", min: "editor", body: (_i, w) => ({ space: PATH[w], name: `n${++n}.md`, text: "# Hello\n\nText.\n" }), where: spaces },
  { method: "POST", route: "/knowledge/documents/:id/draft", min: "editor", make: doc, skipAllowed: "needs the product's drafting hook" },
  { method: "DELETE", route: "/knowledge/documents/:id", min: "editor", make: doc },
  { method: "POST", route: "/knowledge/sources", min: "owner", body: (_i, w) => ({ space: PATH[w], kind: "github", name: "Repo", config: { repo: "a/b" } }), where: spaces, skipAllowed: "would call GitHub; see sources.test.ts" },
  ...([["PATCH", ""], ["POST", "/sync"], ["POST", "/draft"], ["GET", "/runs"], ["DELETE", ""]] as const).map(([method, rest]): Row => ({ method, route: `/knowledge/sources/:id${rest}`, min: "owner",
    make: async (w) => cf.knowledge.document(await doc(w))!.source.id, body: method === "PATCH" ? () => ({ name: "Renamed" }) : undefined, skipAllowed: "sources are covered in sources.test.ts" })),
  // Skills.
  { method: "GET", route: "/skills/:id", min: "reader", make: skill },
  { method: "GET", route: "/skills/:id/versions/:version", min: "reader", make: skill, url: (id) => `/skills/${id}/versions/1` },
  { method: "POST", route: "/skills/:id/versions/:version", min: "owner", make: skill, url: (id) => `/skills/${id}/versions/1`, body: () => ({ action: "confirm" }) },
  { method: "POST", route: "/skills/:id/end", min: "editor", make: skill },
  { method: "DELETE", route: "/skills/:id", min: "editor", make: skill },
  // Sarah's own keys and sessions: nobody else's business, whatever they share.
  { method: "DELETE", route: "/claude-code/keys/:id", min: "owner", where: ["personal"], make: async () => { createHookKey(cf, "sarah", `k${++n}`); return listHookKeys(cf, "sarah").find((k) => k.label === `k${n}`)!.id; } },
  { method: "DELETE", route: "/devices/:id", min: "owner", where: ["personal"], make: async () => hosted.library!.createDevice("sarah", `d${++n}`).id },
  ...([["GET", ""], ["GET", "/handoff"], ["GET", "/archive"], ["DELETE", ""]] as const).map(([method, rest]): Row => ({ method, route: `/sessions/:id${rest}`, min: "owner", where: ["personal"],
    make: async () => "ses_01JZZZZZZZZZZZZZZZZZZZZZZZ", skipAllowed: "covered in library.test.ts" })),
  { method: "PATCH", route: "/claude-code/keys/:id", min: "owner", where: ["personal"], make: async () => { createHookKey(cf, "sarah", `k${++n}`); return listHookKeys(cf, "sarah").find((k) => k.label === `k${n}`)!.id; }, body: () => ({ spaces: ["~", "novapay"] }) },
  { method: "POST", route: "/claude-code/keys/:id/renew", min: "owner", where: ["personal"], make: async () => { createHookKey(cf, "sarah", `k${++n}`); return listHookKeys(cf, "sarah").find((k) => k.label === `k${n}`)!.id; }, body: () => ({}) },
  // Sarah's connected tools: only she says what they may use (spaces she isn't in: see connections.test.ts).
  { method: "PATCH", route: "/connections/:id", min: "owner", where: ["personal"], make: async () => connected(), body: () => ({ spaces: ["~", "novapay"], saves_to: "novapay" }) },
  { method: "PATCH", route: "/connections/:id", what: "one more space", min: "owner", where: ["personal"], make: async () => connected(), body: () => ({ add: "novapay/board" }) },
  { method: "DELETE", route: "/connections/:id", min: "owner", where: ["personal"], make: async () => connected() },
  // Your own account; the limits and flows have their own tests. Signed out and without CSRF must be refused.
  ...["/claude-code/keys", "/devices", "/sessions/import", "/data/paste", "/data/import", "/data/apply/:id", "/data/undo/:id", "/account/delete"].map((route): Row => ({ method: "POST", route, min: "any", url: () => route.replace(":id", "x"), body: () => ({}), skipAllowed: "own data" })),
  // Admins only: for everyone else it doesn't exist.
  { method: "GET", route: "/admin", min: "admin" }, { method: "GET", route: "/admin/health", min: "admin" },
  { method: "POST", route: "/admin/invites", min: "admin", body: () => ({ email: "x@example.com" }) },
  { method: "DELETE", route: "/admin/invites/:email", min: "admin", url: () => "/admin/invites/x%40example.com" },
];

async function call(user: string | null, method: string, url: string, body: unknown, withCsrf = true) {
  const r = await fetch(`${base}/api/v1${url}`, { method, redirect: "manual", headers: { ...(user ? { cookie: cookie[user] } : {}), ...(user && withCsrf ? { "x-csrf-token": csrf[user] } : {}),
    ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined || method === "GET" ? undefined : JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
}
/** Everything that matters in the database; not the counters that every request moves. */
function snapshot() {
  const db = cf.store.db;
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name)
    .filter((t) => !/^(metrics|activity|usage|active|web_sessions)|_(data|idx|content|docsize|config)$|fts|daily/.test(t));
  return JSON.stringify(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all()]), (_k, v) => (typeof v === "bigint" ? String(v) : v));
}

beforeAll(async () => {
  cf = new CF();
  for (const [id, name] of [["sarah", "Sarah"], ["rob", "Rob"], ["mia", "Mia"], ["eve", "Eve"], ["zoe", "Zoe"]]) { addUser(cf, id, name); setPassword(cf, id, PW); }
  createSharedSpace(cf, { path: "novapay", owner: "sarah" });
  addMember(cf, "novapay", "rob", "editor"); addMember(cf, "novapay", "mia", "reader"); addMember(cf, "novapay", "zoe", "reader");
  createSharedSpace(cf, { path: "novapay/board", owner: "sarah", restricted: true });
  for (const w of ["team", "board", "personal"] as Where[]) { await fact(w); await rule(w); await entity(w); await doc(w); await skill(w); }
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  hosted = createHostedApp(cf, { baseUrl: new URL(base), purge: false, apiRateLimit: 100_000, appIsAdmin: (u: string) => u === "zoe" });
  hosted.finish();
  server.on("request", hosted.app);
  close = () => server.close();
  for (const u of ["sarah", "rob", "mia", "eve", "zoe"]) {
    cookie[u] = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user: u, password: PW, return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    csrf[u] = (JSON.parse((await call(u, "GET", "/me", undefined, false)).text) as { csrf: string }).csrf;
  }
});
afterAll(() => close());

describe("access matrix", () => {
  it("has a row for every endpoint of the web API", () => {
    const dir = new URL("../src/hosted/", import.meta.url);
    const routes = new Set<string>();
    for (const f of readdirSync(dir).filter((x) => /^(api.*|admin)\.ts$/.test(x))) {
      let src = readFileSync(new URL(f, dir), "utf8");
      // The key-authenticated APIs for the CLI (their own router and their own tests) come first in these two files.
      if (f === "api-library.ts") src = src.slice(0, src.indexOf('"/whoami"'));
      if (f === "api-skills.ts") src = src.slice(src.indexOf('router.get("/skills"'));
      for (const m of src.matchAll(/router\.(get|post|put|patch|delete)\("([^"]+)"/g)) routes.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
    expect(routes.size).toBeGreaterThan(60);
    const rows = new Set(ROWS.map((r) => `${r.method} ${r.route}`));
    expect([...routes].filter((r) => !rows.has(r)), "endpoints without a row: add them to ROWS").toEqual([]);
    expect([...rows].filter((r) => !routes.has(r)), "rows for endpoints that are gone").toEqual([]);
  });

  for (const row of ROWS) it(`${row.method} ${row.route}${row.what ? ` ${row.what}` : ""} (${row.min})`, async () => {
    const wheres: Where[] = row.min === "any" || row.min === "admin" ? ["personal"] : row.where ?? ["team", "board", "personal"];
    for (const w of wheres) {
      const id = row.make ? await row.make(w) : "";
      const url = row.url ? row.url(id, w) : row.route.replace(/:(id|doc)/, id.split(",")[0]);
      const go = (user: string | null, withCsrf = true) => call(user, row.method, url, row.body?.(id, w), withCsrf);
      const before = snapshot();
      const refused = async (who: string, r: Promise<{ status: number; text: string }>, statuses?: number[]) => {
        const { status, text } = await r;
        const at = `${who} on ${w}: ${status} ${text.slice(0, 160)}`;
        if (statuses) expect(statuses, at).toContain(status);
        else { expect(status, at).toBeGreaterThanOrEqual(400); expect(status, at).toBeLessThan(500); }
        expect(text, at).not.toMatch(CANARY);
        expect(snapshot() === before, `${at}: changed something`).toBe(true);
      };
      await refused("signed out", go(null), [401]);
      if (row.method !== "GET") await refused("no CSRF header", go("sarah", false), [403]);
      if (row.min === "admin") {
        for (const u of ["sarah", "eve"]) await refused(u, go(u), [404]);
        expect((await go("zoe")).status).toBeLessThan(300);
        continue;
      }
      if (row.min === "any") {
        // Eve shares nothing: whatever she can list, none of it is Sarah's. Mia sees the team's things, never the rest.
        const eve = await go("eve");
        expect(eve.status, eve.text.slice(0, 200)).toBeLessThan(500);
        expect(eve.text).not.toMatch(CANARY);
        if (row.method === "GET") expect((await go("mia")).text).not.toMatch(/CANARY-(board|personal)/);
        continue;
      }
      // In the restricted sub-space and in Sarah's own, only Sarah has a role at all.
      const min: Role = w === "team" ? row.min : "owner";
      for (const r of ORDER.slice(0, ORDER.indexOf(min))) await refused(r, go(WHO[r]), row.soft ? [200, 400, 403, 404] : undefined);
      if (row.skipAllowed) continue;
      const ok = await go(WHO[min]);
      expect(ok.status, `${min} on ${w} should be allowed: ${ok.text.slice(0, 200)}`).toBeLessThan(300);
    }
  });

  // Mia is in NovaPay and Eve in nothing; neither can see the restricted Board. Asking for it by name, in the address or in
  // what is sent, has to answer exactly like a space nobody ever made.
  it("a space somebody can't see looks like one that doesn't exist, on every route", async () => {
    const leave: Row = { method: "DELETE", route: "/spaces/:path/members/:user", what: "leaving", min: "owner", url: at("/members/me"), where: spaces };
    let tried = 0;
    for (const row of [...ROWS, leave]) {
      if (row.make || !(row.where ?? []).includes("board")) continue;
      const url = row.url ? row.url("", "board") : row.route, body = row.body?.("", "board");
      const other = (x: string) => x.replaceAll("board", "bored");
      if (other(url) === url && other(JSON.stringify(body ?? "")) === JSON.stringify(body ?? "")) continue;
      for (const user of ["mia", "eve"]) {
        const hidden = await call(user, row.method, url, body), none = await call(user, row.method, other(url), body && JSON.parse(other(JSON.stringify(body))));
        expect({ ...hidden, text: other(hidden.text) }, `${user}: ${row.method} ${row.route} ${row.what ?? ""}`).toEqual(none);
        tried++;
      }
    }
    expect(tried).toBeGreaterThan(20);
  });

  // An invitation to own a space is as good as owning it, so it ends with the ownership of the person who sent it.
  for (const [how, out] of [
    ["taken out on the space's page", () => call("sarah", "DELETE", `/spaces/${enc("novapay")}/members/rob`, undefined)],
    ["taken out under Plan and people", async () => { expect(takeOutOfSpaces(cf, "sarah", "rob@x.dev")).toMatchObject({ withdrawn: 1 }); return { status: 200, text: "" }; }],
    ["made an editor", () => call("sarah", "PUT", `/spaces/${enc("novapay")}/members/rob`, { role: "editor" })]] as const)
    it(`an owner who is ${how} brings nobody in any more`, async () => {
      for (const u of ["rob", "eve"]) linkIdentity(cf, u, { issuer: "https://i", subject: u, email: `${u}@x.dev`, emailVerified: true });
      addMember(cf, "novapay", "rob", "owner");
      expect((await call("rob", "POST", `/spaces/${enc("novapay")}/invites`, { email: "eve@x.dev", role: "owner" })).status).toBe(200);
      expect((await call("eve", "GET", "/me", undefined)).text).toContain('"invitations":[{');
      expect((await out()).status).toBe(200);
      const before = snapshot(), r = await call("eve", "POST", `/invitations/${enc("novapay")}`, { answer: "accept" });
      expect(r.status, r.text).toBeGreaterThanOrEqual(400);
      expect(snapshot()).toBe(before);
      expect((await call("eve", "GET", "/context", undefined)).text).not.toMatch(CANARY);
      cf.store.setMember(cf.store.spaces().find((s) => s.slug === "novapay" && !s.parent)!.id, "rob", "editor");
    });
});
