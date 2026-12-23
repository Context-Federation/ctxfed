// Download everything (spec §11.2): what is in the ZIP, what never is, and what happens when something changes or breaks
// while it is written.
import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { importBundle } from "../src/bundle.js";
import { CF } from "../src/cf.js";
import { download, nameFor, safePath } from "../src/download.js";
import { addMember, addUser, createSharedSpace, deleteSharedSpace, deleteUser, removeFromSpace, setPassword } from "../src/hosted/accounts.js";
import { DOWNLOAD } from "../src/hosted/api-settings.js";
import { createHostedApp } from "../src/hosted/server.js";
import { Library } from "../src/library/store.js";
import type { Connection } from "../src/types.js";
import { CFError } from "../src/types.js";

const text = (b?: Uint8Array) => Buffer.from(b ?? []).toString("utf8");
const conn = (user: string, space: string): Connection => ({ user, granted: ["~", space].filter((x, i, a) => a.indexOf(x) === i), default_write_space: space, elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
const idOf = (cf: CF, slug: string) => cf.store.spaces().find((s) => s.slug === slug)!.id;
const all = async (cf: CF, user: string, lib?: Library) => {
  const parts: Uint8Array[] = [];
  for await (const p of download(cf, user, lib)) parts.push(p);
  return unzipSync(Buffer.concat(parts));
};
const chat = (native_id: string, title: string, says: string) => ({ index: { title, source: { tool: "chatgpt", native_id }, created_at: "2026-11-02T10:00:00Z", updated_at: "2026-11-02T11:00:00Z" },
  entries: [{ id: "a", parent: null, at: "2026-11-02T10:00:00Z", role: "user", parts: [{ type: "text", text: says }] }, { id: "b", parent: "a", at: "2026-11-02T10:01:00Z", role: "assistant", parts: [{ type: "text", text: "An old answer." }] },
    { id: "c", parent: "a", at: "2026-11-02T10:02:00Z", role: "assistant", parts: [{ type: "text", text: "Of course: é, 漢字." }] }], head: "c" }) as never;

async function world(hooks = {}) {
  const cf = new CF(undefined, hooks), lib = new Library(cf);
  for (const u of ["sarah", "rob", "eve"]) { addUser(cf, u, u[0].toUpperCase() + u.slice(1)); setPassword(cf, u, "correct horse battery staple"); }
  createSharedSpace(cf, { path: "novapay", owner: "sarah", name: "NovaPay" }); createSharedSpace(cf, { path: "novapay/board", owner: "sarah", name: "Board", restricted: true } as never);
  addMember(cf, "novapay", "rob", "reader");
  const save = (u: string, space: string, a: Record<string, unknown>) => cf.callTool(conn(u, space), "remember", a);
  await save("sarah", "novapay", { entities: [{ handle: "p", type: "project", label: "Expense API" }], memories: [{ kind: "fact", text: "The API runs in Frankfurt.", about: ["p"] }] });
  await save("sarah", "novapay/board", { memories: [{ kind: "fact", text: "BOARDSECRET talks." }] });
  await save("sarah", "~", { memories: [{ kind: "fact", text: "SARAHONLY likes tea." }] });
  await save("rob", "~", { memories: [{ kind: "fact", text: "ROBONLY likes coffee." }] });
  const add = (slug: string, item: string, title: string, body: string) => cf.knowledge.sync(cf.knowledge.uploadSource(idOf(cf, slug), "sarah").id, [{ item_id: item, title, mime: "text/markdown", text: body }], { by: "sarah" });
  const long = Array.from({ length: 900 }, (_, i) => `## Step ${i}\n\nParagraph ${i} über 漢字 🙂.\n`).join("\n");
  await add("novapay", "a.md", "../../Run/book: Ü", long); await add("board", "b.md", "Minutes", "BOARDSECRET minutes.\n");
  const skill = await cf.callTool(conn("sarah", "novapay"), "save_skill", { space: "novapay", files: [{ path: "SKILL.md", text: "---\nname: release\ndescription: How to release. Use before a release.\n---\n\n# Release\n" }, { path: "scripts/go.sh", text: "echo go\n" }] });
  expect(JSON.stringify(skill)).toMatch(/skl_/);
  lib.importSessions("sarah", [chat("c1", "Taxes / 2026", "SARAHCHAT hello")], "~"); lib.importSessions("sarah", [chat("c2", "Team plan", "Hello team")], "novapay");
  return { cf, lib, long };
}

let close: () => void = () => undefined;
afterEach(() => { close(); close = () => undefined; Object.assign(DOWNLOAD, { atOnce: 6, idleMs: 60_000, longestMs: 3_600_000, checkMs: 2000, slowest: 100 }); });
async function served(cf: CF, library?: { archiveDir?: string }) {
  const server = createServer(); await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createHostedApp(cf, { baseUrl: new URL(base), library: library ?? {} }).app);
  close = () => { server.closeAllConnections(); server.close(); };
  const login = async (user: string) => (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ user, password: "correct horse battery staple", return: "/" }).toString() })).headers.get("set-cookie")!.split(";")[0];
  return { base, login, get: (cookie: string) => fetch(`${base}/api/v1/data/download`, { headers: { cookie } }) };
}

describe("the ZIP", () => {
  it("has everything a person can read, in the layouts of the spec, and as they saved it", async () => {
    const { cf, lib, long } = await world(), z = await all(cf, "sarah", lib), names = Object.keys(z);
    expect(names[0]).toBe("context.cfcontext.json"); expect(names.at(-1)).toBe("READ ME.txt");
    const b = JSON.parse(text(z["context.cfcontext.json"]));
    expect(b.memories).toHaveLength(3); expect(b.spaces.find((s: { path: string }) => s.path === "novapay").members).toHaveLength(2);
    // The same file another server takes.
    const other = new CF(); addUser(other, "sarah", "Sarah");
    expect(importBundle(other, "sarah", b).created.memories).toBe(1);   // a shared space is made by somebody first
    const docs = text(z["knowledge/documents.jsonl"]).trim().split("\n").map((l) => JSON.parse(l));
    const run = docs.find((d) => d.title.includes("book"));
    expect(text(z[`knowledge/text/Run-book-Ü-${run.id}.md`])).toBe(long);
    const s = JSON.parse(text(z["skills/skills.jsonl"]).trim());
    expect(s.versions).toHaveLength(1);
    expect(text(z[`skills/files/release-${s.id}/1/scripts/go.sh`])).toBe("echo go\n");
    const md = names.find((n) => /^sessions\/transcripts\/2026-11-02-Taxes-2026-ses_\w+\.md$/.test(n))!;
    expect(text(z[md])).toContain("## Person\n\nSARAHCHAT hello"); expect(text(z[md])).toContain("Of course: é, 漢字."); expect(text(z[md])).not.toContain("An old answer");
    const t = JSON.parse(text(z[md.replace(".md", ".json")]));
    expect(t.entries).toHaveLength(3); expect(t.head).toBe("c");
    expect(text(z["sessions/index.jsonl"]).trim().split("\n")).toHaveLength(2);
    expect(text(z["memories.md"])).toMatch(/## NovaPay\n\n### People and projects\n\n[^#]*\n### Facts\n\n- The API runs in Frankfurt\. _\(Expense API\)_/);
    expect(text(z["memories.md"])).toContain("### People and projects\n\n- **Expense API**");
    expect(text(z["READ ME.txt"])).toContain("3 memories, 1 person or project, 2 documents, 1 skill, 2 chats.");
    expect(text(z["READ ME.txt"])).toContain("Short names of the shared spaces in here: novapay, novapay/board");
    for (const n of names) expect(n).not.toMatch(/\.\.|^\/|\\|[\u0000-\u001f:]/);
  });

  it("has nothing of spaces they can't see, nor of other people's Personal", async () => {
    const { cf, lib } = await world(), z = await all(cf, "rob", lib), whole = Object.entries(z).map(([n, b]) => n + text(b)).join("\n");
    expect(whole).toContain("ROBONLY"); expect(whole).toContain("Frankfurt"); expect(whole).toContain("Hello team");
    expect(whole).not.toMatch(/BOARDSECRET|SARAHONLY|SARAHCHAT|board/i);
    // A reader doesn't see a space's sources.
    expect(z["knowledge/sources.jsonl"]).toBeUndefined();
    expect(Object.keys(await all(cf, "eve", lib))).toEqual(["context.cfcontext.json", "memories.md", "READ ME.txt"]);
  });

  it("never has a source's credential or cursor", async () => {
    const { cf, lib } = await world(), src = cf.knowledge.sources([idOf(cf, "novapay")])[0];
    cf.store.db.prepare("UPDATE kn_sources SET json = ?, cursor = 'CURSORCANARY' WHERE id = ?").run(JSON.stringify({ ...src, credential: { id: "CREDCANARY", kind: "token", account: "x", scopes: [], owner_user: "sarah" } }), src.id);
    const z = await all(cf, "sarah", lib);
    expect(text(z["knowledge/sources.jsonl"])).toContain(src.id);
    expect(Object.values(z).map(text).join("")).not.toMatch(/CREDCANARY|CURSORCANARY/);
  });

  it("says when documents were left out, and why", async () => {
    const { cf, lib } = await world({ beforeKnowledge: (w: { action: string; user: string }) => { if (w.action === "read" && w.user === "rob") throw new CFError("unsupported", "Documents are part of the Team plan."); } });
    const z = await all(cf, "rob", lib);
    expect(Object.keys(z).filter((n) => n.startsWith("knowledge/"))).toEqual([]);
    expect(text(z["READ ME.txt"])).toContain("Not in here\n  Documents: Documents are part of the Team plan.");
  });

  it("breaks off when a space or the account goes while it is written, instead of looking whole", async () => {
    for (const lose of [(cf: CF) => { removeFromSpace(cf, "sarah", "novapay", "rob", false); }, (cf: CF) => { deleteSharedSpace(cf, "sarah", "novapay"); }]) {
      const { cf, lib } = await world(), it1 = download(cf, "rob", lib);
      await it1.next(); lose(cf);
      await expect((async () => { for await (const _ of it1); })()).rejects.toThrow("a space went away");
    }
    const { cf, lib } = await world(), it2 = download(cf, "eve", lib); await it2.next(); deleteUser(cf, "eve");
    await expect((async () => { for await (const _ of it2); })()).rejects.toThrow("the account is gone");
  });

  it("goes on when one document or chat is deleted before its turn", async () => {
    const { cf, lib } = await world(), chunks = cf.knowledge.chunks.bind(cf.knowledge); let done = false;
    cf.knowledge.chunks = (d) => { if (!done) { done = true; const other = cf.knowledge.documents([idOf(cf, "novapay"), idOf(cf, "board")]).find((x) => x.id !== d)!; cf.knowledge.deleteDocument(other.id, "sarah"); lib.delete("sarah", lib.list("sarah").sessions[0].id!); } return chunks(d); };
    const z = await all(cf, "sarah", lib);
    expect(text(z["READ ME.txt"])).toContain("1 document, 1 skill, 1 chat.");
    expect(text(z["knowledge/documents.jsonl"]).trim().split("\n")).toHaveLength(1);
  });

  it("takes chats of any shape, and never lets one choose where its file goes", async () => {
    const { cf, lib } = await world();
    const ids = [1, 2, 3, 4].map((n) => lib.importSessions("sarah", [chat(`bad${n}`, `Bad ${n}`, "x")], "novapay")[0].id!);
    const spoil = (id: string, change: Record<string, unknown>) => cf.store.db.prepare("UPDATE lib_sessions SET json = json_patch(json, ?) WHERE id = ?").run(JSON.stringify(change), id);
    spoil(ids[0], { title: 5, created_at: "../../../ev" });
    for (const [i, parts] of [[1, '"str"'], [2, "[null, 3]"]] as const) cf.store.db.prepare("UPDATE lib_entries SET data = NULL, json = json_set(json_object('id', id, 'role', 'user'), '$.parts', json(?)) WHERE session = ?").run(parts, ids[i]);
    cf.store.db.prepare("UPDATE lib_entries SET data = NULL, json = json_object('id', id, 'role', 'user') WHERE session = ?").run(ids[3]);
    const names = Object.keys(await all(cf, "rob", lib));
    expect(names).toContain(`sessions/transcripts/undated-5-${ids[0]}.md`);
    for (const n of names) expect(n).not.toMatch(/\.\./);
    // And they aren't taken in the first place.
    const d = lib.devices("sarah")[0] ?? { id: "dev_x", user: "sarah", label: "x", os: null, spaces: ["novapay"], created_at: "", last_seen: null };
    const send = (index: Record<string, unknown>, entries: unknown[]) => lib.sync({ ...d, spaces: ["novapay"] }, { sessions: [{ index: { source: { tool: "codex", native_id: "z" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...index }, entries }] } as never)[0];
    expect(send({ created_at: "2026-11-02 10:00:00Z", source: { tool: "codex", native_id: "y" } }, []).skipped_reason).toBeUndefined();
    expect(send({ created_at: "../../../ev" }, []).skipped_reason).toMatch(/dates/);
    const got = send({ title: 5 }, [{ id: "a", role: "user", parts: "str" }, { id: "b", role: "user", parts: [null, { type: "text", text: "kept" }] }, null]);
    expect(lib.get("sarah", got.id!)!.title).toBe("5");
    expect(lib.entries(got.id!).map((e) => e.parts.length)).toEqual([0, 1]);
  });

  it("makes paths every computer can unpack", () => {
    const taken = new Set<string>(), p = (x: string) => safePath(x, taken);
    expect(p("a/notes: draft?.md")).toBe("a/notes_ draft_.md"); expect(p("a/aux.md")).toBe("a/_aux.md"); expect(p("a/x\ny.md")).toBe("a/x_y.md");
    expect(p("../../b/./c.")).toBe("b/c_"); expect(p("a/X.md")).toBe("a/X.md"); expect(p("a/x.md")).toBe("a/x-2.md"); expect(p("..")).toBe("file");
    // A file and a folder of the same name, whichever comes first.
    expect(p("s/a")).toBe("s/a"); expect(p("s/a/b.txt")).toBe("s/a-2/b.txt"); expect(p("s/a/c.txt")).toBe("s/a-2/c.txt"); expect(p("s/Docs/x")).toBe("s/Docs/x"); expect(p("s/docs")).toBe("s/docs-2");
  });

  it("lets others have their turn, also with many spaces and a long chat", async () => {
    const { cf, lib } = await world();
    for (let i = 0; i < 60; i++) createSharedSpace(cf, { path: `s${i}`, owner: "sarah" });
    for (let i = 0; i < 60; i += 20) await cf.callTool({ ...conn("sarah", "s0"), granted: ["~", ...Array.from({ length: 60 }, (_, k) => `s${k}`)] }, "remember", { memories: Array.from({ length: 20 }, (_, k) => ({ kind: "fact", text: `${Math.sin(i + k + 1).toString(36).slice(3)} ${Math.cos(i + k + 1).toString(36).slice(3)} number ${i + k}`, space: `s${i + k}` })) });
    lib.importSessions("sarah", [{ index: { title: "Long", source: { tool: "chatgpt", native_id: "long" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }, entries: Array.from({ length: 30_000 }, (_, i) => ({ id: `e${i}`, parent: i ? `e${i - 1}` : null, at: "2026-01-01T00:00:00Z", role: "user", parts: [{ type: "text", text: `Said ${i}` }] })), head: "e29999" }] as never, "~");
    let turns = 0; const t = setInterval(() => { turns++; }, 1);
    const z = await all(cf, "sarah", lib); clearInterval(t);
    expect(turns).toBeGreaterThan(10);
    expect(text(z[Object.keys(z).find((n) => /Long.*\.md$/.test(n))!])).toContain("Said 29999");
    expect(text(z["memories.md"])).toContain("number 59");
  }, 30_000);

  it("names files by their title, whatever is in it", () => {
    expect(nameFor("../../etc/passwd", "x")).toBe("etc-passwd-x"); expect(nameFor(" \u202e\u0000CON.", "x")).toBe("CON-x");
    expect(nameFor("हिन्दी की", "x")).toBe("हिन्दी-की-x"); expect(nameFor("日本 語", "x")).toBe("日本-語-x"); expect(nameFor(null, "x")).toBe("x"); expect(nameFor("🙂🙂", "x")).toBe("x");
    expect([...nameFor("𝒜".repeat(300), "x")]).toHaveLength(52);
  });
});

describe("the route", () => {
  it("sends it as a file, to somebody signed in", async () => {
    const { cf } = await world(), w = await served(cf), r = await w.get(await w.login("sarah"));
    expect(r.headers.get("content-type")).toBe("application/zip"); expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("content-disposition")).toMatch(/^attachment; filename="context-federation-\d{4}-\d\d-\d\d\.zip"$/);
    expect(Object.keys(unzipSync(new Uint8Array(await r.arrayBuffer())))).toContain("READ ME.txt");
    expect((await w.get("")).status).toBe(401);
  });

  it("breaks the transfer off when something goes wrong, so half a file doesn't pass for the whole", async () => {
    const { cf } = await world(), w = await served(cf), cookie = await w.login("sarah");
    cf.knowledge.chunks = () => { throw new Error("disk"); };
    const r = await w.get(cookie);
    await expect(r.arrayBuffer()).rejects.toThrow();
  });

  it("ends the one before when somebody starts again, and lets others wait their turn", async () => {
    const { cf } = await world(); Object.assign(DOWNLOAD, { atOnce: 1 });
    // Enough to read that a first one, which nobody takes, is still going.
    const src = cf.knowledge.uploadSource(idOf(cf, "novapay"), "sarah"), noise = (n: number) => Array.from({ length: 3000 }, (_, i) => Math.sin(i * 7 + n).toString(36)).join(" ");
    await cf.knowledge.sync(src.id, Array.from({ length: 150 }, (_, n) => ({ item_id: `n${n}.md`, title: `n${n}`, mime: "text/markdown", text: noise(n) })), { by: "sarah" });
    const w = await served(cf), sarah = await w.login("sarah"), rob = await w.login("rob");
    const first = await new Promise<import("node:http").IncomingMessage>((ok) => get(`${w.base}/api/v1/data/download`, { headers: { cookie: sarah } }, ok));
    first.pause(); const cut = new Promise<string>((ok) => { first.on("aborted", () => ok("cut")); first.on("end", () => ok("whole")); });
    let robs = false;
    const waits = w.get(rob).then(async (r) => { const b = await r.arrayBuffer(); robs = true; return b; });
    await new Promise((r) => setTimeout(r, 300));
    expect(robs).toBe(false);
    const again = await w.get(sarah), whole = again.arrayBuffer();
    first.resume();
    expect(await cut).toBe("cut");
    expect(Object.keys(unzipSync(new Uint8Array(await waits)))).toContain("READ ME.txt");
    expect(Object.keys(unzipSync(new Uint8Array(await whole)))).toContain("READ ME.txt");
  }, 30_000);

  it("ends when nobody takes it, or when they are signed out", async () => {
    const { cf } = await world(); Object.assign(DOWNLOAD, { atOnce: 1, idleMs: 300 });
    const src = cf.knowledge.uploadSource(idOf(cf, "novapay"), "sarah"), noise = (n: number) => Array.from({ length: 3000 }, (_, i) => Math.sin(i * 7 + n).toString(36)).join(" ");
    await cf.knowledge.sync(src.id, Array.from({ length: 150 }, (_, n) => ({ item_id: `n${n}.md`, title: `n${n}`, mime: "text/markdown", text: noise(n) })), { by: "sarah" });
    const w = await served(cf), cookie = await w.login("sarah");
    const stuck = await new Promise<import("node:http").IncomingMessage>((ok) => get(`${w.base}/api/v1/data/download`, { headers: { cookie } }, ok));
    stuck.pause(); stuck.on("error", () => undefined);
    // Rob's turn comes though Sarah's download stands still.
    expect(Object.keys(unzipSync(new Uint8Array(await (await w.get(await w.login("rob"))).arrayBuffer())))).toContain("READ ME.txt");
    Object.assign(DOWNLOAD, { idleMs: 60_000, checkMs: 0 });
    const chunks = cf.knowledge.chunks.bind(cf.knowledge); let n = 0;
    cf.knowledge.chunks = (d) => { if (++n === 20) cf.store.db.prepare("DELETE FROM web_sessions").run(); return chunks(d); };
    await expect((await w.get(cookie)).arrayBuffer()).rejects.toThrow();
    expect(n).toBeLessThan(150);
  }, 30_000);

  it("isn't started from another site, nor by asking for its headers", async () => {
    const { cf } = await world(), w = await served(cf), cookie = await w.login("sarah"), url = `${w.base}/api/v1/data/download`;
    expect((await fetch(url, { headers: { cookie, "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await fetch(url, { headers: { cookie, "sec-fetch-site": "same-origin" } })).status).toBe(200);
    for (let i = 0; i < 12; i++) expect((await fetch(url, { method: "HEAD", headers: { cookie } })).status).toBe(200);
    const ready = () => fetch(`${url}/ready`, { headers: { cookie } });
    expect(await (await ready()).json()).toEqual({ running: false });
    for (let i = 0; i < 9; i++) await (await w.get(cookie)).arrayBuffer();
    expect((await ready()).status).toBe(429); expect((await w.get(cookie)).status).toBe(429);
  });

  it("gives nothing to somebody signed out while they waited, and nothing is deleted under a download that runs", async () => {
    const { cf } = await world(); Object.assign(DOWNLOAD, { atOnce: 1 });
    const src = cf.knowledge.uploadSource(idOf(cf, "novapay"), "sarah"), noise = (n: number) => Array.from({ length: 3000 }, (_, i) => Math.sin(i * 7 + n).toString(36)).join(" ");
    await cf.knowledge.sync(src.id, Array.from({ length: 150 }, (_, n) => ({ item_id: `n${n}.md`, title: `n${n}`, mime: "text/markdown", text: noise(n) })), { by: "sarah" });
    const w = await served(cf), sarah = await w.login("sarah"), rob = await w.login("rob");
    const first = await new Promise<import("node:http").IncomingMessage>((ok) => get(`${w.base}/api/v1/data/download`, { headers: { cookie: sarah } }, ok));
    first.pause(); first.on("error", () => undefined);
    const waits = w.get(rob).then((r) => r.arrayBuffer()); waits.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 200));
    const csrf = ((await (await fetch(`${w.base}/api/v1/me`, { headers: { cookie: sarah } })).json()) as { csrf: string }).csrf;
    const refused = [await fetch(`${w.base}/api/v1/account/delete`, { method: "POST", headers: { cookie: sarah, "x-csrf-token": csrf, "content-type": "application/json" }, body: JSON.stringify({ confirm: "sarah" }) }),
      await fetch(`${w.base}/api/v1/spaces/novapay?confirm=novapay`, { method: "DELETE", headers: { cookie: sarah, "x-csrf-token": csrf } })];
    for (const r of refused) { expect(r.status).toBe(409); expect((await r.json() as { message: string }).message).toContain("still running"); }
    cf.store.db.prepare("DELETE FROM web_sessions WHERE user = 'rob'").run();
    first.destroy();
    await expect(waits).rejects.toThrow();
  }, 30_000);
});
