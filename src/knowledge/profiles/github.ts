// The `github` profile (Knowledge Library §6.2): Markdown and text files of one repository at one ref.
//
// - Every run is a full listing of the tree, so deletions are always found. A conditional request on the ref's commit
//   (ETag) answers "nothing changed" without using the rate limit; then every document is unchanged.
// - Only blobs whose SHA changed are fetched, one at a time and streamed, so memory holds one file's text at most.
// - Public repositories need no credential (files come from raw.githubusercontent.com, outside the API's 60 requests
//   an hour); private ones need a fine-grained token with read-only Contents and Metadata.
import { headingOf } from "../chunk.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ReadError, readText } from "../normalise.js";
import { matchesAny } from "../glob.js";
import { SourceError, type UpstreamItem } from "../types.js";
import { boundedText, invalid, request, type RunContext, type SourceProfile, strings } from "./profile.js";

export const GITHUB_DEFAULT_INCLUDE = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", "README*", "CONTRIBUTING*", "docs/**/*.md", "**/AGENTS.md", "**/CLAUDE.md",
  ".github/copilot-instructions.md", "adr/**/*.md", "doc/adr/**/*.md", "rfc/**/*.md", "rfcs/**/*.md"];
export const GITHUB_DEFAULT_EXCLUDE = ["node_modules/**", "**/node_modules/**", "vendor/**", "**/CHANGELOG*", "**/*.lock", "**/package-lock.json", "dist/**", "build/**"];

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const MB = 1024 * 1024;
/** Text files only: Markdown, plain text and extension-less files such as README or LICENSE. */
const TEXT_FILE = /(^|\/)[^/.]+$|\.(md|markdown|mdx|txt|text|rst|adoc)$/i;

/** "owner/repo" from what a person types: owner/repo, a github.com URL, or a git remote. */
export function parseRepo(input: string): string | undefined {
  const s = input.trim().replace(/^git@github\.com:/i, "").replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const [owner, repo] = s.split("/");
  const r = owner && repo ? `${owner}/${repo}` : "";
  return REPO.test(r) && !/^\.+$/.test(repo) ? r : undefined;
}

const cfgOf = (c: Record<string, unknown>) => c as { repo: string; ref?: string; include: string[]; exclude: string[]; max_file_bytes: number; private?: boolean };

function headers(secret?: string, accept = "application/vnd.github+json"): Record<string, string> {
  return { Accept: accept, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "ctxfed-knowledge-sources", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) };
}

function ghError(res: Response, what: string, hasToken: boolean): SourceError {
  const s = res.status;
  if ((s === 403 || s === 429) && (res.headers.get("x-ratelimit-remaining") === "0" || s === 429))
    return new SourceError("upstream_rate_limited", `GitHub's rate limit was reached${hasToken ? "" : " (60 requests an hour without a token)"}. The next run continues.`);
  if (s === 401) return new SourceError("source_auth", "GitHub refused the token (401): it expired or was revoked. Reconnect the source with a new one.");
  if (s === 403) return new SourceError("source_auth", "GitHub refused access (403). The token needs read-only Contents and Metadata on this repository.");
  if (s === 404 || s === 422) return new SourceError("not_found", hasToken ? `GitHub can't find ${what} with this token.` : `GitHub can't find ${what}. If the repository is private, add a read-only token.`);
  return new SourceError("upstream_unavailable", `GitHub answered ${s}. The next run tries again.`);
}

const fingerprint = (c: ReturnType<typeof cfgOf>) => createHash("sha256").update(JSON.stringify([c.repo, c.ref ?? "", c.include, c.exclude, c.max_file_bytes])).digest("hex").slice(0, 16);
const encPath = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const titleOf = (text: string, path: string) => text.slice(0, 4000).split("\n").map(headingOf).find((h) => h?.level === 1 && h.title)?.title || path;

export const github: SourceProfile = {
  kind: "github",
  label: "GitHub repository",
  credential: { kind: "api_key", required: false, scopes: ["contents:read", "metadata:read"],
    hint: "For a private repository: a fine-grained personal access token for this repository only, with read-only Contents and Metadata." },
  fullEveryDays: 0,

  config(input) {
    const repo = parseRepo(String(input.repo ?? ""));
    if (!repo) throw invalid("repo must be owner/repo, or the repository's github.com address");
    const ref = typeof input.ref === "string" && input.ref.trim() ? input.ref.trim() : undefined;
    if (ref && (ref.length > 200 || /[\s~^:?*[\\]|\.\.|^\/|\/$/.test(ref))) throw invalid("ref must be a branch or tag name");
    const include = strings(input.include, "include");
    const exclude = strings(input.exclude, "exclude", { max: 1000 });
    const max = input.max_file_bytes === undefined ? MB : Number(input.max_file_bytes);
    if (!Number.isInteger(max) || max < 1024 || max > 25 * MB) throw invalid("max_file_bytes must be from 1024 to 26214400");
    return { repo, ...(ref ? { ref } : {}), include: include.length ? include : GITHUB_DEFAULT_INCLUDE,
             exclude: input.exclude === undefined ? GITHUB_DEFAULT_EXCLUDE : exclude, max_file_bytes: max,
             ...(input.private === true ? { private: true } : {}) };
  },

  needsCredential: (c) => cfgOf(c).private === true,
  target: (c) => `github.com/${cfgOf(c).repo.toLowerCase()}`,
  summary: (c) => { const g = cfgOf(c); return [g.repo, g.ref ? `branch ${g.ref}` : "", isDeepStrictEqual(g.include, GITHUB_DEFAULT_INCLUDE) ? "" : `only ${g.include.slice(0, 3).join(", ")}${g.include.length > 3 ? ` and ${g.include.length - 3} more` : ""}`].filter(Boolean).join(", "); },
  defaultName: (c) => cfgOf(c).repo,

  async check(ctx) {
    const c = cfgOf(ctx.config);
    const res = await request(ctx, "GitHub", `${API}/repos/${c.repo}`, { headers: headers(ctx.secret) });
    if (!res.ok) { await res.body?.cancel(); throw ghError(res, c.repo, !!ctx.secret); }
    const body = await boundedText(res, MB);
    if ("tooLarge" in body) throw new SourceError("upstream_unavailable", "GitHub's answer was too large.");
    const repo = JSON.parse(body.text) as { full_name?: string; private?: boolean; default_branch?: string };
    return { account: `${repo.full_name ?? c.repo} (GitHub${repo.private ? ", private" : ""})`,
             config: { ...ctx.config, ref: c.ref ?? repo.default_branch ?? "main", ...(repo.private ? { private: true } : {}) } };
  },

  async *run(ctx: RunContext): AsyncGenerator<UpstreamItem> {
    const c = cfgOf(ctx.config);
    const ref = c.ref ?? "HEAD";
    const prev = (ctx.cursor ?? {}) as { commit?: string; etag?: string; config?: string };
    const fp = fingerprint(c);
    const tokenless = !ctx.secret;
    // 1. The ref's commit, conditionally: 304 means nothing changed since the last run.
    const head = await request(ctx, "GitHub", `${API}/repos/${c.repo}/commits/${encodeURIComponent(ref)}`, {
      headers: { ...headers(ctx.secret, "application/vnd.github.sha"), ...(prev.etag && prev.config === fp ? { "If-None-Match": prev.etag } : {}) } });
    if (head.status === 304 && prev.commit) {
      for (const s of ctx.stored()) yield { item_id: s.item_id, version: s.version };
      ctx.commit(prev);
      return;
    }
    if (!head.ok) { await head.body?.cancel(); throw ghError(head, `${c.repo} at ${ref}`, !tokenless); }
    const commit = (await head.text()).trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new SourceError("upstream_unavailable", "GitHub's answer for the commit couldn't be read.");
    const etag = head.headers.get("etag") ?? undefined;
    // 2. The whole tree at that commit (one request). Entries are filtered as they're read.
    const treeRes = await request(ctx, "GitHub", `${API}/repos/${c.repo}/git/trees/${commit}?recursive=1`, { headers: headers(ctx.secret) });
    if (!treeRes.ok) { await treeRes.body?.cancel(); throw ghError(treeRes, `the file list of ${c.repo}`, !tokenless); }
    const body = await boundedText(treeRes, 64 * MB);
    if ("tooLarge" in body) throw new SourceError("limit_exceeded", "The repository's file list is too large to read.");
    const tree = JSON.parse(body.text) as { truncated?: boolean; tree?: { path: string; type: string; sha: string; size?: number }[] };
    const files = (tree.tree ?? []).filter((e) => e.type === "blob" && matchesAny(e.path, c.include) && !matchesAny(e.path, c.exclude) && TEXT_FILE.test(e.path))
      .map((e) => ({ path: e.path, sha: e.sha, size: e.size ?? 0 }));
    if (tree.truncated) ctx.incomplete({ code: "limit_exceeded", message: "GitHub returned only part of the repository's file list, so no documents were removed this run." });
    // 3. Fetch only what changed.
    for (const f of files) {
      if (ctx.known(f.path) === f.sha) { yield { item_id: f.path, version: f.sha }; continue; }
      const limit = Math.min(c.max_file_bytes, ctx.maxItemBytes);
      if (f.size > limit) { yield { item_id: f.path, error: { code: "limit_exceeded", message: `Larger than ${Math.round(limit / 1024)} KB (max_file_bytes)` } }; continue; }
      const url = tokenless ? `${RAW}/${c.repo}/${commit}/${encPath(f.path)}` : `${API}/repos/${c.repo}/git/blobs/${f.sha}`;
      const res = await request(ctx, "GitHub", url, { headers: tokenless ? { "User-Agent": "ctxfed-knowledge-sources" } : headers(ctx.secret, "application/vnd.github.raw+json") });
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 404) { yield { item_id: f.path, error: { code: "not_found", message: "The file couldn't be fetched." } }; continue; }
        throw ghError(res, f.path, !tokenless);
      }
      try {
        const r = await readText(res.body ?? [], { maxBytes: limit, keepChars: 1_000_001 });
        yield { item_id: f.path, version: f.sha, title: titleOf(r.text, f.path), mime: /\.(md|markdown|mdx)$/i.test(f.path) ? "text/markdown" : "text/plain",
                url: `https://github.com/${c.repo}/blob/${encPath(c.ref ?? "HEAD")}/${encPath(f.path)}`, text: r.text, bytes: r.bytes, cut: r.cut,
                invisible_removed: r.invisible_removed };
      } catch (e) {
        yield { item_id: f.path, error: e instanceof ReadError ? { code: e.code, message: e.message } : { code: "conversion_failed", message: "The file couldn't be read." } };
      }
    }
    ctx.commit({ commit, ...(etag ? { etag } : {}), config: fp });
  },
};
