// `ctxfed connect claude-code` and `ctxfed doctor`.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sessionStart } from "./hooks.js";
import { openLocal } from "./local.js";

export const SERVER_KEY = "context-federation";
const HOOK_TAG = " hook "; // our hook commands are "<node> <cli> hook <event> --db <path>"

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
export const settingsPath = () => join(claudeDir(), "settings.json");
const q = (s: string) => (/^[\w./:@=-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, "\\$1")}"`);

/** The compiled CLI path. Hooks run before every prompt, so they must not go through tsx. */
export function cliPath(): string {
  // A global install runs through a symlink (…/bin/ctxfed → …/ctxfed/dist/cli.js): hooks need the real file.
  let self = resolve(process.argv[1] ?? "");
  try { self = realpathSync(self); } catch { /* keep the path as given */ }
  if (self.endsWith(".js")) return self;
  const built = resolve(dirname(self), "../dist/cli.js");
  if (existsSync(built)) return built;
  throw new Error("Build first: npm run build, then run node dist/cli.js connect claude-code");
}

function hasClaude(): boolean {
  return spawnSync("claude", ["--version"], { stdio: "ignore", timeout: 10000 }).status === 0;
}

type HookEntry = { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] };
type Settings = { hooks?: Record<string, HookEntry[]>; [k: string]: unknown };

const isOurs = (e: HookEntry, cli: string) => e.hooks?.some((h) => h.command.includes(cli) || (h.command.includes("ctxfed") && h.command.includes(HOOK_TAG)));

/** Adds (or replaces) our SessionStart and UserPromptSubmit hooks. Idempotent; keeps a backup. */
export function installHooks(cli: string, db: string, path = settingsPath(), remote = false): { path: string; backup?: string } {
  let settings: Settings = {};
  let backup: string | undefined;
  if (existsSync(path)) {
    settings = JSON.parse(readFileSync(path, "utf8") || "{}");
    backup = `${path}.bak-${Date.now()}`;
    copyFileSync(path, backup);
  } else {
    mkdirSync(dirname(path), { recursive: true });
  }
  const cmd = (event: string) => `${q(process.execPath)} ${q(cli)} hook ${event} ${remote ? "--remote" : `--db ${q(db)}`}`;
  const hooks = (settings.hooks ??= {});
  const put = (event: string, entry: HookEntry) => {
    hooks[event] = [...(hooks[event] ?? []).filter((e) => !isOurs(e, cli)), entry];
  };
  put("SessionStart", { matcher: "startup|clear|compact", hooks: [{ type: "command", command: cmd("session-start"), timeout: 15 }] });
  put("UserPromptSubmit", { hooks: [{ type: "command", command: cmd("prompt"), timeout: 5 }] });
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
  return { path, backup };
}

export function removeHooks(cli: string, path = settingsPath()) {
  if (!existsSync(path)) return;
  const settings: Settings = JSON.parse(readFileSync(path, "utf8") || "{}");
  for (const [event, entries] of Object.entries(settings.hooks ?? {})) {
    settings.hooks![event] = entries.filter((e) => !isOurs(e, cli));
    if (!settings.hooks![event].length) delete settings.hooks![event];
  }
  copyFileSync(path, `${path}.bak-${Date.now()}`);
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
}

// ---- hosted: where hooks send their requests ------------------------------------------

export const remoteConfigPath = () => process.env.CF_REMOTE_CONFIG ?? join(homedir(), ".context-federation", "remote.json");

export function readRemoteConfig(): { url: string; key: string } | undefined {
  try {
    const c = JSON.parse(readFileSync(remoteConfigPath(), "utf8"));
    return typeof c.url === "string" && typeof c.key === "string" ? c : undefined;
  } catch {
    return undefined;
  }
}

/** Calls a hosted server's hook endpoint. Returns "" on any failure: hooks must never break a session. */
export async function remoteHook(event: string, body: Record<string, unknown>, cfg = readRemoteConfig(), timeoutMs = 4000): Promise<string> {
  if (!cfg) return "";
  try {
    const r = await fetch(new URL(`/hooks/${event}`, cfg.url), { method: "POST", signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.key}` }, body: JSON.stringify(body) });
    return r.ok ? await r.text() : "";
  } catch {
    return "";
  }
}

export function connectClaudeCode(opts: { db: string; hooks: boolean; dryRun: boolean; hosted?: { url: string; key: string } }) {
  const cli = cliPath();
  const hosted = opts.hosted;
  const server = hosted
    ? { type: "http", url: new URL("/mcp", hosted.url).href }
    : { type: "stdio", command: process.execPath, args: [cli, "serve", "--db", opts.db], env: { CF_CLIENT: "claude-code" } };
  const log = (s: string) => console.log(s);
  if (hosted) {
    log(`Hosted: ${server.type === "http" ? server.url : ""}`);
    if (!opts.dryRun) {
      mkdirSync(dirname(remoteConfigPath()), { recursive: true });
      writeFileSync(remoteConfigPath(), JSON.stringify({ url: new URL(hosted.url).origin, key: hosted.key }, null, 2) + "\n", { mode: 0o600 });
      log(`✓ Saved the hook key to ${remoteConfigPath()} (readable only by you)`);
    }
  } else log(`Store: ${opts.db}`);

  // 1. MCP server, user scope
  const addArgs = ["mcp", "add-json", "--scope", "user", SERVER_KEY, JSON.stringify(server)];
  if (opts.dryRun || !hasClaude()) {
    log(opts.dryRun ? "\nWould run:" : "\nThe claude CLI isn't on PATH. Run this yourself:");
    log(`  claude ${addArgs.slice(0, -1).join(" ")} '${addArgs.at(-1)}'`);
  } else {
    spawnSync("claude", ["mcp", "remove", "--scope", "user", SERVER_KEY], { stdio: "ignore" });
    const r = spawnSync("claude", addArgs, { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`claude mcp add-json failed: ${r.stderr || r.stdout}`);
    log(`✓ Added MCP server "${SERVER_KEY}" for all your projects (user scope)`);
  }

  // 2. Hooks
  if (!opts.hooks) log("  Skipped hooks (--no-hooks)");
  else if (opts.dryRun) log(`\nWould add SessionStart and UserPromptSubmit hooks to ${settingsPath()}`);
  else {
    const { path, backup } = installHooks(cli, opts.db, settingsPath(), !!hosted);
    log(`✓ Added SessionStart and UserPromptSubmit hooks to ${path}${backup ? ` (backup: ${backup})` : ""}`);
  }
  if (hosted) log("\nNext: start Claude Code and run /mcp to sign in to Context Federation once. Then start a new session.");
  else log("\nNext: start a new Claude Code session, then run `ctxfed doctor`.");
  log("Try: \"remember that I prefer small PRs\", then in another session ask what you prefer.");
}

/** Sets the label of the user's `me` entity (shown on the brief's first line). */
export function setName(db: string, name: string) {
  const { cf, connection } = openLocal(db);
  const u = cf.store.user(connection.user)!;
  const e = cf.store.get(u.me)!;
  cf.store.put("entity", { ...e, label: name, updated_at: new Date().toISOString() } as never);
  cf.store.putUser({ ...u, label: name });
  console.log(`✓ Your name in the brief: ${name}`);
}

type Check = { ok: boolean | "warn"; label: string; detail?: string };

export async function doctor(db: string): Promise<boolean> {
  const checks: Check[] = [];
  const [maj, min] = process.versions.node.split(".").map(Number);
  checks.push({ ok: maj > 22 || (maj === 22 && min >= 13), label: `Node ${process.versions.node}`, detail: "needs 22.13 or later" });

  let cf: ReturnType<typeof openLocal>["cf"] | undefined;
  let connection: ReturnType<typeof openLocal>["connection"] | undefined;
  try {
    ({ cf, connection } = openLocal(db));
    const n = (sql: string) => (cf!.store.db.prepare(sql).get() as { n: number }).n;
    const mems = n("SELECT COUNT(*) AS n FROM records WHERE type = 'memory'");
    const ents = n("SELECT COUNT(*) AS n FROM records WHERE type = 'entity'");
    checks.push({ ok: true, label: `Store ${db}`, detail: `${mems} memories, ${ents} entities` });
    const pending = cf.ctx(connection).pendingReviewCount();
    checks.push({ ok: pending ? "warn" : true, label: `${pending} item(s) waiting for review`, detail: pending ? "run: ctxfed review" : undefined });
  } catch (e) {
    checks.push({ ok: false, label: `Store ${db}`, detail: String(e) });
  }

  let cli = "";
  try { cli = cliPath(); checks.push({ ok: true, label: `CLI ${cli}` }); }
  catch (e) { checks.push({ ok: false, label: "Built CLI", detail: String((e as Error).message) }); }

  if (!hasClaude()) checks.push({ ok: "warn", label: "claude CLI not on PATH", detail: "can't check the MCP registration" });
  else {
    try {
      const out = execFileSync("claude", ["mcp", "get", SERVER_KEY], { encoding: "utf8", timeout: 30000 });
      checks.push({ ok: /connected/i.test(out) && !/failed/i.test(out), label: `MCP server "${SERVER_KEY}"`, detail: out.split("\n").find((l) => /status/i.test(l))?.trim() });
    } catch {
      checks.push({ ok: false, label: `MCP server "${SERVER_KEY}" not registered`, detail: "run: ctxfed connect claude-code" });
    }
  }

  try {
    const s: Settings = existsSync(settingsPath()) ? JSON.parse(readFileSync(settingsPath(), "utf8")) : {};
    const has = (ev: string) => (s.hooks?.[ev] ?? []).some((e) => e.hooks?.some((h) => h.command.includes(HOOK_TAG) && (!cli || h.command.includes(cli))));
    checks.push({ ok: has("SessionStart") && has("UserPromptSubmit"), label: `Hooks in ${settingsPath()}`,
                  detail: has("SessionStart") && has("UserPromptSubmit") ? undefined : "run: ctxfed connect claude-code" });
  } catch (e) {
    checks.push({ ok: false, label: "Hooks", detail: `can't read ${settingsPath()}: ${e}` });
  }

  if (cf && connection) {
    const t0 = performance.now();
    const out = await sessionStart(cf, { ...connection, client: "doctor" }, { cwd: process.cwd() });
    const ms = Math.round(performance.now() - t0);
    checks.push({ ok: out.length > 0 && ms < 2000 ? true : "warn", label: `Session-start brief in ${ms} ms`, detail: `${out.length} characters` });
    const { START, TARGETS, writeRulesFile } = await import("./rulesfile.js");
    for (const [name, target] of Object.entries(TARGETS)) {
      const path = target();
      if (!existsSync(path) || !readFileSync(path, "utf8").includes(START)) continue;
      const state = writeRulesFile(cf, { ...connection, client: "doctor" }, path, { check: true });
      checks.push({ ok: state === "unchanged" ? true : "warn", label: `Rules file ${path}`, detail: state === "unchanged" ? "up to date" : `out of date, run: ctxfed rules-file --for ${name}` });
    }
    const since = new Date(Date.now() - 7 * 864e5).toISOString();
    const usage = cf.store.usageSince(since).filter((u) => u.client !== "doctor");
    const briefCalls = usage.filter((u) => u.event === "tool:get_context_brief").reduce((a, u) => a + u.n, 0);
    checks.push({ ok: "warn", label: "Last 7 days",
                  detail: usage.length ? usage.map((u) => `${u.event} ×${u.n} (${u.client})`).join(", ") + `; agent called the brief ${briefCalls}×` : "no activity yet" });
  }

  for (const c of checks) console.log(`${c.ok === true ? "✓" : c.ok === "warn" ? "•" : "✗"} ${c.label}${c.detail ? ` — ${c.detail}` : ""}`);
  return checks.every((c) => c.ok !== false);
}
