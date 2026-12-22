#!/usr/bin/env node
// The regression suite: everything that must still work after a change, in one command, with a short summary.
//   npm run regression            all of it (run before every push to main)
//   npm run regression -- --quick without the browser tests
// What each part protects is in docs/TESTING.md. Exit code 1 when anything fails.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const quick = process.argv.includes("--quick");
const run = (name, cmd, args, env = {}) => new Promise((done) => {
  const t = Date.now(); let out = "";
  const p = spawn(cmd, args, { env: { ...process.env, FORCE_COLOR: "0", ...env } });
  p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
  p.on("close", (code) => { const r = { name, ok: code === 0, s: Math.round((Date.now() - t) / 1000), out }; console.log(`${r.ok ? "PASS" : "FAIL"}  ${name} (${r.s} s)`); done(r); });
});

// Playwright looks for its own exact browser version; use one that's already on the machine when it's given or known.
const browser = !process.env.PW_CHROMIUM_PATH && existsSync("/opt/pw-browsers/chromium") ? { PW_CHROMIUM_PATH: "/opt/pw-browsers/chromium" } : {};
const results = [];
// The build comes first: the CLI and browser tests run the built files.
results.push(await run("build", "npm", ["run", "-s", "build"]));
if (results[0].ok) {
  if (!quick) {
    if (existsSync("app/node_modules")) results.push(await run("web app build", "npm", ["--prefix", "app", "run", "-s", "build"]));
    else console.log("SKIP  web app build (run npm ci in app/ first); the browser tests use the committed build");
  } else console.log("SKIP  browser tests (--quick)");
  results.push(...await Promise.all([
    run("types", "npm", ["run", "-s", "typecheck"]),
    run("unit, API, MCP, access matrix", "npx", ["vitest", "run"]),
    run("spec conformance", "npm", ["run", "-s", "conformance"]),
    run("commands the app shows, from the npm package", "node", ["scripts/app-commands.mjs"]),
    run("known vulnerabilities (production)", "npm", ["audit", "--omit=dev", "--audit-level=high"]),
    ...(quick ? [] : [run("browser: journeys, accessibility, phone layout", "npx", ["playwright", "test", "--trace", "off"], browser)]),
  ]));
}
const failed = results.filter((r) => !r.ok);
for (const r of failed) console.log(`\n==== ${r.name} ====\n${r.out.split("\n").slice(-60).join("\n")}`);
console.log(failed.length ? `\n${failed.length} of ${results.length} parts failed.` : `\nAll ${results.length} parts passed.`);
process.exit(failed.length ? 1 : 0);
