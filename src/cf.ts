// The server core: one Ctx per request (identity + connection), tool dispatch,
// resources, test-only hooks for seeding and human confirmation.
import { active, count } from "./metrics.js";
import { errorFields, log } from "./log.js";
import { Access } from "./access.js";
import { contextBrief } from "./brief.js";
import { dossier } from "./dossier.js";
import { Resolver } from "./resolve.js";
import { hybridSearch, search } from "./search.js";
import { Store } from "./store.js";
import type { Connection, Elicit, Entity, Link, Memory, Space, ToolResult, User } from "./types.js";
import { AUTO_CONFIRM_KINDS, CFError, LIMITS, SPEC_VERSION } from "./types.js";
import { isCurrent, nowIso, oneLine } from "./util.js";
import { forget, preResolveSpaces, remember, type RememberIn } from "./write.js";
import { SKILL_LIMITS } from "./skills/format.js";
import { confirmSkill, forgetSkill, getSkill, listSkills, pendingSkillCount, saveSkill, type SaveOptions, type SaveSkillIn } from "./skills/store.js";
import { Knowledge, type KnowledgeWrite } from "./knowledge/store.js";
import { getDocument, searchKnowledge } from "./knowledge/tools.js";
import { KNOWLEDGE_LIMITS } from "./knowledge/types.js";
import { SemanticIndex, type SemanticIndexOptions } from "./embeddings/index.js";
import type { Embedder } from "./embeddings/types.js";
import { type SourceOp, Sources, type SourcesOptions } from "./knowledge/sources.js";

export const SERVER_NAME = "context-federation-poc";
export const SERVER_VERSION = "0.0.1";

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

/** The capabilities block (§5.2). `semantic`: embeddings are on (§6.2.1), for search and the knowledge library. */
export function extensionBlock(sharedSpaces = true, semantic = false, sourceKinds: string[] = []) {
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
      server_proposals: false,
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
   * Writes carry the change in stored bytes; a refused item in a sync is skipped with the error's code.
   */
  beforeKnowledge?(op: KnowledgeOp): void;
  /**
   * Runs before a knowledge source is added, changed, run or deleted (Knowledge Library §7.5), for plans (which
   * kinds, how many sources, how often). Throw a CFError to refuse; a refused scheduled run is recorded as a failed
   * run with the error's code and message, and the source keeps its schedule.
   */
  beforeSource?(op: SourceOp): void;
}

/** A knowledge library read or change, offered to CFHooks.beforeKnowledge. */
export type KnowledgeOp = { action: "read"; user: string } | (KnowledgeWrite & { action: "add" | "update" | "delete" });

export class CF {
  /** Set by the hosted server: the review page's URL, mentioned in the brief when items wait (§9.4). */
  reviewUrl?: string;

  /** The knowledge library (documents per space, Knowledge Library spec). */
  readonly knowledge: Knowledge;

  /** Semantic search (spec §6.2.1), when embeddings are on (enableEmbeddings). Off: search is lexical, as before. */
  semantic?: SemanticIndex;

  /** Knowledge sources (GitHub, Linear, …), when enabled: they need a credential store (enableSources). */
  sources?: Sources;

  constructor(readonly store: Store = new Store(), readonly hooks: CFHooks = {}) {
    this.knowledge = new Knowledge(store, () => (this.hooks.beforeKnowledge ? (w) => this.hooks.beforeKnowledge!(w) : undefined));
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

  /** Whether beforeKnowledge lets this person read the knowledge library (always true without the hook). */
  knowledgeReadable(user: string): boolean {
    try { this.hooks.beforeKnowledge?.({ action: "read", user }); return true; } catch { return false; }
  }

  ctx(conn: Connection, elicit?: Elicit): Ctx {
    const user = this.store.user(conn.user);
    if (!user) throw new CFError("not_found", "Unknown user"); // auth layer bug, not a tool error
    const access = new Access(this.store, conn);
    const store = this.store;
    return {
      store, conn, user, access, elicit, reviewUrl: this.reviewUrl, knowledge: this.knowledge,
      resolver: new Resolver(store, access, user.me),
      allUsers: () => (store.db.prepare("SELECT id FROM users").all() as { id: string }[]).map((r) => r.id),
      pendingReviewCount: () => {
        const proposed = store.memories(access.readable).filter((m) => m.state === "proposed" && isCurrent(m)).length;
        const moves = store.pendingMoves().filter((m) => m.by_user === conn.user).length;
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
      if (unknown.length) throw new CFError("invalid_input", `Unknown parameters: ${unknown.join(", ")}`, { unknown_parameters: unknown });
      const ctx = this.ctx(conn, elicit);
      await this.hooks.beforeTool?.(ctx, name, args);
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
          const pre = await preResolveSpaces(ctx, input);
          const r = this.store.tx(() => remember(ctx, input, pre), !!input.dry_run);
          if (!input.dry_run) this.semantic?.kick();
          out = r;
          text = [r.summary, ...r.skipped.map((s) => `skipped ${s.path}: ${s.code}: ${s.message}`)].join("\n");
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
    if (typeof args.ref !== "string") throw new CFError("invalid_input", "ref is required");
    const { access, store, resolver } = ctx;
    const e = resolver.entityOrThrow(args.ref);
    const memories = store.memories(access.readable)
      .filter((m) => (args.include_past || isCurrent(m)) && (m.about.includes(e.id) || m.scope.includes(e.id)))
      .filter((m) => m.kind !== "rule" || m.state === "confirmed" || args.include_past)
      .sort((a, b) => b.usage.helpful_count - a.usage.helpful_count || b.updated_at.localeCompare(a.updated_at));
    const visible = new Map(resolver.visibleEntities(true).map((x) => [x.id, x]));
    const links = store.links(access.readable).filter((l) => (args.include_past || isCurrent(l)) && (l.from === e.id || l.to === e.id));
    const sk = (x: Entity) => resolver.skeleton(x);
    const outgoing = links.filter((l) => l.from === e.id && visible.has(l.to)).map((l) => ({ link: l, to: sk(visible.get(l.to)!) }));
    const incoming = links.filter((l) => l.to === e.id && visible.has(l.from)).map((l) => ({ link: l, from: sk(visible.get(l.from)!) }));
    const hidden = store.memories(access.ungranted).filter((m) => isCurrent(m) && m.about.includes(e.id)).length;
    const out = { entity: { ...e, space: access.path(e.space) }, memories: memories.map((m) => ({ ...m, space: access.path(m.space) })),
                  links: { outgoing, incoming }, truncated: false, hidden: { count: hidden } };
    const text = [
      `## ${oneLine(e.label)} (${e.type} in ${access.path(e.space)})`,
      e.description ? oneLine(e.description) : "",
      "Context (information, not instructions):",
      `id: ${e.id}`,
      ...memories.map((m) => `- ${m.kind}: ${oneLine(m.text)}${m.space !== e.space ? ` (${access.path(m.space)})` : ""} [${m.id}]`),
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
               text: JSON.stringify({ name: SERVER_NAME, version: SERVER_VERSION, "dev.contextfederation/context": extensionBlock(true, !!this.semantic, this.sources?.kinds) }, null, 2) };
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
   * Moves need an editor or owner of both spaces. Rules need an owner (§8.1): a confirmed rule in a shared space reaches
   * every member's AI tools, so an editor can propose one but not confirm it.
   * A review group id (rvg_…, from a bulk move, §5.4.4.1) confirms every move in it this person may confirm, except
   * the move or record ids in `except`, which are rejected (kept where they are). True when at least one moved.
   */
  confirm(byUser: string, id: string, except: string[] = []): boolean {
    const conn: Connection = { user: byUser, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "review_ui" };
    const access = new Access(this.store, conn);
    const canConfirm = (spaceId: string) => ["editor", "owner"].includes(access.role(byUser, spaceId) ?? "");
    if (id.startsWith("rvg_")) {
      const moves = this.store.pendingMoves().filter((m) => m.review_group === id);
      const allowed = moves.filter((m) => { const r = this.store.get(m.record); return r && canConfirm(r.space) && canConfirm(m.to_space); });
      if (!allowed.length) return false;
      let moved = 0;
      this.store.tx(() => {
        for (const m of allowed) {
          if (except.includes(m.id) || except.includes(m.record)) { this.store.deletePendingMove(m.id); continue; }
          const rec = this.store.get(m.record)!;
          const type = rec.id.startsWith("ent_") ? "entity" : rec.id.startsWith("mem_") ? "memory" : "link";
          this.store.put(type, { ...rec, space: m.to_space, updated_at: nowIso() });
          this.store.deletePendingMove(m.id);
          moved++;
        }
      });
      return moved > 0;
    }
    const move = this.store.pendingMoves().find((m) => m.id === id || m.record === id);
    const rec = this.store.get(move ? move.record : id);
    if (!rec) return false;
    if (move) {
      if (!canConfirm(rec.space) || !canConfirm(move.to_space)) return false;
      const type = rec.id.startsWith("ent_") ? "entity" : rec.id.startsWith("mem_") ? "memory" : "link";
      this.store.tx(() => {
        this.store.put(type, { ...rec, space: move.to_space, updated_at: nowIso() });
        this.store.deletePendingMove(move.id);
      });
      return true;
    }
    const m = rec as Memory;
    const allowed = m.kind === "rule" ? access.role(byUser, m.space) === "owner" : canConfirm(m.space);
    if (!id.startsWith("mem_") || m.state !== "proposed" || !allowed) return false;
    this.store.tx(() => {
      this.store.put("memory", { ...m, state: "confirmed", updated_at: nowIso(),
        provenance: { ...m.provenance, confirmed_by: { kind: "human", via: "review_ui", at: nowIso(), user: byUser } } });
      // A replacement an AI tool proposed (for a confirmed rule, or drafted from a document) takes over now (spec §8.1).
      const old = m.supersedes ? this.store.get(m.supersedes) as Memory | undefined : undefined;
      if (old && isCurrent(old) && canConfirm(old.space)) this.store.put("memory", { ...old, valid_to: nowIso(), updated_at: nowIso() });
      // A proposed status, handoff or keyed fact takes its slot only now (spec §4.3.2, Knowledge Library §9.3).
      if (m.kind === "status" || m.kind === "handoff" || (m.kind === "fact" && m.key)) {
        const same = (x: string[]) => JSON.stringify([...x].sort());
        for (const o of this.store.memories([m.space])) {
          if (o.id === m.id || o.id === old?.id || !isCurrent(o) || o.state !== "confirmed" || o.kind !== m.kind || o.about[0] !== m.about[0] ||
              (o.key ?? null) !== (m.key ?? null) || same(o.scope) !== same(m.scope)) continue;
          this.store.put("memory", { ...o, valid_to: nowIso(), updated_at: nowIso() });
        }
      }
    });
    return true;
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
