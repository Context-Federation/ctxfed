// Shared Skills: the parts that only look at files (Skills spec §3.1 to §3.4, §4.2, §8.2). No storage here.
// Written from the spec. Nothing in this module (or anywhere in the server) executes a skill file.
import { createHash } from "node:crypto";
import { CFError } from "../types.js";

export const SKILL_LIMITS = {
  max_files: 100,
  max_skill_md_bytes: 64 * 1024,
  max_file_bytes: 1024 * 1024,
  max_version_bytes: 5 * 1024 * 1024,
  max_save_skill_bytes: 512 * 1024,
  max_versions_kept: 50,
};

export interface InFile { path: string; data: Buffer; executable?: boolean }
export interface FileMeta { path: string; bytes: number; sha256: string; media_type: string; executable?: boolean }
export interface Warning { code: string; path?: string; line?: number; message: string }

export const sha256hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const validName = (n: string) => n.length >= 1 && n.length <= 64 && NAME_RE.test(n);

/** §3.2 path rules. Returns why a path is refused, or null. */
export function badPath(p: string): string | null {
  if (typeof p !== "string" || !p) return "is empty";
  if (p.length > 255) return "is longer than 255 characters";
  if (p.includes("\0")) return "contains a NUL character";
  if (p.includes("\\")) return "must use / between folders";
  if (p.startsWith("/")) return "must be relative";
  if (/^[A-Za-z]:/.test(p)) return "must not start with a drive letter";
  for (const seg of p.split("/")) {
    if (!seg) return "has an empty folder name";
    if (seg === "..") return "must not contain ..";
    if (seg.startsWith(".")) return seg === ".cf-skill.json" ? "is reserved for sync manifests" : "must not contain names starting with a dot";
  }
  return null;
}

const MEDIA: Record<string, string> = {
  md: "text/markdown", markdown: "text/markdown", txt: "text/plain", sh: "text/x-shellscript", bash: "text/x-shellscript",
  zsh: "text/x-shellscript", py: "text/x-python", js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript",
  ts: "text/typescript", json: "application/json", yaml: "application/yaml", yml: "application/yaml", toml: "application/toml",
  html: "text/html", css: "text/css", csv: "text/csv", xml: "application/xml", sql: "application/sql", rb: "text/x-ruby",
  ps1: "text/plain", go: "text/x-go", rs: "text/x-rust", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", pdf: "application/pdf", zip: "application/zip",
};

export function isUtf8(b: Buffer): boolean {
  try { new TextDecoder("utf-8", { fatal: true }).decode(b); return true; } catch { return false; }
}

export function mediaType(path: string, data: Buffer): string {
  const ext = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1).toLowerCase() : "";
  return MEDIA[ext] ?? (isUtf8(data) ? "text/plain" : "application/octet-stream");
}

/** §3.3: sha256 over one "<path>\0<sha256>\n" line per file, sorted by path in byte order. */
export function contentHash(files: { path: string; sha256: string }[]): string {
  const lines = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
    .map((f) => `${f.path}\0${f.sha256}\n`).join("");
  return `sha256:${sha256hex(Buffer.from(lines, "utf8"))}`;
}

// ---- frontmatter --------------------------------------------------------------------------------------------

/**
 * Reads the YAML frontmatter of a SKILL.md into top-level keys. Scalars become strings; nested maps, lists and
 * block scalars keep their text, so every key is kept and can be compared field by field (§3.2, §4.2).
 * The file itself is stored byte for byte; this is only for reading and display.
 */
export function parseFrontmatter(md: string): Record<string, string> | null {
  const text = md.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return null;
  const after = text.slice(end + 4);
  if (after && !/^[ \t]*(\n|$)/.test(after)) return null;
  const lines = text.slice(4, end + 1).split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const out: Record<string, string> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const m = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (!m) { i++; continue; }   // comments, blank lines, stray text
    const key = m[1];
    const raw = (m[2] ?? "").trim();
    const block: string[] = [];
    i++;
    while (i < lines.length && (lines[i] === "" || /^[ \t]/.test(lines[i]) || /^-([ \t]|$)/.test(lines[i]))) block.push(lines[i++]);
    while (block.length && block[block.length - 1].trim() === "") block.pop();
    out[key] = scalar(raw, block);
  }
  return out;
}

function dedent(lines: string[]): string[] {
  const ind = Math.min(...lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length));
  return lines.map((l) => l.slice(Number.isFinite(ind) ? ind : 0));
}

function scalar(raw: string, block: string[]): string {
  if (/^[|>][+-]?$/.test(raw)) {
    const body = dedent(block);
    return raw.startsWith("|") ? body.join("\n") : body.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1 ").trim();
  }
  if (!raw) return dedent(block).join("\n");
  let v = [raw, ...block.map((l) => l.trim())].join(" ").trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    v = v.slice(1, -1).replace(/\\(["\\nt])/g, (_m, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
  } else if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) {
    v = v.slice(1, -1).replace(/''/g, "'");
  } else {
    v = v.replace(/[ \t]+#.*$/, "");
  }
  return v;
}

/** Frontmatter fields that grant or change permissions (§4.2 item 3, §8.2). */
export const PERMISSION_FIELDS = ["allowed-tools", "disallowed-tools", "hooks", "shell"];

// ---- validation ---------------------------------------------------------------------------------------------

export interface Checked { files: (FileMeta & { data: Buffer })[]; frontmatter: Record<string, string>; name: string; description: string; hash: string }

/** Checks a complete version against §3.1 to §3.4 and returns its file list, frontmatter and hash. */
export function checkVersion(files: InFile[], opts: { maxTotal?: number } = {}): Checked {
  if (!Array.isArray(files) || !files.length) throw new CFError("invalid_input", "files is required: the complete skill folder, with SKILL.md");
  if (files.length > SKILL_LIMITS.max_files) throw new CFError("limit_exceeded", `A skill has at most ${SKILL_LIMITS.max_files} files`, { limit: "max_files", max: SKILL_LIMITS.max_files });
  const seen = new Set<string>();
  let total = 0;
  for (const f of files) {
    const why = badPath(f.path);
    if (why) throw new CFError("invalid_input", `File path "${String(f.path).slice(0, 80)}" ${why}`, { field: String(f.path).slice(0, 255) });
    if (seen.has(f.path)) throw new CFError("invalid_input", `File "${f.path}" is listed twice`, { field: f.path });
    seen.add(f.path);
    if (f.data.length > SKILL_LIMITS.max_file_bytes) throw new CFError("limit_exceeded", `"${f.path}" is larger than 1 MiB`, { limit: "max_file_bytes", field: f.path });
    total += f.data.length;
  }
  const maxTotal = opts.maxTotal ?? SKILL_LIMITS.max_version_bytes;
  if (total > maxTotal) throw new CFError("limit_exceeded", `The skill's files add up to more than ${Math.round(maxTotal / 1024)} KiB${maxTotal < SKILL_LIMITS.max_version_bytes ? "; upload larger skills over HTTP (ctxfed skills push)" : ""}`,
    { limit: maxTotal < SKILL_LIMITS.max_version_bytes ? "max_save_skill_bytes" : "max_version_bytes", max: maxTotal });
  const skill = files.find((f) => f.path === "SKILL.md");
  if (!skill) throw new CFError("invalid_input", "A skill needs a SKILL.md at the top of its folder", { field: "SKILL.md" });
  if (skill.data.length > SKILL_LIMITS.max_skill_md_bytes) throw new CFError("limit_exceeded", "SKILL.md is larger than 64 KiB", { limit: "max_skill_md_bytes", field: "SKILL.md" });
  if (!isUtf8(skill.data)) throw new CFError("invalid_input", "SKILL.md must be UTF-8 text", { field: "SKILL.md" });
  const fm = parseFrontmatter(skill.data.toString("utf8"));
  if (!fm) throw new CFError("invalid_input", "SKILL.md must start with YAML frontmatter between --- lines, with name and description", { field: "SKILL.md" });
  const name = fm.name ?? "";
  if (!validName(name)) throw new CFError("invalid_input", `The skill name "${name.slice(0, 80)}" is not allowed: 1 to 64 lowercase letters, digits and single hyphens, not at the start or end`, { field: "name" });
  const description = (fm.description ?? "").trim();
  if (!description || description.length > 1024) throw new CFError("invalid_input", "description is required in the frontmatter, at most 1,024 characters", { field: "description" });
  const out = files.map((f) => ({ path: f.path, bytes: f.data.length, sha256: sha256hex(f.data), media_type: mediaType(f.path, f.data),
                                  ...(f.executable ? { executable: true } : {}), data: f.data }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return { files: out, frontmatter: fm, name, description, hash: contentHash(out) };
}

// ---- warnings (§8.2) ----------------------------------------------------------------------------------------

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u;
const NETWORK = [
  /\b(curl|wget|fetch)\b[^\n|]*\|\s*(sudo\s+)?(env\s+)?(ba|z|k|da|fi)?sh\b/i,
  /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(python3?|node|perl|ruby|php)\b/i,
  /\b(iex|invoke-expression)\b\s*\(?\s*(iwr|irm|invoke-webrequest|invoke-restmethod|\(?\s*new-object\s+net\.webclient)/i,
  /\b(ba|z)?sh\s+(-c\s+)?["']?\$\(\s*(curl|wget)\b/i,
  /\b(ba|z)?sh\s+<\(\s*(curl|wget)\b/i,
];
const ENCODED = [/[A-Za-z0-9+/]{1001,}={0,2}/, /[0-9a-fA-F]{1001,}/];

/** Every warning of §8.2 for a version, against the frontmatter of the confirmed version (or none). */
export function warningsFor(files: (FileMeta & { data: Buffer })[], frontmatter: Record<string, string>, base: Record<string, string> | null): Warning[] {
  const out: Warning[] = [];
  for (const f of files) {
    const text = isUtf8(f.data) ? f.data.toString("utf8") : null;
    if (f.path.startsWith("scripts/") || f.executable || (text !== null && text.startsWith("#!")))
      out.push({ code: "contains_scripts", path: f.path, message: f.path.startsWith("scripts/") ? "A script the agent may run" : f.executable ? "Marked executable" : "Starts with a #! line, so it can be run" });
    if (text === null) { out.push({ code: "binary_files", path: f.path, message: "Not UTF-8 text, so it can't be shown or diffed line by line" }); continue; }
    const lines = text.split("\n");
    const at = (re: RegExp) => { const i = lines.findIndex((l) => re.test(l)); return i < 0 ? undefined : i + 1; };
    const inv = at(INVISIBLE);
    if (inv) out.push({ code: "invisible_characters", path: f.path, line: inv, message: `Hidden characters: ${showInvisible(lines[inv - 1]).slice(0, 200)}` });
    for (const re of NETWORK) { const l = at(re); if (l) { out.push({ code: "network_fetch", path: f.path, line: l, message: `Downloads and runs code: ${lines[l - 1].trim().slice(0, 160)}` }); break; } }
    for (const re of ENCODED) { const l = at(re); if (l) { out.push({ code: "encoded_payload", path: f.path, line: l, message: "A long encoded run (base64 or hex) that can hide content" }); break; } }
  }
  for (const k of PERMISSION_FIELDS) {
    const now = frontmatter[k], before = base?.[k];
    if (now !== undefined && now !== before)
      out.push({ code: "permission_change", path: "SKILL.md", message: before === undefined ? `Adds ${k}: ${now.slice(0, 200)}` : `Changes ${k} from ${before.slice(0, 100)} to ${now.slice(0, 100)}` });
  }
  return out;
}

/** Makes invisible characters visible, e.g. "<U+200B>" (§8.2). */
export function showInvisible(s: string): string {
  return s.replace(new RegExp(INVISIBLE.source, "gu"), (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
}

// ---- line diff (§4.2) ---------------------------------------------------------------------------------------

export interface DiffLine { op: " " | "-" | "+"; text: string }
export interface Hunk { old_start: number; new_start: number; lines: DiffLine[] }

/**
 * A shortest edit script between two lists of lines (the greedy O((N+M)D) algorithm from Myers' 1986 paper),
 * after trimming the common start and end. Returns null when the change is too large to show line by line.
 */
export function diffLines(a: string[], b: string[]): DiffLine[] | null {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf), B = b.slice(pre, b.length - suf);
  const n = A.length, m = B.length;
  const head: DiffLine[] = a.slice(0, pre).map((text) => ({ op: " ", text }));
  const tail: DiffLine[] = a.slice(a.length - suf).map((text) => ({ op: " ", text }));
  if (!n || !m) return [...head, ...A.map((text) => ({ op: "-" as const, text })), ...B.map((text) => ({ op: "+" as const, text })), ...tail];
  if (n + m > 12_000) return null;
  const maxD = Math.min(n + m, 1500), off = n + m + 1;
  const v = new Int32Array(2 * (n + m) + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) {
        // Walk back through the saved rounds.
        const mid: DiffLine[] = [];
        let cx = n, cy = m;
        for (let dd = d; dd > 0; dd--) {
          const pv = trace[dd];
          const kk = cx - cy;
          const pk = kk === -dd || (kk !== dd && pv[off + kk - 1] < pv[off + kk + 1]) ? kk + 1 : kk - 1;
          const px = pv[off + pk], py = px - pk;
          while (cx > px && cy > py) { mid.push({ op: " ", text: A[cx - 1] }); cx--; cy--; }
          if (cx === px) { mid.push({ op: "+", text: B[cy - 1] }); cy--; } else { mid.push({ op: "-", text: A[cx - 1] }); cx--; }
        }
        while (cx > 0 && cy > 0) { mid.push({ op: " ", text: A[cx - 1] }); cx--; cy--; }
        return [...head, ...mid.reverse(), ...tail];
      }
    }
  }
  return null;
}

/** Groups a diff into hunks with `context` unchanged lines around each change. */
export function hunks(lines: DiffLine[], context = 3): Hunk[] {
  const out: Hunk[] = [];
  let oldNo = 1, newNo = 1;
  const pos = lines.map((l) => { const p = { o: oldNo, n: newNo }; if (l.op !== "+") oldNo++; if (l.op !== "-") newNo++; return p; });
  const changed = lines.map((l, i) => (l.op !== " " ? i : -1)).filter((i) => i >= 0);
  let i = 0;
  while (i < changed.length) {
    const start = Math.max(0, changed[i] - context);
    let end = Math.min(lines.length - 1, changed[i] + context);
    while (i + 1 < changed.length && changed[i + 1] - context <= end + 1) { i++; end = Math.min(lines.length - 1, changed[i] + context); }
    out.push({ old_start: pos[start].o, new_start: pos[start].n, lines: lines.slice(start, end + 1) });
    i++;
  }
  return out;
}

/** The first sentence of a description, at most `max` characters (§6). */
export function firstSentence(s: string, max = 100): string {
  const one = s.replace(/\s+/g, " ").trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(one);
  const t = m ? m[1] : one;
  return t.length <= max ? t : t.slice(0, max - 1).replace(/\s+\S*$/, "") + "…";
}
