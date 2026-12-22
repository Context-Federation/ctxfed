// Knowledge sources (Knowledge Library §3.1, §3.4, §7): read-only, incremental connectors per space, and the runner
// that syncs them on a schedule or when a person asks.
//
// - Owners of a space add, change and delete its sources; editors and owners run, pause and resume them (§7.5).
// - A source record holds a credential reference only; the secret is in the CredentialStore (§3.4).
// - The runner is bounded: a fixed number of runs at a time (default 1), one item in memory per run, a time limit per
//   run and per request. The cursor moves only after a complete run, so an interrupted run repeats work (§7.2).
// - Errors are kept in the run reports and on the source (last_run, state), for the space's editors and owners (§7.4).
//   Logs carry ids, kinds, counts and error codes, never a credential or upstream text.
import { isDeepStrictEqual } from "node:util";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { log } from "../log.js";
import { findSecret } from "../secrets.js";
import { checkDisk } from "../storage.js";
import { CFError, type Connection, type Space } from "../types.js";
import { nowIso } from "../util.js";
import { type CredentialStore, EncryptedCredentialStore, sourcesKeyFromEnv } from "./credentials.js";
import { github } from "./profiles/github.js";
import { linear } from "./profiles/linear.js";
import { twenty } from "./profiles/twenty.js";
import { guardedFetch } from "../hosted/netguard.js";
import { type RunContext, type SourceProfile, strings } from "./profiles/profile.js";
import { knowledgeId, OWNER_LEFT } from "./store.js";
import { type KnowledgeSource, type RunReport, SourceError, type UpstreamItem } from "./types.js";

export interface SourcesOptions {
  /** Where secrets are kept. The default is EncryptedCredentialStore with the server key (CF_SOURCES_KEY). */
  credentials: CredentialStore;
  /** The transport for upstream requests (tests pass recorded answers). */
  fetch?: typeof fetch;
  /** Allow hosts that people choose (a self-hosted Twenty) on private and loopback addresses, and plain http (default
   *  false: public https hosts only, so a source can't reach the server's own network or cloud metadata). */
  privateHosts?: boolean;
  /** Profiles offered (default: GitHub, Linear and Twenty). */
  profiles?: SourceProfile[];
  /** Runs at the same time (default 1). */
  concurrency?: number;
  /** How often the scheduler looks for due sources, in seconds (default 60). */
  tickSeconds?: number;
  /** Shortest schedule a person may choose, in minutes (default 15, the spec's minimum). */
  minEveryMinutes?: number;
  /** A run is stopped after this many minutes (default 20); the next one continues. */
  maxRunMinutes?: number;
}

/** A source change or run, offered to CFHooks.beforeSource (plans: which kinds, how many, how often). Throw a CFError to refuse. */
export interface SourceOp {
  action: "add" | "change" | "run" | "delete";
  user: string;
  space: string;
  kind: string;
  /** For add and change: the schedule asked for (null: manual only). */
  every_minutes?: number | null;
  /** For run: started by the scheduler rather than a person. */
  scheduled?: boolean;
}

export interface SourceInput {
  space?: string; kind?: string; name?: string; config?: Record<string, unknown>; secret?: string;
  /** Minutes between runs, or null / 0 for manual runs only. */
  every_minutes?: number | null;
  state?: "active" | "paused";
  /** Proposals from this source (§9.5): off, manual (the default) or on_change (only where the server drafts). */
  propose?: KnowledgeSource["propose"];
}

/** What people see of a source: no cursor, no credential id (§3.1, §3.4). */
export interface SourceView extends Omit<KnowledgeSource, "credential" | "space"> {
  space: string;
  credential: null | { kind: string; account: string; scopes: string[]; owner: string };
  summary: string;
  documents: number;
  running: boolean;
  can_manage: boolean;
}

const DEFAULT_EVERY = 360;
const SCHEDULES = [15, 30, 60, 180, 360, 720, 1440];
const STOP_CODES = new Set(["source_auth", "not_found", "credential_owner_left"]);

export class Sources {
  readonly profiles = new Map<string, SourceProfile>();
  private readonly fetch: typeof fetch;
  private readonly userFetch: typeof fetch;
  private queue: { id: string; by: string; manual: boolean }[] = [];
  private active = 0;
  private timer?: ReturnType<typeof setInterval>;
  /** Runs in progress, to stop one whose credential must no longer be used. */
  private readonly running = new Map<string, AbortController>();
  private waiters = new Map<string, ((r: RunReport | undefined) => void)[]>();

  constructor(private readonly cf: CF, readonly opts: SourcesOptions) {
    for (const p of opts.profiles ?? [github, linear, twenty]) this.profiles.set(p.kind, p);
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.userFetch = opts.fetch ?? (opts.privateHosts ? globalThis.fetch : guardedFetch);
    cf.knowledge.onUserForgotten = (user, sources, credentials) => {
      this.queue = this.queue.filter((q) => !sources.includes(q.id));
      for (const id of sources) this.running.get(id)?.abort(OWNER_LEFT);
      const gone = opts.credentials.deleteForOwner ? [opts.credentials.deleteForOwner(user)] : credentials.map((c) => opts.credentials.delete(c));
      for (const p of gone) void Promise.resolve(p).catch(() => log("ERROR", "credentials of a deleted account not removed", { event: "credentials_left" }));
    };
    cf.knowledge.onSourcesDeleted = (ids) => { void Promise.resolve(opts.credentials.deleteForSources?.(ids)).catch(() => undefined); };
  }

  get kinds() { return [...this.profiles.keys()]; }
  private fetchFor(p: SourceProfile) { return p.userHosts ? this.userFetch : this.fetch; }
  get minEvery() { return Math.max(15, this.opts.minEveryMinutes ?? 15); }

  private access(user: string) {
    const conn: Connection = { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "sources" };
    return new Access(this.cf.store, conn);
  }
  private role(user: string, space: string) { return this.access(user).role(user, space); }

  private spaceFor(user: string, path: unknown, need: "owner" | "editor"): Space {
    const a = this.access(user);
    const s = typeof path === "string" ? a.byPath(path) : undefined;
    const role = s ? a.role(user, s.id) : undefined;
    if (!s || !role) throw new CFError("not_found", "That space doesn't exist or you can't see it.");
    if (need === "owner" && role !== "owner") throw new CFError("forbidden_space", "Only owners of this space can connect, change or remove sources: what a source brings in, every member can read.");
    if (need === "editor" && role === "reader") throw new CFError("forbidden_space", "Only editors and owners of this space can see and run its sources.");
    return s;
  }

  private sourceFor(user: string, id: string, need: "owner" | "editor"): KnowledgeSource {
    const src = this.cf.knowledge.source(id);
    const role = src ? this.role(user, src.space) : undefined;
    if (!src || src.kind === "upload" || !role || role === "reader") throw new CFError("not_found", "That source doesn't exist or you can't see it.");
    if (need === "owner" && role !== "owner") throw new CFError("forbidden_space", "Only owners of this space can change or remove its sources.");
    return src;
  }

  view(src: KnowledgeSource, user: string): SourceView {
    const a = this.access(user);
    const p = this.profiles.get(src.kind);
    const { credential, space, ...rest } = src;
    return { ...rest, space: a.path(space),
      credential: credential ? { kind: credential.kind, account: credential.account, scopes: credential.scopes, owner: this.cf.store.user(credential.owner_user)?.label ?? credential.owner_user } : null,
      summary: p ? p.summary(src.config) : src.kind, documents: this.cf.knowledge.documentCount(src.id),
      running: this.cf.knowledge.isRunning(src.id) || this.queue.some((q) => q.id === src.id), can_manage: a.role(user, space) === "owner" };
  }

  /** Sources of a space (not uploads), for its editors and owners. */
  list(user: string, spacePath: string): SourceView[] {
    const s = this.spaceFor(user, spacePath, "editor");
    return this.cf.knowledge.sources([s.id]).filter((x) => x.kind !== "upload").map((x) => this.view(x, user));
  }

  /** Every member of the space can read what a source brings in (§10): the setup screen shows how many that is. */
  memberCount(spaceId: string): number {
    const a = this.access("");
    return a.audience(spaceId, this.cf.store.users().map((u) => u.id)).size;
  }

  runs(user: string, id: string): RunReport[] {
    this.sourceFor(user, id, "editor");
    return this.cf.knowledge.runs(id);
  }

  private schedule(v: unknown, def: number | null): { every_minutes: number } | { manual: true } {
    if (v === undefined) return def === null ? { manual: true } : { every_minutes: def };
    if (v === null || v === 0 || v === "manual") return { manual: true };
    const n = Number(v);
    if (!Number.isInteger(n) || n < this.minEvery || n > 7 * 1440) throw new CFError("invalid_input", `every_minutes must be from ${this.minEvery} to ${7 * 1440}, or null for manual runs only`);
    return { every_minutes: n };
  }

  private guard(config: Record<string, unknown>) {
    const found = findSecret(JSON.stringify(config));
    if (found) throw new CFError("invalid_input", `The settings look like they contain a credential (${found}). Put tokens and keys in the credential field only.`);
  }

  private async checkUpstream(p: SourceProfile, config: Record<string, unknown>, secret: string | undefined) {
    try {
      return await p.check({ config, secret, fetch: this.fetchFor(p), signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      if (e instanceof SourceError) throw new CFError("invalid_input", e.message, { code: e.code });
      throw e;
    }
  }

  /** Connects a source (an owner of the space): checks the upstream with the credential, stores it encrypted, runs it. */
  async add(user: string, input: SourceInput): Promise<SourceView> {
    const space = this.spaceFor(user, input.space, "owner");
    const p = this.profiles.get(String(input.kind ?? ""));
    if (!p) throw new CFError("invalid_input", `kind must be one of: ${this.kinds.join(", ")}`);
    let config = p.config(input.config ?? {});
    this.guard(config);
    const schedule = this.schedule(input.every_minutes, DEFAULT_EVERY);
    this.cf.hooks.beforeSource?.({ action: "add", user, space: space.id, kind: p.kind, every_minutes: "every_minutes" in schedule ? schedule.every_minutes : null });
    const secret = typeof input.secret === "string" && input.secret.trim() ? input.secret.trim() : undefined;
    if (secret && secret.length > 1000) throw new CFError("invalid_input", "That credential is too long.");
    if (p.credential?.required && !secret) throw new CFError("invalid_input", `A ${p.label} source needs a credential. ${p.credential.hint}`);
    const checked = await this.checkUpstream(p, config, secret);
    this.spaceFor(user, input.space, "owner");                    // still: the check above took a while
    config = checked.config ? p.config(checked.config) : config;
    if (p.needsCredential(config) && !secret) throw new CFError("invalid_input", `This needs a credential. ${p.credential?.hint ?? ""}`.trim());
    const name = (typeof input.name === "string" && input.name.trim() ? input.name.trim() : p.defaultName(config)).slice(0, 120);
    if (findSecret(name)) throw new CFError("invalid_input", "The name looks like it contains a credential.");
    const id = knowledgeId("src");
    const now = nowIso();
    const credential = secret ? { id: await this.opts.credentials.put({ source: id, owner_user: user, secret, target: p.target(config) }), kind: p.credential?.kind ?? "api_key",
      account: checked.account.slice(0, 200), scopes: p.credential?.scopes ?? [], owner_user: user } : null;
    const src: KnowledgeSource = { id, space: space.id, kind: p.kind, name, config, credential, about: this.aboutFor(p.kind, config, space.id, user), schedule,
      propose: "manual", state: "active", last_run: null, last_ok_at: null, next_run_at: now, created_by: user, created_at: now, updated_at: now,
      extensions: { "dev.contextfederation/account": checked.account.slice(0, 200) } };
    this.cf.knowledge.putSource(src);
    log("INFO", "source added", { event: "source_added", source: id, kind: p.kind, user });
    this.enqueue(id, user, true);
    return this.view(src, user);
  }

  /** §3.1: a GitHub source is about the repo entity with the same repo key, when one exists in the space or above. */
  private aboutFor(kind: string, config: Record<string, unknown>, space: string, user: string): string[] {
    if (kind !== "github" || typeof config.repo !== "string") return [];
    const a = this.access(user);
    const key = `github.com/${config.repo}`.toLowerCase();
    const chain = new Set(a.chain(space));
    const hit = this.cf.store.entities([...chain]).find((e) => e.type === "repo" && [e.slug ?? "", e.label, ...(e.aliases ?? [])].some((v) => v.toLowerCase().replace(/^https?:\/\//, "").replace(/\.git$/, "") === key));
    return hit ? [hit.id] : [];
  }

  /** Changes a source: name, config, schedule or credential (owners), or pauses and resumes it (editors and owners). */
  async update(user: string, id: string, input: SourceInput): Promise<SourceView> {
    const onlyState = Object.keys(input).every((k) => k === "state");
    let src = this.sourceFor(user, id, onlyState ? "editor" : "owner");
    const p = this.profiles.get(src.kind);
    if (!p) throw new CFError("unsupported", "This kind of source isn't available on this server.");
    const now = nowIso();
    let { config, schedule, name, credential, propose } = src;
    if (input.propose !== undefined) {
      if (!["off", "manual", "on_change"].includes(input.propose)) throw new CFError("invalid_input", "propose is off, manual or on_change");
      if (input.propose === "on_change" && !this.cf.serverProposals) throw new CFError("unsupported", "This server doesn't draft memories from documents. Ask your AI tool to do it with the propose_from_knowledge prompt.");
      propose = input.propose;
    }
    if (!onlyState) {
      if (input.config) {
        const exclude = input.config.exclude ?? src.config.exclude;
        config = p.config({ ...input.config, exclude });
        if (exclude !== undefined && config.exclude === undefined) config.exclude = strings(exclude, "exclude", { max: 10_000 });   // documents deleted by hand stay out
        this.guard(config);
      }
      if (input.every_minutes !== undefined) schedule = this.schedule(input.every_minutes, null);
      this.cf.hooks.beforeSource?.({ action: "change", user, space: src.space, kind: src.kind, every_minutes: "every_minutes" in schedule ? schedule.every_minutes : null });
      if (typeof input.name === "string" && input.name.trim()) name = input.name.trim().slice(0, 120);
      const secret = typeof input.secret === "string" && input.secret.trim() ? input.secret.trim() : undefined;
      if (secret && secret.length > 1000) throw new CFError("invalid_input", "That credential is too long.");
      if (!secret && credential && input.config) this.mayReuse(user, p, src, config);
      if (secret || input.config) {
        const current = secret ?? (credential ? await this.opts.credentials.get(credential.id, p.target(src.config)) : undefined);
        const checked = await this.checkUpstream(p, config, current);
        if (checked.config) config = { ...p.config(checked.config), ...(config.exclude !== undefined ? { exclude: config.exclude } : {}) };
        // The check took a while: the source may be gone, or the person or the credential's owner may have left.
        const now = this.sourceFor(user, id, "owner");
        if (!secret && now.credential?.id !== credential?.id) throw new CFError("conflict", "The source's credential changed in the meantime. Try again.");
        if (secret) {
          const cid = await this.opts.credentials.put({ source: id, owner_user: user, secret, target: p.target(config) });
          credential = now.credential;
          if (credential) await this.opts.credentials.delete(credential.id);
          credential = { id: cid, kind: p.credential?.kind ?? "api_key", account: checked.account.slice(0, 200), scopes: p.credential?.scopes ?? [], owner_user: user };
        }
      }
    }
    const resumed = input.state === "active" || (!onlyState && !!input.secret);
    if (resumed && !credential && (p.credential?.required || p.needsCredential(config)))
      throw new CFError("invalid_input", `This source has no credential any more: the person who connected it left. An owner of the space can enter their own. ${p.credential?.hint ?? ""}`.trim());
    src = this.cf.knowledge.source(id) ?? src;
    // Someone who takes over a source of a deleted account answers for its runs from now on.
    const created_by = resumed && !src.created_by ? user : src.created_by;
    const state = input.state === "paused" ? "paused" : input.state === "active" || (!onlyState && input.secret) ? "active" : src.state;
    const next = { ...src, name, config, schedule, credential, created_by, state, propose, updated_at: now,
      next_run_at: state === "active" && "every_minutes" in schedule ? (src.state !== "active" ? now : src.next_run_at ?? now) : null } as KnowledgeSource;
    this.cf.knowledge.putSource(next);
    if (input.config || input.secret) this.enqueue(id, user, true);
    return this.view(next, user);
  }

  /**
   * Whether a change of settings may go on using the saved credential (§3.4). Never for another host or repository, not
   * even for its owner: it was given for the old one. And nobody makes someone else's credential read more; leaving
   * things out is fine.
   */
  private mayReuse(user: string, p: SourceProfile, src: KnowledgeSource, config: Record<string, unknown>) {
    const c = src.credential!;
    const need = (why: string) => new CFError("invalid_input", `${why} ${p.credential?.hint ?? ""}`.trim(), { field: "secret", needs_credential: true });
    if (p.target(config) !== p.target(src.config)) throw need("This points the source somewhere else, so it needs a new credential: the saved one is only used where it was given for.");
    if (this.role(c.owner_user, src.space) !== "owner") throw need("The person whose credential this source uses is no longer an owner of the space. Enter your own credential to change it.");
    if (c.owner_user === user) return;
    const { exclude: a, ...before } = src.config, { exclude: b, ...after } = config;
    const kept = new Set(Array.isArray(b) ? b : []);
    if (!isDeepStrictEqual(before, after) || (Array.isArray(a) && a.some((x) => !kept.has(x))))
      throw need("This source reads with someone else's credential. Enter your own credential to change what it reads.");
  }

  /** Deletes a source with its documents and credential (owners; §7.5, §11.1). */
  async remove(user: string, id: string): Promise<{ documents: number; credential: boolean }> {
    const src = this.sourceFor(user, id, "owner");
    this.cf.hooks.beforeSource?.({ action: "delete", user, space: src.space, kind: src.kind });
    const documents = this.cf.knowledge.documentCount(id);
    this.queue = this.queue.filter((q) => q.id !== id);
    if (src.credential) await this.opts.credentials.delete(src.credential.id);
    this.cf.knowledge.deleteSource(id, user);
    log("INFO", "source removed", { event: "source_removed", source: id, kind: src.kind, user });
    return { documents, credential: !!src.credential };
  }

  /** Asks for a run now (editors and owners). Resolves when it is queued; `wait` resolves with the run report. */
  syncNow(user: string, id: string, opts: { wait?: boolean } = {}): Promise<RunReport | undefined> | undefined {
    const src = this.sourceFor(user, id, "editor");
    if (src.state === "disabled") throw new CFError("conflict", "This source is turned off. Turn it on first.");
    this.cf.hooks.beforeSource?.({ action: "run", user, space: src.space, kind: src.kind });
    this.cf.beforeStore({ kind: "knowledge", user, bytes: 0 });
    return this.enqueue(id, user, true, opts.wait);
  }

  private enqueue(id: string, by: string, manual: boolean, wait?: boolean): Promise<RunReport | undefined> | undefined {
    const p = wait ? new Promise<RunReport | undefined>((resolve) => { this.waiters.set(id, [...(this.waiters.get(id) ?? []), resolve]); }) : undefined;
    if (!this.queue.some((q) => q.id === id)) {
      if (manual) this.queue.unshift({ id, by, manual }); else this.queue.push({ id, by, manual });
    }
    this.pump();
    return p;
  }

  private pump() {
    const max = Math.max(1, this.opts.concurrency ?? 1);
    while (this.active < max) {
      const i = this.queue.findIndex((q) => !this.cf.knowledge.isRunning(q.id));
      if (i === -1) return;
      const [job] = this.queue.splice(i, 1);
      this.active++;
      void this.run(job.id, job.by, job.manual)
        .catch((e) => { log("ERROR", "source run crashed", { event: "source_run", source: job.id, error: (e as Error).name }); return undefined; })
        .then((r) => {
          this.active--;
          for (const w of this.waiters.get(job.id) ?? []) w(r);
          this.waiters.delete(job.id);
          this.pump();
        });
    }
  }

  /** Waits until nothing is queued or running (tests, CLI, shutdown). */
  async idle(): Promise<void> {
    while (this.active || this.queue.length) await new Promise((r) => setTimeout(r, 10));
  }

  /** Starts the scheduler. The timer doesn't keep the process alive. */
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), (this.opts.tickSeconds ?? 60) * 1000);
    this.timer.unref();
    setTimeout(() => this.tick(), 5000).unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; this.queue = []; }

  /** Queues every active source whose next run is due. */
  tick(now = Date.now()) {
    // On a nearly full disk, wait: a run that can store nothing would count as a failure and stop the source.
    try { checkDisk(this.cf.store.db, this.cf.storage); } catch { return; }
    const rows = this.cf.store.db.prepare("SELECT json FROM kn_sources WHERE kind != 'upload'").all() as { json: string }[];
    for (const r of rows) {
      const s = JSON.parse(r.json) as KnowledgeSource;
      if (s.state !== "active" || !("every_minutes" in s.schedule) || !this.profiles.has(s.kind)) continue;
      if (s.next_run_at && Date.parse(s.next_run_at) > now) continue;
      this.enqueue(s.id, s.credential?.owner_user ?? s.created_by, false);
    }
  }

  /** One run of a source (§7.2), with its state, cursor and schedule updated after. */
  private async run(id: string, by: string, manual: boolean): Promise<RunReport | undefined> {
    const k = this.cf.knowledge;
    const src = k.source(id);
    if (!src || src.kind === "upload") return undefined;
    const p = this.profiles.get(src.kind);
    if (!p || src.state === "disabled" || (!manual && src.state !== "active")) return undefined;
    const owner = src.credential?.owner_user ?? src.created_by;
    const fail = (code: string, message: string, state?: KnowledgeSource["state"]) => this.record(src, { code, message }, state);

    // §3.4: the credential is used only while its owner may manage the source's space.
    if (src.credential && this.role(src.credential.owner_user, src.space) !== "owner")
      return fail("credential_owner_left", OWNER_LEFT, "paused");
    if (!owner || (!src.credential && (p.credential?.required || p.needsCredential(src.config)))) return fail("credential_owner_left", OWNER_LEFT, "paused");
    try {
      this.cf.hooks.beforeSource?.({ action: "run", user: owner, space: src.space, kind: src.kind, scheduled: !manual });
    } catch (e) {
      if (e instanceof CFError) return fail(e.code, e.message);
      throw e;
    }
    const abort = new AbortController();                             // from here on, deleting the owner's account stops it
    this.running.set(id, abort);
    try { return await this.read(src, p, owner, abort); } finally { this.running.delete(id); }
  }

  private async read(src: KnowledgeSource, p: SourceProfile, owner: string, abort: AbortController): Promise<RunReport> {
    const k = this.cf.knowledge, id = src.id;
    const fail = (code: string, message: string, state?: KnowledgeSource["state"]) => this.record(src, { code, message }, state);
    let secret: string | undefined;
    if (src.credential) {
      secret = await this.opts.credentials.get(src.credential.id, p.target(src.config));
      if (abort.signal.reason === OWNER_LEFT) return fail("credential_owner_left", OWNER_LEFT, "paused");
      if (!secret) return fail("source_auth", "The saved credential can't be read any more (the server key changed, or it was removed). Reconnect the source.", "error");
    }

    const env = (k.cursor(id) ?? {}) as { p?: unknown; full_at?: string };
    const full = !env.full_at || p.fullEveryDays === 0 || Date.now() - Date.parse(env.full_at) >= p.fullEveryDays * 86_400_000;
    const timer = setTimeout(() => abort.abort(), (this.opts.maxRunMinutes ?? 20) * 60_000);
    timer.unref();
    let committed: unknown, didCommit = false, complete = false;
    const incomplete: RunReport["errors"] = [];
    const exclude = new Set(Array.isArray(src.config.exclude) ? (src.config.exclude as unknown[]).filter((x): x is string => typeof x === "string") : []);
    const ctx: RunContext = {
      source: id, config: src.config, secret, cursor: env.p ?? null, full, fetch: this.fetchFor(p), signal: abort.signal,
      known: (item) => k.version(id, item), stored: () => k.versions(id),
      commit: (c) => { committed = c; didCommit = true; },
      incomplete: (e) => { incomplete.push({ ...e, item_id: null }); },
      maxItemBytes: k.limits.max_original_bytes,
    };
    async function* items(): AsyncGenerator<UpstreamItem> {
      for await (const item of p!.run(ctx)) {
        if (abort.signal.reason === OWNER_LEFT) throw new SourceError("credential_owner_left", OWNER_LEFT);
        if (!exclude.has(item.item_id)) yield item;
      }
      complete = true;
    }
    let report: RunReport;
    try {
      report = await k.sync(id, items(), { by: owner, fullListing: () => full && complete && !incomplete.length, errors: incomplete });
    } finally { clearTimeout(timer); }
    // The account whose credential this run used was deleted meanwhile: the source stays paused, saying why.
    if (abort.signal.reason === OWNER_LEFT) { k.ownerLeft(id); return report; }
    if (complete && didCommit) k.setCursor(id, { p: committed, full_at: full && !incomplete.length ? report.finished_at : env.full_at });
    this.afterRun(id, report);
    if (report.counts.added || report.counts.updated) this.cf.semantic?.kick();      // embed new passages soon, when semantic search is on
    log(report.outcome === "failed" ? "WARNING" : "INFO", "source run", { event: "source_run", source: id, kind: src.kind, outcome: report.outcome, full: report.full_listing,
      ...report.counts, ...(report.errors[0] ? { error: report.errors[0].code } : {}) });
    return report;
  }

  /** A run that couldn't start: a failed report with one error. */
  private record(src: KnowledgeSource, err: { code: string; message: string }, state?: KnowledgeSource["state"]): RunReport {
    const now = nowIso();
    const report: RunReport = { source: src.id, started_at: now, finished_at: now, full_listing: false, outcome: "failed",
      counts: { added: 0, updated: 0, unchanged: 0, removed: 0, failed: 0, skipped: 0 }, documents: [], errors: [{ ...err, item_id: null }] };
    const { documents: _d, ...last } = report;
    this.cf.store.tx(() => {
      this.cf.store.db.prepare("INSERT INTO kn_runs (source, started_at, json) VALUES (?, ?, ?)").run(src.id, now, JSON.stringify(report));
      const cur = this.cf.knowledge.source(src.id) ?? src;
      this.cf.knowledge.putSource({ ...cur, last_run: last, updated_at: now });
    });
    this.afterRun(src.id, report, state);
    log("WARNING", "source run", { event: "source_run", source: src.id, kind: src.kind, outcome: "failed", error: err.code });
    return report;
  }

  /** §7.4: error after source_auth or not_found, or three failed runs in a row; back to active after a good run. */
  private afterRun(id: string, report: RunReport, forced?: KnowledgeSource["state"]) {
    const k = this.cf.knowledge;
    const src = k.source(id);
    if (!src) return;
    let state = src.state;
    if (forced) state = forced;
    else if (state === "paused") { /* a run by hand doesn't change that */ }
    else if (report.outcome === "failed") {
      const lastThree = k.runs(id).slice(0, 3);
      if (report.errors.some((e) => STOP_CODES.has(e.code)) || (lastThree.length === 3 && lastThree.every((r) => r.outcome === "failed"))) state = "error";
    } else if (state === "error") state = "active";
    const every = "every_minutes" in src.schedule ? src.schedule.every_minutes : null;
    const next = state === "active" && every ? new Date(Date.now() + every * 60_000).toISOString() : null;
    k.putSource({ ...src, state, next_run_at: next });
    if (state === "error" && src.state !== "error") log("WARNING", "source stopped", { event: "source_error", source: id, kind: src.kind, error: report.errors[0]?.code ?? "failed_runs" });
  }
}

export const SCHEDULE_CHOICES = SCHEDULES;

/**
 * Turns on sources with the default credential store when the server key is set (CF_SOURCES_KEY or
 * CF_SOURCES_KEY_FILE). Returns undefined, leaving sources off, when it isn't (Knowledge Library §3.4: no key, no
 * credentials). Throws when a key is set but invalid.
 */
export function sourcesFromEnv(cf: CF, extra: Partial<SourcesOptions> = {}, env: NodeJS.ProcessEnv = process.env): Sources | undefined {
  const key = sourcesKeyFromEnv(env);
  if (!key) return undefined;
  const privateHosts = extra.privateHosts ?? /^(1|true|yes)$/i.test(env.CF_SOURCES_PRIVATE_HOSTS ?? "");
  return cf.enableSources({ ...extra, privateHosts, credentials: extra.credentials ?? new EncryptedCredentialStore(cf.store.db, key) });
}
