// Knowledge sources (knowledge-library.md §3.1, §3.4, §6.2, §6.3, §7): the credential store, globs, the GitHub and
// Linear profiles against recorded answers, the runner (cursor, schedule, states, owner rules), the web API and the CLI.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import { EncryptedCredentialStore, parseSourcesKey, sourcesKeyFromEnv } from "../src/knowledge/credentials.js";
import { globRegExp, matchesAny } from "../src/knowledge/glob.js";
import { parseRepo } from "../src/knowledge/profiles/github.js";
import { parseBaseUrl } from "../src/knowledge/profiles/twenty.js";
import { guardedFetch } from "../src/hosted/netguard.js";
import { sourcesFromEnv } from "../src/knowledge/sources.js";
import { CFError, type Connection } from "../src/types.js";
import { fakeUpstreams } from "./fixtures/sources/fake.js";

const KEY = Buffer.alloc(32, 7).toString("base64");

function world(opts: { hooks?: ConstructorParameters<typeof CF>[1] } = {}) {
  const cf = new CF(undefined, opts.hooks ?? {});
  addUser(cf, "sarah", "Sarah Chen"); addUser(cf, "rob", "Rob Diaz"); addUser(cf, "mia", "Mia Park");
  createSharedSpace(cf, { path: "novapay", owner: "sarah" });
  addMember(cf, "novapay", "rob", "editor");
  addMember(cf, "novapay", "mia", "reader");
  const up = fakeUpstreams();
  const sources = sourcesFromEnv(cf, { fetch: up.fetch }, { CF_SOURCES_KEY: KEY })!;
  const space = cf.ctx(conn("sarah", ["novapay"])).access.byPath("novapay")!.id;
  return { cf, up, sources, space };
}
const conn = (user: string, granted: string[]): Connection => ({ user, granted, default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "test" });
const docsOf = (cf: CF, source: string) => cf.knowledge.documents(cf.store.spaces().map((s) => s.id), { source });

describe("credentials (§3.4)", () => {
  it("encrypts at rest with AES-256-GCM under a key outside the database, and needs the same key to read", () => {
    const cf = new CF();
    const store = new EncryptedCredentialStore(cf.store.db, parseSourcesKey(KEY));
    const id = store.put({ source: "src_x", owner_user: "sarah", secret: "github_pat_SECRET123" });
    expect(id).toMatch(/^crd_/);
    expect(store.get(id)).toBe("github_pat_SECRET123");
    const raw = cf.store.db.prepare("SELECT * FROM kn_credentials").all();
    expect(JSON.stringify(raw)).not.toContain("SECRET123");
    expect(Buffer.concat((raw as { data: Uint8Array }[]).map((r) => Buffer.from(r.data))).toString("utf8")).not.toContain("SECRET123");
    expect(new EncryptedCredentialStore(cf.store.db, Buffer.alloc(32, 1)).get(id)).toBeUndefined();
    store.deleteForSources(["src_x"]);
    expect(store.get(id)).toBeUndefined();
  });

  it("refuses to turn sources on without a key, and refuses a malformed key", () => {
    expect(sourcesKeyFromEnv({})).toBeUndefined();
    expect(sourcesFromEnv(new CF(), {}, {})).toBeUndefined();
    expect(() => sourcesKeyFromEnv({ CF_SOURCES_KEY: "short" })).toThrow(/32 bytes/);
    expect(sourcesKeyFromEnv({ CF_SOURCES_KEY: "ab".repeat(32) })!.length).toBe(32);
  });
});

describe("globs (§6.2)", () => {
  it("match whole paths, with ** matching any number of segments", () => {
    expect(matchesAny("docs/a.md", ["docs/**/*.md"])).toBe(true);
    expect(matchesAny("docs/x/y/a.md", ["docs/**/*.md"])).toBe(true);
    expect(matchesAny("docs/a.txt", ["docs/**/*.md"])).toBe(false);
    expect(matchesAny("README.md", ["README*"])).toBe(true);
    expect(matchesAny("sub/README.md", ["README*"])).toBe(false);
    expect(matchesAny("a/b/AGENTS.md", ["**/AGENTS.md"])).toBe(true);
    expect(matchesAny("AGENTS.md", ["**/AGENTS.md"])).toBe(true);
    expect(matchesAny("node_modules/x/y.md", ["node_modules/**"])).toBe(true);
    expect(globRegExp("a.b(c)").test("a.b(c)")).toBe(true);
    expect(parseRepo("https://github.com/novapay/expense-api.git")).toBe("novapay/expense-api");
    expect(parseRepo("git@github.com:novapay/expense-api.git")).toBe("novapay/expense-api");
    expect(parseRepo("novapay")).toBeUndefined();
  });
});

describe("github profile (§6.2)", () => {
  it("imports matching Markdown with provenance, then fetches nothing when the ref didn't move", async () => {
    const { cf, up, sources } = world();
    const v = await sources.add("sarah", { space: "novapay", kind: "github", config: { repo: "https://github.com/novapay/expense-api" } });
    expect(v).toMatchObject({ kind: "github", name: "novapay/expense-api", state: "active", credential: null, config: { ref: "main" } });
    await sources.idle();
    const docs = docsOf(cf, v.id);
    expect(docs.map((d) => d.source.item_id).sort()).toEqual(["AGENTS.md", "README.md", "docs/deploy.md", "docs/guides/rollback.md", "rfc/0001-ledger.md", "services/billing/AGENTS.md"]);
    const deploy = docs.find((d) => d.source.item_id === "docs/deploy.md")!;
    expect(deploy).toMatchObject({ title: "Deployment runbook", mime: "text/markdown",
      source: { kind: "github", version: "b000000000000000000000000000000000000004", url: "https://github.com/novapay/expense-api/blob/main/docs/deploy.md" } });
    expect(deploy.source.fetched_at).toBeTruthy();
    // Secrets in a file are redacted; the huge file is skipped, not fetched.
    expect(docs.find((d) => d.source.item_id === "AGENTS.md")!.privacy.redactions).toBe(1);
    const run = cf.knowledge.runs(v.id)[0];
    expect(run).toMatchObject({ outcome: "partial", full_listing: true, counts: { added: 6, skipped: 1 } });
    expect(run.documents.find((d) => d.item_id === "docs/huge.md")).toMatchObject({ change: "skipped", code: "limit_exceeded" });
    // Public repos are read from raw.githubusercontent.com, without a token.
    expect(up.seen.some((s) => s.url.startsWith("https://raw.githubusercontent.com/novapay/expense-api/1111111111111111111111111111111111111111/docs/deploy.md"))).toBe(true);
    expect(up.seen.every((s) => s.method === "GET")).toBe(true);

    const before = up.seen.length;
    const r2 = await sources.syncNow("sarah", v.id, { wait: true });
    expect(r2).toMatchObject({ outcome: "ok", counts: { unchanged: 6, added: 0, removed: 0 } });
    expect(up.seen.length - before).toBe(1);                       // one conditional request, answered 304
    expect(up.seen.at(-1)!.headers["if-none-match"]).toBe('"e1"');
  });

  it("fetches only changed blobs, removes deleted paths, and removes nothing from a truncated tree", async () => {
    const { cf, up, sources } = world();
    const v = await sources.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } });
    await sources.idle();
    const id = docsOf(cf, v.id).find((d) => d.source.item_id === "docs/deploy.md")!.id;
    const t = up.state.gh.tree.tree as { path: string; sha: string }[];
    t.find((e) => e.path === "docs/deploy.md")!.sha = "c000000000000000000000000000000000000004";
    up.state.gh.blobs["c000000000000000000000000000000000000004"] = "# Deployment runbook\n\nDeploys go out on Thursdays now.\n";
    up.state.gh.tree.tree = t.filter((e) => e.path !== "rfc/0001-ledger.md");
    up.state.gh.commit = "2222222222222222222222222222222222222222"; up.state.etag = '"e2"';
    const before = up.seen.length;
    const r = await sources.syncNow("rob", v.id, { wait: true });
    expect(r!.counts).toMatchObject({ updated: 1, removed: 1, unchanged: 4 });
    expect(up.seen.slice(before).filter((s) => s.url.includes("raw.githubusercontent.com")).length).toBe(1);
    const doc = cf.knowledge.document(id)!;
    expect(doc.source.version).toBe("c000000000000000000000000000000000000004");
    expect(cf.knowledge.chunks(id).map((c) => c.text).join("")).toContain("Thursdays");

    up.state.gh.tree.tree = (up.state.gh.tree.tree as { path: string }[]).filter((e) => e.path !== "README.md");
    up.state.gh.tree.truncated = true;
    up.state.gh.commit = "3333333333333333333333333333333333333333"; up.state.etag = '"e3"';
    const r3 = await sources.syncNow("sarah", v.id, { wait: true });
    expect(r3).toMatchObject({ full_listing: false, outcome: "partial", counts: { removed: 0 } });
    expect(r3!.errors[0].code).toBe("limit_exceeded");
    expect(docsOf(cf, v.id).some((d) => d.source.item_id === "README.md")).toBe(true);
  });

  it("needs a token for a private repository, sends it to GitHub only, and never shows or logs it", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((s) => { logs.push(String(s)); return true; });
    const spyErr = vi.spyOn(process.stderr, "write").mockImplementation((s) => { logs.push(String(s)); return true; });
    try {
      const { cf, up, sources } = world();
      up.state.privateRepo = true;
      await expect(sources.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } })).rejects.toThrow(/private, add a read-only token/);
      const v = await sources.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" }, secret: up.state.token });
      expect(v.credential).toMatchObject({ kind: "api_key", account: "novapay/expense-api (GitHub, private)", scopes: ["contents:read", "metadata:read"], owner: "Sarah Chen" });
      expect(JSON.stringify(v)).not.toContain("crd_");
      await sources.idle();
      expect(docsOf(cf, v.id).length).toBe(6);
      expect(up.seen.filter((s) => s.headers.authorization).every((s) => s.url.startsWith("https://api.github.com/"))).toBe(true);
      // A revoked token stops the source with source_auth (§7.4).
      up.state.token = "github_pat_OTHER"; up.state.etag = '"e9"';
      const r = await sources.syncNow("sarah", v.id, { wait: true });
      expect(r!.errors[0].code).toBe("source_auth");
      expect(cf.knowledge.source(v.id)!.state).toBe("error");
      expect(cf.knowledge.source(v.id)!.next_run_at).toBeNull();
      const everything = JSON.stringify([cf.knowledge.sources([cf.knowledge.source(v.id)!.space]), cf.knowledge.runs(v.id), logs]);
      expect(everything).not.toContain("TESTONLY");
    } finally { spy.mockRestore(); spyErr.mockRestore(); }
  });

  it("refuses a config that holds a credential, and keeps an item excluded after a person deletes its document", async () => {
    const { cf, sources } = world();
    await expect(sources.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api", include: ["ghp_abcdefghijklmnopqrstuvwxyz0123456789"] } }))
      .rejects.toThrow(/credential/);
    const v = await sources.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } });
    await sources.idle();
    const readme = docsOf(cf, v.id).find((d) => d.source.item_id === "README.md")!;
    cf.knowledge.deleteDocument(readme.id, "sarah");
    expect(cf.knowledge.source(v.id)!.config.exclude).toContain("README.md");
    await sources.syncNow("sarah", v.id, { wait: true });
    expect(docsOf(cf, v.id).some((d) => d.source.item_id === "README.md")).toBe(false);
  });
});

describe("linear profile (§6.3)", () => {
  it("imports issues, projects and documents of a team, rendered without email addresses, and needs an API key", async () => {
    const { cf, up, sources } = world();
    await expect(sources.add("sarah", { space: "novapay", kind: "linear", config: { teams: ["ENG"] } })).rejects.toThrow(/needs a credential/);
    await expect(sources.add("sarah", { space: "novapay", kind: "linear", config: { teams: ["NOPE"] }, secret: up.state.linearKey })).rejects.toThrow(/no team NOPE/);
    await expect(sources.add("sarah", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: "lin_api_wrong" })).rejects.toThrow(/refused the API key/);
    const v = await sources.add("sarah", { space: "novapay", kind: "linear", config: { teams: ["eng"] }, secret: up.state.linearKey });
    expect(v).toMatchObject({ name: "Linear ENG", credential: { account: "NovaPay (Linear)", scopes: ["read"] } });
    await sources.idle();
    const docs = docsOf(cf, v.id);
    expect(docs.map((d) => d.title).sort()).toEqual(["ENG-142: Ledger rounding off by one cent", "ENG-151: Rotate the payout signing key", "Ledger design", "Ledger v2"]);
    const issue = docs.find((d) => d.title.startsWith("ENG-142"))!;
    expect(issue).toMatchObject({ author: { name: "Sarah Chen" }, source: { item_id: "11111111-1111-4111-8111-111111111111", url: "https://linear.app/novapay/issue/ENG-142/ledger-rounding", version: "2026-12-05T10:00:00.000Z" } });
    const text = cf.knowledge.chunks(issue.id).map((c) => c.text).join("");
    for (const s of ["- State: In Progress", "- Assignee: Bob Okafor", "- Labels: bug, ledger", "- Project: Ledger v2", "[PR #88: round half even](https://github.com/novapay/expense-api/pull/88)",
      "### Bob Okafor, 2026-12-02", "Banker's rounding fixes it."]) expect(text).toContain(s);
    // Text a person wrote upstream is kept as written (§3.3); generated fields carry names only.
    expect(text).toContain("bob@novapay.example");
    expect(text).not.toContain("displayName");
    expect(up.seen.every((s) => s.method === "POST" && !/mutation/i.test(s.body!.query))).toBe(true);
    expect(cf.knowledge.runs(v.id)[0]).toMatchObject({ outcome: "ok", full_listing: true, counts: { added: 4 } });
  });

  it("is incremental: a new comment updates its issue, an archived issue is removed, a canceled one too", async () => {
    const { cf, up, sources } = world();
    const v = await sources.add("sarah", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey });
    await sources.idle();
    const issues = up.state.ln.issues as { id: string; updatedAt: string; archivedAt: string | null; state: { type: string; name: string }; comments: { nodes: unknown[] } }[];
    issues[0].comments.nodes.push({ body: "Shipped in 2.4.1.", createdAt: "2026-12-10T09:00:00.000Z", updatedAt: "2026-12-10T09:00:00.000Z", user: { name: "Bob Okafor" } });
    issues[2].archivedAt = "2026-12-10T10:00:00.000Z"; issues[2].updatedAt = "2026-12-10T10:00:00.000Z";
    const before = up.seen.length;
    const r = await sources.syncNow("sarah", v.id, { wait: true });
    expect(r).toMatchObject({ full_listing: false, counts: { updated: 1, removed: 1 } });
    expect(up.seen.slice(before).find((s) => s.body?.query.includes("query List"))!.body!.variables).toMatchObject({ archived: true, f: { updatedAt: { gt: "2026-12-06T11:00:00.000Z" } } });
    const issue = docsOf(cf, v.id).find((d) => d.title.startsWith("ENG-142"))!;
    expect(issue.source.version).toBe("2026-12-10T09:00:00.000Z");
    expect(cf.knowledge.chunks(issue.id).map((c) => c.text).join("")).toContain("Shipped in 2.4.1.");
    expect(docsOf(cf, v.id).some((d) => d.title.startsWith("ENG-151"))).toBe(false);
    issues[0].state = { type: "canceled", name: "Canceled" }; issues[0].updatedAt = "2026-12-11T09:00:00.000Z";
    await sources.syncNow("sarah", v.id, { wait: true });
    expect(docsOf(cf, v.id).some((d) => d.title.startsWith("ENG-142"))).toBe(false);
  });

  it("filters by project, and a rate-limited run keeps the cursor so the next run repeats the work (KP2)", async () => {
    const { cf, up, sources } = world();
    const v = await sources.add("sarah", { space: "novapay", kind: "linear", config: { projects: ["Ledger v2"] }, secret: up.state.linearKey });
    await sources.idle();
    expect(docsOf(cf, v.id).map((d) => d.title).sort()).toEqual(["ENG-142: Ledger rounding off by one cent", "Ledger design", "Ledger v2"]);
    const cursor = cf.knowledge.cursor(v.id);
    up.state.lnStatus = 400; up.state.lnError = "RATELIMITED";
    const r = await sources.syncNow("sarah", v.id, { wait: true });
    expect(r).toMatchObject({ outcome: "failed", errors: [{ code: "upstream_rate_limited" }] });
    expect(cf.knowledge.cursor(v.id)).toEqual(cursor);
    expect(cf.knowledge.source(v.id)!.state).toBe("active");
    expect(docsOf(cf, v.id).length).toBe(3);                         // nothing removed by a failed run
  });
});

describe("the runner and who may do what (§3.4, §7.2, §7.4, §7.5)", () => {
  it("owners add, change and remove; editors run and pause; readers see nothing", async () => {
    const { cf, up, sources } = world();
    await expect(sources.add("rob", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } })).rejects.toMatchObject({ code: "forbidden_space" });
    await expect(sources.add("mia", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } })).rejects.toMatchObject({ code: "forbidden_space" });
    const v = await sources.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" }, every_minutes: 60 });
    await sources.idle();
    expect(() => sources.list("mia", "novapay")).toThrow(CFError);
    expect(sources.list("rob", "novapay").map((s) => s.id)).toEqual([v.id]);
    expect(sources.list("rob", "novapay")[0].can_manage).toBe(false);
    await expect(sources.update("rob", v.id, { every_minutes: 15 })).rejects.toMatchObject({ code: "forbidden_space" });
    expect((await sources.update("rob", v.id, { state: "paused" })).state).toBe("paused");
    expect((await sources.update("rob", v.id, { state: "active" })).state).toBe("active");
    await expect(sources.update("sarah", v.id, { every_minutes: 5 })).rejects.toThrow(/every_minutes/);
    expect((await sources.update("sarah", v.id, { every_minutes: 15 })).schedule).toEqual({ every_minutes: 15 });
    expect(() => sources.syncNow("mia", v.id)).toThrow(/doesn't exist/);
    await expect(sources.remove("rob", v.id)).rejects.toMatchObject({ code: "forbidden_space" });
    expect(await sources.remove("sarah", v.id)).toEqual({ credential: false, documents: 6 });
    expect(cf.knowledge.source(v.id)).toBeUndefined();
    expect(docsOf(cf, v.id)).toEqual([]);
    void up;
  });

  it("pauses a source whose credential owner is no longer an owner (KP3), and deletes credentials with the space", async () => {
    const { cf, up, sources } = world();
    addMember(cf, "novapay", "rob", "owner");
    const v = await sources.add("rob", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey });
    await sources.idle();
    addMember(cf, "novapay", "rob", "editor");
    const r = await sources.syncNow("sarah", v.id, { wait: true });
    expect(r!.errors[0].code).toBe("credential_owner_left");
    expect(cf.knowledge.source(v.id)!.state).toBe("paused");
    expect(cf.store.db.prepare("SELECT COUNT(*) AS n FROM kn_credentials").get()).toEqual({ n: 1 });
    cf.knowledge.deleteSpaces([cf.knowledge.source(v.id)!.space]);
    await new Promise((r) => setTimeout(r, 10));
    expect(cf.store.db.prepare("SELECT COUNT(*) AS n FROM kn_credentials").get()).toEqual({ n: 0 });
  });

  it("runs due sources on the scheduler, one at a time, and stops after three failed runs in a row", async () => {
    const { cf, up, sources } = world();
    const a = await sources.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" }, every_minutes: 15 });
    const b = await sources.add("sarah", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey, every_minutes: 15 });
    await sources.idle();
    expect(cf.knowledge.runs(a.id).length).toBe(1);
    sources.tick(Date.now());                                         // not due yet
    await sources.idle();
    expect(cf.knowledge.runs(a.id).length).toBe(1);
    up.state.ghStatus = 500; up.state.etag = '"x"';
    for (let i = 0; i < 3; i++) { sources.tick(Date.now() + (i + 1) * 16 * 60_000); await sources.idle(); }
    expect(cf.knowledge.runs(a.id).slice(0, 3).map((r) => r.outcome)).toEqual(["failed", "failed", "failed"]);
    expect(cf.knowledge.source(a.id)!.state).toBe("error");
    expect(cf.knowledge.source(b.id)!.state).toBe("active");
    up.state.ghStatus = 0;
    sources.tick(Date.now() + 100 * 60_000); await sources.idle();
    expect(cf.knowledge.runs(a.id)[0].outcome).toBe("failed");      // error state: the scheduler leaves it alone
    const r = await sources.syncNow("sarah", a.id, { wait: true });   // a person runs it: it recovers
    expect(r!.outcome).not.toBe("failed");
    expect(cf.knowledge.source(a.id)!.state).toBe("active");
  });

  it("asks the product before adding and running (plans), and advertises the source kinds", async () => {
    const ops: string[] = [];
    const { cf, sources } = world({ hooks: { beforeSource: (op) => { ops.push(`${op.action}:${op.kind}`); if (op.kind === "linear") throw new CFError("unsupported", "Linear sources are on Team"); } } });
    await expect(sources.add("sarah", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: "x" })).rejects.toThrow(/on Team/);
    await sources.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } });
    await sources.idle();
    expect(ops).toEqual(["add:linear", "add:github", "run:github"]);
    const r = await cf.readResource(conn("sarah", ["novapay"]), "cf://server");
    expect(JSON.parse(r.text)["dev.contextfederation/context"].knowledge.source_kinds).toEqual(["upload", "github", "linear", "twenty"]);
  });

  it("documents from sources are found by search_knowledge with their source", async () => {
    const { cf, sources } = world();
    await sources.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } });
    await sources.idle();
    const r = await cf.callTool(conn("mia", ["novapay"]), "search_knowledge", { query: "double-entry ledger" });
    const hit = (r.structuredContent as { results: { document: { title: string; source: { kind: string; url: string } } }[] }).results[0];
    expect(hit.document).toMatchObject({ title: "RFC 0001: Ledger", source: { kind: "github", url: "https://github.com/novapay/expense-api/blob/main/rfc/0001-ledger.md" } });
  });
});

describe("twenty profile (§6.4)", () => {
  const C1 = "c0000000-0000-4000-8000-000000000001", C2 = "c0000000-0000-4000-8000-000000000002";
  const O2 = "o0000000-0000-4000-8000-000000000002", N3 = "n0000000-0000-4000-8000-000000000003";
  const BASE = "https://crm.novapay.example";
  const add = (sources: ReturnType<typeof world>["sources"], up: ReturnType<typeof world>["up"], config: Record<string, unknown> = {}) =>
    sources.add("sarah", { space: "novapay", kind: "twenty", config: { base_url: "crm.novapay.example/settings", ...config }, secret: up.state.twentyKey });
  const textOf = (cf: CF, source: string, item: string) => {
    const d = docsOf(cf, source).find((x) => x.source.item_id === item);
    return d ? cf.knowledge.chunks(d.id).map((c) => c.text).join("") : undefined;
  };

  it("checks the config and the key before connecting", async () => {
    const { up, sources } = world();
    expect(parseBaseUrl("crm.queri.law")).toBe("https://crm.queri.law");
    expect(parseBaseUrl("https://crm.example.com/objects/companies?x=1")).toBeUndefined();
    expect(parseBaseUrl("ftp://crm.example.com")).toBeUndefined();
    await expect(sources.add("sarah", { space: "novapay", kind: "twenty", config: { base_url: BASE } })).rejects.toThrow(/needs a credential/);
    await expect(sources.add("sarah", { space: "novapay", kind: "twenty", config: { base_url: BASE }, secret: "wrong" })).rejects.toThrow(/refused the API key/);
    await expect(add(sources, up, { objects: ["person", "note"] })).rejects.toThrow(/must include company/);
    await expect(add(sources, up, { objects: ["company", "invoice"] })).rejects.toThrow(/any of company/);
    await expect(add(sources, up, { fields: { company: ["ok", "bad name"] } })).rejects.toThrow(/valid entry/);
  });

  it("writes one document per company with its people, opportunities, notes and tasks, and never emails or phone numbers", async () => {
    const { cf, up, sources } = world();
    up.state.twPage = 1;                                    // one record per page: pagination is followed
    const v = await add(sources, up, { fields: { company: ["tier", "linkedinLink"], person: ["emails", "city"] } });
    expect(v).toMatchObject({ kind: "twenty", name: "Twenty crm.novapay.example", config: { base_url: BASE, objects: ["company", "person", "opportunity", "note", "task"] },
      credential: { kind: "api_key", account: "crm.novapay.example (Twenty)" } });
    await sources.idle();
    const run = cf.knowledge.runs(v.id)[0];
    expect(run).toMatchObject({ outcome: "ok", full_listing: true, counts: { added: 4 } });
    expect(docsOf(cf, v.id).map((d) => d.source.item_id).sort()).toEqual([`company:${C1}`, `company:${C2}`, `note:${N3}`, `opportunity:${O2}`]);
    const acme = textOf(cf, v.id, `company:${C1}`)!;
    expect(acme).toBe(`# Acme Legal

- Website: https://acme-legal.example
- Employees: 40
- Location: London, United Kingdom
- Ideal customer profile: yes
- Tier: Gold

## People

- Jane Doe, Managing Partner

## Opportunities

### Acme pilot

- Stage: Design partner (free)
- Amount: 12,000 GBP
- Close date: 2027-01-31
- Point of contact: Jane Doe

## Notes

### Kick-off call, 2026-12-03

About: Acme pilot

Jane wants contract review first. Call her on +44 7700 900123.

## Tasks

### Send the DPA (Done, due 2026-12-10)

Use the 2026 template.
`);
    for (const t of ["jane.doe@", "7700900123", "Bristol", "Fleet Street", "linkedin.example"]) expect(acme).not.toContain(t);
    const doc = docsOf(cf, v.id).find((d) => d.source.item_id === `company:${C1}`)!;
    expect(doc).toMatchObject({ title: "Acme Legal", mime: "text/markdown", source: { url: `${BASE}/object/company/${C1}`, updated_at_source: "2026-12-08T11:00:00.000Z" } });
    expect(doc.source.version).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(textOf(cf, v.id, `company:${C2}`)).toContain("## People\n\n- Tom Lee, Head of Operations\n\n## Notes\n\n### Intro, 2026-12-04\n\nAbout: Tom Lee\n\nMet Tom");
    expect(textOf(cf, v.id, `opportunity:${O2}`)).toBe("# Conference sponsorship\n\n- Stage: Lead\n");
    expect(JSON.stringify(docsOf(cf, v.id))).not.toContain("Free Agent");   // people without a company aren't imported
    expect(up.seen.filter((x) => x.url.startsWith(BASE)).every((x) => x.method === "GET" && x.headers.authorization === `Bearer ${up.state.twentyKey}`)).toBe(true);
    expect(up.seen.some((x) => x.url.includes("starting_after="))).toBe(true);
  });

  it("syncs incrementally: only documents with changed records are fetched again; moves and soft deletes are followed", async () => {
    const { cf, up, sources } = world();
    const v = await add(sources, up);
    await sources.idle();
    const ids = Object.fromEntries(docsOf(cf, v.id).map((d) => [d.source.item_id, d.id]));
    let before = up.seen.length;
    const quiet = await sources.syncNow("sarah", v.id, { wait: true });
    expect(quiet).toMatchObject({ outcome: "ok", full_listing: false, counts: { added: 0, updated: 0, removed: 0 } });
    expect(up.seen.length - before).toBe(15);                          // metadata, then changed and deleted per object
    expect(up.seen.slice(before).every((x) => x.url.includes("/rest/metadata/") || decodeURIComponent(x.url).includes('[gt]:"2026-12-08T11:00:00.000Z"'))).toBe(true);

    // A note edited, a loose note linked to Birch, the loose opportunity deleted.
    const tw = up.state.tw;
    tw.notes[1].bodyV2.markdown = "Met Tom at the meetup. He runs a team of six.";
    tw.notes[1].updatedAt = "2026-12-10T09:00:00.000Z";
    tw.noteTargets.push({ id: "nt000000-0000-4000-8000-000000000003", noteId: N3, targetCompanyId: C2, targetPersonId: null, targetOpportunityId: null,
      createdAt: "2026-12-11T09:00:00.000Z", updatedAt: "2026-12-11T09:00:00.000Z", deletedAt: null });
    tw.opportunities[1].deletedAt = "2026-12-12T09:00:00.000Z";
    before = up.seen.length;
    const r = await sources.syncNow("sarah", v.id, { wait: true });
    expect(r!.counts).toMatchObject({ updated: 1, removed: 2, added: 0 });
    expect(r!.documents.filter((d) => d.change === "removed").map((d) => d.item_id).sort()).toEqual([`note:${N3}`, `opportunity:${O2}`]);
    const birch = textOf(cf, v.id, `company:${C2}`)!;
    expect(birch).toContain("He runs a team of six.");
    expect(birch).toContain("### Pricing idea, 2026-12-05");
    expect(docsOf(cf, v.id).find((d) => d.source.item_id === `company:${C2}`)!.id).toBe(ids[`company:${C2}`]);
    expect(up.seen.slice(before).some((x) => decodeURIComponent(x.url).includes(C1) && x.url.includes("/rest/companies"))).toBe(false);   // Acme untouched

    // Nothing changed: the next run fetches nothing more and keeps everything.
    expect((await sources.syncNow("sarah", v.id, { wait: true }))!.counts).toMatchObject({ updated: 0, removed: 0 });
  });

  it("a daily full listing removes companies deleted for good; leaving out people leaves out points of contact too", async () => {
    const { cf, up, sources } = world();
    const v = await add(sources, up, { objects: ["company", "opportunity", "note", "task"] });
    await sources.idle();
    const acme = textOf(cf, v.id, `company:${C1}`)!;
    for (const t of ["Jane Doe", "Point of contact", "## People"]) expect(acme).not.toContain(t);
    up.state.tw.companies = up.state.tw.companies.filter((c: { id: string }) => c.id !== C2);
    const cur = cf.knowledge.cursor(v.id) as { p: unknown; full_at: string };
    cf.knowledge.setCursor(v.id, { ...cur, full_at: "2020-01-01T00:00:00.000Z" });
    const r = await sources.syncNow("sarah", v.id, { wait: true });
    expect(r).toMatchObject({ full_listing: true, counts: { removed: 1 } });
    expect(docsOf(cf, v.id).map((d) => d.source.item_id)).not.toContain(`company:${C2}`);
  });

  it("shows select values as words when the key can't read metadata, and stops on a revoked key", async () => {
    const { cf, up, sources } = world();
    up.state.twMetadata = false;
    const v = await add(sources, up);
    await sources.idle();
    expect(textOf(cf, v.id, `company:${C1}`)).toContain("- Stage: Design partner\n");
    up.state.twentyKey = "rotated";
    const r = await sources.syncNow("sarah", v.id, { wait: true });
    expect(r).toMatchObject({ outcome: "failed", errors: [{ code: "source_auth" }] });
    expect(cf.knowledge.source(v.id)!.state).toBe("error");
    expect(docsOf(cf, v.id)).toHaveLength(4);
  });

  it("refuses private, loopback and plain http hosts when people choose the host", async () => {
    await expect(guardedFetch("https://127.0.0.1/rest/companies")).rejects.toThrow(/not a public address/);
    await expect(guardedFetch("https://[::1]/")).rejects.toThrow(/not a public address/);
    await expect(guardedFetch("http://crm.example.com/")).rejects.toThrow(/https/);
    await expect(guardedFetch("https://localhost/")).rejects.toThrow(/non-public/);
    const cf = new CF();
    addUser(cf, "sarah", "Sarah Chen");
    createSharedSpace(cf, { path: "novapay", owner: "sarah" });
    const sources = sourcesFromEnv(cf, {}, { CF_SOURCES_KEY: KEY })!;
    await expect(sources.add("sarah", { space: "novapay", kind: "twenty", config: { base_url: "http://169.254.169.254" }, secret: "k" })).rejects.toThrow(/private or local address/);
  });
});

describe("web API", () => {
  it("lists, connects, syncs, pauses and removes sources; secrets never come back", async () => {
    const { cf, up } = world();
    setPassword(cf, "sarah", "correct horse battery staple"); setPassword(cf, "rob", "correct horse battery staple");
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base), sourcesScheduler: false }).app);
    try {
      const login = async (user: string) => (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ user, password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
      const sarah = await login("sarah"), rob = await login("rob");
      const csrf = async (cookie: string) => ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
      const s = await csrf(sarah), r = await csrf(rob);
      const call = (cookie: string, token: string, method: string, path: string, body?: unknown) =>
        fetch(`${base}/api/v1${path}`, { method, headers: { cookie, "x-csrf-token": token, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const list = await (await call(sarah, s, "GET", "/knowledge/sources?space=novapay")).json();
      expect(list).toMatchObject({ enabled: true, visible: true, can_manage: true, members: 3, sources: [], kinds: [{ kind: "github" }, { kind: "linear", credential: { required: true } }, { kind: "twenty", label: "Twenty CRM", credential: { required: true } }] });
      expect((await call(rob, r, "POST", "/knowledge/sources", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey })).status).toBe(403);
      const add = await call(sarah, s, "POST", "/knowledge/sources", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey, every_minutes: 60 });
      expect(add.status).toBe(201);
      const { source } = await add.json() as { source: { id: string } };
      await cf.sources!.idle();
      const again = await (await call(rob, r, "GET", "/knowledge/sources?space=novapay")).json() as { can_manage: boolean; owners: string[]; sources: { documents: number; last_run: { outcome: string } }[] };
      expect(again.can_manage).toBe(false);
      expect(again.sources[0]).toMatchObject({ documents: 4, last_run: { outcome: "ok" } });
      expect(again.owners).toEqual(["Sarah Chen"]);                       // who can do what an editor can't
      expect(JSON.stringify(again)).not.toContain("TESTONLY");
      expect(JSON.stringify(again)).not.toContain("cursor");
      const synced = await (await call(rob, r, "POST", `/knowledge/sources/${source.id}/sync?wait=1`)).json() as { report: { outcome: string; full_listing: boolean } };
      expect(synced.report).toMatchObject({ outcome: "ok", full_listing: false });
      expect((await call(rob, r, "PATCH", `/knowledge/sources/${source.id}`, { state: "paused" })).status).toBe(200);
      expect((await call(rob, r, "PATCH", `/knowledge/sources/${source.id}`, { every_minutes: 15 })).status).toBe(403);
      const runs = await (await call(rob, r, "GET", `/knowledge/sources/${source.id}/runs`)).json() as { runs: unknown[] };
      expect(runs.runs.length).toBe(2);
      expect((await call(rob, r, "DELETE", `/knowledge/sources/${source.id}`)).status).toBe(403);
      expect(await (await call(sarah, s, "DELETE", `/knowledge/sources/${source.id}`)).json()).toMatchObject({ ok: true, message: "Removed, with its 4 documents and its saved key." });
      // Without a key, sources are off. How to set them up is for the server's admin (e2e/flows.e2e.ts), not for an owner.
      cf.sources!.stop(); cf.sources = undefined;
      expect(await (await call(sarah, s, "GET", "/knowledge/sources?space=novapay")).json()).toMatchObject({ enabled: false, visible: false, message: expect.not.stringContaining("CF_SOURCES_KEY") });
      const refused = await call(sarah, s, "POST", "/knowledge/sources", { space: "novapay", kind: "github", config: { repo: "a/b" } });
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain("CF_SOURCES_KEY");
    } finally { server.close(); }
  });
});

describe("ctxfed sources", () => {
  it("adds, lists, syncs and removes from the terminal, reading the key without echo", async () => {
    const { sourcesCommand } = await import("../src/knowledge/sources-cli.js");
    const { cf, up } = world();
    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((s) => { out.push(String(s)); });
    try {
      const asked: string[] = [];
      await sourcesCommand(cf, "sarah", ["add", "linear"], { team: "ENG", space: "novapay" }, async (what) => { asked.push(what); return up.state.linearKey; });
      expect(asked).toEqual(["Linear API key (read-only)"]);
      expect(out.join("\n")).toMatch(/Connected Linear ENG \(src_\w+\) to novapay[\s\S]*4 added/);
      out.length = 0;
      await sourcesCommand(cf, "sarah", ["list"], { space: "novapay" }, async () => "");
      expect(out[0]).toMatch(/linear {2}Linear ENG {2}\[active\] {2}4 documents/);
      const id = /src_\w+/.exec(out[0])![0];
      out.length = 0;
      await sourcesCommand(cf, "rob", ["sync", id], {}, async () => "");
      expect(out[0]).toMatch(/^✓ 0 added/);
      await expect(sourcesCommand(cf, "rob", ["remove", id], {}, async () => "")).rejects.toThrow(/Only owners/);
      await sourcesCommand(cf, "sarah", ["remove", id], {}, async () => "");
      expect(out.at(-1)).toContain("with its 4 documents");
      expect(out.join("\n")).not.toContain("TESTONLY");
    } finally { spy.mockRestore(); }
  });

  it("connects Twenty from the terminal, asking for the key", async () => {
    const { sourcesCommand } = await import("../src/knowledge/sources-cli.js");
    const { cf, up } = world();
    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((s) => { out.push(String(s)); });
    try {
      const asked: string[] = [];
      await sourcesCommand(cf, "sarah", ["add", "twenty", "https://crm.novapay.example"], { space: "novapay", objects: "company,opportunity" }, async (what) => { asked.push(what); return up.state.twentyKey; });
      expect(asked[0]).toMatch(/^Twenty API key/);
      expect(out.join("\n")).toMatch(/Connected Twenty crm.novapay.example \(src_\w+\) to novapay: crm.novapay.example; company, opportunity[\s\S]*3 added/);
      expect(out.join("\n")).not.toContain("TESTONLY");
    } finally { spy.mockRestore(); }
  });
});
