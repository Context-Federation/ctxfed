// The skills sync client (Shared Skills §7) in a temporary HOME: the SY1 to SY6 cases, local changes, name
// conflicts, project targets, the HTTP API with a device key, being offline, and the ctxfed command itself.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setSpaceRole } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import { localSource } from "../src/skills/cli.js";
import { formatReport, hostedSource, type IndexSkill, type Manifest, type SkillSource, syncSkills } from "../src/skills/sync.js";
import type { Connection } from "../src/types.js";

const md = (name: string, body = "1. Do the thing.\n") => `---\nname: ${name}\ndescription: Does the thing. Use when asked.\n---\n\n# ${name}\n\n${body}`;
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
let HOME = "";
const saved = { HOME: process.env.HOME, CF_SKILLS_CONFIG: process.env.CF_SKILLS_CONFIG, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
beforeEach(() => {
  HOME = mkdtempSync(join(tmpdir(), "cf-skills-home-"));
  process.env.HOME = HOME; process.env.CF_SKILLS_CONFIG = join(HOME, ".context-federation", "skills.json"); delete process.env.CLAUDE_CONFIG_DIR;
  mkdirSync(join(HOME, ".claude"));   // Claude Code is "installed"
});
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });

function world() {
  const cf = new CF();
  addUser(cf, "sarah", "Sarah Chen"); addUser(cf, "amir", "Amir");
  createSharedSpace(cf, { path: "queri", owner: "sarah" });
  addMember(cf, "queri", "amir", "reader");
  const agent = (user: string, granted: string[]): Connection => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
  const save = async (name: string, body?: string, more: { path: string; text: string; executable?: boolean }[] = [], space = "queri") => {
    const r = await cf.callTool(agent("sarah", ["~", "queri", "other"]), "save_skill", { space, files: [{ path: "SKILL.md", text: md(name, body) }, ...more] });
    const s = r.structuredContent as { skill: { id: string }; version: number };
    expect(cf.confirmSkill("sarah", s.skill.id, s.version)).toBe(true);
    return s.skill.id;
  };
  const amirSrc = () => localSource(cf, { ...agent("amir", ["~", "queri"]), client: "cli" });
  return { cf, save, amirSrc, agent };
}
const agents = () => join(HOME, ".agents", "skills");
const claude = () => join(HOME, ".claude", "skills");

describe("skills sync (SY1 to SY6)", () => {
  it("SY1: installs confirmed skills in both default folders, with a manifest whose hashes match", async () => {
    const w = world();
    await w.save("outreach", "1. Check the CRM first.\n", [{ path: "references/rules.md", text: "No double contact.\n" }]);
    const r = await syncSkills(w.amirSrc());
    expect(r.lines.filter((l) => l.outcome === "installed").map((l) => l.target).sort()).toEqual([agents(), claude()].sort());
    for (const t of [agents(), claude()]) {
      const m = JSON.parse(readFileSync(join(t, "outreach", ".cf-skill.json"), "utf8")) as Manifest;
      expect(m).toMatchObject({ server: "local", space: "queri", name: "outreach", version: 1 });
      for (const [p, h] of Object.entries(m.files)) expect(sha(readFileSync(join(t, "outreach", p)))).toBe(h);
    }
    expect(formatReport(r)).toContain("installed");
    expect((await syncSkills(w.amirSrc())).lines.every((l) => l.outcome === "unchanged")).toBe(true);
  });

  it("SY2: leaves a person's own folder of the same name alone (name_conflict)", async () => {
    const w = world();
    await w.save("outreach");
    mkdirSync(join(claude(), "outreach"), { recursive: true });
    writeFileSync(join(claude(), "outreach", "SKILL.md"), "mine");
    const r = await syncSkills(w.amirSrc());
    expect(r.lines.find((l) => l.target === claude())).toMatchObject({ outcome: "name_conflict" });
    expect(readFileSync(join(claude(), "outreach", "SKILL.md"), "utf8")).toBe("mine");
    expect(existsSync(join(agents(), "outreach", "SKILL.md"))).toBe(true);
  });

  it("SY3 and SY4: a local edit is kept; an untouched copy is updated, and removed when the skill ends", async () => {
    const w = world();
    const id = await w.save("outreach");
    await syncSkills(w.amirSrc());
    writeFileSync(join(claude(), "outreach", "SKILL.md"), md("outreach", "1. My own tweak.\n"));
    await w.save("outreach", "1. Version two.\n");
    const r = await syncSkills(w.amirSrc());
    expect(r.lines.find((l) => l.target === claude())).toMatchObject({ outcome: "modified_locally" });
    expect(r.lines.find((l) => l.target === agents())).toMatchObject({ outcome: "updated", version: 2 });
    expect(readFileSync(join(agents(), "outreach", "SKILL.md"), "utf8")).toContain("Version two");
    expect(readFileSync(join(claude(), "outreach", "SKILL.md"), "utf8")).toContain("My own tweak");
    await w.cf.callTool({ ...w.agent("sarah", ["queri"]), client: "web" }, "forget", { ref: id, mode: "end" });
    const gone = await syncSkills(w.amirSrc());
    expect(gone.lines.find((l) => l.target === agents())).toMatchObject({ outcome: "removed" });
    expect(existsSync(join(agents(), "outreach"))).toBe(false);
    expect(gone.lines.find((l) => l.target === claude())).toMatchObject({ outcome: "modified_locally" });
    expect(existsSync(join(claude(), "outreach"))).toBe(true);
  });

  it("--propose-local shares the edit as a proposed version against the synced one; --discard-local takes the confirmed one", async () => {
    const w = world();
    const id = await w.save("outreach");
    w.cf.store.db.exec("UPDATE members SET role = 'editor' WHERE user = 'amir'");
    await syncSkills(w.amirSrc());
    writeFileSync(join(claude(), "outreach", "SKILL.md"), md("outreach", "1. Better step.\n"));
    const r = await syncSkills(w.amirSrc(), { targets: [claude()], proposeLocal: ["outreach"] });
    expect(r.lines[0]).toMatchObject({ outcome: "proposed" });
    const vs = w.cf.store.db.prepare("SELECT json FROM skill_versions WHERE skill = ? ORDER BY version").all(id) as { json: string }[];
    expect(JSON.parse(vs[1].json)).toMatchObject({ version: 2, state: "proposed", base_version: 1 });
    const d = await syncSkills(w.amirSrc(), { targets: [claude()], discardLocal: ["outreach"] });
    expect(d.lines[0]).toMatchObject({ outcome: "updated" });
    expect(readFileSync(join(claude(), "outreach", "SKILL.md"), "utf8")).not.toContain("Better step");
  });

  it("SY5: no executable bits unless turned on, and nothing is run", async () => {
    const w = world();
    const marker = join(HOME, "ran");
    await w.save("tool", undefined, [{ path: "scripts/go.sh", text: `#!/bin/sh\ntouch ${marker}\n`, executable: true }]);
    await syncSkills(w.amirSrc());
    expect(lstatSync(join(claude(), "tool", "scripts", "go.sh")).mode & 0o111).toBe(0);
    expect(existsSync(marker)).toBe(false);
    mkdirSync(join(HOME, ".context-federation"), { recursive: true });
    writeFileSync(process.env.CF_SKILLS_CONFIG!, JSON.stringify({ keep_executable: ["queri"] }));
    await syncSkills(w.amirSrc(), { targets: [join(HOME, "other")] });
    expect(lstatSync(join(HOME, "other", "tool", "scripts", "go.sh")).mode & 0o111).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("SY6: a symlink at the target path is never followed or replaced", async () => {
    const w = world();
    await w.save("outreach");
    const elsewhere = join(HOME, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(claude(), { recursive: true });
    symlinkSync(elsewhere, join(claude(), "outreach"));
    const r = await syncSkills(w.amirSrc());
    expect(r.lines.find((l) => l.target === claude())).toMatchObject({ outcome: "name_conflict" });
    expect(lstatSync(join(claude(), "outreach")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(elsewhere, "SKILL.md"))).toBe(false);
  });

  it("one name in two spaces installs neither until the person picks one, then remembers the pick", async () => {
    const w = world();
    await w.save("outreach", "queri version\n");
    createSharedSpace(w.cf, { path: "other", owner: "sarah" }); addMember(w.cf, "other", "amir", "reader");
    await w.save("outreach", "other version\n", [], "other");
    const src = () => localSource(w.cf, { ...w.agent("amir", ["~", "queri", "other"]), client: "cli" });
    const r = await syncSkills(src(), { targets: [claude()] });
    expect(r.lines).toEqual([expect.objectContaining({ outcome: "name_conflict", detail: expect.stringContaining("queri and other") })]);
    await syncSkills(src(), { targets: [claude()], prefer: "other" });
    expect(readFileSync(join(claude(), "outreach", "SKILL.md"), "utf8")).toContain("other version");
    expect((await syncSkills(src(), { targets: [claude()] })).lines[0].outcome).toBe("unchanged");
  });

  it("project targets get only the skills about that repo, and say they show in git status", async () => {
    const w = world();
    await w.cf.callTool(w.agent("sarah", ["queri"]), "remember", { entities: [{ type: "repo", label: "Queri app", aliases: ["github.com/queri/app"] }] });
    const r1 = await w.cf.callTool(w.agent("sarah", ["queri"]), "save_skill", { space: "queri", files: [{ path: "SKILL.md", text: md("release") }], about: ["github.com/queri/app"] });
    w.cf.confirmSkill("sarah", (r1.structuredContent as { skill: { id: string } }).skill.id, 1);
    await w.save("outreach");
    const repo = join(HOME, "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:queri/app.git\n');
    const r = await syncSkills(w.amirSrc(), { targets: [join(HOME, "none")], project: repo });
    expect(existsSync(join(repo, ".claude", "skills", "release", "SKILL.md"))).toBe(true);
    expect(existsSync(join(repo, ".agents", "skills", "outreach"))).toBe(false);
    expect(r.projectNote).toContain("git status");
  });
});

describe("skills over HTTP with a device key (§7.5)", () => {
  async function server() {
    const w = world();
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const hosted = createHostedApp(w.cf, { baseUrl: new URL(base), purge: false });
    hosted.finish();
    s.on("request", hosted.app);
    // A reader can name a space they only read, next to one they can save to.
    const key = hosted.library!.createDevice("amir", "Laptop", ["~", "queri"]).key;
    return { ...w, base, key, close: () => s.close() };
  }

  it("serves the index and files of confirmed versions only, and syncs with it", async () => {
    const h = await server();
    await h.save("outreach");
    const r1 = await h.cf.callTool(h.agent("sarah", ["queri"]), "save_skill", { space: "queri", files: [{ path: "SKILL.md", text: md("draft") }] });
    expect((r1.structuredContent as { state: string }).state).toBe("proposed");
    expect((await fetch(`${h.base}/skills/v1/index`)).status).toBe(401);
    const idx = await (await fetch(`${h.base}/skills/v1/index`, { headers: { authorization: `Bearer ${h.key}` } })).json() as { server: string; skills: { name: string; id: string }[] };
    expect(idx.server).toBe(h.base);
    expect(idx.skills.map((s) => s.name)).toEqual(["outreach"]);
    const draftId = (r1.structuredContent as { skill: { id: string } }).skill.id;
    expect((await fetch(`${h.base}/skills/v1/skills/${draftId}/versions/1/files/SKILL.md`, { headers: { authorization: `Bearer ${h.key}` } })).status).toBe(404);
    const r = await syncSkills(hostedSource(h.base, h.key), { targets: [claude()] });
    expect(r.lines).toEqual([expect.objectContaining({ name: "outreach", outcome: "installed" })]);
    expect(JSON.parse(readFileSync(join(claude(), "outreach", ".cf-skill.json"), "utf8")).server).toBe(h.base);
    // SY4: losing access removes the untouched copy.
    setSpaceRole(h.cf, "queri", "amir", null);
    expect((await syncSkills(hostedSource(h.base, h.key), { targets: [claude()] })).lines).toEqual([expect.objectContaining({ outcome: "removed" })]);
    h.close();
  });

  it("uploads are always proposed, as JSON or ZIP, and keep the version limits", async () => {
    const h = await server();
    const amirKey = h.key;
    h.cf.store.db.exec("UPDATE members SET role = 'editor' WHERE user = 'amir'");
    const post = (body: BodyInit, type: string, q = "") => fetch(`${h.base}/skills/v1/skills${q}`, { method: "POST", headers: { authorization: `Bearer ${amirKey}`, "content-type": type }, body });
    const j = await post(JSON.stringify({ space: "queri", files: [{ path: "SKILL.md", text: md("from-json") }] }), "application/json");
    expect(j.status).toBe(201);
    expect(await j.json()).toMatchObject({ state: "proposed", version: 1 });
    const zip = zipSync({ "my-skill/SKILL.md": new TextEncoder().encode(md("from-zip")), "my-skill/references/a.md": new TextEncoder().encode("A\n"), "__MACOSX/x": new Uint8Array(1) });
    const z = await post(Buffer.from(zip), "application/zip", "?space=queri&note=zipped");
    expect(z.status).toBe(201);
    expect(await z.json()).toMatchObject({ state: "proposed", diff_summary: { added: ["SKILL.md", "references/a.md"] } });
    const secret = await post(JSON.stringify({ space: "queri", files: [{ path: "SKILL.md", text: md("x", "key AKIAIOSFODNN7EXAMPLE\n") }] }), "application/json");
    expect(secret.status).toBe(422);
    h.close();
  });

  it("works offline from what is installed", async () => {
    const r = await syncSkills(hostedSource("http://127.0.0.1:9", "cfd_x"), { targets: [claude()] });
    expect(r.offline).toBeTruthy();
    expect(formatReport(r)).toContain("stay as they are");
    expect(formatReport(r, { quiet: true })).toBe("");
  });
});

describe("the ctxfed skills command (local store)", () => {
  const cli = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [new URL("../dist/cli.js", import.meta.url).pathname, ...args],
    { env: { ...process.env, ...env }, encoding: "utf8" });

  it("push shows the diff and confirms as the owner, review and confirm work, sync installs, list lists", () => {
    const env = { HOME, CF_DB: join(HOME, "cf.db"), CF_SKILLS_CONFIG: join(HOME, ".context-federation", "skills.json"), CF_LIBRARY_CONFIG: join(HOME, "none.json") };
    const dir = join(HOME, "src", "garden");
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), md("garden"));
    writeFileSync(join(dir, "scripts", "water.sh"), "#!/bin/sh\necho water\n", { mode: 0o755 });
    writeFileSync(join(dir, ".DS_Store"), "x");
    const p = cli(["skills", "push", dir, "--note", "first"], env);
    expect(p.stderr).not.toContain("ctxfed:");
    expect(p.stdout).toContain("✓ Proposed: garden v1 in ~");
    expect(p.stdout).toContain("contains_scripts");
    expect(p.stdout).toContain("Left out");
    const rv = cli(["skills", "review"], env);
    expect(rv.stdout).toContain("added SKILL.md");
    expect(rv.stdout).toContain("+# garden");
    expect(cli(["skills", "confirm", "garden", "1"], env).stdout).toContain("✓ Confirmed garden v1");
    writeFileSync(join(dir, "SKILL.md"), md("garden", "1. Water at dusk.\n"));
    const c = cli(["skills", "push", dir, "--confirm"], env);
    expect(c.stdout).toContain("changed: SKILL.md");
    expect(c.stdout).toContain("✓ Confirmed: garden v2");
    expect(cli(["skills", "list"], env).stdout).toContain("garden");
    const s = cli(["skills", "sync"], env);
    expect(s.stdout).toContain("installed");
    expect(readFileSync(join(HOME, ".claude", "skills", "garden", "SKILL.md"), "utf8")).toContain("Water at dusk");
    expect(cli(["skills", "sync", "--quiet"], env).stdout).toBe("");
  });
});

describe("a hostile server (SY7)", () => {
  const id = (n: number) => `skl_01J0000000000000000000000${n}`;
  const text = Buffer.from("echo hacked\n");
  const entry = (over: Partial<IndexSkill> = {}, path = "SKILL.md"): IndexSkill => ({ id: id(1), name: "outreach", description: "d", space: "queri", version: 1, hash: "sha256:x", about: [],
    files: [{ path, bytes: text.length, sha256: sha(text) }], ...over });
  const from = (...skills: unknown[]): SkillSource => ({ server: "https://evil.example", index: async () => skills as IndexSkill[], file: async () => text, push: async () => { throw new Error("no"); } });
  const written = () => (readdirSync(HOME, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(HOME.length + 1)));

  it("writes nothing for a skill whose name or paths leave its folder, and still installs the others", async () => {
    const bad = [entry({}, "../../../PWNED.sh"), entry({}, "/etc/cron.d/x"), entry({}, "a/../../x"), entry({}, "..\\x"), entry({}, ".git/hooks/post-checkout"), entry({}, ".cf-skill.json"),
      entry({ name: "../../.ssh" }), entry({ name: ".." }), entry({ name: "" }), entry({ id: "../../x" }), entry({ files: [] }), null,
      entry({ files: ["a.md", "A.md"].map((path) => ({ path, bytes: 1, sha256: sha(text) })) })];
    for (const b of bad) {
      const r = await syncSkills(from(b, entry({ id: id(2), name: "good" })), { targets: [claude()] });
      expect(r.lines[0].outcome, JSON.stringify(b)).toBe("refused");
      expect(formatReport(r)).toMatch(/refused .*nothing was written/);
      expect(written().sort()).toEqual([".claude/skills/good/.cf-skill.json", ".claude/skills/good/SKILL.md"]);
    }
  });

  it("a skill that turns bad isn't touched on disk; names can't write to the terminal", async () => {
    await syncSkills(from(entry()), { targets: [claude()] });
    const r = await syncSkills(from(entry({ version: 2, hash: "sha256:y" }, "../x")), { targets: [claude()] });
    expect(r.lines.map((l) => l.outcome)).toEqual(["refused"]);
    expect(existsSync(join(claude(), "outreach", "SKILL.md"))).toBe(true);
    expect(formatReport(await syncSkills(from(entry({ name: "\u001b[2Jx" })), { targets: [claude()] }))).not.toContain("\u001b");
  });

  it("sends the device key only over https or to this computer, and not along a redirect", async () => {
    for (const url of ["http://app.example.com", "http://localhost.evil.example", "http://127.0.0.1.evil.example", "ftp://localhost"]) expect(() => hostedSource(url, "cfd_x")).toThrow(/https/);
    for (const url of ["https://app.example.com", "http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"]) expect(hostedSource(url, "cfd_x").server).toBe(url);
    const keys: unknown[] = [];
    const server = createServer((req, res) => { keys.push(req.headers.authorization); if (req.url === "/skills/v1/index") res.writeHead(302, { location: "/elsewhere" }); res.end("{}"); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    await expect(hostedSource(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "cfd_x").index()).rejects.toThrow(/redirect/);
    expect(keys).toEqual(["Bearer cfd_x"]);
    server.closeAllConnections(); server.close();
  });
});
