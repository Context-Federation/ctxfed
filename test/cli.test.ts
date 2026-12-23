// The command line as a newcomer meets it: asking for help changes nothing, mistakes are named, and `connect` and
// `doctor` tell the truth. Runs the built CLI in a fresh home folder with a stand-in for the `claude` command.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMANDS, parseArgs, usageError } from "../src/help.js";
import { CORE_MIGRATIONS, migrate } from "../src/migrations.js";
import { hooksCheck, isTemporaryInstall, serverCheck } from "../src/setup.js";
import { serverUrl } from "../src/util.js";

const root = join(import.meta.dirname, "..");
const CLI = join(root, "dist", "cli.js");

/** A fresh home; `claude` on its PATH writes down what it was asked and answers `mcp get` with `status`. */
function machine(status = "✓ Connected") {
  const dir = mkdtempSync(join(tmpdir(), "cf-cli-")), home = join(dir, "home"), bin = join(dir, "bin"), calls = join(dir, "calls");
  mkdirSync(home); mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "$@" >> '${calls}'\n[ "$2" = get ] && echo 'context-federation:\n  Status: ${status}'\nexit 0\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const run = (args: string[], opts: { cli?: string; input?: string } = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${bin}${delimiter}${process.env.PATH}` };
    for (const k of ["CF_DB", "CF_KEY", "CLAUDE_CONFIG_DIR", "CF_LIBRARY_CONFIG", "CF_REMOTE_CONFIG"]) delete env[k];
    const r = spawnSync(process.execPath, [opts.cli ?? CLI, ...args], { env, cwd: dir, input: opts.input ?? "", encoding: "utf8", timeout: 20_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { dir, home, run, settings: join(home, ".claude", "settings.json"), claude: () => (existsSync(calls) ? readFileSync(calls, "utf8") : "") };
}

describe("help never runs anything", () => {
  it("prints that command's help for every command and leaves the machine as it was", () => {
    const m = machine();
    for (const path of [...COMMANDS, ...new Set(COMMANDS.map((c) => c.split(" ")[0]))]) {
      for (const args of [[...path.split(" "), "--help"], ["help", ...path.split(" ")]]) {
        const r = m.run(args);
        expect([args.join(" "), r.code, r.err]).toEqual([args.join(" "), 0, ""]);
        expect(r.out).toContain(`ctxfed ${path}`);
      }
    }
    expect(readdirSync(m.home)).toEqual([]);
    expect(m.claude()).toBe("");
  }, 60_000);

  it("wins over an option waiting for a value, and over everything else on the line", () => {
    const m = machine();
    for (const args of [["connect", "claude-code", "--name", "--help"], ["rules-file", "--file", "-h"], ["export", "--out", "x.json", "-h"], ["skills", "sync", "--dry-run", "--help"]])
      expect(m.run(args)).toMatchObject({ code: 0, err: "" });
    expect(readdirSync(m.home)).toEqual([]);
    expect(existsSync(join(m.dir, "x.json"))).toBe(false);
  });

  it("is short on its own, complete with `help all`, and says its version", () => {
    const m = machine();
    const short = m.run([]);
    expect(short.code).toBe(0);
    expect(short.out.split("\n").length).toBeLessThan(25);
    expect(short.out).not.toMatch(/CF_OIDC|OQ-/);
    const all = m.run(["help", "all"]).out;
    for (const c of COMMANDS) expect(all).toContain(`ctxfed ${c}`);
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    for (const v of ["--version", "-v", "version"]) expect(m.run([v])).toEqual({ code: 0, out: `${version}\n`, err: "" });
    expect(readdirSync(m.home)).toEqual([]);
  });
});

describe("mistakes are named, and nothing done is not a success", () => {
  const wrong = (line: string) => { const { pos, flags } = parseArgs(line.split(" ")); return usageError(pos, flags); };
  it("never sends a key over plain http, except to this computer, and says so before asking for one", () => {
    const m = machine();
    for (const args of [["connect", "claude-code", "--hosted"], ["sessions", "login", "--url"], ["skills", "login", "--url"]]) {
      const r = m.run([...args, "http://cf.example.com:8080"]);
      expect(r).toMatchObject({ code: 1, out: "" });
      expect(r.err).toContain("http://cf.example.com:8080 isn't encrypted");
      expect(r.err).toContain("Use https://cf.example.com:8080.");
      expect(m.run([...args, "cf.example.com"]).err).toContain("isn't a full address");
    }
    expect(readdirSync(m.home)).toEqual([]);
    for (const ok of ["https://cf.example.com", "http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"]) expect(serverUrl(ok).href).toContain(new URL(ok).host);
    for (const no of ["http://localhost.example.com", "http://app.localhost", "http://127.0.0.1.example.com", "http://192.168.1.4", "ftp://localhost", "file:///etc/passwd"]) expect(() => serverUrl(no)).toThrow();
  });

  it("says what's wrong with a command line before running it", () => {
    expect(wrong("conect claude-code")).toBe('Unknown command "conect". Did you mean ctxfed connect?');
    expect(wrong("status")).toContain("ctxfed doctor");
    expect(wrong("constructor")).toContain("See ctxfed help");
    expect(wrong("skills snyc")).toContain("Did you mean ctxfed skills sync?");
    expect(wrong("move mem_1 --dryrun")).toContain("Did you mean --dry-run?");
    expect(wrong("connect claude-code --hosted")).toContain("--hosted needs a value");
    expect(wrong("export --out=x --dry-run")).toContain("Unknown option --dry-run for ctxfed export");
    expect(wrong("import x.json --dry-run=no")).toContain("takes no value");
    const m = machine();
    expect(m.run(["rules-file", "--for", "claude", "--chekc"])).toMatchObject({ code: 1, out: "" });
    expect(readdirSync(m.home)).toEqual([]);
  });

  it("doesn't let a slip run something else", () => {
    expect(wrong("export me.json")).toBe('ctxfed export doesn\'t take "me.json". Usage: ctxfed export [--out <file>]');   // it printed the whole store
    expect(wrong("brief acme")).toContain("--focus <ref>");
    expect(wrong("skills --dry-run")).toContain("Unknown option --dry-run for ctxfed skills list");
    for (const ok of ["search a b c", "dossier acme launch", "serve stdio", "sources add linear --team ENG --space ~", "space add-member acme sarah editor", "knowledge delete a b", "skills confirm x 1", "connect claude-code --name Sarah"]) expect(wrong(ok), ok).toBeUndefined();
    // Not a number was "no pause at all": watch asked the server again a thousand times a second.
    for (const bad of ["sessions watch --every 10m", "sessions watch --every -5", "dossier x --budget lots", "hosted serve --port http"]) expect(wrong(bad), bad).toContain("needs a number");
    expect(wrong("sources add github a/b --space ~ --every manual")).toBeUndefined();
    expect(machine().run(["--versoin"])).toMatchObject({ code: 1, out: "", err: expect.stringContaining("--versoin") });
  });

  it("says a connection is revoked only when it was", () => {
    const m = machine();
    m.run(["user", "add", "sarah", "--name", "Sarah Chen", "--db", join(m.dir, "cf.db")]);
    const db = new DatabaseSync(join(m.dir, "cf.db"));
    m.run(["connections", "sarah", "--db", join(m.dir, "cf.db")]);
    db.prepare("INSERT INTO oauth_connections (id, json, created_at) VALUES (?, ?, ?)").run("con_1", "{}", "2026-01-01T00:00:00Z"); db.close();
    const run = (...a: string[]) => m.run([...a, "--db", join(m.dir, "cf.db")]);
    expect(run("revoke")).toMatchObject({ code: 1, err: expect.stringContaining("Say which") });
    expect(run("revoke", "con_2")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Nothing revoked") });
    expect(run("revoke", "con_1")).toMatchObject({ code: 0, out: "✓ Revoked con_1\n" });
    expect(run("revoke", "con_1").code).toBe(1);
    expect(run("connections", "nobody")).toMatchObject({ code: 1, err: expect.stringContaining('No user "nobody"') });
    expect(run("connections", "sarah")).toMatchObject({ code: 0, out: "sarah has no connected AI tools.\n" });
  });

  it("keeps values whole", () => {
    expect(parseArgs(["brief", "--focus=space:a=b"]).flags).toEqual({ focus: "space:a=b" });
    expect(parseArgs(["sources", "add", "twenty", "https://crm.example.com", "--objects", "company,note", "--space", "~"]))
      .toEqual({ pos: ["sources", "add", "twenty", "https://crm.example.com"], flags: { objects: "company,note", space: "~" } });
    expect(parseArgs(["search", "--", "--help"])).toEqual({ pos: ["search", "--help"], flags: {} });
  });

  it("exits 1 when confirm, reject or end did nothing", () => {
    const m = machine();
    for (const cmd of ["confirm", "reject", "end"]) {
      expect(m.run([cmd])).toMatchObject({ code: 1, out: "", err: expect.stringContaining(`ctxfed ${cmd} <id>`) });
      expect(m.run([cmd, "mem_nope"])).toMatchObject({ code: 1, out: expect.stringContaining("✗") });
    }
  });

  it("never breaks a session from a hook, even with an option it doesn't know", () => {
    expect(machine().run(["hook", "session-start", "--from-the-future"], { input: "{}" })).toMatchObject({ code: 0, err: "" });
  });

  it("says that ctxfed knowledge works on this computer's store when the space isn't there", () => {
    const r = machine().run(["knowledge", "import", root, "--space", "novapay"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("add the files on its Documents page");
  });

  it("on its own, rules-file and skills only look", () => {
    const m = machine();
    expect(m.run(["rules-file"])).toMatchObject({ code: 0, out: expect.stringContaining("Nothing was written") });
    expect(m.run(["skills"])).toMatchObject({ code: 0, out: expect.stringContaining("No confirmed skills") });
    expect(readdirSync(m.home)).toEqual([".context-federation"]);
    expect(m.run(["rules-file", "--for", "claude"])).toMatchObject({ code: 0, out: expect.stringContaining("created") });
    expect(existsSync(join(m.home, ".claude", "CLAUDE.md"))).toBe(true);
  });
});

describe("the database's own upkeep stays out of the way", () => {
  it("says nothing for a new store and one line for an upgrade", () => {
    const m = machine();
    expect(m.run(["brief"])).toMatchObject({ code: 0, err: "" });
    const old = join(m.dir, "old.db"), db = new DatabaseSync(old);
    migrate(db, "core", CORE_MIGRATIONS.slice(0, 3)); db.close();
    const r = m.run(["brief", "--db", old]);
    expect(r.err.trim().split("\n")).toHaveLength(1);
    expect(r.err).toContain(`core schema 3 to ${CORE_MIGRATIONS.length}`);
    expect(r.err).toContain(`${old}.pre-core-4.bak`);
    expect(m.run(["brief", "--db", old]).err).toBe("");
    const lines: string[] = [], two = new DatabaseSync(":memory:"), log = (l: string) => lines.push(l);
    migrate(two, "core", CORE_MIGRATIONS, { log });
    const own = (id: number) => ({ id, name: "x", up: (d: DatabaseSync) => d.exec(`CREATE TABLE cloud_${id} (id)`) });
    migrate(two, "cloud", [own(1)], { log });
    expect(lines).toEqual([]);                                                    // a second namespace's first tables are new too
    migrate(two, "cloud", [own(1), own(2)], { log });
    expect(lines).toEqual(["Updated the database (cloud schema 1 to 2)"]);
  });
});

describe("connect", () => {
  it("connects, and doctor then says all is good", () => {
    const m = machine();
    expect(m.run(["connect", "claude-code", "--name", "Sarah Chen"])).toMatchObject({ code: 0, err: "" });
    expect(m.claude()).toContain("mcp add-json --scope user context-federation");
    const d = m.run(["doctor"]);
    expect(d.code).toBe(0);
    expect(d.out.trim().split("\n").at(-1)).toMatch(/^All good/);
  });

  it("checks settings.json before changing anything, and names the file and line", () => {
    const m = machine();
    mkdirSync(join(m.home, ".claude"));
    const text = '{\n  "model": "opus",\n  // my hooks\n  "hooks": {}\n}\n';
    writeFileSync(m.settings, text);
    for (const args of [["connect", "claude-code"], ["connect", "claude-code", "--hosted", "https://cf.example.com"]]) {
      const r = m.run(args);
      expect(r.code).toBe(1);
      expect(r.err).toContain(`Could not read ${m.settings} (line 3)`);
      expect(r.err).toMatch(/Nothing was changed.*--no-hooks/);
      expect(r.out).toBe("");                                                     // it didn't ask for the key first
    }
    expect(m.claude()).toBe("");
    expect(readFileSync(m.settings, "utf8")).toBe(text);
    expect(m.run(["doctor"]).out).toContain(`Could not read ${m.settings} (line 3)`);
    expect(m.run(["connect", "claude-code", "--no-hooks"]).code).toBe(0);
    expect(readFileSync(m.settings, "utf8")).toBe(text);
  });

  it("won't tie Claude Code to npx's temporary folder", () => {
    const m = machine();
    const pkg = join(m.dir, "npm", "_npx", "dd9c7e54179ef588", "node_modules", "ctxfed");
    mkdirSync(pkg, { recursive: true });
    cpSync(join(root, "dist"), join(pkg, "dist"), { recursive: true });
    cpSync(join(root, "package.json"), join(pkg, "package.json"));
    symlinkSync(join(root, "node_modules"), join(pkg, "node_modules"));
    const cli = join(pkg, "dist", "cli.js");
    for (const args of [["connect", "claude-code"], ["connect", "claude-code", "--hosted", "https://cf.example.com"]]) {
      const r = m.run(args, { cli });
      expect(r.code).toBe(1);
      expect(r.err).toContain("npm install -g ctxfed");
    }
    expect(readdirSync(m.home)).toEqual([]);
    expect(m.claude()).toBe("");
    expect(m.run(["brief"], { cli }).code).toBe(0);                               // everything else is fine through npx
    expect(isTemporaryInstall("/root/.cache/pnpm/dlx/abc/node_modules/ctxfed/dist/cli.js")).toBe(true);
    expect(isTemporaryInstall("/usr/local/lib/node_modules/ctxfed/dist/cli.js")).toBe(false);
  });
});

describe("doctor", () => {
  it("fails only when the server is missing or failing", () => {
    const of = (s: string) => serverCheck(`context-federation:\n  Scope: User config\n  Status: ${s}\n  Type: stdio`);
    expect(of("✓ Connected").ok).toBe(true);
    expect(of("- Not checked (folder not trusted; run `claude` here)")).toMatchObject({ ok: "warn", detail: expect.stringContaining("Open Claude Code in this folder once") });
    expect(of("! Needs authentication")).toMatchObject({ ok: "warn", detail: expect.stringContaining("/mcp") });
    expect(of("✗ Failed to connect").ok).toBe(false);
    const m = machine("- Not checked (folder not trusted)");
    m.run(["connect", "claude-code"]);
    expect(m.run(["doctor"])).toMatchObject({ code: 0, out: expect.stringContaining("All good") });
  });

  it("never sends someone on a server to a store on this computer", () => {
    const m = machine("✗ Failed to connect\n  URL: https://cf.example.com/mcp");
    const cf = join(m.home, ".context-federation"); mkdirSync(cf); mkdirSync(join(m.home, ".claude"));
    writeFileSync(join(cf, "remote.json"), JSON.stringify({ url: "https://cf.example.com", key: "cfk_x" }));
    const hook = [{ hooks: [{ type: "command", command: "/usr/bin/node /gone/cli.js hook session-start --remote" }] }];
    writeFileSync(m.settings, JSON.stringify({ hooks: { SessionStart: hook, UserPromptSubmit: hook } }));
    const out = m.run(["doctor"]).out;
    expect(out.match(/Run: .*/g)!.length).toBe(3);                                // the server, the hooks and the first thing to fix
    for (const l of out.match(/Run: .*/g)!) expect(l).toBe("Run: ctxfed connect claude-code --hosted https://cf.example.com");
  });

  it("ends with the one thing to fix first, and notices hooks whose program is gone", () => {
    const m = machine("✗ Failed to connect");
    m.run(["connect", "claude-code"]);
    const r = m.run(["doctor"]);
    expect(r.code).toBe(1);
    expect(r.out.trim().split("\n").at(-1)).toMatch(/^Fix this first: MCP server/);
    const hooks = (cli: string) => { const h = [{ hooks: [{ type: "command", command: `/usr/bin/node ${cli} hook x --db /db` }] }]; return hooksCheck({ hooks: { SessionStart: h, UserPromptSubmit: h } }); };
    expect(hooks(CLI)).toMatchObject({ ok: true });
    expect(hooks("/gone/_npx/1/node_modules/ctxfed/dist/cli.js")).toMatchObject({ ok: false, detail: expect.stringContaining("is gone") });
    expect(hooks('"/gone away/dist/cli.js"')).toMatchObject({ ok: false, detail: expect.stringContaining("/gone away/dist/cli.js, which is gone") });
    expect(hooksCheck({})).toMatchObject({ ok: false });
  });
});

describe("the docs", () => {
  it("show only commands and options this CLI has", () => {
    const files = ["README.md", ...readdirSync(join(root, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];
    let n = 0;
    for (const f of files) {
      const text = readFileSync(join(root, f), "utf8");
      const blocks = [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((b) => b[1].split("\n").map((l) => l.replace(/\s+#.*$/, "")));
      const inline = [...text.replace(/```[\s\S]*?```/g, "").matchAll(/`([^`]+)`/g)].map((x) => x[1].replace(/\s+/g, " "));
      for (const line of [...blocks, ...inline]) {
        const cmd = line.match(/(?:^|\s)ctxfed ([a-z].*)$/)?.[1];
        if (!cmd || /…$/.test(cmd)) continue;
        n++;
        const { pos, flags } = parseArgs([...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map((x) => x[1] ?? x[2]));
        expect([f, line, pos[0] === "help" ? undefined : usageError(pos, flags)]).toEqual([f, line, undefined]);
      }
    }
    expect(n).toBeGreaterThan(30);
  });
});

it("export to a ZIP has everything, and import takes it", () => {
  const a = machine(), out = join(mkdtempSync(join(tmpdir(), "cf-zip-")), "me.zip"), r = a.run(["export", "--out", out]);
  expect(r.err).toMatch(/✓ Exported 0 memories/);
  expect(existsSync(`${out}.part`)).toBe(false);
  const b = machine().run(["import", out, "--dry-run"]);
  expect(b.out + b.err).toMatch(/Would import: 0 entities/);
});
