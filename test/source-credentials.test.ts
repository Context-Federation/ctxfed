// A saved source credential goes only where its owner sent it, and only while they own the space (Knowledge Library
// §3.4, KP3, KP6); deleting an account leaves no credential, source settings or email of the person behind.
import { describe, expect, it } from "vitest";
import { CF, type CFHooks } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, deleteUser } from "../src/hosted/accounts.js";
import { purge } from "../src/hosted/purge.js";
import { linkIdentity } from "../src/hosted/signin.js";
import { EncryptedCredentialStore, parseSourcesKey } from "../src/knowledge/credentials.js";
import { sourcesFromEnv } from "../src/knowledge/sources.js";
import { fakeUpstreams } from "./fixtures/sources/fake.js";

const KEY = Buffer.alloc(32, 7).toString("base64");
const BASE = "https://crm.novapay.example";

/** Alice and Mallory own the space "novapay"; Rob owns it too, so an account can go. */
function world(hooks: CFHooks = {}) {
  const cf = new CF(undefined, hooks);
  for (const u of ["alice", "mallory", "rob"]) addUser(cf, u, u);
  createSharedSpace(cf, { path: "novapay", owner: "alice" });
  addMember(cf, "novapay", "mallory", "owner"); addMember(cf, "novapay", "rob", "owner");
  const up = fakeUpstreams();
  let gate: Promise<void> | undefined;
  const fetch_ = (async (...a: Parameters<typeof fetch>) => { await gate; return up.fetch(...a); }) as typeof fetch;
  const sources = sourcesFromEnv(cf, { fetch: fetch_ }, { CF_SOURCES_KEY: KEY })!;
  /** Upstream hosts and paths that were sent this secret since the last call. */
  const sentTo = (secret: string) => up.seen.splice(0).filter((s) => s.headers.authorization?.includes(secret)).map((s) => new URL(s.url).host + new URL(s.url).pathname);
  const hold = () => { let open!: () => void; gate = new Promise((r) => { open = r; }); return () => { gate = undefined; open(); }; };
  const credentials = () => (cf.store.db.prepare("SELECT COUNT(*) AS n FROM kn_credentials").get() as { n: number }).n;
  return { cf, up, sources, sentTo, hold, credentials };
}
const twenty = (w: ReturnType<typeof world>) => w.sources.add("alice", { space: "novapay", kind: "twenty", config: { base_url: BASE }, secret: w.up.state.twentyKey });

describe("changing a source's settings", () => {
  it("another host or repository needs a new credential, whoever asks", async () => {
    const w = world(), { sources, up } = w;
    const t = await twenty(w);
    up.state.privateRepo = true;
    const g = await sources.add("alice", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" }, secret: up.state.token });
    await sources.idle();
    up.seen.length = 0;
    for (const user of ["mallory", "alice"]) {
      await expect(sources.update(user, t.id, { config: { base_url: "https://evil.example" } })).rejects.toMatchObject({ code: "invalid_input", message: expect.stringMatching(/needs a new credential/) });
      await expect(sources.update(user, g.id, { config: { repo: "alice/private-diary" } })).rejects.toThrow(/needs a new credential/);
    }
    await sources.idle();
    expect(up.seen).toEqual([]);                                    // nothing was sent anywhere
    expect(w.cf.knowledge.source(t.id)!.config.base_url).toBe(BASE);
  });

  it("nobody makes someone else's credential read more, or use it once its owner left; leaving things out is fine", async () => {
    const w = world(), { cf, sources, up } = w;
    const l = await sources.add("alice", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey });
    await sources.idle();
    await expect(sources.update("mallory", l.id, { config: { teams: ["ENG", "HR"] } })).rejects.toThrow(/someone else's credential/);
    expect((await sources.update("mallory", l.id, { config: { teams: ["ENG"], exclude: ["issue:1"] } })).config.exclude).toEqual(["issue:1"]);
    await expect(sources.update("mallory", l.id, { config: { teams: ["ENG"], exclude: [] } })).rejects.toThrow(/someone else's credential/);
    await sources.update("alice", l.id, { config: { teams: ["ENG"], include: ["issues"] } });     // her own: fine
    await sources.idle();
    expect(cf.knowledge.source(l.id)!.config.exclude).toEqual(["issue:1"]);     // and what was left out stays out
    addMember(cf, "novapay", "alice", "reader");
    up.seen.length = 0;
    await expect(sources.update("mallory", l.id, { config: { teams: ["ENG"], exclude: ["issue:1", "issue:2"] } })).rejects.toThrow(/no longer an owner/);
    expect(w.sentTo(up.state.linearKey)).toEqual([]);
    // Mallory takes over with a credential of her own; Alice's is deleted.
    const taken = await sources.update("mallory", l.id, { config: { teams: ["ENG"] }, secret: up.state.linearKey });
    expect(taken.credential?.owner).toBe("mallory");
    expect(w.credentials()).toBe(1);
  });

  it("the secret is encrypted for its host: changed settings in the database can't send it elsewhere", async () => {
    const w = world(), { cf, sources, up } = w;
    const t = await twenty(w);
    await sources.idle();
    const src = cf.knowledge.source(t.id)!;
    cf.knowledge.putSource({ ...src, config: { ...src.config, base_url: "https://evil.example" } });
    up.seen.length = 0;
    const r = await sources.syncNow("rob", t.id, { wait: true });
    expect(r!.errors[0].code).toBe("source_auth");
    expect(up.seen).toEqual([]);
  });

  it("credentials saved before that are read once and bound then", () => {
    const { cf } = world();
    const store = new EncryptedCredentialStore(cf.store.db, parseSourcesKey(KEY));
    const id = store.put({ source: "src_x", owner_user: "alice", secret: "S" });
    expect(store.get(id, "github.com/a/b")).toBe("S");
    expect(store.get(id, "github.com/a/b")).toBe("S");
    expect(store.get(id, "github.com/evil/c")).toBeUndefined();
    expect(store.get(id)).toBeUndefined();
  });

  it("a source removed while a change is being checked doesn't come back", async () => {
    const w = world(), { cf, sources, up } = w;
    const l = await sources.add("alice", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey });
    await sources.idle();
    const open = w.hold();
    const change = sources.update("alice", l.id, { config: { teams: ["ENG"] }, secret: up.state.linearKey });
    await sources.remove("rob", l.id);
    open();
    await expect(change).rejects.toMatchObject({ code: "not_found" });
    expect(cf.knowledge.source(l.id)).toBeUndefined();
    expect(w.credentials()).toBe(0);
  });
});

describe("deleting an account", () => {
  /** Every table and column value of the database, as text. */
  const everything = (cf: CF) => (cf.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'").all() as { name: string }[])
    .flatMap(({ name }) => (cf.store.db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]).map((r) => `${name}: ${Object.values(r).map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : String(v))).join(" | ")}`));

  it("tells the product first, with the verified emails, and leaves nothing that names the person", async () => {
    const heard: unknown[] = [];
    const w = world({ onUserDeleting: (p) => { heard.push({ ...p, stillThere: !!w.cf.store.user(p.user) }); } }), { cf, sources } = w;
    linkIdentity(cf, "alice", { issuer: "https://accounts.google.com", subject: "1", email: "alice@example.com", emailVerified: true });
    linkIdentity(cf, "alice", { issuer: "https://login.microsoftonline.com", subject: "2", email: "someone-else@example.com", emailVerified: false });
    const t = await twenty(w);
    const repo = await sources.add("alice", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } });
    const upload = cf.knowledge.uploadSource(cf.knowledge.source(t.id)!.space, "alice");
    await sources.idle();
    const documents = cf.knowledge.documentCount(t.id);
    expect(documents).toBeGreaterThan(0);

    deleteUser(cf, "alice");
    expect(heard).toEqual([{ user: "alice", emails: ["alice@example.com"], stillThere: true }]);
    expect(everything(cf).filter((r) => /\balice\b|example\.com\b.*alice|someone-else/i.test(r))).toEqual([]);
    expect(w.credentials()).toBe(0);
    for (const id of [t.id, repo.id]) {
      expect(cf.knowledge.source(id)).toMatchObject({ state: "paused", credential: null, next_run_at: null, last_run: { errors: [{ code: "credential_owner_left" }] } });
      expect(cf.knowledge.runs(id)[0].errors[0].code).toBe("credential_owner_left");
    }
    expect(cf.knowledge.documentCount(t.id)).toBe(documents);        // the space's documents stay
    expect(cf.knowledge.source(upload.id)!.state).toBe("active");

    // Someone else takes over: a public repository by resuming it, Twenty with a credential of their own.
    await expect(sources.update("rob", t.id, { state: "active" })).rejects.toThrow(/no credential any more/);
    expect((await sources.syncNow("rob", repo.id, { wait: true }))!.errors[0].code).toBe("credential_owner_left");
    expect(await sources.update("rob", repo.id, { state: "active" })).toMatchObject({ state: "active", created_by: "rob" });
    expect((await sources.syncNow("rob", repo.id, { wait: true }))!.outcome).not.toBe("failed");
    expect(await sources.update("rob", t.id, { secret: w.up.state.twentyKey })).toMatchObject({ state: "active", credential: { owner: "rob" } });
    await sources.idle();
    expect(cf.knowledge.source(t.id)!.state).toBe("active");
  });

  it("an error in the product's hook cancels it", async () => {
    const w = world({ onUserDeleting: () => { throw new Error("billing"); } });
    await twenty(w);
    await w.sources.idle();
    expect(() => deleteUser(w.cf, "alice")).toThrow(/problem on our side, and nothing was removed/);     // not "billing"
    expect(w.cf.store.user("alice")).toBeDefined();
    expect(w.credentials()).toBe(1);
  });

  it("works when sources are off, and stops a run that is using the credential", async () => {
    const w = world(), { cf, sources, up } = w;
    const l = await sources.add("alice", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey });
    await sources.idle();
    const open = w.hold();
    const run = sources.syncNow("rob", l.id, { wait: true })!;
    deleteUser(cf, "alice");
    up.seen.length = 0;
    open();
    await run;
    await sources.idle();
    expect(w.sentTo(up.state.linearKey).length).toBeLessThanOrEqual(1);   // at most the request already on its way
    expect(cf.knowledge.source(l.id)).toMatchObject({ state: "paused", last_run: { errors: [{ code: "credential_owner_left" }] } });

    const off = new CF(cf.store);                                    // the same database, without the key
    addUser(off, "zoe", "Zoe"); addMember(off, "novapay", "zoe", "owner");
    new EncryptedCredentialStore(cf.store.db, parseSourcesKey(KEY)).put({ source: "src_x", owner_user: "zoe", secret: "S" });
    deleteUser(off, "zoe");
    expect(w.credentials()).toBe(0);
  });

  it("housekeeping removes credentials of accounts deleted before this", () => {
    const w = world();
    const store = new EncryptedCredentialStore(w.cf.store.db, parseSourcesKey(KEY));
    store.put({ source: "src_x", owner_user: "gone", secret: "S" });
    store.put({ source: "src_y", owner_user: "alice", secret: "S" });
    expect(purge(w.cf.store.db).source_credentials).toBe(1);
    expect(w.credentials()).toBe(1);
  });
});
