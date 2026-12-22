// The sync client (the Shared Skills spec §7): writes confirmed skills into the folders AI tools read skills from,
// with a .cf-skill.json manifest in each folder it writes, so it never touches a folder a person made or edited.
// Reads a hosted server with a device key (§7.5) or a local store directly. It never executes a skill file, writes
// files without the executable bit unless the person turned that on, and never follows a symlink at a target.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { repoKey } from "../resolve.js";
import { badPath, isUtf8, SKILL_LIMITS, validName } from "./format.js";
import type { SaveSkillIn } from "./store.js";

export interface IndexSkill {
  id: string; name: string; description: string; space: string; version: number; hash: string;
  about: { id: string; label: string; keys: string[] }[];
  files: { path: string; bytes: number; sha256: string; executable?: boolean }[];
}
export interface SaveResult { skill: { id: string; name: string; space: string }; version: number; state: string; merged: boolean;
  warnings: { code: string; path?: string; line?: number; message: string }[]; diff_summary: { added: string[]; removed: string[]; changed: string[] } }

/** Where skills come from: a hosted server (device key) or a local store. */
export interface SkillSource {
  /** The manifest's `server` value (§7.3): the server's origin, or "local". */
  server: string;
  index(): Promise<IndexSkill[]>;
  file(skill: IndexSkill, path: string): Promise<Buffer>;
  push(input: SaveSkillIn, opts?: { dryRun?: boolean; confirm?: boolean }): Promise<SaveResult>;
}

export interface Manifest { server: string; skill: string; space: string; name: string; version: number; hash: string; files: Record<string, string>; synced_at: string }
export const MANIFEST = ".cf-skill.json";

export interface SkillsConfig { url?: string; key?: string; targets?: string[]; prefer?: Record<string, string>; keep_executable?: string[] }
const home = () => homedir();
export const configPath = () => process.env.CF_SKILLS_CONFIG ?? join(home(), ".context-federation", "skills.json");
export function loadConfig(): SkillsConfig { try { return JSON.parse(readFileSync(configPath(), "utf8")); } catch { return {}; } }
export function saveConfig(c: SkillsConfig) { mkdirSync(dirname(configPath()), { recursive: true, mode: 0o700 }); writeFileSync(configPath(), JSON.stringify(c, null, 2) + "\n", { mode: 0o600 }); }

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

// ---- targets (§7.2) -----------------------------------------------------------------------------------------

/** Default personal targets: ~/.agents/skills always, plus ~/.claude/skills when Claude Code is installed. */
export function defaultTargets(): string[] {
  const claude = process.env.CLAUDE_CONFIG_DIR ?? join(home(), ".claude");
  return [join(home(), ".agents", "skills"), ...(existsSync(claude) ? [join(claude, "skills")] : [])];
}

/** The repo key of a working tree's origin remote, read from .git/config (no git command is run). */
export function repoKeyOf(dir: string): string | undefined {
  try {
    const cfg = readFileSync(join(dir, ".git", "config"), "utf8");
    const m = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(cfg);
    return m ? repoKey(m[1]) : undefined;
  } catch { return undefined; }
}

// ---- reading what is on disk --------------------------------------------------------------------------------

function readManifest(dir: string): Manifest | undefined {
  const p = join(dir, MANIFEST);
  try {
    if (!lstatSync(p).isFile()) return undefined;
    const m = JSON.parse(readFileSync(p, "utf8")) as Manifest;
    return typeof m.server === "string" && typeof m.skill === "string" && m.files && typeof m.files === "object" ? m : undefined;
  } catch { return undefined; }
}

/** Every entry under dir (files, and symlinks as entries of their own), relative with "/". */
function listTree(dir: string): { path: string; symlink: boolean }[] {
  const out: { path: string; symlink: boolean }[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const rel = relative(dir, p).split(sep).join("/");
      if (e.isSymbolicLink()) out.push({ path: rel, symlink: true });
      else if (e.isDirectory()) walk(p);
      else out.push({ path: rel, symlink: false });
    }
  };
  walk(dir);
  return out;
}

/** §7.3: every file in the manifest exists with its SHA-256, and there is nothing else but the manifest. */
export function unmodified(dir: string, m: Manifest): boolean {
  const tree = listTree(dir).filter((e) => e.path !== MANIFEST);
  if (tree.some((e) => e.symlink) || tree.length !== Object.keys(m.files).length) return false;
  return tree.every((e) => m.files[e.path] !== undefined && sha(readFileSync(join(dir, e.path))) === m.files[e.path]);
}

/** A local skill folder as save_skill files. Manifests, dot-files and symlinks are left out and named in `skipped`. */
export function readFolder(dir: string): { files: SaveSkillIn["files"]; skipped: string[] } {
  const files: SaveSkillIn["files"] = [];
  const skipped: string[] = [];
  for (const e of listTree(dir)) {
    if (e.path === MANIFEST) continue;
    if (e.symlink || e.path.split("/").some((s) => s.startsWith("."))) { skipped.push(e.path); continue; }
    const p = join(dir, e.path);
    const data = readFileSync(p);
    const executable = (lstatSync(p).mode & 0o111) !== 0;
    files.push({ path: e.path, ...(isUtf8(data) ? { text: data.toString("utf8") } : { base64: data.toString("base64") }), ...(executable ? { executable: true } : {}) });
  }
  return { files, skipped };
}

// ---- sync (§7.1) ---------------------------------------------------------------------------------------------

export type Outcome = "installed" | "updated" | "removed" | "unchanged" | "modified_locally" | "name_conflict" | "proposed" | "refused";
export interface ReportLine { target: string; name: string; outcome: Outcome; space?: string; version?: number; detail?: string }
export interface SyncReport { offline?: string; lines: ReportLine[]; projectNote?: string }

export interface SyncOptions {
  targets?: string[];
  /** Also write skills about this repo's entity into its .claude/skills and .agents/skills (opt-in, §7.2). */
  project?: string;
  /** For names in several spaces: install the one from this space, and remember it (§7.4). */
  prefer?: string;
  proposeLocal?: string[];
  discardLocal?: string[];
  dryRun?: boolean;
}

/**
 * Why a skill in the index can't be written, or undefined. The server checks names and paths when a skill is saved; they
 * are checked again here, because a compromised server could otherwise write anywhere this person can (§7.3).
 */
export function badSkill(s: IndexSkill): string | undefined {
  if (!s || typeof s !== "object") return "it isn't a skill";
  if (typeof s.name !== "string" || !validName(s.name)) return "its name isn't allowed";
  if (typeof s.id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(s.id) || !Number.isInteger(s.version) || typeof s.space !== "string" || typeof s.hash !== "string") return "its entry in the index is damaged";
  if (!Array.isArray(s.files) || !s.files.length || s.files.length > SKILL_LIMITS.max_files) return "it has no files, or too many";
  const seen = new Set<string>();
  for (const f of s.files) {
    const why = badPath(f?.path);
    if (why) return `a file path in it ${why}`;
    if (seen.has(f.path.toLowerCase())) return "two of its files have the same path";
    seen.add(f.path.toLowerCase());
  }
  return undefined;
}

export async function syncSkills(src: SkillSource, opts: SyncOptions = {}): Promise<SyncReport> {
  const cfg = loadConfig();
  let index: IndexSkill[];
  try { index = await src.index(); if (!Array.isArray(index)) throw new Error("its answer isn't a list of skills"); }
  catch (e) { return { offline: (e as Error).message, lines: [] }; }   // works offline from what is installed (§7.6)
  const lines: ReportLine[] = [];
  const keepExec = new Set(cfg.keep_executable ?? []);
  const allIds = new Set(index.map((s) => s?.id));
  const refused = index.flatMap((s) => { const why = badSkill(s); return why ? [{ s, why }] : []; });
  index = index.filter((s) => !refused.some((r) => r.s === s));

  // §7.4: one name, several spaces: install the preferred one, else neither.
  const byName = new Map<string, IndexSkill[]>();
  for (const s of index) byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
  const chosen: IndexSkill[] = [];
  const conflicts: { name: string; spaces: string[] }[] = [];
  const prefer = { ...(cfg.prefer ?? {}) };
  for (const [name, list] of byName) {
    if (list.length === 1) { chosen.push(list[0]); continue; }
    if (opts.prefer && list.some((s) => s.space === opts.prefer)) prefer[name] = opts.prefer;
    const pick = list.find((s) => s.space === prefer[name]);
    if (pick) chosen.push(pick); else conflicts.push({ name, spaces: list.map((s) => s.space) });
  }
  if (!opts.dryRun && JSON.stringify(prefer) !== JSON.stringify(cfg.prefer ?? {})) saveConfig({ ...loadConfig(), prefer });

  const plans: { target: string; skills: IndexSkill[]; project: boolean }[] = (opts.targets?.length ? opts.targets : cfg.targets?.length ? cfg.targets : defaultTargets())
    .map((t) => ({ target: t, skills: chosen, project: false }));
  let projectNote: string | undefined;
  if (opts.project) {
    const key = repoKeyOf(opts.project);
    const forRepo = key ? chosen.filter((s) => s.about.some((a) => a.keys.includes(key))) : [];
    for (const t of [".agents/skills", ".claude/skills"]) plans.push({ target: join(opts.project, ...t.split("/")), skills: forRepo, project: true });
    projectNote = key ? `Project ${key}: ${forRepo.length} skill${forRepo.length === 1 ? "" : "s"} about it. These folders are in the working tree and will show in git status.`
      : `No origin remote found in ${opts.project}/.git/config, so no project skills were written.`;
  }

  for (const plan of plans) {
    const T = plan.target;
    for (const { s, why } of refused) if (!plan.project) lines.push({ target: T, name: String(s?.name ?? "?").slice(0, 64), outcome: "refused", detail: `${why}; nothing was written` });
    for (const c of conflicts) if (!plan.project) lines.push({ target: T, name: c.name, outcome: "name_conflict", detail: `in ${c.spaces.join(" and ")}; pick one with --prefer <space>` });
    for (const s of plan.skills) {
      const dir = join(T, s.name);
      let st: ReturnType<typeof lstatSync> | undefined;
      try { st = lstatSync(dir); } catch { st = undefined; }
      const base = { target: T, name: s.name, space: s.space, version: s.version };
      if (!st) {
        if (!opts.dryRun) await install(src, T, s, keepExec);
        lines.push({ ...base, outcome: "installed" });
        continue;
      }
      // A symlink or a file at the target path, or a folder without our manifest: the person's own (§7.3).
      const m = st.isDirectory() && !st.isSymbolicLink() ? readManifest(dir) : undefined;
      if (!m || m.server !== src.server || m.skill !== s.id) { lines.push({ ...base, outcome: "name_conflict", detail: st.isSymbolicLink() ? "a symlink is there" : "your own folder of that name is there" }); continue; }
      const clean = unmodified(dir, m);
      if (!clean) {
        if (opts.discardLocal?.includes(s.name)) {
          if (!opts.dryRun) await install(src, T, s, keepExec);
          lines.push({ ...base, outcome: "updated", detail: "local changes discarded" });
        } else if (opts.proposeLocal?.includes(s.name)) {
          const { files } = readFolder(dir);
          const r = opts.dryRun ? undefined : await src.push({ space: s.space, files, base_version: m.version, note: "Local changes proposed by ctxfed skills sync --propose-local" });
          lines.push({ ...base, outcome: "proposed", detail: r ? `as v${r.version}${r.merged ? " (already there)" : ""}, waiting for the space owner` : "dry run" });
        } else {
          lines.push({ ...base, outcome: "modified_locally", detail: `kept; run with --propose-local ${s.name} to share your changes, or --discard-local ${s.name}` });
        }
        continue;
      }
      if (m.hash === s.hash) { lines.push({ ...base, outcome: "unchanged" }); continue; }
      if (!opts.dryRun) await install(src, T, s, keepExec);
      lines.push({ ...base, outcome: "updated", detail: `from v${m.version}` });
    }
    // §7.1 step 3: managed, unmodified folders of skills that are gone (ended, deleted, or no longer readable).
    let entries: string[] = [];
    try { entries = readdirSync(T); } catch { entries = []; }
    const wanted = new Set(plan.skills.map((s) => s.name));
    for (const name of entries) {
      const dir = join(T, name);
      let st; try { st = lstatSync(dir); } catch { continue; }
      if (!st.isDirectory() || st.isSymbolicLink() || name.startsWith(".")) continue;
      const m = readManifest(dir);
      if (!m || m.server !== src.server) continue;
      const gone = !allIds.has(m.skill) || (plan.project && !wanted.has(name));
      if (!gone) continue;
      if (!unmodified(dir, m)) { lines.push({ target: T, name, outcome: "modified_locally", detail: "no longer shared with you; kept because you changed it" }); continue; }
      if (!opts.dryRun) { const old = mkdtempSync(join(T, `.cf-old-${name}-`)); renameSync(dir, join(old, "x")); rmSync(old, { recursive: true, force: true }); }
      lines.push({ target: T, name, outcome: "removed" });
    }
  }
  return { lines, projectNote };
}

/** Writes one confirmed version atomically: into a temporary folder beside the target, then renamed into place. */
async function install(src: SkillSource, T: string, s: IndexSkill, keepExec: Set<string>) {
  const data = new Map<string, Buffer>();
  for (const f of s.files) {
    const b = await src.file(s, f.path);
    if (sha(b) !== f.sha256) throw new Error(`${s.name}/${f.path} doesn't match the index (SHA-256); nothing was written`);
    data.set(f.path, b);
  }
  mkdirSync(T, { recursive: true });
  const tmp = mkdtempSync(join(T, `.cf-tmp-${s.name}-`));
  const exec = keepExec.has(s.name) || keepExec.has(s.space);
  try {
    for (const f of s.files) {
      const p = join(tmp, ...f.path.split("/"));
      if (!resolve(p).startsWith(resolve(tmp) + sep)) throw new Error(`${s.name} names a file outside its folder; nothing was written`);   // badSkill refused it already
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, data.get(f.path)!, { mode: 0o644 });
      chmodSync(p, exec && f.executable ? 0o755 : 0o644);   // never executable unless the person turned it on (§8.1)
    }
    const manifest: Manifest = { server: src.server, skill: s.id, space: s.space, name: s.name, version: s.version, hash: s.hash,
                                 files: Object.fromEntries(s.files.map((f) => [f.path, f.sha256])), synced_at: new Date().toISOString() };
    writeFileSync(join(tmp, MANIFEST), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o644 });
    const dir = join(T, s.name);
    if (existsSync(dir)) {
      const old = mkdtempSync(join(T, `.cf-old-${s.name}-`));
      renameSync(dir, join(old, "x"));
      renameSync(tmp, dir);
      rmSync(old, { recursive: true, force: true });
    } else renameSync(tmp, dir);
  } catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
}

const VERB: Record<Outcome, string> = { installed: "installed", updated: "updated", removed: "removed", unchanged: "unchanged", modified_locally: "kept (modified locally)",
                                        name_conflict: "skipped (name conflict)", proposed: "proposed", refused: "refused" };

export function formatReport(r: SyncReport, opts: { quiet?: boolean } = {}): string {
  if (r.offline) return opts.quiet ? "" : `Couldn't reach the server (${r.offline}); the skills already installed stay as they are.`;
  const show = r.lines.filter((l) => !opts.quiet || l.outcome !== "unchanged");
  const out: string[] = [];
  for (const t of [...new Set(show.map((l) => l.target))]) {
    out.push(`${t.replace(home(), "~")}:`);
    for (const l of show.filter((x) => x.target === t)) out.push(`  ${VERB[l.outcome].padEnd(24)} ${l.name}${l.space ? ` (${l.space}${l.version ? `, v${l.version}` : ""})` : ""}${l.detail ? `: ${l.detail}` : ""}`);
  }
  if (r.projectNote) out.push(r.projectNote);
  if (!out.length && !opts.quiet) out.push("No shared skills to sync yet.");
  // Names and spaces come from the server: no control characters, which can rewrite what a terminal shows.
  return out.join("\n").replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, "");
}

// ---- sources --------------------------------------------------------------------------------------------------

/** Reads an answer of at most `max` bytes. */
async function atMost(r: Response, max: number): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of r.body ?? []) {
    if ((bytes += chunk.length) > max) throw new Error("the server sent more than a skill may have");
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/;

/** A hosted server, with a device key (§7.5). The key is only sent over https, or to this computer, and never along a redirect. */
export function hostedSource(url: string, key: string): SkillSource {
  const u = new URL(url), origin = u.origin;
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.test(u.hostname)))
    throw new Error(`${origin === "null" ? url : origin} isn't an https address. Your key would travel unprotected, so skills only sync over https (http is fine for localhost).`);
  const call = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(new URL(`/skills/v1${path}`, origin), { ...init, headers: { authorization: `Bearer ${key}`, ...(init.headers ?? {}) }, redirect: "manual", signal: AbortSignal.timeout(20_000) });
    if (r.status >= 300 && r.status < 400) throw new Error(`${origin} answers with a redirect, which isn't followed because the key would go with it. Log in again with the address the app opens at`);
    if (!r.ok) { const b = await r.json().catch(() => ({})) as { message?: string }; throw new Error(b.message ?? `${r.status} ${r.statusText}`); }
    return r;
  };
  return {
    server: origin,
    index: async () => ((await (await call("/index")).json()) as { skills: IndexSkill[] }).skills,
    file: async (s, path) => await atMost(await call(`/skills/${encodeURIComponent(s.id)}/versions/${s.version}/files/${path.split("/").map(encodeURIComponent).join("/")}`), SKILL_LIMITS.max_file_bytes),
    push: async (input, o = {}) => {
      if (o.dryRun) throw new Error("A dry run needs the local store; over HTTP the server only takes real uploads.");
      return await (await call("/skills", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })).json() as SaveResult;
    },
  };
}
