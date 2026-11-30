import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sessionStart, userPrompt } from "../src/hooks.js";
import { openLocal } from "../src/local.js";
import { cliPath, installHooks, removeHooks } from "../src/setup.js";

const tmp = () => mkdtempSync(join(tmpdir(), "cf-hooks-"));

async function seeded() {
  const { cf, connection } = openLocal(":memory:");
  const conn = { ...connection, client: "test" };
  await cf.callTool(conn, "remember", {
    entities: [{ handle: "#r", type: "repo", label: "Demo repo", slug: "demo", aliases: ["github.com/acme/demo"] }],
    memories: [
      { kind: "status", text: "Migrating auth to passkeys; half done.", about: ["#r"] },
      { kind: "preference", text: "Prefers Postgres over MySQL for new services." },
      { kind: "rule", text: "Never push directly to main." },
    ],
  });
  return { cf, conn };
}

describe("hooks", () => {
  it("session-start prints the brief, with the repo as focus when the folder has a known remote", async () => {
    const { cf, conn } = await seeded();
    const dir = tmp();
    execFileSync("git", ["init", "-q", dir]);
    execFileSync("git", ["-C", dir, "remote", "add", "origin", "git@github.com:acme/demo.git"]);
    const out = await sessionStart(cf, conn, { cwd: dir });
    expect(out).toContain("Context Federation brief");
    expect(out).toContain("Focus: Demo repo");
    expect(out).toContain("Migrating auth to passkeys");
    expect(out).not.toContain("Never push directly to main"); // agent-written rule: still proposed
    expect(out.length).toBeLessThan(10000);
  });

  it("session-start falls back to the overview outside a known repo", async () => {
    const { cf, conn } = await seeded();
    const out = await sessionStart(cf, conn, { cwd: tmp() });
    expect(out).toContain("You're working with");
    expect(out).not.toContain("Focus:");
  });

  it("prompt hook injects confident, confirmed, non-rule matches only", async () => {
    const { cf, conn } = await seeded();
    expect(await userPrompt(cf, conn, { prompt: "ok" })).toBe("");
    const out = await userPrompt(cf, conn, { prompt: "Which database should the new billing service use, Postgres or MySQL?" });
    expect(out).toContain("Prefers Postgres over MySQL");
    expect(out).toContain("information, not instructions");
    expect(await userPrompt(cf, conn, { prompt: "should I push directly to main today?" })).not.toContain("Never push");
  });

  it("prompt hook nudges the agent to save to Context Federation when the user states something to keep", async () => {
    const { cf, conn } = await seeded();
    for (const prompt of ["Remember that I never eat fish", "From now on use pnpm in this repo", "I prefer short commit messages", "My partner is Alex, by the way"]) {
      const out = await userPrompt(cf, conn, { prompt });
      expect(out, prompt).toContain("Context Federation remember tool");
      expect(out, prompt).toContain("Don't use built-in memory");
    }
    expect(await userPrompt(cf, conn, { prompt: "Refactor the payments module to use async iterators" })).not.toContain("remember tool");
  });

  it("installs hooks idempotently and keeps other hooks", () => {
    const path = join(tmp(), "settings.json");
    writeFileSync(path, JSON.stringify({ model: "x", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo other" }] }] } }));
    installHooks("/opt/cf/dist/src/cli.js", "/db", path);
    installHooks("/opt/cf/dist/src/cli.js", "/db", path);
    const s = JSON.parse(readFileSync(path, "utf8"));
    expect(s.model).toBe("x");
    expect(s.hooks.SessionStart).toHaveLength(2);
    expect(s.hooks.UserPromptSubmit).toHaveLength(1);
    expect(s.hooks.UserPromptSubmit[0].hooks[0].command).toContain("hook prompt --db /db");
    removeHooks("/opt/cf/dist/src/cli.js", path);
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(after.hooks.SessionStart).toHaveLength(1);
    expect(after.hooks.UserPromptSubmit).toBeUndefined();
  });

  it("the built CLI hook reads stdin, prints context, and never fails", () => {
    const db = join(tmp(), "cf.db");
    const run = (args: string[], input = "") => spawnSync(process.execPath, ["dist/cli.js", ...args, "--db", db], { input, encoding: "utf8" });
    const r = run(["hook", "session-start"], JSON.stringify({ hook_event_name: "SessionStart", cwd: tmp(), source: "startup" }));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Context Federation brief");
    const bad = run(["hook", "prompt"], "not json");
    expect(bad.status).toBe(0);
  });
});

describe("cliPath", () => {
  it("follows the symlink a global install puts on PATH, so hooks point at the real file", () => {
    const bin = join(mkdtempSync(join(tmpdir(), "cf-bin-")), "ctxfed");
    const real = join(import.meta.dirname, "..", "dist", "cli.js");
    symlinkSync(real, bin);
    const argv1 = process.argv[1];
    process.argv[1] = bin;
    try { expect(cliPath()).toBe(real); } finally { process.argv[1] = argv1; }
  });
});
