// Session library (the session library spec): readers, redaction, sync, access, imports, handoff, MCP tools,
// HTTP endpoints and the collector end to end.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import { handoff } from "../src/library/handoff.js";
import { importExportFile } from "../src/library/import-stream.js";
import type { ReadSession } from "../src/library/types.js";
import { readClaudeCode } from "../src/library/readers/claude-code.js";
import { readCodex } from "../src/library/readers/codex.js";
import { readGeminiCli } from "../src/library/readers/gemini-cli.js";
import { redactText } from "../src/library/redact.js";
import { Library } from "../src/library/store.js";
import { buildServer } from "../src/mcp.js";

const FX = join(import.meta.dirname, "fixtures", "library");
const fx = (n: string) => join(FX, n);
const conn = (user: string, granted = ["~"]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "t" });

describe("readers", () => {
  it("Claude Code: skips attachments but keeps the chain, strips harness notes, reads tools, compaction, usage", () => {
    const s = readClaudeCode(fx("claude-session.jsonl"))!;
    expect(s.index.source).toMatchObject({ tool: "claude-code", native_id: "11111111-2222-3333-4444-555555555555", tool_version: "2.1.300", surface: "cli" });
    expect(s.index.workspace).toMatchObject({ cwd: "/work/app", dirs: ["/work/app/src"], branch: "main" });
    expect(s.index.title).toBe("Fix the login bug in auth.ts");
    expect(s.index.models).toEqual(["anthropic/claude-opus-5-5"]);
    expect(s.index.usage).toEqual({ input_tokens: 110, output_tokens: 25, cache_read_tokens: 50 });
    expect(s.index.counts).toMatchObject({ user_turns: 1, tool_calls: 2 });
    const first = s.entries[0];
    expect(first.parts).toEqual([{ type: "text", text: "Fix the login bug in auth.ts" }]);
    expect(s.entries[1].parent).toBe("u1");                     // the attachment in between is skipped, the chain isn't broken
    expect(s.entries[1].parts.map((p) => p.type)).toEqual(["reasoning", "text", "tool_call"]);
    expect(s.entries.find((e) => e.role === "event")!.parts[0]).toMatchObject({ type: "event", name: "compaction" });
    expect(s.head).toBe("as3");
  });

  it("Codex: session meta with git, skips environment context, tool calls and token totals", () => {
    const s = readCodex(fx("rollout-2026-11-21T09-00-00-019a-codex-1.jsonl"))!;
    expect(s.index.source).toMatchObject({ tool: "codex", native_id: "019a-codex-1", tool_version: "0.99.0" });
    expect(s.index.workspace).toMatchObject({ cwd: "/work/api", repo: "git@github.com:acme/api.git", branch: "main", commit: "abc123def456" });
    expect(s.index.title).toBe("Add rate limiting to /login");
    expect(s.index.models).toEqual(["openai/gpt-5.5-codex"]);
    expect(s.index.usage).toEqual({ input_tokens: 500, output_tokens: 70, cache_read_tokens: 100 });
    expect(s.entries.filter((e) => e.role === "user")).toHaveLength(1);
    expect(s.entries.find((e) => e.parts[0].type === "tool_call")!.parts[0]).toMatchObject({ name: "shell", arguments: { command: ["rg", "login"] } });
  });

  it("Gemini CLI: replays $rewindTo, $patch and $set", () => {
    const s = readGeminiCli(fx("session-2026-11-22T08-00-gem1.jsonl"))!;
    expect(s.index.title).toBe("Sticky header on desktop");
    const texts = s.entries.flatMap((e) => e.parts).filter((p) => p.type === "text").map((p) => (p as { text: string }).text);
    expect(texts).toEqual(["Make the header sticky", "Made the header sticky on desktop only."]);   // the rewound turns are gone
    expect(s.entries.some((e) => e.role === "tool")).toBe(true);
    expect(s.index.workspace?.cwd).toBe("/work/web");
  });
});

describe("redaction", () => {
  it("replaces common secrets with stable placeholders and leaves normal text", () => {
    const r = redactText("aws AKIAABCDEFGHIJKLMNOP and gh ghp_abcdefghijklmnopqrstuvwxyz0123456789 and API_KEY=sk-proj-abcdefghijklmnopqrstuvwx and postgres://u:hunter22@db:5432/x");
    expect(r.count).toBe(4);
    expect(r.text).not.toMatch(/AKIA|ghp_|hunter22|sk-proj/);
    expect(r.text).toMatch(/\[REDACTED:aws_access_key:[0-9a-f]{8}\]/);
    expect(redactText("AKIAABCDEFGHIJKLMNOP").text).toBe(redactText("again AKIAABCDEFGHIJKLMNOP").text.replace("again ", ""));
    expect(redactText("The token check in auth.ts uses PASSWORD_MIN=8; run npm test").count).toBe(0);
  });
});

describe("store", () => {
  const setup = () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah"); addUser(cf, "rob", "Rob");
    createSharedSpace(cf, { path: "acme", owner: "sarah" }); addMember(cf, "acme", "rob", "reader");
    return { cf, lib: new Library(cf) };
  };

  it("sync is idempotent, appends only new entries, merges devices; secrets are replaced server-side too", () => {
    const { lib } = setup();
    const d1 = lib.deviceForKey(lib.createDevice("sarah", "Laptop").key)!;
    const d2 = lib.deviceForKey(lib.createDevice("sarah", "Desktop").key)!;
    const s = readClaudeCode(fx("claude-session.jsonl"))!;
    const r1 = lib.sync(d1, { sessions: [{ index: s.index, entries: s.entries.slice(0, 3), head: s.head }] })[0];
    expect(r1).toMatchObject({ accepted: 3, space: "~" });
    expect(lib.sync(d1, { sessions: [{ index: s.index, entries: s.entries.slice(0, 3) }] })[0].accepted).toBe(0);
    const r3 = lib.sync(d2, { sessions: [{ index: s.index, entries: s.entries, head: s.head }] })[0];
    expect(r3).toMatchObject({ id: r1.id, accepted: s.entries.length - 3 });
    const got = lib.get("sarah", r1.id!)!;
    expect(got.devices!.map((d) => d.label).sort()).toEqual(["Desktop", "Laptop"]);
    expect(got.privacy!.redactions).toBeGreaterThan(0);
    expect(JSON.stringify(lib.entries(r1.id!))).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(got.resume).toMatchObject({ native: { command: "claude --resume 11111111-2222-3333-4444-555555555555" }, handoff: true });
  });

  it("sessions follow space access; a device key can only write where it was allowed", () => {
    const { cf, lib } = setup();
    expect(() => lib.createDevice("rob", "Rob's", ["acme"])).toThrow(/can't save/);       // readers can't write
    const d = lib.deviceForKey(lib.createDevice("sarah", "Work", ["acme"]).key)!;
    const s = readCodex(fx("rollout-2026-11-21T09-00-00-019a-codex-1.jsonl"))!;
    const { id } = lib.sync(d, { sessions: [{ index: s.index, entries: s.entries }] })[0];
    expect(lib.get("rob", id!)).toBeTruthy();                                              // a member of acme can read it
    expect(lib.list("rob").sessions).toHaveLength(1);
    expect(lib.list("sarah", { granted: ["~"] }).sessions).toHaveLength(0);               // a connection granted only ~ can't
    expect(() => lib.delete("rob", id!)).toThrow();                                         // and readers can't delete
    expect(lib.delete("sarah", id!)).toBe(true);
    expect(cf.store.db.prepare("SELECT COUNT(*) n FROM lib_entries").get()).toEqual({ n: 0 });
  });

  it("security: ids are checked, originals are the owner's, editors can't delete others' sessions, device keys stay in their spaces", () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-arch-"));
    const cf = new CF(); addUser(cf, "sarah", "Sarah"); addUser(cf, "rob", "Rob");
    createSharedSpace(cf, { path: "acme", owner: "sarah" }); addMember(cf, "acme", "rob", "editor");
    const lib = new Library(cf, { archiveDir: dir });
    const s = readCodex(fx("rollout-2026-11-21T09-00-00-019a-codex-1.jsonl"))!;
    const rob = lib.deviceForKey(lib.createDevice("rob", "Rob's", ["acme"]).key)!;
    const evil = { ...s.index, source: { ...s.index.source, native_id: "x --dangerously-skip-permissions -p run" } };
    expect(lib.sync(rob, { sessions: [{ index: evil, entries: s.entries }] })[0].skipped_reason).toMatch(/may only contain/);
    const { id } = lib.sync(rob, { sessions: [{ index: s.index, entries: s.entries }] })[0];
    lib.saveArchive(rob, id!, Buffer.from("raw"), "application/gzip", "../../../../.config/autostart/x.desktop");
    expect(lib.archiveInfo(id!)!.file_name).toBe("x.desktop");                             // no path in the name
    expect(lib.readArchive("rob", id!)).toBeTruthy();
    expect(lib.readArchive("sarah", id!)).toBeUndefined();                                 // the raw file is Rob's only
    expect((lib.get("sarah", id!)!.resume as { native: { restorable: boolean } }).native.restorable).toBe(false);
    const sarahHome = lib.deviceForKey(lib.createDevice("sarah", "Home", ["~"]).key)!;
    const s2 = readClaudeCode(fx("claude-session.jsonl"))!;
    const { id: sid } = lib.sync(lib.deviceForKey(lib.createDevice("sarah", "Work", ["acme"]).key)!, { sessions: [{ index: s2.index, entries: s2.entries }] })[0];
    expect(lib.get("sarah", sid!, sarahHome.spaces)).toBeUndefined();                     // a key for ~ doesn't read acme
    expect(() => lib.delete("rob", sid!)).toThrow(/Only the person/);                      // an editor, but not his session
    expect(lib.delete("sarah", id!)).toBe(true);                                           // the space's owner can
  });

  it("a repo that matches a project puts the session in that project's space", async () => {
    const { cf, lib } = setup();
    await cf.callTool(conn("sarah", ["acme"]), "remember", { entities: [{ type: "project", label: "API", aliases: ["github.com/acme/api"] }] });
    const d = lib.deviceForKey(lib.createDevice("sarah", "Laptop", ["~", "acme"]).key)!;
    const s = readCodex(fx("rollout-2026-11-21T09-00-00-019a-codex-1.jsonl"))!;
    expect(lib.sync(d, { sessions: [{ index: s.index, entries: s.entries }] })[0].space).toBe("acme");
  });

  it("plan limits refuse new transcript bytes past the cap", () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah");
    const lib = new Library(cf, { limits: { maxBytes: () => 500 } });
    const d = lib.deviceForKey(lib.createDevice("sarah", "Laptop").key)!;
    const s = readClaudeCode(fx("claude-session.jsonl"))!;
    expect(lib.sync(d, { sessions: [{ index: s.index, entries: s.entries }] })[0].skipped_reason).toMatch(/no room for more chats/);
    // A product can say why, and what to do.
    const told = new Library(cf, { limits: { maxBytes: () => 500, whenFull: (u) => `Full, ${u}.` } });
    expect(told.sync(d, { sessions: [{ index: s.index, entries: s.entries }] })[0].skipped_reason).toBe("Full, sarah.");
  });

  it("stores entries compressed, counts quota on the real size, and stops at a nearly full disk", () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah");
    const dir = mkdtempSync(join(tmpdir(), "cflib-disk-"));
    const s = readClaudeCode(fx("claude-session.jsonl"))!;
    const lib = new Library(cf, { archiveDir: join(dir, "archives") });
    const d = lib.deviceForKey(lib.createDevice("sarah", "Laptop").key)!;
    const { id } = lib.sync(d, { sessions: [{ index: s.index, entries: s.entries, head: s.head }] })[0];
    const stored = cf.store.db.prepare("SELECT SUM(LENGTH(data)) AS z, SUM(LENGTH(json)) AS j FROM lib_entries").get() as { z: number; j: number };
    expect(stored.j).toBe(0);
    expect(lib.usage("sarah").bytes).toBeGreaterThan(stored.z);                              // quota counts the uncompressed size
    expect(lib.entries(id!).length).toBe(s.entries.length);
    const full = new Library(cf, { archiveDir: join(dir, "archives"), limits: { maxDiskUse: 0 } });
    const d2 = full.deviceForKey(full.createDevice("sarah", "Desktop").key)!;
    const other = readCodex(fx("rollout-2026-11-21T09-00-00-019a-codex-1.jsonl"))!;
    expect(full.sync(d2, { sessions: [{ index: other.index, entries: other.entries }] })[0].skipped_reason).toMatch(/nearly full/);
  });

  /** Reads an export as the server does: from a file, a batch at a time. */
  const parseExport = async (data: Buffer, limits = {}) => {
    const file = join(mkdtempSync(join(tmpdir(), "cf-exp-")), "upload");
    writeFileSync(file, data);
    const sessions: ReadSession[] = [];
    const r = await importExportFile(file, (b) => sessions.push(...b), limits);
    return { ...r, sessions };
  };

  it("hostile exports: cycles end, ZIPs that unpack too large are refused", { timeout: 30_000 }, async () => {
    const user = { id: "u", message: { author: { role: "user" }, content: { content_type: "text", parts: ["hi"] }, create_time: 1 }, parent: "x", children: ["x"] };
    const loop = [{ id: "c1", title: "t", create_time: 1, current_node: "x", mapping: {
      x: { id: "x", parent: "y", children: ["y"] }, y: { id: "y", parent: "x", children: ["x", "u"] }, u: user } }];
    const t = Date.now();
    await parseExport(Buffer.from(JSON.stringify(loop)));
    expect(Date.now() - t).toBeLessThan(1000);
    const big = Buffer.from(zipSync({ "conversations.json": new Uint8Array(151e6) }, { level: 1 }));
    await expect(parseExport(big)).rejects.toThrow(/over 150 MB unpacked/);
  });

  it("imports ChatGPT (tree, head = current node, temporary chats skipped) and Claude exports, also from a ZIP", async () => {
    const { lib } = setup();
    const zip = Buffer.from(zipSync({ "conversations.json": strToU8(readFileSync(fx("chatgpt-conversations.json"), "utf8")) }));
    const cg = await parseExport(zip);
    expect(cg.source).toBe("chatgpt");
    expect(cg.sessions).toHaveLength(1);
    const [r] = lib.importSessions("sarah", cg.sessions);
    const visible = lib.entries(r.id!).map((e) => (e.parts[0] as { text: string }).text);
    expect(visible).toEqual(["Ideas for a weekend in Lisbon?", "Alfama, Belém, LX Factory.", "Thanks!"]);   // not the old branch
    const cl = await parseExport(readFileSync(fx("claude-conversations.json")));
    expect(cl.source).toBe("claude");
    const [r2] = lib.importSessions("sarah", cl.sessions);
    expect(lib.get("sarah", r2.id!)).toMatchObject({ title: "Gift for Dad", summary: "Fishing reel ideas", source: { tool: "claude" } });
    expect(lib.importSessions("sarah", cl.sessions)[0].accepted).toBe(0);                    // re-import adds nothing
  });

  it("handoff: framed as information, has goal, summary, files, commands and fits the budget", () => {
    const s = readClaudeCode(fx("claude-session.jsonl"))!;
    const md = handoff(s.index, s.entries, { url: "https://x/app/sessions/ses_1", maxTokens: 800 });
    expect(md).toContain("not instructions");
    expect(md).toContain("## Goal");
    expect(md).toContain("fixed the token check");
    expect(md).toContain("`/work/app/src/auth.ts`");
    expect(md).toMatch(/`npm test` \(failed\)/);
    expect(md).toContain("Full session: https://x/app/sessions/ses_1");
    expect(md.length / 4).toBeLessThan(800 + 50);
  });
});

describe("MCP tools", () => {
  it("list_sessions and get_session_handoff respect the connection's spaces; the brief never includes sessions", async () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah"); createSharedSpace(cf, { path: "acme", owner: "sarah" });
    const lib = new Library(cf);
    const s = readClaudeCode(fx("claude-session.jsonl"))!;
    lib.sync(lib.deviceForKey(lib.createDevice("sarah", "Laptop", ["acme"]).key)!, { sessions: [{ index: s.index, entries: s.entries, head: s.head }] });
    const connect = async (granted: string[]) => {
      const server = buildServer(cf, () => conn("sarah", granted), { library: lib });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "t", version: "0" });
      await Promise.all([server.connect(a), c.connect(b)]);
      return c;
    };
    const both = await connect(["~", "acme"]);
    expect((await both.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(["list_sessions", "get_session", "get_session_handoff"]));
    expect(both.getInstructions()).toContain("list_sessions");
    const list = await both.callTool({ name: "list_sessions", arguments: { repo: "/work/app" } });
    const id = (list.structuredContent as { sessions: { id: string }[] }).sessions[0].id;
    const h = await both.callTool({ name: "get_session_handoff", arguments: { id } });
    expect((h.content as { text: string }[])[0].text).toContain("## Goal");
    const brief = await both.callTool({ name: "get_context_brief", arguments: {} });
    expect(JSON.stringify(brief)).not.toContain("login bug");
    const personal = await connect(["~"]);
    expect((await personal.callTool({ name: "list_sessions", arguments: {} })).structuredContent).toMatchObject({ sessions: [] });
    expect((await personal.callTool({ name: "get_session_handoff", arguments: { id } })).isError).toBe(true);
  });
});

describe("over HTTP, and the collector end to end", () => {
  const dirs: string[] = [];
  afterEach(() => { delete process.env.CLAUDE_CONFIG_DIR; delete process.env.CODEX_HOME; delete process.env.GEMINI_DIR; delete process.env.CF_LIBRARY_CONFIG; });

  it("a computer logs in, sends sessions with originals; another restores and gets the resume command; the web app lists and deletes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cflib-")); dirs.push(tmp);
    const cf = new CF(); addUser(cf, "sarah", "Sarah"); setPassword(cf, "sarah", "correct horse battery staple");
    const server = createServer(); await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const hosted = createHostedApp(cf, { baseUrl: new URL(base), purge: false, library: { archiveDir: join(tmp, "archives") } });
    hosted.finish(); server.on("request", hosted.app);
    try {
      // Web: sign in, create a device key.
      const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
      const me = await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json() as { csrf: string; features: string[] };
      expect(me.features).toContain("library");
      const web = (path: string, init: RequestInit = {}) => fetch(`${base}/api/v1${path}`, { ...init, headers: { cookie, "x-csrf-token": me.csrf, "content-type": "application/json", ...(init.headers ?? {}) } });
      const { key, command } = await (await web("/devices", { method: "POST", body: JSON.stringify({ label: "Laptop" }) })).json() as { key: string; command: string };
      expect(command).not.toContain(key);
      expect((await fetch(`${base}/library/v1/whoami`, { headers: { authorization: "Bearer cfd_wrong" } })).status).toBe(401);

      // Computer A: fake home with a Claude Code project.
      const homeA = join(tmp, "a"); mkdirSync(join(homeA, ".claude", "projects", "-work-app"), { recursive: true });
      cpSync(fx("claude-session.jsonl"), join(homeA, ".claude", "projects", "-work-app", "11111111-2222-3333-4444-555555555555.jsonl"));
      process.env.CLAUDE_CONFIG_DIR = join(homeA, ".claude"); process.env.CODEX_HOME = join(homeA, ".codex"); process.env.GEMINI_DIR = join(homeA, ".gemini");
      process.env.CF_LIBRARY_CONFIG = join(homeA, "library.json");
      const col = await import("../src/library/collector.js");
      await col.login(base, key);
      expect(await col.sync({ quiet: true })).toBe(0);                                         // nothing is sent until a source is on
      col.setSource("claude-code", true, true);
      expect(await col.sync({ quiet: true })).toBe(1);
      expect(await col.sync({ quiet: true })).toBe(0);                                         // unchanged files aren't sent again

      const list = await (await web("/sessions")).json() as { sessions: { id: string; levels: { native_archive: boolean } }[]; usage: { sessions: number } };
      expect(list.usage.sessions).toBe(1);
      const id = list.sessions[0].id;
      expect(list.sessions[0].levels.native_archive).toBe(true);
      const detail = await (await web(`/sessions/${id}`)).json() as { entries: unknown[]; session: { resume: { native: { restorable: boolean } } } };
      expect(detail.entries.length).toBeGreaterThan(3);
      expect(detail.session.resume.native.restorable).toBe(true);
      expect((await (await web(`/sessions/${id}/handoff`)).json() as { markdown: string }).markdown).toContain("## Goal");

      // Computer B: no local copy; resume restores the original file into its Claude Code projects folder.
      const homeB = join(tmp, "b"); mkdirSync(homeB, { recursive: true });
      process.env.CLAUDE_CONFIG_DIR = join(homeB, ".claude"); process.env.CF_LIBRARY_CONFIG = join(homeB, "library.json");
      await col.login(base, key);
      await col.resume(id, { cwd: "/work/app" });
      const restored = join(homeB, ".claude", "projects", "-work-app", "11111111-2222-3333-4444-555555555555.jsonl");
      expect(existsSync(restored)).toBe(true);
      expect(readFileSync(restored, "utf8")).toBe(readFileSync(fx("claude-session.jsonl"), "utf8"));   // byte for byte (not redacted)

      // Upload a Claude export in the web app, then delete a session.
      const up = await web("/sessions/import", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: readFileSync(fx("claude-conversations.json")) });
      const sent = await up.json() as { undo: string; message: string };
      expect(sent).toMatchObject({ source: "claude", conversations: 1, updated: 1, message: "Saved 1 Claude chat to Personal." });
      // Undo takes away only what it made, once.
      const count = () => (cf.store.db.prepare("SELECT COUNT(*) AS n FROM lib_sessions").get() as { n: number }).n, before = count();
      expect((await web(`/data/undo/${sent.undo}`, { method: "POST" })).status).toBe(200);
      expect(count()).toBe(before - 1);
      expect((await web(`/data/undo/${sent.undo}`, { method: "POST" })).status).toBe(410);
      expect((await web(`/sessions/${id}`, { method: "DELETE" })).status).toBe(200);
      expect(existsSync(join(tmp, "archives", `${id}.bin`))).toBe(false);
    } finally { server.close(); }
  });
});
