// The local collector (spec §5): finds sessions where coding agents keep them, redacts secrets, and sends what
// changed to a Context Federation server with a device key. Also restores and resumes sessions (spec §6).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, platform } from "node:os";
import { basename, dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { readClaudeCode } from "./readers/claude-code.js";
import { readCodex } from "./readers/codex.js";
import { readGeminiCli } from "./readers/gemini-cli.js";
import { redactEntries, redactValue } from "./redact.js";
import type { ReadSession } from "./types.js";
import { serverUrl } from "../util.js";

export const SOURCES = ["claude-code", "codex", "gemini-cli"] as const;
export type Source = (typeof SOURCES)[number];

interface Config {
  url: string; key: string; label: string;
  sources: Partial<Record<Source, { enabled: boolean; archives?: boolean }>>;
  excluded: string[];
  state: Record<string, { mtime: number; size: number; sent: number; archived?: number; id?: string }>;
}
export const configPath = () => process.env.CF_LIBRARY_CONFIG ?? join(homedir(), ".context-federation", "library.json");
export function loadConfig(): Config | undefined { try { return JSON.parse(readFileSync(configPath(), "utf8")); } catch { return undefined; } }
function saveConfig(c: Config) { mkdirSync(dirname(configPath()), { recursive: true }); writeFileSync(configPath(), JSON.stringify(c, null, 2) + "\n", { mode: 0o600 }); }

const home = () => homedir();
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(home(), ".claude");
const codexDir = () => process.env.CODEX_HOME ?? join(home(), ".codex");
const geminiDir = () => process.env.GEMINI_DIR ?? join(home(), ".gemini");
const walk = (dir: string, match: RegExp, depth = 4): string[] => {
  if (!existsSync(dir) || depth < 0) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, match, depth - 1)); else if (match.test(e.name)) out.push(p);
  }
  return out;
};

/** Session files per source, with a reader for each. */
export function findFiles(source: Source): { file: string; read: () => ReadSession | undefined }[] {
  if (source === "claude-code") {
    const root = join(claudeDir(), "projects");
    const files = walk(root, /\.jsonl$/, 3).filter((f) => !/\.orphaned-|\.superseded-/.test(f));
    return files.map((file) => {
      const sub = file.match(/[/\\]([0-9a-f-]{36})[/\\]subagents[/\\]agent-[^/\\]+\.jsonl$/);
      if (sub) {
        let spawnedBy: string | undefined;
        try { spawnedBy = JSON.parse(readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8")).toolUseId; } catch { /* no meta */ }
        return { file, read: () => readClaudeCode(file, { parentNativeId: sub[1], spawnedBy }) };
      }
      return { file, read: () => readClaudeCode(file) };
    });
  }
  if (source === "codex") return walk(join(codexDir(), "sessions"), /^rollout-.*\.jsonl(\.gz)?$/, 4).map((file) => ({ file, read: () => readCodex(file) }));
  return walk(join(geminiDir(), "tmp"), /^session-.*\.jsonl?$|\.jsonl$/, 4).filter((f) => /[/\\]chats[/\\]/.test(f)).map((file) => ({ file, read: () => readGeminiCli(file) }));
}

async function api(c: Pick<Config, "url" | "key">, path: string, init: RequestInit = {}) {
  const r = await fetch(new URL(`/library/v1${path}`, c.url), { ...init, headers: { authorization: `Bearer ${c.key}`, ...(init.headers ?? {}) } });
  if (!r.ok) {
    const body = await r.json().catch(() => ({})) as { message?: string };
    throw new Error(body.message ?? `${r.status} ${r.statusText}`);
  }
  return r;
}

export async function login(url: string, key: string, label?: string) {
  serverUrl(url);
  if (!key.startsWith("cfd_")) throw new Error("That's not a device key (they start with cfd_). Create one in the app: Settings, Chat library.");
  const who = await (await api({ url, key }, "/whoami")).json() as { device: { label: string; spaces: string[] }; archives: boolean };
  const prev = loadConfig();
  saveConfig({ url: new URL(url).origin, key, label: label ?? who.device.label ?? hostname(), sources: prev?.sources ?? {}, excluded: prev?.excluded ?? [], state: prev?.url === new URL(url).origin ? prev.state : {} });
  console.log(`✓ Connected as "${who.device.label}", saving to ${who.device.spaces.join(", ")}.`);
  console.log(sourcesReport());
  console.log("Nothing is sent until you turn a source on: ctxfed sessions enable claude-code");
}

export function sourcesReport(): string {
  const c = loadConfig();
  return SOURCES.map((s) => {
    const n = findFiles(s).length;
    const st = c?.sources[s];
    return `  ${s.padEnd(12)} ${String(n).padStart(4)} sessions found   ${st?.enabled ? `ON${st.archives ? " (with original files)" : ""}` : "off"}`;
  }).join("\n");
}

export function setSource(source: string, enabled: boolean, archives?: boolean) {
  const c = loadConfig(); if (!c) throw new Error("Run `ctxfed sessions login` first.");
  if (!SOURCES.includes(source as Source)) throw new Error(`Unknown source. One of: ${SOURCES.join(", ")}`);
  c.sources[source as Source] = { enabled, archives: archives ?? c.sources[source as Source]?.archives ?? false };
  saveConfig(c);
  console.log(`${source}: ${enabled ? "on" : "off"}${enabled && c.sources[source as Source]?.archives ? ", with original files (for resume on another computer)" : ""}`);
}

export function exclude(path: string) {
  const c = loadConfig(); if (!c) throw new Error("Run `ctxfed sessions login` first.");
  c.excluded = [...new Set([...c.excluded, path.replace(/\/+$/, "")])]; saveConfig(c);
  console.log(`Sessions under ${path} won't be sent.`);
}

/** Sends new and changed sessions. Returns how many were sent. */
export async function sync(opts: { dryRun?: boolean; only?: Source; session?: string; quiet?: boolean } = {}): Promise<number> {
  const c = loadConfig(); if (!c) throw new Error("Run `ctxfed sessions login` first.");
  const log = (s: string) => { if (!opts.quiet) console.log(s); };
  const batch: { key: string; file: string; s: ReadSession; skip: number; archives: boolean; mtime: number; size: number }[] = [];
  for (const src of SOURCES) {
    if (opts.only && src !== opts.only) continue;
    if (!c.sources[src]?.enabled) continue;
    for (const { file, read } of findFiles(src)) {
      const st = statSync(file); const prev = c.state[file];
      if (prev && prev.mtime === st.mtimeMs && prev.size === st.size) continue;
      const s = read(); if (!s) continue;
      if (opts.session && s.index.source.native_id !== opts.session) continue;
      const cwd = s.index.workspace?.cwd ?? "";
      if (cwd && c.excluded.some((x) => cwd === x || cwd.startsWith(`${x}/`))) continue;
      batch.push({ key: `${src}:${s.index.source.native_id}`, file, s, skip: Math.min(prev?.sent ?? 0, s.entries.length), archives: !!c.sources[src]?.archives, mtime: st.mtimeMs, size: st.size });
    }
  }
  if (!batch.length) { log("Nothing new."); return 0; }
  let sent = 0, redactions = 0;
  for (let i = 0; i < batch.length;) {
    const group: typeof batch = []; let bytes = 0;
    while (i < batch.length && group.length < 40) {
      const b = batch[i];
      const fresh = b.s.entries.slice(b.skip);
      const size = JSON.stringify(fresh).length;
      if (group.length && bytes + size > 8 * 1024 * 1024) break;
      group.push(b); bytes += size; i++;
    }
    const sessions = group.map((b) => {
      const { entries, count } = redactEntries(b.s.entries.slice(b.skip));
      const idx = redactValue(b.s.index); redactions += count + idx.count;
      return { index: { ...idx.value, source: { ...idx.value.source, native_path: b.file.replace(home(), "~") } }, entries, head: b.s.head };
    });
    if (opts.dryRun) { for (const g of group) log(`would send ${g.key}: ${g.s.index.title ?? ""} (${g.s.entries.length - g.skip} new entries)`); continue; }
    const res = await (await api(c, "/sync", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { label: c.label, os: platform() }, sessions }) })).json() as { results: { id?: string; accepted: number; skipped_reason?: string }[] };
    for (const [k, r] of res.results.entries()) {
      const g = group[k];
      if (r.skipped_reason) { log(`skipped ${g.key}: ${r.skipped_reason}`); continue; }
      c.state[g.file] = { mtime: g.mtime, size: g.size, sent: g.s.entries.length, id: r.id, archived: c.state[g.file]?.archived };
      sent++;
      if (g.archives && r.id && c.state[g.file].archived !== g.mtime) {
        try {
          await api(c, `/sessions/${r.id}/archive`, { method: "PUT", headers: { "content-type": "application/gzip", "x-file-name": basename(g.file) }, body: gzipSync(readFileSync(g.file)) });
          c.state[g.file].archived = g.mtime;
        } catch (e) { log(`original file for ${g.key} not kept: ${(e as Error).message}`); }
      }
    }
    saveConfig(c);
  }
  log(opts.dryRun ? `${batch.length} sessions would be sent.` : `Sent ${sent} session${sent === 1 ? "" : "s"}${redactions ? `; ${redactions} secrets replaced before sending` : ""}.`);
  return sent;
}

export async function watch(minutes: number) {
  console.log(`Sending new sessions every ${minutes} minutes. Ctrl+C to stop.`);
  for (;;) {
    try { await sync({ quiet: false }); } catch (e) { console.error((e as Error).message); }
    await new Promise((r) => setTimeout(r, minutes * 60_000));
  }
}

export async function printHandoff(id: string) {
  const c = loadConfig(); if (!c) throw new Error("Run `ctxfed sessions login` first.");
  const r = await (await api(c, `/sessions/${encodeURIComponent(id)}/handoff`)).json() as { markdown: string };
  // Text from the server, possibly written by others: no terminal control sequences.
  process.stdout.write(r.markdown.replace(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(\u0007|\u001b\\)|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ""));
}

/** Claude Code names a project folder after the path, with every non-alphanumeric character as "-". */
export const claudeProjectDir = (cwd: string) => join(claudeDir(), "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));

/** Resumes a session in its own tool: from the local copy if there is one, else from the original file kept on the server. */
export async function resume(id: string, opts: { cwd?: string; run?: boolean } = {}) {
  const c = loadConfig(); if (!c) throw new Error("Run `ctxfed sessions login` first.");
  const { session: s } = await (await api(c, `/sessions/${encodeURIComponent(id)}`)).json() as { session: { source: { tool: string; native_id: string }; workspace?: { cwd?: string }; resume: { native: { command: string; restorable: boolean } | null } } };
  const native = s.resume.native;
  if (!native) throw new Error(`${s.source.tool} sessions can't be resumed natively. Use: ctxfed sessions handoff ${id}`);
  const cwd = opts.cwd ?? (s.workspace?.cwd && existsSync(s.workspace.cwd) ? s.workspace.cwd : process.cwd());
  const tool = s.source.tool, nid = s.source.native_id;
  // The server's data may come from someone else in a shared space: build the command from checked parts only.
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(nid)) throw new Error("That session's id has unexpected characters; not resuming it. Use: ctxfed sessions handoff " + id);
  const argv: Record<string, string[]> = { "claude-code": ["claude", "--resume", nid], codex: ["codex", "resume", nid], "gemini-cli": ["gemini", "--resume", nid],
    "copilot-cli": ["copilot", "--resume", nid], opencode: ["opencode", "--session", nid], "cursor-cli": ["agent", "--resume", nid] };
  let args = argv[tool];
  if (!args) throw new Error(`${tool} sessions can't be resumed natively. Use: ctxfed sessions handoff ${id}`);
  const local = findFiles(tool as Source).some((f) => f.file.includes(nid));
  if (!local) {
    if (!native.restorable) throw new Error("This session isn't on this computer and its original file wasn't kept. Use: ctxfed sessions handoff " + id);
    const r = await api(c, `/sessions/${encodeURIComponent(id)}/archive`);
    const data = gunzipSync(Buffer.from(await r.arrayBuffer()), { maxOutputLength: 512 * 1024 * 1024 });
    const name = basename((r.headers.get("x-file-name") ?? "").replace(/\\/g, "/")).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "") || `${nid}.jsonl`;
    let target: string;
    if (tool === "claude-code") target = join(claudeProjectDir(cwd), `${nid}.jsonl`);
    else if (tool === "codex") { const d = new Date(); target = join(codexDir(), "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"), name); }
    else { target = join(geminiDir(), "restored", name); args = ["gemini", "--session-file", target]; }
    mkdirSync(dirname(target), { recursive: true });
    if (!existsSync(target)) writeFileSync(target, data, { mode: 0o600 });
    console.log(`Restored the session to ${target}`);
  }
  console.log(`In ${cwd}:\n  ${args.map((a) => (/^[A-Za-z0-9._:/=-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ")}`);
  if (opts.run) spawnSync(args[0], args.slice(1), { cwd, stdio: "inherit" });
}
