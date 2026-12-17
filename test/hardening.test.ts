// Security items still open after the 30 Nov and 4 Dec 2026 reviews: password changes end web sessions, archive uploads
// stream to disk, search's hidden count doesn't depend on the query, bundle imports apply remember's checks, the CLI
// takes keys without putting them on the command line, unused DCR clients are purged, password failures lock an account for a while, and chat exports import with bounded memory.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { exportBundle, importBundle } from "../src/bundle.js";
import { CF } from "../src/cf.js";
import { addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import type { PendingAuthorization } from "../src/hosted/oauth.js";
import { purge } from "../src/hosted/purge.js";
import { PasswordGuard } from "../src/hosted/password-guard.js";
import { createHostedApp } from "../src/hosted/server.js";
import { importExportFile, JsonValueSplitter } from "../src/library/import-stream.js";
import { readClaudeCode } from "../src/library/readers/claude-code.js";
import { Library } from "../src/library/store.js";
import type { Entity, Link, Memory } from "../src/types.js";

const conn = (user: string, granted: string[]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: true, client: "t" });
const sessionsOf = (cf: CF, user: string) => (cf.store.db.prepare("SELECT COUNT(*) n FROM web_sessions WHERE user = ?").get(user) as { n: number }).n;

async function listen(app: Parameters<typeof createServer>[1]) {
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe("password change", () => {
  it("ends every web session of that person (and only theirs); setting a first password leaves sessions alone", () => {
    const cf = new CF();
    addUser(cf, "sarah", "Sarah"); addUser(cf, "rob", "Rob");
    const add = (user: string, hash: string) => cf.store.db.prepare("INSERT INTO web_sessions (hash, user, csrf, expires) VALUES (?, ?, 'c', ?)").run(hash, user, Date.now() / 1000 + 3600);
    add("sarah", "s1"); add("sarah", "s2"); add("rob", "r1");
    expect(setPassword(cf, "sarah", "correct horse battery staple")).toEqual({ endedSessions: 0 });   // first password
    expect(sessionsOf(cf, "sarah")).toBe(2);
    expect(setPassword(cf, "sarah", "a different long password")).toEqual({ endedSessions: 2 });
    expect(sessionsOf(cf, "sarah")).toBe(0);
    expect(sessionsOf(cf, "rob")).toBe(1);
  });
});

describe("failed password attempts per account", () => {
  it("lock a name progressively after five failures, for a limited time; a correct password resets the count", () => {
    let t = 0;
    const g = new PasswordGuard({ now: () => t });
    for (let i = 0; i < 5; i++) expect(g.failure("sarah")).toBe(0);
    expect(g.retryAfter("sarah")).toBe(0);
    expect(g.failure("sarah")).toBe(30_000);                       // 6th: 30 s
    t += 30_000;
    expect(g.retryAfter("sarah")).toBe(0);
    expect(g.failure("sarah")).toBe(60_000);                       // 7th: doubled
    for (let i = 0; i < 20; i++) { t += 16 * 60_000; g.failure("sarah"); }
    expect(g.retryAfter("sarah")).toBe(15 * 60_000);               // never more than the cap
    t += 15 * 60_000;
    expect(g.retryAfter("sarah")).toBe(0);                         // and it always ends
    g.success("sarah");
    for (let i = 0; i < 5; i++) expect(g.failure("sarah")).toBe(0); // back to five free failures
    expect(g.retryAfter("rob")).toBe(0);                           // other names are untouched
    t += 25 * 3600_000;
    expect(g.failure("sarah")).toBe(0);                            // a quiet day forgets old failures
  });

  it("keeps a bounded number of names", () => {
    const g = new PasswordGuard({ maxEntries: 3 });
    for (const u of ["a", "b", "c", "d", "e"]) g.failure(u);
    expect(g.size).toBe(3);
  });

  it("refuse even the right password while locked, the same way for unknown names", async () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah"); setPassword(cf, "sarah", "correct horse battery staple");
    let t = Date.now();
    const { server, base } = await listen(createHostedApp(cf, { baseUrl: new URL("http://127.0.0.1:1"), purge: false, library: false,
      passwordGuard: { freeFailures: 2, now: () => t } }).app);
    const post = (user: string, password: string) => fetch(`${base}/login`, { method: "POST", redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ user, password, return: "/app" }).toString() });
    try {
      expect((await post("sarah", "wrong one")).status).toBe(401);
      expect((await post("sarah", "wrong two")).status).toBe(401);
      const third = await post("sarah", "wrong three");
      expect(third.status).toBe(429);
      expect(third.headers.get("retry-after")).toBe("30");
      expect(await third.text()).toMatch(/Too many failed attempts for this user/);
      expect((await post("sarah", "correct horse battery staple")).status).toBe(429);   // locked: not even checked
      for (const p of ["x1", "x2"]) await post("nobody", p);
      expect((await post("nobody", "x3")).status).toBe(429);                           // unknown names look the same
      t += 31_000;
      expect((await post("sarah", "correct horse battery staple")).status).toBe(303);   // the lock ends by itself
    } finally { server.closeAllConnections(); server.close(); }
  });
});

describe("archive uploads", () => {
  const setup = (limits = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "cf-stream-"));
    const cf = new CF(); addUser(cf, "sarah", "Sarah");
    const lib = new Library(cf, { archiveDir: join(dir, "archives"), limits });
    const key = lib.createDevice("sarah", "Laptop").key;
    const d = lib.deviceForKey(key)!;
    const s = readClaudeCode(join(import.meta.dirname, "fixtures", "library", "claude-session.jsonl"))!;
    const id = lib.sync(d, { sessions: [{ index: s.index, entries: s.entries }] })[0].id!;
    return { cf, lib, d, id, key, dir: join(dir, "archives") };
  };

  it("are written to disk as they arrive; going past the cap mid-stream keeps the old file and leaves nothing behind", async () => {
    const { lib, d, id, dir } = setup({ maxArchiveBytes: () => 1000 });
    const chunks = (n: number, size: number) => Readable.from(Array.from({ length: n }, () => Buffer.alloc(size, 97)));
    await lib.saveArchiveStream(d, id, chunks(4, 100), "application/gzip", "a.jsonl.gz");
    expect(lib.archiveInfo(id)).toMatchObject({ bytes: 400, file_name: "a.jsonl.gz" });
    await expect(lib.saveArchiveStream(d, id, chunks(20, 100), "application/gzip", "b.jsonl.gz")).rejects.toMatchObject({ status: 413 });
    expect(lib.archiveInfo(id)).toMatchObject({ bytes: 400, file_name: "a.jsonl.gz" });
    expect(readdirSync(dir)).toEqual([`${id}.bin`]);
    expect(readFileSync(join(dir, `${id}.bin`)).length).toBe(400);
  });

  it("over HTTP, a declared size past the limit is refused before the body is read", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cf-stream-http-"));
    const cf = new CF(); addUser(cf, "sarah", "Sarah");
    const { server, base } = await listen(createHostedApp(cf, { baseUrl: new URL("http://127.0.0.1:1"), purge: false, library: { archiveDir: join(tmp, "archives") } }).app);
    try {
      const lib = new Library(cf, { archiveDir: join(tmp, "archives") });
      const key = lib.createDevice("sarah", "Laptop").key;
      const s = readClaudeCode(join(import.meta.dirname, "fixtures", "library", "claude-session.jsonl"))!;
      const id = lib.sync(lib.deviceForKey(key)!, { sessions: [{ index: s.index, entries: s.entries }] })[0].id!;
      // Announce 70 MB but send nothing: the answer must come without waiting for the body.
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(`${base}/library/v1/sessions/${id}/archive`, { method: "PUT", headers: { authorization: `Bearer ${key}`, "content-length": String(70 * 1024 * 1024) } },
          (res) => { res.resume(); resolve(res.statusCode!); });
        req.on("error", reject);
        req.flushHeaders();
      });
      expect(status).toBe(413);
      // A normal upload still works.
      const ok = await fetch(`${base}/library/v1/sessions/${id}/archive`, { method: "PUT", headers: { authorization: `Bearer ${key}`, "content-type": "application/gzip", "x-file-name": "s.gz" }, body: Buffer.from("hello") });
      expect(ok.status).toBe(200);
      const back = await fetch(`${base}/library/v1/sessions/${id}/archive`, { headers: { authorization: `Bearer ${key}` } });
      expect(await back.text()).toBe("hello");
    } finally { server.closeAllConnections(); server.close(); }
  });
});

describe("search hidden count", () => {
  it("doesn't depend on the query, so a restricted connection can't probe ungranted spaces by keyword", async () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah");
    createSharedSpace(cf, { path: "acme", owner: "sarah" });
    await cf.callTool(conn("sarah", ["~", "acme"]), "remember", {
      spaces: [{ name: "relationship", parent: "~" }],
      memories: [{ kind: "fact", text: "Anniversary dinner is booked at Belcanto.", space: "~/relationship" },
                 { kind: "fact", text: "Ships the ledger on Fridays.", space: "acme" }] });
    const work = conn("sarah", ["acme"]);
    const hit = await cf.callTool(work, "search", { query: "anniversary dinner" });
    const miss = await cf.callTool(work, "search", { query: "zeppelin hovercraft" });
    const count = (r: Awaited<ReturnType<CF["callTool"]>>) => (r.structuredContent as { hidden: { count: number } }).hidden.count;
    expect(count(hit)).toBeGreaterThanOrEqual(1);
    expect(count(hit)).toBe(count(miss));
    expect(JSON.stringify(hit)).not.toMatch(/anniversary|belcanto/i);
    expect(hit.content[0].text).not.toMatch(/matching/);
  });
});

describe("bundle import validators", () => {
  it("skips records that remember would refuse: lengths, kinds, states, slugs, types", async () => {
    const src = new CF(); addUser(src, "sarah", "Sarah");
    await src.callTool(conn("sarah", ["~"]), "remember", {
      entities: [{ handle: "p", type: "project", label: "Apollo" }, { handle: "q", type: "project", label: "Hermes" }],
      memories: [{ kind: "fact", text: "Apollo ships in May.", about: ["p"] }],
      links: [{ from: "p", type: "depends_on", to: "q" }] });
    const b = exportBundle(src, "sarah");
    const m = b.memories[0], e = b.entities.find((x) => x.label === "Apollo")!, l = b.links[0];
    const mem = (id: string, patch: Partial<Memory> | Record<string, unknown>) => ({ ...m, id: `mem_${id.padEnd(26, "0")}`, ...patch }) as Memory;
    const ent = (id: string, patch: Partial<Entity> | Record<string, unknown>) => ({ ...e, id: `ent_${id.padEnd(26, "0")}`, label: `Thing ${id}`, slug: undefined, ...patch }) as Entity;
    b.memories.push(
      mem("LONG", { text: "x".repeat(5000) }),
      mem("KIND", { kind: "gossip", text: "Odd kind." }),
      mem("STATE", { state: "approved", text: "Odd state." }),
      mem("DETAIL", { detail: "y".repeat(9000), text: "Long detail." }),
      mem("EMPTY", { text: "   " }),
      mem("ABOUT", { about: "not-a-list", text: "Odd about." }),
    );
    b.entities.push(
      ent("SLUG", { slug: "a/b c" }),
      ent("LABEL", { label: "z".repeat(1000) }),
      ent("TYPE", { type: "Project Of Doom!" }),
      ent("ALIASES", { aliases: Array.from({ length: 60 }, (_, i) => `alias ${i}`) }),
    );
    b.links.push({ ...l, id: `lnk_${"LTYPE".padEnd(26, "0")}`, type: "has a weird type!" } as Link);
    b.spaces.push({ ...b.spaces[0], id: `spc_${"EVIL".padEnd(26, "0")}`, parent: b.spaces[0].id, slug: "../evil", path: undefined, name: "evil", kind: "personal" });

    const dest = new CF(); addUser(dest, "sam", "Sam");
    const r = importBundle(dest, "sam", JSON.parse(JSON.stringify(b)));
    const skipped = new Map(r.skipped.map((s) => [s.id.slice(4, 4 + 8).replace(/0+$/, ""), s.reason]));
    for (const k of ["LONG", "KIND", "STATE", "DETAIL", "EMPTY", "ABOUT", "SLUG", "LABEL", "TYPE", "ALIASES", "LTYPE", "EVIL"]) expect(skipped.get(k), k).toBeTruthy();
    expect(r.created.memories).toBe(1);
    expect(r.created.links).toBe(1);
    expect(dest.store.spaces().some((s) => s.slug.includes("."))).toBe(false);
  });
});

describe("keys on the command line", () => {
  it("`sessions login` takes the device key from CF_KEY or stdin, so it never lands in shell history", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cf-key-"));
    const cf = new CF(); addUser(cf, "sarah", "Sarah");
    const { server, base } = await listen(createHostedApp(cf, { baseUrl: new URL("http://127.0.0.1:1"), purge: false, library: { archiveDir: join(tmp, "archives") } }).app);
    const lib = new Library(cf, { archiveDir: join(tmp, "archives") });
    const run = (args: string[], env: Record<string, string>, input?: string) => new Promise<{ code: number; out: string }>((resolve) => {
      const p = spawn(process.execPath, [join(import.meta.dirname, "..", "dist", "cli.js"), ...args], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
      let out = ""; p.stdout.on("data", (c) => { out += c; }); p.stderr.on("data", (c) => { out += c; });
      p.on("close", (code) => resolve({ code: code ?? 1, out }));
      p.stdin.end(input ?? "");
    });
    try {
      const fromEnv = join(tmp, "env.json");
      const k1 = lib.createDevice("sarah", "A").key;
      const a = await run(["sessions", "login", "--url", base], { CF_KEY: k1, CF_LIBRARY_CONFIG: fromEnv });
      expect(a.code, a.out).toBe(0);
      expect(JSON.parse(readFileSync(fromEnv, "utf8")).key).toBe(k1);

      const fromStdin = join(tmp, "stdin.json");
      const k2 = lib.createDevice("sarah", "B").key;
      const b = await run(["sessions", "login", "--url", base], { CF_KEY: "", CF_LIBRARY_CONFIG: fromStdin }, `${k2}\n`);
      expect(b.code, b.out).toBe(0);
      expect(JSON.parse(readFileSync(fromStdin, "utf8")).key).toBe(k2);
      expect(b.out).not.toContain(k2);

      // --key still works, with a warning about shell history.
      const fromFlag = join(tmp, "flag.json");
      const k3 = lib.createDevice("sarah", "C").key;
      const c = await run(["sessions", "login", "--url", base, "--key", k3], { CF_KEY: "", CF_LIBRARY_CONFIG: fromFlag });
      expect(c.code, c.out).toBe(0);
      expect(c.out).toMatch(/shell history/);
      expect(existsSync(fromFlag)).toBe(true);
    } finally { server.closeAllConnections(); server.close(); }
  }, 30_000);

  it("the app's setup commands don't contain the key", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cf-cmd-"));
    const cf = new CF(); addUser(cf, "sarah", "Sarah"); setPassword(cf, "sarah", "correct horse battery staple");
    const { server, base } = await listen(createHostedApp(cf, { baseUrl: new URL("http://127.0.0.1:1"), purge: false, library: { archiveDir: join(tmp, "archives") } }).app);
    try {
      const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
      const me = await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json() as { csrf: string };
      const post = (path: string, body: unknown) => fetch(`${base}/api/v1${path}`, { method: "POST", headers: { cookie, "x-csrf-token": me.csrf, "content-type": "application/json" }, body: JSON.stringify(body) })
        .then((r) => r.json() as Promise<{ key: string; command: string }>);
      for (const r of [await post("/devices", { label: "Laptop" }), await post("/claude-code/keys", { label: "Laptop" })]) {
        expect(r.key).toMatch(/^cf[dk]_/);
        expect(r.command).not.toContain(r.key);
        expect(r.command).not.toContain("--key");
      }
    } finally { server.closeAllConnections(); server.close(); }
  });
});

describe("chat export import (web upload)", () => {
  const claude = (i: number, pad = 0) => ({ uuid: `cl-${i}`, name: `Chat ${i}`, created_at: "2026-11-10T10:00:00Z", updated_at: "2026-11-10T10:05:00Z",
    chat_messages: [{ uuid: `m-${i}`, sender: "human", created_at: "2026-11-10T10:00:00Z", text: `Question ${i} "quoted" [x] {y} \\ é ${"z".repeat(pad)}`, content: [], attachments: [], files: [] }] });
  const toFile = (data: Uint8Array) => { const f = join(mkdtempSync(join(tmpdir(), "cf-zip-")), "upload"); writeFileSync(f, data); return f; };

  it("splits JSON into one value at a time, across chunk boundaries, strings with brackets and escapes included", () => {
    const docs = [claude(1), { a: "]},[{", b: [1, { c: "\\\"" }] }, claude(2)];
    const text = Buffer.from(`\ufeff [ ${docs.map((d) => JSON.stringify(d)).join(" ,\n")} ]  `);
    for (const size of [1, 3, 7, 64, text.length]) {
      const got: unknown[] = [];
      const sp = new JsonValueSplitter((v) => got.push(v), 1e6);
      for (let i = 0; i < text.length; i += size) sp.write(text.subarray(i, i + size));
      sp.end();
      expect(got).toEqual(docs);
    }
    const one: unknown[] = []; const sp = new JsonValueSplitter((v) => one.push(v), 1e6);
    sp.write(Buffer.from(JSON.stringify(claude(3)))); sp.end();
    expect(one).toEqual([claude(3)]);
    expect(() => { const t = new JsonValueSplitter(() => {}, 1e6); t.write(Buffer.from("[{\"a\": 1}, {\"b\"")); t.end(); }).toThrow(/part-way/);
    expect(() => new JsonValueSplitter(() => {}, 10).write(Buffer.from(JSON.stringify([claude(4)])))).toThrow(/too large/);
  });

  it("reads a large archive a conversation at a time, in batches, with bounded memory", async () => {
    const n = 20_000;
    const json = strToU8(JSON.stringify(Array.from({ length: n }, (_, i) => claude(i, 3000))));
    expect(json.length).toBeGreaterThan(60e6);
    const file = toFile(zipSync({ "data/conversations.json": json, "images/a.png": new Uint8Array(1000) }, { level: 1 }));
    let batches = 0, total = 0, largest = 0;
    const r = await importExportFile(file, (b) => { batches++; total += b.length; largest = Math.max(largest, b.length); },
      { maxConversationBytes: 64 * 1024, batchSize: 500 });                 // no conversation is held with more than 64 KB
    expect(r).toEqual({ source: "claude", conversations: n });
    expect(total).toBe(n);
    expect(largest).toBe(500);
    expect(batches).toBe(n / 500);
  }, 60_000);

  it("counts the bytes as they really unpack, not as the ZIP claims, and refuses broken or encrypted ZIPs", async () => {
    const zip = zipSync({ "conversations.json": strToU8(JSON.stringify(Array.from({ length: 300 }, (_, i) => claude(i, 5000)))) }, { level: 9 });
    const cd = Buffer.from(zip).lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const lying = Buffer.from(zip); lying.writeUInt32LE(10, cd + 24);         // claims 10 bytes unpacked
    await expect(importExportFile(toFile(lying), () => {}, { maxUnpackedBytes: 1e6 })).rejects.toThrow(/over 1 MB unpacked/);
    const encrypted = Buffer.from(zip); encrypted.writeUInt16LE(1, cd + 8);
    await expect(importExportFile(toFile(encrypted), () => {})).rejects.toThrow(/encrypted/);
    const corrupt = Buffer.from(zip); corrupt.fill(0xff, 60, 400);
    await expect(importExportFile(toFile(corrupt), () => {})).rejects.toThrow(/couldn't be opened|isn't valid JSON/);
    await expect(importExportFile(toFile(Buffer.from(zip).subarray(0, 100)), () => {})).rejects.toThrow(/couldn't be opened/);
    await expect(importExportFile(toFile(zipSync({ "notes.txt": strToU8("hi") })), () => {})).rejects.toThrow(/No conversations.json/);
  });

  it("over HTTP: refuses a declared size over 100 MB before reading, and one import at a time stays", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cf-imp-"));
    const cf = new CF(); addUser(cf, "sarah", "Sarah"); setPassword(cf, "sarah", "correct horse battery staple");
    const { server, base } = await listen(createHostedApp(cf, { baseUrl: new URL("http://127.0.0.1:1"), purge: false, library: { archiveDir: join(tmp, "archives") } }).app);
    try {
      const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
      const me = await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json() as { csrf: string };
      const headers = { cookie, "x-csrf-token": me.csrf, "content-type": "application/octet-stream" };
      // Declared too large: refused straight away, without sending the body.
      const tooBig = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const u = new URL(`${base}/api/v1/sessions/import`);
        const r = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { ...headers, "content-length": String(101 * 1024 * 1024) } }, (res) => {
          let body = ""; res.on("data", (c) => { body += c; }); res.on("end", () => resolve({ status: res.statusCode!, body }));
        });
        r.on("error", reject); r.write("[");
      });
      expect(tooBig.status).toBe(413);
      expect(tooBig.body).toMatch(/over 100 MB/);

      // While one upload is still arriving, a second is turned away.
      const slow = request({ host: "127.0.0.1", port: new URL(base).port, path: "/api/v1/sessions/import", method: "POST", headers: { ...headers, "content-length": "1000" } });
      slow.on("error", () => {}); slow.write("[");
      await new Promise((r) => setTimeout(r, 100));
      const busy = await fetch(`${base}/api/v1/sessions/import`, { method: "POST", headers, body: JSON.stringify([claude(1)]) });
      expect(busy.status).toBe(503);
      slow.destroy();
      await new Promise((r) => setTimeout(r, 100));
      const ok = await fetch(`${base}/api/v1/sessions/import`, { method: "POST", headers, body: JSON.stringify([claude(1), claude(2)]) });
      expect(await ok.json()).toMatchObject({ source: "claude", conversations: 2, updated: 2 });
      expect(readdirSync(tmpdir()).filter((f) => f.startsWith("cf-import-"))).toEqual([]);   // temporary files are gone
    } finally { server.closeAllConnections(); server.close(); }
  });
});

describe("DCR clients", () => {
  it("are purged once nothing uses them; clients with a connection stay", async () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah");
    const hosted = createHostedApp(cf, { baseUrl: new URL("http://127.0.0.1:1"), purge: false });
    const reg = () => hosted.provider.clientsStore.registerClient!({ redirect_uris: ["http://127.0.0.1:9/cb"], client_name: "Some app" } as never) as { client_id: string };
    const used = await reg(), unused = await reg();
    const txn = { id: "t1", client_id: used.client_id, client_name: "Some app", user: "sarah", params: { codeChallenge: "x", redirectUri: "http://127.0.0.1:9/cb" } } as PendingAuthorization;
    hosted.provider.approve(txn, ["~"], "~", "http://127.0.0.1:1/");
    const clients = () => (cf.store.db.prepare("SELECT client_id FROM oauth_clients").all() as { client_id: string }[]).map((r) => r.client_id);
    expect(purge(cf.store.db, {}, Date.now() + 3600_000).dcr_clients ?? 0).toBe(0);           // fresh: kept
    const n = purge(cf.store.db, {}, Date.now() + 8 * 86400_000);
    expect(n.dcr_clients).toBe(1);
    expect(clients()).toEqual([used.client_id]);
    // Its connection, once revoked and deleted, frees it too.
    expect(purge(cf.store.db, {}, Date.now() + 200 * 86400_000).dcr_clients).toBe(1);
    expect(clients()).toEqual([]);
  });
});
