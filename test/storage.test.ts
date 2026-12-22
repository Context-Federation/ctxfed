// The storage brake (src/storage.ts): one check before everything that grows storage, on a nearly full disk and through
// CFHooks.beforeStore. And: role, plan and room are checked before an upload's body is read.
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportBundle, importBundle } from "../src/bundle.js";
import { CF, type CFHooks } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import { sourcesFromEnv } from "../src/knowledge/sources.js";
import { Library } from "../src/library/store.js";
import type { StorageWrite } from "../src/storage.js";
import { CFError, type Connection } from "../src/types.js";
import { fakeUpstreams } from "./fixtures/sources/fake.js";

vi.setConfig({ testTimeout: 30_000 });   // uploads of PDF, HTML and ZIP files start a process

const SKILL = "---\nname: release-checklist\ndescription: Steps to cut a release. Use before tagging one.\n---\n\n# Release\n\n1. Test.\n";
const FULL = { maxDiskUse: 0 };                                   // every disk is fuller than this
const conn = (user: string): Connection => ({ user, granted: ["~", "acme"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "test" });
const memory = (text: string) => ({ memories: [{ kind: "fact", text, about: ["me"] }] });
const code = (r: { structuredContent: unknown }) => (r.structuredContent as { error?: { code: string } }).error?.code;

function world(hooks: CFHooks = {}) {
  const cf = new CF(undefined, hooks);
  addUser(cf, "sarah", "Sarah"); addUser(cf, "rob", "Rob");
  createSharedSpace(cf, { path: "acme", owner: "sarah" });
  addMember(cf, "acme", "rob", "reader");
  return cf;
}

const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });
async function serve(cf: CF) {
  setPassword(cf, "sarah", "correct horse battery staple"); setPassword(cf, "rob", "correct horse battery staple");
  const server = createServer(); servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { app, library } = createHostedApp(cf, { baseUrl: new URL(base), sourcesScheduler: false, library: { archiveDir: join(mkdtempSync(join(tmpdir(), "cf-room-")), "archives") } });
  server.on("request", app);
  const login = async (user: string) => {
    const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user, password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    const { csrf } = await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json() as { csrf: string };
    return { cookie, "x-csrf-token": csrf };
  };
  /** Sends the headers of a 1 MB upload but never its body: an answer means the server didn't wait for it. */
  const headersOnly = (method: string, path: string, headers: Record<string, string>) => new Promise<{ status: number; body: { error: string; message: string } }>((resolve, reject) => {
    const req = request(base + path, { method, headers: { ...headers, "content-length": "1000000" } }, (res) => {
      let text = "";
      res.on("data", (d) => { text += d; }).on("end", () => { req.destroy(); resolve({ status: res.statusCode!, body: JSON.parse(text) }); });
    });
    req.on("error", reject);
    req.flushHeaders();
  });
  return { base, login, headersOnly, library: library! };
}

describe("a nearly full disk", () => {
  it("refuses everything that grows storage and nothing else", async () => {
    const cf = world();
    expect(code(await cf.callTool(conn("sarah"), "remember", memory("Tea, not coffee.")))).toBeUndefined();
    const bundle = exportBundle(cf, "sarah");
    cf.storage = FULL;
    const refused = await cf.callTool(conn("sarah"), "remember", memory("Lives in Lisbon."));
    expect(code(refused)).toBe("limit_exceeded");
    expect(refused.content[0].text).toMatch(/nearly full.*reading and deleting still work/);
    expect(code(await cf.callTool(conn("sarah"), "save_skill", { files: [{ path: "SKILL.md", text: SKILL }] }))).toBe("limit_exceeded");
    await expect(cf.saveSkill(conn("sarah"), { files: [{ path: "SKILL.md", text: SKILL }] })).rejects.toThrow(/nearly full/);
    expect(() => importBundle(cf, "sarah", bundle)).toThrow(/nearly full/);
    const up = cf.knowledge.uploadSource(cf.store.spaces()[0].id, "sarah");
    expect((await cf.knowledge.sync(up.id, [{ item_id: "a.md", text: "# A\n" }], { by: "sarah" })).counts).toMatchObject({ added: 0, skipped: 1 });

    expect(importBundle(cf, "sarah", bundle, { dryRun: true }).dry_run).toBe(true);
    expect(code(await cf.callTool(conn("sarah"), "remember", { ...memory("Lives in Lisbon."), dry_run: true }))).toBeUndefined();
    const found = await cf.callTool(conn("sarah"), "search", { query: "coffee" });
    const [{ record }] = (found.structuredContent as { results: { record: { id: string } }[] }).results;
    expect(code(await cf.callTool(conn("sarah"), "forget", { ref: record.id, mode: "delete" }))).toBeUndefined();
  });

  it("the library's setting covers every kind of data; a setting on the server wins", async () => {
    const cf = world();
    const lib = new Library(cf, { archiveDir: join(tmpdir(), "nowhere", "archives"), limits: FULL });
    expect(() => lib.beforeStore("sarah")).toThrow(/nearly full/);
    expect(code(await cf.callTool(conn("sarah"), "remember", memory("Tea, not coffee.")))).toBe("limit_exceeded");
    const roomy = world();
    roomy.storage = { maxDiskUse: 1 };
    new Library(roomy, { archiveDir: join(tmpdir(), "nowhere", "archives"), limits: FULL });
    expect(code(await roomy.callTool(conn("sarah"), "remember", memory("Tea, not coffee.")))).toBeUndefined();
  });

  it("sources wait for room: no failed runs, nothing marked as read", async () => {
    const cf = world(), up = fakeUpstreams();
    const sources = sourcesFromEnv(cf, { fetch: up.fetch }, { CF_SOURCES_KEY: Buffer.alloc(32, 7).toString("base64") })!;
    const v = await sources.add("sarah", { space: "acme", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey, every_minutes: 60 });
    cf.storage = FULL;                                             // the disk fills up before the first run stores anything
    await sources.idle();
    expect(cf.knowledge.runs(v.id)[0].errors[0]).toMatchObject({ code: "upstream_unavailable", message: expect.stringMatching(/nearly full/) });
    expect(() => sources.syncNow("sarah", v.id)).toThrow(/nearly full/);
    const runs = cf.knowledge.runs(v.id).length;
    sources.tick(Date.now() + 86_400_000);
    await sources.idle();
    expect(cf.knowledge.runs(v.id)).toHaveLength(runs);
    cf.storage = {};
    await sources.syncNow("sarah", v.id, { wait: true });
    expect(cf.knowledge.documentCount(v.id)).toBeGreaterThan(0);
  });

  it("the web API answers 507 before reading a file, a preview survives, and the library import stops too", async () => {
    const cf = world(), { base, login, headersOnly, library } = await serve(cf);
    const h = await login("sarah");
    const preview = await (await fetch(`${base}/api/v1/data/import`, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ bundle: exportBundle(cf, "sarah") }) })).json() as { id: string };
    const key = library.createDevice("sarah", "Laptop").key;
    cf.storage = FULL;
    for (const [method, path, type] of [["PUT", "/api/v1/knowledge/documents?space=acme&name=a.md", "application/octet-stream"], ["POST", "/api/v1/knowledge/documents", "application/json"],
      ["POST", "/api/v1/data/paste", "application/json"], ["POST", "/api/v1/data/import", "application/json"], ["POST", "/api/v1/sessions/import", "application/octet-stream"]])
      expect([path, (await headersOnly(method, path, { ...h, "content-type": type })).status]).toEqual([path, 507]);
    expect((await headersOnly("POST", "/skills/v1/skills", { authorization: `Bearer ${key}`, "content-type": "application/zip" })).status).toBe(507);
    const apply = () => fetch(`${base}/api/v1/data/apply/${preview.id}`, { method: "POST", headers: h });
    expect((await apply()).status).toBe(507);
    cf.storage = {};
    expect((await apply()).status).toBe(200);
  });
});

describe("CFHooks.beforeStore", () => {
  it("hears of every kind of write, with whose it is and how large, and can refuse", async () => {
    const seen: StorageWrite[] = [];
    let full = false;
    const cf = world({ beforeStore: (w) => { seen.push(w); if (full) throw new CFError("limit_exceeded", "Free accounts are full."); } });
    await cf.callTool(conn("sarah"), "remember", memory("Tea, not coffee."));
    await cf.callTool(conn("sarah"), "save_skill", { files: [{ path: "SKILL.md", text: SKILL }] });
    const up = cf.knowledge.uploadSource(cf.store.spaces()[0].id, "sarah");
    await cf.knowledge.sync(up.id, [{ item_id: "a.md", text: "# A\n\nText.\n" }], { by: "sarah" });
    importBundle(cf, "sarah", exportBundle(cf, "sarah"));
    expect(new Set(seen.map((w) => w.kind))).toEqual(new Set(["context", "skill", "knowledge", "import"]));
    expect(seen.every((w) => w.user === "sarah" && w.bytes > 0)).toBe(true);
    full = true;
    expect((await cf.callTool(conn("sarah"), "remember", memory("Lives in Lisbon."))).content[0].text).toBe("limit_exceeded: Free accounts are full.");
  });
});

describe("uploads are refused before their body is read", () => {
  it("a document, by role and by plan", async () => {
    const cf = world({ beforeKnowledge: (op) => { if (op.user === "sarah" && op.action !== "delete") throw new CFError("unsupported", "Not in your plan."); } });
    const { login, headersOnly } = await serve(cf);
    const rob = await login("rob"), sarah = await login("sarah");
    const pdf = { "content-type": "application/pdf" };
    expect(await headersOnly("PUT", "/api/v1/knowledge/documents?space=acme&name=a.pdf", { ...rob, ...pdf })).toMatchObject({ status: 403, body: { error: "forbidden_space" } });
    expect(await headersOnly("PUT", "/api/v1/knowledge/documents?space=acme&name=a.pdf", { ...sarah, ...pdf })).toMatchObject({ status: 403, body: { message: "Not in your plan." } });
    expect(await headersOnly("POST", "/api/v1/knowledge/documents", { ...sarah, "content-type": "application/json" })).toMatchObject({ status: 403, body: { message: "Not in your plan." } });
  });

  it("a skill ZIP, by the key's spaces; a bomb in an allowed one is refused with a reason", async () => {
    const cf = world(), { base, headersOnly, library } = await serve(cf);
    const robs = library.createDevice("rob", "Laptop", ["~", "acme"]).key, key = library.createDevice("sarah", "Laptop", ["acme"]).key;
    const zip = { "content-type": "application/zip" };
    expect(await headersOnly("POST", "/skills/v1/skills?space=acme", { authorization: `Bearer ${robs}`, ...zip })).toMatchObject({ status: 403, body: { error: "forbidden_space" } });
    expect(await headersOnly("POST", "/skills/v1/skills?space=nope", { authorization: `Bearer ${key}`, ...zip })).toMatchObject({ status: 404 });
    const post = (files: Record<string, Uint8Array>) => fetch(`${base}/skills/v1/skills?space=acme`, { method: "POST", headers: { authorization: `Bearer ${key}`, ...zip }, body: Buffer.from(zipSync(files)) });
    const bomb = await post({ "s/SKILL.md": Buffer.from(SKILL), "s/big.txt": new Uint8Array(80 * 1024 * 1024) });
    expect(bomb.status).toBe(413);
    expect(await bomb.json()).toMatchObject({ error: "limit_exceeded", message: expect.stringMatching(/big\.txt" is larger than 1 MB/) });
    expect((await post({ "s/SKILL.md": Buffer.from(SKILL) })).status).toBe(201);
  });
});
