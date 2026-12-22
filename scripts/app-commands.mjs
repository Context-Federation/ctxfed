#!/usr/bin/env node
// Runs every command the web app tells people to type, exactly as shown, with the package people would install, so the
// app's text and the CLI can't drift apart. (They did: the app showed commands the version on npm didn't have.)
//   npm run app-commands                       the package this commit would publish (npm pack)
//   npm run app-commands -- --from ctxfed@latest   what's on npm now; run it before deploying a server that shows them
// Commands come from the server's own answers and from the text of app/src and src/hosted. A new one without a way to
// run it below fails the check. Needs a build (dist/) and the npm registry.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const from = process.argv.includes("--from") ? process.argv[process.argv.indexOf("--from") + 1] : undefined;
const dir = mkdtempSync(join(tmpdir(), "cf-app-commands-"));
const PW = "correct horse battery staple";
let server, failed = 0;

// ---- what the app shows ----------------------------------------------------------------------------------------------
/** { "sessions enable": ["ctxfed sessions enable claude-code --archives", …] }, placeholders as written. */
function shown() {
  const found = {};
  for (const base of ["app/src", "src/hosted"]) {
    for (const f of readdirSync(join(root, base), { recursive: true }).map(String).filter((x) => /\.tsx?$/.test(x))) {
      const text = readFileSync(join(root, base, f), "utf8").replace(/(^|\s)\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").replaceAll("\\n", "\n");
      // Up to the end of the string, the element or the line.
      for (const m of text.matchAll(/\bctxfed ([a-z][^`"\n]*?)(?=[`"\n]|<\/)/g)) {
        const cmd = m[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").trim();
        (found[cmd.split(" ").slice(0, 2).join(" ")] ??= []).push({ cmd, where: `${base}/${f}` });
      }
    }
  }
  return found;
}

// ---- two computers and a server --------------------------------------------------------------------------------------
const prefix = join(dir, "npm"), fakes = join(dir, "bin");
function computer(name) {
  const home = join(dir, name), cwd = join(home, "work");
  mkdirSync(cwd, { recursive: true });
  const env = { ...process.env, HOME: home, PATH: `${join(prefix, "bin")}:${fakes}:${process.env.PATH}` };
  for (const k of Object.keys(env)) if (/^(CF_|CLAUDE_CONFIG_DIR|CODEX_HOME|GEMINI_DIR)/.test(k)) delete env[k];
  return { home, cwd, env };
}
/** Runs a line in a shell, the way people do. `npx -y ctxfed` means the installed package here. */
function sh(pc, line, input = "", timeout = 60_000) {
  const r = spawnSync("sh", ["-c", line.replaceAll("npx -y ctxfed", "ctxfed")], { cwd: pc.cwd, env: pc.env, input, encoding: "utf8", timeout });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
function check(line, r, ok) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${line}`);
  if (!ok) { failed++; console.log(`      exit ${r.code}\n${r.out.trim().split("\n").slice(0, 12).map((l) => `      | ${l}`).join("\n")}`); }
}
const must = (r, what) => { if (r.code !== 0) throw new Error(`${what} failed:\n${r.out}`); return r; };

async function main() {
  const cmds = shown();
  mkdirSync(fakes); mkdirSync(prefix);
  // Stands in for Claude Code: `connect` registers the server through it.
  writeFileSync(join(fakes, "claude"), `#!/bin/sh\necho "$@" >> '${join(dir, "claude-calls")}'\n`); chmodSync(join(fakes, "claude"), 0o755);

  let spec = from;
  if (!spec) {
    // From a copy of what package.json's "files" names, without its scripts: npm pack runs "prepare" even with
    // --ignore-scripts, and rebuilding dist/ here would pull it from under the tests that run at the same time.
    const stage = join(dir, "package"), pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    mkdirSync(stage);
    for (const f of pkg.files) cpSync(join(root, f), join(stage, f), { recursive: true });
    writeFileSync(join(stage, "package.json"), JSON.stringify({ ...pkg, scripts: {} }, null, 2));
    const p = spawnSync("npm", ["pack", "--json", "--pack-destination", dir], { cwd: stage, encoding: "utf8" });
    if (p.status !== 0) throw new Error(`npm pack failed:\n${p.stderr}`);
    spec = join(dir, readdirSync(dir).find((f) => f.endsWith(".tgz")));
  }
  must(sh({ cwd: dir, env: process.env }, `npm install -g --prefix '${prefix}' --no-audit --no-fund --loglevel=error '${spec}'`, "", 180_000), `npm install -g ${spec}`);

  const pc = computer("laptop"), other = computer("desktop"), srv = computer("server");
  // The server is this commit's, whichever package types the commands.
  const own = (args, input) => must((() => { const r = spawnSync(process.execPath, [join(root, "dist", "cli.js"), ...args, "--db", join(srv.home, "cf.db")], { env: srv.env, input, encoding: "utf8" }); return { code: r.status, out: r.stdout + r.stderr }; })(), args.join(" "));
  own(["user", "add", "sarah", "--name", "Sarah Chen"]); own(["user", "password", "sarah"], PW);
  const port = await new Promise((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => done(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  let log = "";
  server = spawn(process.execPath, [join(root, "dist", "cli.js"), "hosted", "serve", "--base-url", base, "--port", String(port), "--db", join(srv.home, "cf.db")], { env: { ...srv.env, HOST: "127.0.0.1" } });
  server.stderr.on("data", (d) => { log += d; });
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/healthz`).then((r) => r.ok).catch(() => false)) break;
    if (i > 100) throw new Error(`The server didn't start:\n${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ user: "sarah", password: PW }).toString() })).headers.get("set-cookie").split(";")[0];
  const get = async (path) => (await fetch(`${base}/api/v1${path}`, { headers: { cookie } })).json();
  const { csrf } = await get("/me");
  const post = async (path, body) => (await fetch(`${base}/api/v1${path}`, { method: "POST", headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: JSON.stringify(body) })).json();

  // How to run each command, in the order a person would. `fill` puts real values where the app has placeholders.
  const steps = {
    // These two come from the server's answer, with their key; `npm install -g ctxfed` is done above.
    "connect claude-code": async () => {
      const { command, key } = await post("/claude-code/keys", { label: "Laptop" });
      const line = command.replace(/^npm install -g ctxfed\n/, "");
      const r = sh(pc, line, `${key}\n`);
      const hooks = existsSync(join(pc.home, ".claude/settings.json")) ? readFileSync(join(pc.home, ".claude/settings.json"), "utf8") : "";
      check(line, r, r.code === 0 && command !== line && hooks.includes("hook session-start --remote") && readFileSync(join(dir, "claude-calls"), "utf8").includes(`${base}/mcp`));
    },
    "sessions login": async () => {
      for (const c of [pc, other]) {
        const { command, key } = await post("/devices", { label: "Laptop", spaces: ["~"] });
        const r = sh(c, command, `${key}\n`);
        check(command, r, r.code === 0 && /Connected as/.test(r.out));
      }
    },
    "sessions enable": async (cmd) => {
      const r = sh(pc, cmd), tool = cmd.match(/sessions enable (\S+)/)[1];
      check(cmd, r, r.code === 0 && r.out.includes(`${tool}: on${cmd.includes("--archives") ? ", with original files" : ""}`));
    },
    "sessions watch": async (cmd) => {
      const at = join(pc.home, ".claude/projects/-work-app"); mkdirSync(at, { recursive: true });
      cpSync(join(root, "test/fixtures/library/claude-session.jsonl"), join(at, "11111111-2222-3333-4444-555555555555.jsonl"));
      // It runs until stopped: wait for the first session to arrive, however slow the machine, then stop it.
      const p = spawn("sh", ["-c", `exec ${cmd.replaceAll("npx -y ctxfed", "ctxfed")}`], { cwd: pc.cwd, env: pc.env });
      const r = { code: null, out: "" };
      p.stdout.on("data", (d) => { r.out += d; }); p.stderr.on("data", (d) => { r.out += d; }); p.on("close", (code) => { r.code = code; });
      for (let i = 0; i < 600 && r.code === null && !/Sent 1 session\b/.test(r.out); i++) await new Promise((done) => setTimeout(done, 100));
      check(cmd, r, r.code === null && /Sent 1 session\b/.test(r.out));
      p.kill();
    },
    "sessions resume": async (cmd) => {
      const id = (await get("/sessions")).sessions?.[0]?.id ?? "none";
      const line = cmd.replace("{s.id}", id), r = sh(other, line);
      check(line, r, r.code === 0 && /Restored the session to/.test(r.out) && /claude --resume/.test(r.out));
    },
    "skills push": async (cmd) => {
      mkdirSync(join(pc.cwd, "release-notes"), { recursive: true });
      writeFileSync(join(pc.cwd, "release-notes/SKILL.md"), "---\nname: release-notes\ndescription: Writes release notes. Use before a release.\n---\n\n# Release notes\n\nOne line per change.\n");
      const line = cmd.replace("<folder>", "release-notes").replace("<space>", "'~'"), r = sh(pc, line);
      check(line, r, r.code === 0 && /release-notes v1/.test(r.out));
    },
    "skills sync": async (cmd) => {
      const mine = (await get("/skills")).skills.find((s) => s.name === "release-notes");
      if (mine) await post(`/skills/${mine.id}/versions/1`, { action: "confirm" });      // as its owner would under Needs you
      const r = sh(pc, cmd);
      check(cmd, r, r.code === 0 && existsSync(join(pc.home, ".agents/skills/release-notes/SKILL.md")));
    },
    // Only reaches the store on that computer, so it can't fill a space on a server although the server's app shows it
    // too; there the CLI says to use the Knowledge page. Until the app stops showing it there, this checks the text.
    "knowledge import": async (cmd) => {
      mkdirSync(join(pc.cwd, "docs"), { recursive: true });
      writeFileSync(join(pc.cwd, "docs/deploy.md"), "# Deploy\n\nTuesdays and Thursdays.\n");
      const line = cmd.replace("{space}", "'~'"), r = sh(pc, line);
      check(line, r, r.code === 0 && /1 added/.test(r.out));
    },
  };
  const v = sh(pc, "ctxfed --version").out.trim().split("\n")[0];
  console.log(`Commands the app shows, run with ${from ?? "this commit's package"} (${v.slice(0, 60)}):`);
  for (const [name, run] of Object.entries(steps)) {
    if (!cmds[name]) { console.log(`FAIL  ctxfed ${name}: the app doesn't show it any more; remove it from scripts/app-commands.mjs`); failed++; continue; }
    const lines = ["connect claude-code", "sessions login"].includes(name) ? [""] : [...new Set(cmds[name].map((c) => `ctxfed ${c.cmd}`))];
    for (const line of lines) await run(line);
  }
  for (const [name, list] of Object.entries(cmds)) {
    if (!steps[name]) { console.log(`FAIL  ctxfed ${list[0].cmd} (${list[0].where}): shown by the app but not tried here; add it to scripts/app-commands.mjs`); failed++; }
  }
  console.log(failed ? `\n${failed} failed.` : "\nEvery command the app shows works.");
}

try { await main(); } catch (e) { failed++; console.error(e.message); }
server?.kill();
rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
