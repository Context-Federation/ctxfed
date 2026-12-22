import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser, deleteUser, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import { installHooks, remoteHook } from "../src/setup.js";

describe("Claude Code hooks against a hosted server", () => {
  it("creates a key on the page, serves the brief and prompt context to it, refuses bad or revoked keys", async () => {
    const cf = new CF();
    addUser(cf, "sarah", "Sarah Chen");
    setPassword(cf, "sarah", "correct horse battery staple");
    const conn = { user: "sarah", granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "t" };
    await cf.callTool(conn, "remember", { memories: [{ kind: "preference", text: "Prefers Go for backend services." }, { kind: "rule", text: "Always run tests before pushing." }] });
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base) }).app);
    const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/claude-code" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    const csrf = ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
    const api = (path: string, method = "GET", body?: unknown) => fetch(`${base}/api/v1${path}`, { method,
      headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const created = await (await api("/claude-code/keys", "POST", { label: "Work laptop" })).json() as { key: string; command: string };
    const key = created.key;
    expect(created.command).toContain(`connect claude-code --hosted ${base}`);
    expect(created.command).not.toContain(key);                                  // pasted when asked, not in shell history

    const cfg = { url: base, key };
    // `ctxfed connect` trying the key is not a session: the app keeps waiting for the real thing.
    const lastUsed = async () => ((await (await api("/claude-code/keys")).json()) as { keys: { last_used: string | null }[] }).keys[0].last_used;
    expect(await remoteHook("session-start", {}, cfg)).toContain("Context Federation brief");
    expect(await lastUsed()).toBeNull();
    const brief = await remoteHook("session-start", { source: "startup" }, cfg);
    expect(brief).toContain("Context Federation brief");
    expect(brief).toContain("Always run tests before pushing.");
    expect(await lastUsed()).toBeTruthy();
    const prompt = await remoteHook("prompt", { prompt: "Should I write the new backend services in Go or Rust?" }, cfg);
    expect(prompt).toContain("Prefers Go for backend services.");
    expect(await remoteHook("prompt", { prompt: "Remember that I never eat fish" }, cfg)).toContain("Context Federation remember tool");
    // cwd is never used on the server, even if sent.
    expect(await remoteHook("session-start", { cwd: "/etc" }, cfg)).toContain("Context Federation brief");

    expect(await remoteHook("session-start", {}, { url: base, key: "cfk_wrong" })).toBe("");
    expect((await fetch(`${base}/hooks/session-start`, { method: "POST", headers: { authorization: "Bearer cfk_wrong" } })).status).toBe(401);
    const listed = await (await api("/claude-code/keys")).json() as { keys: { id: string; label: string; spaces: string[] }[] };
    expect(listed.keys[0]).toMatchObject({ label: "Work laptop", spaces: ["~"] });
    const id = listed.keys[0].id;
    expect(await remoteHook("session-start", {}, cfg)).toContain("Context Federation brief");
    expect((await api(`/claude-code/keys/${id}`, "DELETE")).status).toBe(200);
    expect(await remoteHook("session-start", {}, cfg)).toBe("");

    // Deleting the account removes its keys too.
    const again = ((await (await api("/claude-code/keys", "POST", { label: "x" })).json()) as { key: string }).key;
    deleteUser(cf, "sarah");
    expect(await remoteHook("session-start", {}, { url: base, key: again })).toBe("");
    server.close();
  });

  it("installs hooks that call the server instead of a local store", () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-hooks-"));
    const path = join(dir, "settings.json");
    installHooks("/opt/core/dist/cli.js", "/unused.db", path, true);
    const s = JSON.parse(readFileSync(path, "utf8"));
    const cmd = s.hooks.SessionStart[0].hooks[0].command as string;
    expect(cmd).toContain("hook session-start --remote");
    expect(cmd).not.toContain("--db");
    expect(statSync(path).isFile()).toBe(true);
  });
});
