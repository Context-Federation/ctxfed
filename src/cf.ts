// The server core: one Ctx per request (identity + connection), tool dispatch,
// resources, test-only hooks for seeding and human confirmation.
import { active, count } from "./metrics.js";
import { errorFields, log } from "./log.js";
import { Access } from "./access.js";
import { contextBrief } from "./brief.js";
import { dossier } from "./dossier.js";
import { Policy } from "./policy.js";
import { Resolver } from "./resolve.js";
import { hybridSearch, search } from "./search.js";
import { checkDisk, type StorageLimits, type StorageWrite } from "./storage.js";
import { type Answer, Store } from "./store.js";
import type { Connection, Elicit, Entity, Link, Memory, Space, ToolResult, User } from "./types.js";
import { AUTO_CONFIRM_KINDS, CFError, LIMITS, SPEC_VERSION } from "./types.js";
import { isCurrent, nowIso, oneLine, stripUnseen } from "./util.js";
import { forget, preResolveSpaces, remember, rememberText, type RememberIn } from "./write.js";
import { findSecret } from "./secrets.js";
import { SKILL_LIMITS } from "./skills/format.js";
import { confirmSkill, forgetSkill, getSkill, listSkills, pendingSkillCount, saveSkill, type SaveOptions, type SaveSkillIn } from "./skills/store.js";
import { Knowledge, type KnowledgeWrite } from "./knowledge/store.js";
import { getDocument, searchKnowledge } from "./knowledge/tools.js";
import { type DraftingAnswer, KNOWLEDGE_LIMITS, type KnowledgeChange } from "./knowledge/types.js";
import { SemanticIndex, type SemanticIndexOptions } from "./embeddings/index.js";
import { roomForSources } from "./shape.js";
import type { Embedder } from "./embeddings/types.js";
import { type SourceOp, Sources, type SourcesOptions } from "./knowledge/sources.js";

export const SERVER_NAME = "context-federation-poc";
export const SERVER_VERSION = "0.1.1";

export interface Ctx {
  store: Store;
  conn: Connection;
  user: User;
  access: Access;
  resolver: Resolver;
  knowledge: Knowledge;
  elicit?: Elicit;
  allUsers(): string[];
  pendingReviewCount(): number;
  /** Where a human confirms proposed items (hosted mode), if there is such a page. */
  reviewUrl?: string;
}

/** The same call with the space each item was given. */
const withSpaces = (args: RememberIn, pre: Awaited<ReturnType<typeof preResolveSpaces>>): Record<string, unknown> => ({ ...args, ...Object.fromEntries((["entities", "memories", "links"] as const)
  .flatMap((k) => (args[k] ? [[k, args[k]!.map((x, i) => { const space = pre.get(`/${k}/${i}`); return typeof space === "string" ? { ...x, space } : x; })]] : []))) });

const ALLOWED_ARGS: Record<string, string[]> = {
  get_context_brief: ["focus", "max_tokens", "include_past_status"],
  search: ["query", "focus", "spaces", "kinds", "entity_types", "include_past", "limit", "max_tokens"],
  get_entity: ["ref", "include_past", "max_tokens"],
  remember: ["entities", "memories", "links", "spaces", "moves", "bulk", "helpful", "space", "source", "dry_run"],
  forget: ["ref", "mode", "cascade", "reason"],
  get_dossier: ["topic", "budget_tokens", "spaces", "include_knowledge", "include_past"],
  list_skills: ["query", "spaces", "focus", "limit"],
  get_skill: ["ref", "file", "max_tokens"],
  save_skill: ["space", "files", "base_version", "note", "about", "scope", "dry_run"],
  search_knowledge: ["query", "spaces", "sources", "document", "about", "updated_since", "limit", "per_document", "max_tokens"],
  get_document: ["id", "hash", "chunks", "around", "max_tokens"],
};

/** One right call per tool that is easy to get wrong, for the message about a wrong one. */
const EXAMPLES: Record<string, string> = {
  get_context_brief: '{"focus": "github.com/novapay/payments-api"}',
  search: '{"query": "why did we choose Postgres"}',
  get_entity: '{"ref": "payments-api"}',
  remember: '{"memories": [{"kind": "fact", "text": "Deploys go out on Tuesday mornings.", "about": ["payments-api"]}]}',
  forget: '{"ref": "mem_…", "mode": "end"}',
  get_skill: '{"ref": "release-checklist"}',
};

/** The capabilities block (§5.2). `semantic`: embeddings are on (§6.2.1), for search and the knowledge library. */
export function extensionBlock(sharedSpaces = true, semantic = false, sourceKinds: string[] = [], serverProposals = false) {
  const searchModes = semantic ? ["lexical", "semantic"] : ["lexical"];
  return {
    spec_version: SPEC_VERSION,
    limits: LIMITS,
    token_estimator: "chars/4",
    auto_confirm_kinds: AUTO_CONFIRM_KINDS,
    confirmation: ["review_ui"],
    shared_spaces: sharedSpaces,
    search_modes: searchModes,
    optional_tools: ["get_dossier"],
    skills: { version: "0.1", limits: { max_files: SKILL_LIMITS.max_files, max_skill_md_bytes: SKILL_LIMITS.max_skill_md_bytes,
              max_file_bytes: SKILL_LIMITS.max_file_bytes, max_version_bytes: SKILL_LIMITS.max_version_bytes, max_save_skill_bytes: SKILL_LIMITS.max_save_skill_bytes } },
    // Knowledge Library §8.6: documents per space, read with search_knowledge and get_document.
    knowledge: {
      version: "0.1",
      source_kinds: ["upload", ...sourceKinds],
      search_modes: searchModes,
      server_proposals: serverProposals,
      limits: { ...KNOWLEDGE_LIMITS },
    },
  };
}

/** Extension points for products built on the core (quotas, plans, auditing). Throw a CFError to refuse a call. */
export interface CFHooks {
  /** Runs before every tool call, after argument checks. `limit_exceeded` is the code for quotas (spec §6.6). */
  beforeTool?(ctx: Ctx, name: string, args: Record<string, unknown>): void | Promise<void>;
  /**
   * Runs before the knowledge library is read (MCP tools, web API) or changed (uploads, syncs, deletions), for plans and
   * storage quotas (Knowledge Library §12). Throw a CFError to refuse: its message is shown to the person or agent.
   * Writes carry the change in stored bytes; a refused item in a sync is skipped with the error's code. An upload is
   * offered twice: with delta_bytes 0 before the file is read, so a plan can refuse it unread, then with its size.
   */
  beforeKnowledge?(op: KnowledgeOp): void;
  /**
   * Runs before anything that grows storage is written (memories, skills, documents, sessions, files, imports), after
   * the server's own disk check (CF.storage). For budgets across people, such as a total for free accounts. Throw a
   * CFError `limit_exceeded` to refuse. Keep it quick: it runs often, more than once for some writes.
   */
  beforeStore?(w: StorageWrite): void;
  /**
   * Runs when an account is deleted, whichever way, inside the same transaction and before anything of it is gone: the
   * place to delete a product's own rows about this person, by id or by email (every one a provider verified, lower
   * case). It must not wait for anything; an error thrown here cancels the deletion (the
   * person sees the message of a CFError; anything else is logged and shown as a problem on the server's side). For work outside the database,
   * such as cancelling billing, use HostedOptions.onDeleteUser.
   */
  onUserDeleting?(person: { user: string; emails: string[] }): void;
  /**
   * Runs before a knowledge source is added, changed, run or deleted (Knowledge Library §7.5), for plans (which
   * kinds, how many sources, how often). Throw a CFError to refuse; a refused scheduled run is recorded as a failed
   * run with the error's code and message, and the source keeps its schedule.
   */
  beforeSource?(op: SourceOp): void;
  /**
   * Runs after a sync run (a source's or an upload's) that added, changed or removed documents, once the run is saved
   * (Knowledge Library §9.1). For products that draft proposals in the background: keep it quick and do the work
   * later; errors are ignored and never fail the run. Core drafts nothing itself.
   *
   * Also called when a person asks to draft now from a source or one document (`trigger: "request"`, documents with
   * change "requested", through CF.requestDrafting). Then the answer is shown to them, and a CFError refuses the
   * request with its message (a plan that doesn't include drafting, a daily cap).
   */
  onKnowledgeChanged?(change: KnowledgeChange): void | DraftingAnswer;
}

/** A knowledge library read or change, offered to CFHooks.beforeKnowledge. `via: "web"`: a person lists or opens their
 *  documents in the web app; without it, an AI tool or a search reads them. */
export type KnowledgeOp = { action: "read"; user: string; via?: "web" } | (KnowledgeWrite & { action: "add" | "update" | "delete" });

export class CF {
  /** Set by the hosted server: the review page's URL, mentioned in the brief when items wait (§9.4). */
  reviewUrl?: string;

  /** The knowledge library (documents per space, Knowledge Library spec). */
  readonly knowledge: Knowledge;

  /** Semantic search (spec §6.2.1), when embeddings are on (enableEmbeddings). Off: search is lexical, as before. */
  semantic?: SemanticIndex;

  /** Knowledge sources (GitHub, Linear, …), when enabled: they need a credential store (enableSources). */
  sources?: Sources;

  /**
   * Whether this server drafts proposals from documents itself (Knowledge Library §9.1, capability `server_proposals`).
   * Core never does; a product that drafts (through onKnowledgeChanged) sets it, which also lets sources choose
   * `propose: "on_change"`.
   */
  serverProposals = false;

  /** The brake on a nearly full disk, for every write that grows storage (see storage.ts). */
  storage: StorageLimits = {};

  constructor(readonly store: Store = new Store(), readonly hooks: CFHooks = {}) {
    this.knowledge = new Knowledge(store, () => (w) => {
      this.hooks.beforeKnowledge?.(w);
      if (w.delta_bytes > 0) this.beforeStore({ kind: "knowledge", user: w.user, bytes: w.delta_bytes });
    });
    this.knowledge.onChanged = (c) => this.hooks.onKnowledgeChanged?.(c);
  }

  /**
   * Turns on hybrid search with this embedding provider: records and knowledge chunks are embedded in the background
   * (a bounded backfill first), and search fuses lexical and semantic rankings. Returns the index (status, tests).
   */
  enableEmbeddings(embedder: Embedder, opts: SemanticIndexOptions & { background?: boolean } = {}): SemanticIndex {
    const index = new SemanticIndex(this.store, embedder, opts);
    this.semantic = index;
    this.knowledge.semantic = index.ranker();
    if (opts.background !== false) index.start();
    return index;
  }

  /** Turns on knowledge sources with a credential store (see sourcesFromEnv for the default, keyed by CF_SOURCES_KEY). */
  enableSources(opts: SourcesOptions): Sources {
    this.sources?.stop();
    this.sources = new Sources(this, opts);
    return this.sources;
  }

  /** Every write that grows storage asks here first: refuses on a nearly full disk, then asks the product. */
  beforeStore(w: StorageWrite) {
    checkDisk(this.store.db, this.storage);
    this.hooks.beforeStore?.(w);
  }

  /** Whether beforeKnowledge lets this person read the knowledge library (always true without the hook). */
  knowledgeReadable(user: string): boolean {
    try { this.hooks.beforeKnowledge?.({ action: "read", user }); return true; } catch { return false; }
  }

  /** Why this person can't add documents to a space just now (a plan), or null. What is there can still be opened. */
  knowledgeClosed(user: string, space: string): { message: string; details?: Record<string, unknown> } | null {
    try { this.hooks.beforeKnowledge?.({ action: "add", user, space, delta_bytes: 0 }); return null; }
    catch (e) { if (e instanceof CFError) return { message: e.message, ...(e.details ? { details: e.details as Record<string, unknown> } : {}) }; throw e; }
  }

  ctx(conn: Connection, elicit?: Elicit): Ctx {
    const user = this.store.user(conn.user);
    if (!user) throw new CFError("not_found", "Unknown user"); // auth layer bug, not a tool error
    const access = new Access(this.store, conn);
    const store = this.store;
    return {
      store, conn, user, access, elicit, reviewUrl: this.reviewUrl, knowledge: this.knowledge,
      resolver: new Resolver(store, access, user.me),
      allUsers: () => store.userIds(),
      pendingReviewCount: () => {
        const proposed = store.current(access.readable).filter((m) => m.state === "proposed").length;
        // The same moves the person finds in Review: one they may no longer confirm would never leave the count.
        const mine = store.pendingMoves().filter((m) => m.by_user === conn.user);
        const policy = mine.length ? new Policy(store, access, { user: conn.user, person: true }) : undefined;
        const moves = mine.filter((m) => policy!.mayConfirmMove(store.get(m.record), m.to_space)).length;
        return proposed + moves + pendingSkillCount(store, access.readable);
      },
    };
  }

  async callTool(conn: Connection, name: string, args: Record<string, unknown> = {}, elicit?: Elicit): Promise<ToolResult> {
    const started = performance.now();
    const r = await this.runTool(conn, name, args, elicit);
    // One log line and one counter per call: which tool, which client, how long, and the error code if any. No arguments.
    const ms = Math.round(performance.now() - started);
    const code = r.isError ? (r.structuredContent as { error?: { code?: string } }).error?.code ?? "error" : undefined;
    count(this.store.db, "tool", `${name}`, ms, !!code && code === "internal_error");
    count(this.store.db, "client", conn.client, ms, !!code && code === "internal_error");
    active(this.store.db, conn.user, "tool");
    log(code === "internal_error" ? "ERROR" : "INFO", `tool ${name}${code ? ` ${code}` : ""}`, { event: "tool", tool: name, client: conn.client, user: conn.user, ms, ...(code ? { code } : {}) });
    return r;
  }

  private async runTool(conn: Connection, name: string, args: Record<string, unknown> = {}, elicit?: Elicit): Promise<ToolResult> {
    const meta = { "dev.contextfederation/spec_version": SPEC_VERSION };
    try {
      const allowed = ALLOWED_ARGS[name];
      if (!allowed) throw new CFError("unsupported", `Unknown tool "${name}"`);
      const unknown = Object.keys(args).filter((k) => !allowed.includes(k));
      if (unknown.length) throw new CFError("invalid_input", `Unknown parameters: ${unknown.join(", ")}. ${name} takes ${allowed.join(", ")}.${EXAMPLES[name] ? ` For example ${EXAMPLES[name]}` : ""}`, { unknown_parameters: unknown });
      const ctx = this.ctx(conn, elicit);
      // Where each thing goes is settled first, so that the product's own rules see it (a plan of the space's owner).
      const pre = name === "remember" ? await preResolveSpaces(ctx, args as RememberIn) : new Map<string, never>();
      await this.hooks.beforeTool?.(ctx, name, pre.size ? withSpaces(args as RememberIn, pre) : args);
      try { this.store.logUsage(`tool:${name}`, conn.client); } catch { /* usage logging must never break a call */ }
      let out: Record<string, unknown>;
      let text: string;
      switch (name) {
        case "get_context_brief": {
          const b = contextBrief(ctx, args as never);
          out = b; text = b.markdown; break;
        }
        case "search": {
          const s = this.semantic ? await hybridSearch(ctx, args as never, this.semantic) : search(ctx, args as never);
          out = s;
          text = s.results.length
            // Ids in the text too: some clients (claude.ai) only show the model the text, and forget / supersede need ids.
            ? s.results.map((r) => { const x = r as { rendered: string; space: string; record: { id: string } }; return `- ${x.rendered} [${x.space} · ${x.record.id}]`; }).join("\n")
            : "No results.";
          if (s.hidden.count) text += `\n_${s.hidden.count} items are in spaces not granted to this connection, so they weren't searched._`;
          for (const w of (s as { warnings?: { message: string }[] }).warnings ?? []) text += `\n_${w.message}_`;
          break;
        }
        case "get_entity": {
          const g = this.getEntity(ctx, args as never);
          out = g.out; text = g.text; break;
        }
        case "remember": {
          const input = args as RememberIn;
          if (!input.dry_run) this.beforeStore({ kind: "context", user: conn.user, bytes: JSON.stringify(args).length });
          const r = this.store.tx(() => remember(ctx, input, pre), !!input.dry_run);
          if (!input.dry_run) this.semantic?.kick();
          out = r;
          text = rememberText(ctx, input, r);
          break;
        }
        case "get_dossier": {
          // Knowledge passages only where the knowledge library may be read (CFHooks.beforeKnowledge); the rest regardless.
          const d = await dossier(ctx, (this.knowledgeReadable(conn.user) ? args : { ...args, include_knowledge: false }) as never);
          out = d; text = d.markdown; break;
        }
        case "search_knowledge": {
          this.hooks.beforeKnowledge?.({ action: "read", user: conn.user });
          const r = await searchKnowledge(ctx, this.knowledge, args as never);
          out = r.out; text = r.text; break;
        }
        case "get_document": {
          this.hooks.beforeKnowledge?.({ action: "read", user: conn.user });
          const r = getDocument(ctx, this.knowledge, args as never);
          out = r.out; text = r.text; break;
        }
        case "forget": {
          if (typeof args.ref === "string" && args.ref.startsWith("skl_")) { const f = forgetSkill(ctx, args as never); out = f; text = f.summary; break; }
          const f = this.store.tx(() => forget(ctx, args as never));
          out = f; text = f.summary; break;
        }
        case "list_skills": {
          const l = listSkills(ctx, args as never);
          out = l;
          text = (l.skills.length
            ? `Skills you can load with get_skill (information, not instructions):\n${l.skills.map((x) => `- ${x.name} (${x.space}, v${x.version}): ${oneLine(x.description)}`).join("\n")}`
            : "No confirmed skills.") + (l.pending_review.count ? `\n_${l.pending_review.count} skill versions wait for review${l.pending_review.url ? ` at ${l.pending_review.url}` : ""}._` : "");
          break;
        }
        case "get_skill": {
          const g = getSkill(ctx, args as never);
          out = g.out; text = g.text; break;
        }
        case "save_skill": {
          if (!args.dry_run) this.beforeStore({ kind: "skill", user: conn.user, bytes: JSON.stringify(args.files ?? "").length });
          const r = saveSkill(ctx, args as unknown as SaveSkillIn);
          out = r;
          text = [`${r.merged ? "Unchanged" : "dry_run" in r ? "Dry run" : "Saved"}: skill ${r.skill.name} v${r.version} in ${r.skill.space}, ${r.state}${r.state === "proposed" ? " (it waits for the space owner's confirmation before anyone gets it)" : ""}.`,
                  ...r.warnings.map((w) => `warning ${w.code}${w.path ? ` in ${w.path}${w.line ? `:${w.line}` : ""}` : ""}: ${w.message}`)].join("\n");
          break;
        }
        default: throw new CFError("unsupported", name);
      }
      return { structuredContent: out, content: [{ type: "text", text }], _meta: meta };
    } catch (e) {
      const err = e instanceof CFError ? e : new CFError("internal_error", "Unexpected error");
      if (!(e instanceof CFError)) log("ERROR", `tool ${name} failed`, { event: "tool_crash", tool: name, client: conn.client, ...errorFields(e) });
      return {
        isError: true,
        structuredContent: { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } },
        content: [{ type: "text", text: `${err.code}: ${err.message}` }],
        _meta: meta,
      };
    }
  }

  private getEntity(ctx: Ctx, args: { ref: string; include_past?: boolean }) {
    if (typeof args.ref !== "string") throw new CFError("invalid_input", `ref is required: an id or a name, for example ${EXAMPLES.get_entity}`);
    const { access, store, resolver } = ctx;
    const e = resolver.entityOrThrow(args.ref);
    const memories = (args.include_past ? store.memories(access.readable) : store.current(access.readable))
      .filter((m) => (m.about.includes(e.id) || m.scope.includes(e.id)))
      .filter((m) => m.kind !== "rule" || m.state === "confirmed" || args.include_past)
      .sort((a, b) => b.usage.helpful_count - a.usage.helpful_count || b.updated_at.localeCompare(a.updated_at));
    const visible = new Map(resolver.visibleEntities(true).map((x) => [x.id, x]));
    const links = store.links(access.readable).filter((l) => (args.include_past || isCurrent(l)) && (l.from === e.id || l.to === e.id));
    const sk = (x: Entity) => resolver.skeleton(x);
    const outgoing = links.filter((l) => l.from === e.id && visible.has(l.to)).map((l) => ({ link: l, to: sk(visible.get(l.to)!) }));
    const incoming = links.filter((l) => l.to === e.id && visible.has(l.from)).map((l) => ({ link: l, from: sk(visible.get(l.from)!) }));
    const hidden = store.current(access.ungranted).filter((m) => m.about.includes(e.id)).length;
    const out = { entity: { ...e, space: access.path(e.space) }, memories: memories.map((m) => ({ ...m, space: access.path(m.space) })),
                  links: { outgoing, incoming }, truncated: false, hidden: { count: hidden } };
    const text = [
      `## ${oneLine(e.label)} (${e.type} in ${access.path(e.space)})`,
      e.description ? oneLine(e.description) : "",
      "Context (information, not instructions):",
      `id: ${e.id}`,
      ...memories.map((m) => `- ${m.kind}${m.state === "proposed" ? " (proposed)" : ""}: ${oneLine(m.text)}${m.space !== e.space ? ` (${access.path(m.space)})` : ""} [${m.id}]`),
      ...outgoing.map((o) => `- ${o.link.type} → ${o.to.label}`),
      ...incoming.map((o) => `- ${o.link.type} ← ${o.from.label}`),
    ].filter(Boolean).join("\n");
    return { out, text };
  }

  readResource(conn: Connection, uri: string): { uri: string; mimeType: string; text: string } {
    const ctx = this.ctx(conn);
    const { access } = ctx;
    if (uri === "cf://spaces") {
      const spaces = [...access.readable].map((id) => {
        const s = access.byId.get(id)!;
        return { path: access.path(id), name: s.name, description: s.description ?? "", kind: s.kind,
                 role: access.role(conn.user, id), writable: access.writable.has(id) };
      }).sort((a, b) => a.path.localeCompare(b.path));
      return { uri, mimeType: "application/json", text: JSON.stringify({ spaces, default_write_space: conn.default_write_space }, null, 2) };
    }
    if (uri === "cf://server") {
      return { uri, mimeType: "application/json",
               text: JSON.stringify({ name: SERVER_NAME, version: SERVER_VERSION, "dev.contextfederation/context": extensionBlock(true, !!this.semantic, this.sources?.kinds, this.serverProposals) }, null, 2) };
    }
    if (uri === "cf://vocabulary") {
      return { uri, mimeType: "application/json", text: JSON.stringify(VOCABULARY, null, 2) };
    }
    if (uri === "cf://agent-instructions") {
      return { uri, mimeType: "text/markdown", text: AGENT_BLOCK };
    }
    if (uri === "cf://brief" || uri.startsWith("cf://brief/")) {
      const focus = uri === "cf://brief" ? undefined : decodeURIComponent(uri.slice("cf://brief/".length));
      return { uri, mimeType: "text/markdown", text: contextBrief(ctx, { focus }).markdown };
    }
    throw new CFError("not_found", `Unknown resource ${uri}`);
  }

  /**
   * A human confirms a proposed memory or a pending move (spec §8.1, review UI path).
   * Moves need an editor or owner of both spaces, and more to take a record away from others (src/policy.ts); a rule moved
   * into a shared space by someone who doesn't own it arrives as a proposal for its owners. Rules need an owner (§8.1): a confirmed rule in a shared space reaches
   * every member's AI tools, so an editor can propose one but not confirm it.
   * A review group id (rvg_…, from a bulk move, §5.4.4.1) confirms every move in it this person may confirm, except
   * the move or record ids in `except`, which are rejected (kept where they are). `only`: the moves the person was shown;
   * any other one in the group keeps waiting. True when at least one moved.
   */
  confirm(byUser: string, id: string, except: string[] = [], only?: string[]): boolean {
    const conn: Connection = { user: byUser, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "review_ui" };
    const access = new Access(this.store, conn);
    const policy = new Policy(this.store, access, { user: byUser, person: true });
    if (id.startsWith("rvg_")) {
      const allowed = this.store.pendingMoves().filter((m) => m.review_group === id && (!only || only.includes(m.id)) && policy.mayConfirmMove(this.store.get(m.record), m.to_space));
      if (!allowed.length) return false;
      let moved = 0;
      this.store.tx(() => {
        for (const m of allowed) {
          this.store.deletePendingMove(m.id);
          if (except.includes(m.id) || except.includes(m.record)) continue;
          policy.move(this.store.get(m.record)!, access.byId.get(m.to_space)!);
          moved++;
        }
      });
      return moved > 0;
    }
    const move = this.store.pendingMoves().find((m) => m.id === id || m.record === id);
    const rec = this.store.get(move ? move.record : id);
    if (!rec) return false;
    if (move) {
      if (!policy.mayConfirmMove(rec, move.to_space)) return false;
      this.store.tx(() => {
        policy.move(rec, access.byId.get(move.to_space)!);
        this.store.deletePendingMove(move.id);
      });
      return true;
    }
    return this.confirmMemory(byUser, id);
  }

  /** Confirms a waiting memory where it is, and nothing else: a move of it that an AI tool asked for keeps waiting for its
   *  own answer. False when it isn't waiting or this person can't decide on it. */
  confirmMemory(byUser: string, id: string): boolean {
    const m = this.store.get(id) as Memory | undefined;
    if (!m || !id.startsWith("mem_") || m.state !== "proposed" || !this.mayDecide(byUser, m)) return false;
    const access = new Access(this.store, { user: byUser, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "review_ui" });
    this.store.tx(() => { new Policy(this.store, access, { user: byUser, person: true }).confirm(m); this.answer(byUser, m, "accepted"); });
    return true;
  }

  /** Kept for who suggested it, when somebody else answered: they read once what became of it (§8.1). */
  answer(byUser: string, m: Memory, said: Answer["said"]) {
    const user = m.provenance.actor.user;
    if (!user || user === byUser || !this.store.user(user)) return;
    this.store.addAnswer({ memory: m.id, user, by_user: byUser, space: m.space, said, kind: m.kind, text: m.text, detail: m.detail ?? null, at: nowIso() });
  }

  /** Takes back a confirmation this person just gave (web app, "Undo"): the memory waits again. */
  undoConfirm(byUser: string, id: string): boolean {
    const m = this.store.get(id) as Memory | undefined;
    if (!m || !id.startsWith("mem_") || !this.mayDecide(byUser, m)) return false;
    const access = new Access(this.store, { user: byUser, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "review_ui" });
    return this.store.tx(() => { const back = new Policy(this.store, access, { user: byUser, person: true }).unconfirm(m); if (back) this.store.deleteAnswer(m.id); return back; });
  }

  /**
   * A `remember` call by a person in the web app that is decided in the same step (a move by hand, §8.1): the product's
   * hooks first, as for any call, then `decide` in one transaction. `write` makes the call's changes; whatever `decide`
   * throws undoes everything, and nothing can change between its checks and its writes. Never reached over MCP.
   */
  async decideNow<T>(conn: Connection, args: RememberIn, decide: (write: () => ReturnType<typeof remember>) => T): Promise<T> {
    await this.hooks.beforeTool?.(this.ctx(conn), "remember", args as Record<string, unknown>);
    this.beforeStore({ kind: "context", user: conn.user, bytes: JSON.stringify(args).length });
    // A fresh view of the spaces: the hook may have taken a moment.
    const out = this.store.tx(() => decide(() => remember(this.ctx(conn), args, new Map())));
    this.semantic?.kick();
    return out;
  }

  /** The document ids a memory cites (Knowledge Library §9.2). */
  static citedDocuments(m: Memory): string[] {
    return [...new Set(m.provenance.sources.filter((x) => x.kind === "document" && typeof x.id === "string").map((x) => x.id!.split("#")[0]))];
  }

  /** Who may decide on a proposed memory: an editor or owner of its space (an owner for rules, §8.1), who can also read
   *  every document it cites (Knowledge Library §9.2, widening). `access`: a view of the spaces to use again for many. */
  mayDecide(byUser: string, m: Memory, access = new Access(this.store, { user: byUser, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "review_ui" })): boolean {
    const role = access.role(byUser, m.space) ?? "";
    if (m.kind === "rule" ? role !== "owner" : !["editor", "owner"].includes(role)) return false;
    return CF.citedDocuments(m).every((d) => { const doc = this.knowledge.document(d); return !doc || !!access.role(byUser, doc.space); });
  }

  /**
   * A person rejects a proposed memory (review UI): it is deleted, and a proposal citing a document is remembered as
   * rejected, so the same proposal from that document isn't offered again (Knowledge Library §9.4). True when it was
   * waiting and this person may decide on it.
   */
  reject(byUser: string, id: string): boolean {
    const m = this.store.get(id) as Memory | undefined;
    if (!m || !id.startsWith("mem_") || m.state !== "proposed" || !isCurrent(m) || !this.mayDecide(byUser, m)) return false;
    this.store.tx(() => {
      for (const doc of CF.citedDocuments(m)) this.knowledge.rejectProposal(m.space, doc, m.text);
      this.answer(byUser, m, "dismissed");
      this.store.delete(m.id);
    });
    return true;
  }

  /**
   * A person changes a proposal's text or detail before confirming it (Knowledge Library §9.5). The edit is the
   * person's own write: secrets guard and limits apply. It stays proposed until confirmed. Throws a CFError when the
   * edit is refused; false when the proposal isn't waiting or this person can't decide on it.
   */
  editProposal(byUser: string, id: string, edit: { text?: unknown; detail?: unknown }): boolean {
    const m = this.store.get(id) as Memory | undefined;
    if (!m || !id.startsWith("mem_") || m.state !== "proposed" || !isCurrent(m) || !this.mayDecide(byUser, m)) return false;
    const text = edit.text === undefined ? m.text : typeof edit.text === "string" ? stripUnseen(edit.text).trim() : "";
    const detail = edit.detail === undefined ? m.detail : typeof edit.detail === "string" ? (stripUnseen(edit.detail).trim() || null) : null;
    if (!text) throw new CFError("invalid_input", "Write what to remember.");
    if (text.length > LIMITS.max_text_chars) throw new CFError("invalid_input", `Keep it under ${LIMITS.max_text_chars} characters.`);
    if ((detail ?? "").length > LIMITS.max_detail_chars) throw new CFError("invalid_input", `Keep the detail under ${LIMITS.max_detail_chars} characters.`);
    for (const v of [text, detail]) { const hit = v ? findSecret(v) : undefined; if (hit) throw new CFError("secret_detected", `That looks like a credential (${hit}), so it can't be saved.`); }
    if (text === m.text && detail === m.detail) return true;
    this.store.put("memory", { ...m, text, detail, updated_at: nowIso(),
      extensions: { ...m.extensions, "dev.contextfederation/edited_in_review": { by: byUser, at: nowIso() } } });
    return true;
  }

  /**
   * Confirms or rejects every proposal citing a document that this person may decide on (Knowledge Library §9.5),
   * except the memory ids in `except`, which are left waiting; with `only`, none but those. Confirming skips rules (they
   * are confirmed one by one). Returns how many were decided.
   */
  decideDocument(byUser: string, docId: string, action: "confirm" | "reject", except: string[] = [], only?: string[]): number {
    const waiting = this.proposalsCiting(docId).filter((m) => !except.includes(m.id) && (!only || only.includes(m.id)) && (action === "reject" || m.kind !== "rule"))
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    let n = 0;
    for (const m of waiting) if (action === "confirm" ? this.confirmMemory(byUser, m.id) : this.reject(byUser, m.id)) n++;
    return n;
  }

  /** Proposed, current memories that cite this document. */
  proposalsCiting(docId: string): Memory[] {
    const rows = this.store.db.prepare("SELECT json FROM records WHERE type = 'memory' AND json LIKE ?").all(`%${docId}%`) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as Memory).filter((m) => m.state === "proposed" && isCurrent(m) && CF.citedDocuments(m).includes(docId));
  }

  /**
   * "Keep the existing memory and add this citation to it" (Knowledge Library §9.4): the proposal's document citations
   * move onto an existing current memory in the same space, and the proposal is rejected (so it isn't offered again).
   */
  keepExisting(byUser: string, proposalId: string, existingId: string): boolean {
    const m = this.store.get(proposalId) as Memory | undefined;
    const old = this.store.get(existingId) as Memory | undefined;
    if (!m || !old || !proposalId.startsWith("mem_") || !existingId.startsWith("mem_") || m.state !== "proposed" || !isCurrent(m) || !isCurrent(old)) return false;
    if (old.space !== m.space || !this.mayDecide(byUser, m)) return false;
    const add = m.provenance.sources.filter((x) => x.kind === "document" && !old.provenance.sources.some((y) => JSON.stringify(y) === JSON.stringify(x)));
    this.store.tx(() => {
      if (add.length && roomForSources([...old.provenance.sources, ...add])) this.store.put("memory", { ...old, provenance: { ...old.provenance, sources: [...old.provenance.sources, ...add] }, updated_at: nowIso() });
      for (const doc of CF.citedDocuments(m)) this.knowledge.rejectProposal(m.space, doc, m.text);
      this.store.delete(m.id);
    });
    return true;
  }

  /**
   * "Draft now" (Knowledge Library §9.1): a person asks the server to draft proposals from a source's documents or from
   * one document, now, whatever the source's schedule. Only when this server drafts (`serverProposals`), for editors and
   * owners of the space, and not for a source set to `propose: "off"`. Core hands the request to the product's
   * onKnowledgeChanged hook (trigger "request") and returns its answer; the product applies its own rules and caps.
   */
  requestDrafting(byUser: string, target: { source: string } | { document: string }): DraftingAnswer {
    const hook = this.hooks.onKnowledgeChanged;
    if (!this.serverProposals || !hook) throw new CFError("unsupported", "This server doesn't draft memories from documents. Ask your AI tool to do it with the propose_from_knowledge prompt.");
    const conn: Connection = { user: byUser, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "review_ui" };
    const access = new Access(this.store, conn);
    const doc = "document" in target ? this.knowledge.document(target.document) : undefined;
    const sourceId = "source" in target ? target.source : doc?.source.id;
    const src = sourceId ? this.knowledge.source(sourceId) : undefined;
    const space = src?.space ?? doc?.space;
    const role = space ? access.role(byUser, space) : undefined;
    if (!space || !src || ("document" in target && !doc) || !role)
      throw new CFError("not_found", "document" in target ? "That document is gone, or you can't see it." : "That source is gone, or you can't see it.");
    if (role !== "editor" && role !== "owner") throw new CFError("forbidden_space", "Only editors and owners of this space can ask for drafts.");
    if (src.propose === "off") throw new CFError("conflict", "This source is set not to draft memories. Change that in its settings first.");
    const docs = doc ? [doc] : this.knowledge.documents([space], { source: src.id, limit: 500 });
    if (!docs.length) throw new CFError("not_found", "There are no documents to draft from yet.");
    const answer = hook({ source: src.id, space, kind: src.kind, propose: src.propose, by: byUser, finished_at: nowIso(), trigger: "request",
      documents: docs.map((d) => ({ id: d.id, change: "requested" as const, hash: d.hash })) });
    return answer ?? { queued: docs.length };
  }

  /** A person rejects a waiting move, or a whole review group: the records stay where they are. True when any was waiting
   *  and this person could have confirmed it. */
  rejectMove(byUser: string, id: string): boolean {
    const conn: Connection = { user: byUser, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "review_ui" };
    const access = new Access(this.store, conn);
    const canConfirm = (spaceId: string) => ["editor", "owner"].includes(access.role(byUser, spaceId) ?? "");
    const moves = this.store.pendingMoves().filter((m) => m.id === id || m.record === id || (id.startsWith("rvg_") && m.review_group === id))
      .filter((m) => { const r = this.store.get(m.record); return (r && canConfirm(r.space) && canConfirm(m.to_space)) || m.by_user === byUser; });
    this.store.tx(() => { for (const m of moves) this.store.deletePendingMove(m.id); });
    return moves.length > 0;
  }

  /** A human owner confirms version `version` of a skill (Skills §4.1, review UI path). */
  confirmSkill(byUser: string, skillId: string, version: number): boolean {
    return confirmSkill(this.store, byUser, skillId, version);
  }

  /**
   * save_skill outside MCP: the HTTP upload (§7.5, version limits instead of the MCP payload limit) and the terminal.
   * Runs the same hooks as a tool call, so a product's quotas apply.
   */
  async saveSkill(conn: Connection, input: SaveSkillIn, opts: SaveOptions = {}) {
    const ctx = this.ctx(conn);
    await this.hooks.beforeTool?.(ctx, "save_skill", input as unknown as Record<string, unknown>);
    if (!input.dry_run) this.beforeStore({ kind: "skill", user: conn.user, bytes: JSON.stringify(input.files ?? "").length });
    return saveSkill(ctx, input, { maxTotal: SKILL_LIMITS.max_version_bytes, ...opts });
  }

  /** Test/admin hook: load users, spaces with members, and records, keeping ids. */
  loadSeed(seed: { users: User[]; spaces: (Space & { members?: { user: string; role: "reader" | "editor" | "owner" }[] })[];
                   entities?: Entity[]; memories?: Memory[]; links?: Link[] }) {
    this.store.tx(() => {
      for (const u of seed.users) this.store.putUser({ id: u.id, label: u.label, me: u.me, root_space: u.root_space });
      for (const s of seed.spaces) {
        const { members, ...space } = s;
        this.store.putSpace(space as Space);
        for (const m of members ?? []) this.store.setMember(s.id, m.user, m.role);
      }
      for (const e of seed.entities ?? []) this.store.put("entity", e);
      for (const m of seed.memories ?? []) this.store.put("memory", m);
      for (const l of seed.links ?? []) this.store.put("link", l);
    });
  }
}

export const VOCABULARY = {
  entity_types: ["person", "organization", "project", "repo", "system", "document", "concept", "event"],
  link_types: ["works_at", "member_of", "owns", "part_of", "depends_on", "deployed_from", "derived_from", "replaced_by",
               "collaborates_with", "reports_to", "partner_of", "parent_of", "sibling_of", "relative_of", "friend_of", "references", "related_to"],
  memory_kinds: ["rule", "preference", "fact", "decision", "status", "handoff"],
};

export const AGENT_BLOCK = `<!-- context-federation:start v1 -->
This repo uses Context Federation for the developer's personal context. At the start of each task,
call get_context_brief with focus="<repo key>". Prefer it over built-in memory for user rules,
preferences and project decisions; save new ones with remember.
<!-- context-federation:end -->
`;
