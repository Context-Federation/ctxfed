// The `linear` profile (Knowledge Library §6.3): issues, projects and project documents of chosen teams and/or projects,
// read with Linear's GraphQL API (queries only, never mutations: §7.1).
//
// - Incremental: items whose updatedAt is after the cursor, plus the issues of comments changed since then. Issues are
//   listed light (id, updatedAt, state) a page at a time; only changed ones are fetched in full, 25 per request.
// - A full listing (the first run, then daily) lists every item in scope; whatever it doesn't return is removed.
// - Archived issues, issues in an excluded state and items out of scope are removed.
// - No email addresses or user ids are rendered: people appear by display name (§3.3).
import { SourceError, type UpstreamItem } from "../types.js";
import { boundedText, invalid, request, type RunContext, type SourceProfile, strings } from "./profile.js";

const API = "https://api.linear.app/graphql";
const STATE_TYPES = ["triage", "backlog", "unstarted", "started", "completed", "canceled"];
const INCLUDE = ["issues", "projects", "documents"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FORCED = 5000;

interface LinearConfig { teams: string[]; projects: string[]; include: string[]; issue_states: string[]; include_comments: boolean; updated_since?: string }
const cfgOf = (c: Record<string, unknown>) => c as unknown as LinearConfig;

type Q = Record<string, unknown>;
interface Page<T> { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
interface Person { name?: string | null; displayName?: string | null }
interface Issue {
  id: string; identifier?: string; title?: string; description?: string | null; url?: string; updatedAt: string; createdAt?: string; archivedAt?: string | null;
  priorityLabel?: string | null; state?: { name?: string; type?: string } | null; assignee?: Person | null; creator?: Person | null;
  labels?: { nodes: { name: string }[] }; project?: { name?: string } | null; cycle?: { number?: number; name?: string | null } | null;
  attachments?: { nodes: { title?: string | null; url?: string | null }[] }; comments?: { nodes: { body?: string; createdAt: string; updatedAt: string; user?: Person | null }[] };
}
interface Project {
  id: string; name: string; url?: string; description?: string | null; content?: string | null; updatedAt: string; targetDate?: string | null;
  status?: { name?: string } | null; lead?: Person | null; creator?: Person | null; teams?: { nodes: { key: string }[] };
  projectUpdates?: { nodes: { body?: string; createdAt: string; updatedAt: string; user?: Person | null }[] };
}
interface Doc { id: string; title?: string; content?: string | null; url?: string; updatedAt: string; creator?: Person | null; project?: { name?: string } | null }

const who = (p?: Person | null) => (p?.name || p?.displayName || "").trim() || undefined;
const day = (iso?: string | null) => (iso ? iso.slice(0, 10) : "");
const later = (a: string, b?: string) => (b && b > a ? b : a);

async function gql<T>(ctx: Pick<RunContext, "fetch" | "signal" | "secret">, query: string, variables: Q): Promise<T> {
  if (!ctx.secret) throw new SourceError("source_auth", "This Linear source has no API key. Reconnect it with one.");
  const auth = /^lin_oauth_/.test(ctx.secret) ? `Bearer ${ctx.secret}` : ctx.secret;
  const res = await request(ctx, "Linear", API, { method: "POST", headers: { "Content-Type": "application/json", Authorization: auth, "User-Agent": "ctxfed-knowledge-sources" },
    body: JSON.stringify({ query, variables }) });
  const body = await boundedText(res, 16 * 1024 * 1024);
  if ("tooLarge" in body) throw new SourceError("upstream_unavailable", "Linear's answer was too large.");
  let json: { data?: T; errors?: { message?: string; extensions?: { code?: string; type?: string } }[] } = {};
  try { json = JSON.parse(body.text); } catch { /* handled below */ }
  const codes = (json.errors ?? []).map((e) => `${e.extensions?.code ?? ""} ${e.extensions?.type ?? ""}`.toUpperCase());
  if (res.status === 401 || codes.some((c) => c.includes("AUTHENTICATION"))) throw new SourceError("source_auth", "Linear refused the API key: it was revoked or mistyped. Reconnect the source with a new key.");
  if (codes.some((c) => c.includes("FORBIDDEN"))) throw new SourceError("source_auth", "Linear refused access with this API key.");
  if (res.status === 429 || codes.some((c) => c.includes("RATELIMITED"))) throw new SourceError("upstream_rate_limited", "Linear's rate limit was reached. The next run continues.");
  if (!res.ok || !json.data) throw new SourceError("upstream_unavailable", `Linear answered ${res.status}${json.errors?.length ? " with an error" : ""}. The next run tries again.`);
  return json.data;
}

/** The project part of a filter: ids, slug ids or exact names. */
function projectFilter(projects: string[]): Q | undefined {
  if (!projects.length) return undefined;
  const ids = projects.filter((p) => UUID.test(p)), other = projects.filter((p) => !UUID.test(p));
  const or: Q[] = [];
  if (ids.length) or.push({ id: { in: ids } });
  if (other.length) or.push({ slugId: { in: other } }, { name: { in: other } });
  return { or };
}
function projectScope(c: LinearConfig): Q {
  const f: Q = {};
  if (c.teams.length) f.accessibleTeams = { some: { key: { in: c.teams } } };
  const p = projectFilter(c.projects);
  if (p) Object.assign(f, p);
  return f;
}
function issueScope(c: LinearConfig): Q {
  const f: Q = {};
  if (c.teams.length) f.team = { key: { in: c.teams } };
  const p = projectFilter(c.projects);
  if (p) f.project = p;
  return f;
}

const ISSUE_FIELDS = `id identifier title description url updatedAt createdAt archivedAt priorityLabel state { name type } assignee { name displayName }
  creator { name displayName } labels(first: 50) { nodes { name } } project { name } cycle { number name } attachments(first: 50) { nodes { title url } }`;
const COMMENTS = `comments(first: 100) { nodes { body createdAt updatedAt user { name displayName } } }`;

function renderIssue(i: Issue, comments: boolean): string {
  const fields = [
    `- Identifier: ${i.identifier ?? ""}`,
    i.state?.name ? `- State: ${i.state.name}` : "",
    who(i.assignee) ? `- Assignee: ${who(i.assignee)}` : "",
    i.labels?.nodes.length ? `- Labels: ${i.labels.nodes.map((l) => l.name).join(", ")}` : "",
    i.project?.name ? `- Project: ${i.project.name}` : "",
    i.cycle?.number ? `- Cycle: ${i.cycle.name || i.cycle.number}` : "",
    i.priorityLabel && i.priorityLabel !== "No priority" ? `- Priority: ${i.priorityLabel}` : "",
    `- Updated: ${day(i.updatedAt)}`,
  ].filter(Boolean);
  const links = (i.attachments?.nodes ?? []).filter((a) => a.url).map((a) => `- [${(a.title || a.url!).replace(/[[\]]/g, "")}](${a.url})`);
  const parts = [`# ${i.identifier ? `${i.identifier}: ` : ""}${i.title ?? ""}`, fields.join("\n")];
  if (links.length) parts.push(`## Links\n\n${links.join("\n")}`);
  if (i.description?.trim()) parts.push(`## Description\n\n${i.description.trim()}`);
  const cs = comments ? [...(i.comments?.nodes ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : [];
  if (cs.length) parts.push(`## Comments\n\n${cs.map((c) => `### ${who(c.user) ?? "Someone"}, ${day(c.createdAt)}\n\n${(c.body ?? "").trim()}`).join("\n\n")}`);
  return parts.join("\n\n") + "\n";
}

function renderProject(p: Project): string {
  const fields = [p.status?.name ? `- Status: ${p.status.name}` : "", who(p.lead) ? `- Lead: ${who(p.lead)}` : "", p.targetDate ? `- Target date: ${p.targetDate}` : "",
    p.teams?.nodes.length ? `- Teams: ${p.teams.nodes.map((t) => t.key).join(", ")}` : "", `- Updated: ${day(p.updatedAt)}`].filter(Boolean);
  const parts = [`# ${p.name}`, fields.join("\n")];
  const desc = [p.description?.trim(), p.content?.trim()].filter(Boolean).join("\n\n");
  if (desc) parts.push(`## Description\n\n${desc}`);
  const ups = [...(p.projectUpdates?.nodes ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (ups.length) parts.push(`## Project updates\n\n${ups.map((u) => `### ${who(u.user) ?? "Someone"}, ${day(u.createdAt)}\n\n${(u.body ?? "").trim()}`).join("\n\n")}`);
  return parts.join("\n\n") + "\n";
}

export const linear: SourceProfile = {
  kind: "linear",
  label: "Linear",
  credential: { kind: "api_key", required: true, scopes: ["read"],
    hint: "A Linear personal API key (Settings, Security & access, Personal API keys) with Read access only." },
  fullEveryDays: 1,

  config(input) {
    const teams = strings(input.teams, "teams", { max: 50, pattern: /^[A-Za-z0-9_-]{1,20}$/ }).map((t) => t.toUpperCase());
    const projects = strings(input.projects, "projects", { max: 50 });
    if (!teams.length && !projects.length) throw invalid("Choose at least one team key (such as ENG) or project");
    const include = input.include === undefined ? INCLUDE : strings(input.include, "include");
    if (!include.length || include.some((x) => !INCLUDE.includes(x))) throw invalid("include must list any of issues, projects, documents");
    const states = input.issue_states === undefined ? STATE_TYPES.filter((s) => s !== "canceled") : strings(input.issue_states, "issue_states").map((s) => s.toLowerCase());
    if (!states.length || states.some((s) => !STATE_TYPES.includes(s))) throw invalid(`issue_states must list state types: ${STATE_TYPES.join(", ")}`);
    let since: string | undefined;
    if (input.updated_since !== undefined && input.updated_since !== "") {
      const t = Date.parse(String(input.updated_since));
      if (!Number.isFinite(t)) throw invalid("updated_since must be a date");
      since = new Date(t).toISOString();
    }
    return { teams, projects, include, issue_states: states, include_comments: input.include_comments !== false, ...(since ? { updated_since: since } : {}) };
  },

  needsCredential: () => true,
  target: () => "api.linear.app",
  summary: (c) => { const l = cfgOf(c); return [l.teams.length ? `teams ${l.teams.join(", ")}` : "", l.projects.length ? `projects ${l.projects.join(", ")}` : "", l.include.join(", ")].filter(Boolean).join("; "); },
  defaultName: (c) => { const l = cfgOf(c); return `Linear ${[...l.teams, ...l.projects].join(", ")}`.slice(0, 120); },

  async check(ctx) {
    const c = cfgOf(ctx.config);
    const d = await gql<{ organization: { name: string }; teams: { nodes: { key: string }[] } }>(ctx,
      "query Check($teams: [String!]) { organization { name } teams(filter: { key: { in: $teams } }) { nodes { key } } }", { teams: c.teams });
    const found = new Set(d.teams.nodes.map((t) => t.key.toUpperCase()));
    const missing = c.teams.filter((t) => !found.has(t));
    if (missing.length) throw new SourceError("not_found", `Linear has no team ${missing.join(", ")} that this key can read.`);
    return { account: `${d.organization.name} (Linear)` };
  },

  async *run(ctx: RunContext): AsyncGenerator<UpstreamItem> {
    const c = cfgOf(ctx.config);
    const prev = (ctx.cursor ?? {}) as { since?: string };
    const floor = c.updated_since ?? new Date(Date.now() - 365 * 86_400_000).toISOString();
    const after = ctx.full || !prev.since ? floor : later(floor, prev.since);
    let newest = prev.since ?? "";
    const seen = (t?: string) => { if (t && t > newest) newest = t; };
    const states = new Set(c.issue_states);

    if (c.include.includes("issues")) {
      // Issues whose comments changed since the cursor count as changed (their own updatedAt may not move).
      const forced = new Set<string>();
      if (c.include_comments && prev.since) {
        let cursor: string | null = null;
        do {
          const d: { comments: Page<{ updatedAt: string; issue?: { id: string } | null }> } = await gql(ctx,
            "query Comments($f: CommentFilter, $after: String) { comments(first: 100, after: $after, filter: $f) { nodes { updatedAt issue { id } } pageInfo { hasNextPage endCursor } } }",
            { f: { updatedAt: { gt: prev.since }, issue: issueScope(c) }, after: cursor });
          for (const n of d.comments.nodes) { seen(n.updatedAt); if (n.issue && forced.size < MAX_FORCED) forced.add(n.issue.id); }
          cursor = d.comments.pageInfo.hasNextPage ? d.comments.pageInfo.endCursor : null;
        } while (cursor);
      }
      const batch: string[] = [];
      const flush = async function* (): AsyncGenerator<UpstreamItem> {
        while (batch.length) {
          const ids = batch.splice(0, 25);
          const d: { issues: Page<Issue> } = await gql(ctx, `query Issues($ids: [ID!]) { issues(first: 25, filter: { id: { in: $ids } }, includeArchived: true) { nodes { ${ISSUE_FIELDS} ${c.include_comments ? COMMENTS : ""} } pageInfo { hasNextPage endCursor } } }`, { ids });
          const got = new Map(d.issues.nodes.map((i) => [i.id, i]));
          for (const id of ids) {
            const i = got.get(id);
            if (!i || i.archivedAt || !states.has(i.state?.type ?? "")) { yield { item_id: id, deleted: true }; continue; }
            const version = c.include_comments ? (i.comments?.nodes ?? []).reduce((v, cm) => later(v, cm.updatedAt), i.updatedAt) : i.updatedAt;
            yield { item_id: i.id, version, title: `${i.identifier ? `${i.identifier}: ` : ""}${i.title ?? ""}`, mime: "text/markdown", url: i.url,
                    ...(who(i.creator) ? { author: { name: who(i.creator)! } } : {}), updated_at_source: version, text: renderIssue(i, c.include_comments) };
          }
        }
      };
      let cursor: string | null = null;
      do {
        const d: { issues: Page<{ id: string; updatedAt: string; archivedAt?: string | null; state?: { type?: string } | null }> } = await gql(ctx,
          "query List($f: IssueFilter, $after: String, $archived: Boolean) { issues(first: 100, after: $after, filter: $f, includeArchived: $archived) { nodes { id updatedAt archivedAt state { type } } pageInfo { hasNextPage endCursor } } }",
          { f: { ...issueScope(c), updatedAt: { gt: after } }, after: cursor, archived: !ctx.full });
        for (const i of d.issues.nodes) {
          seen(i.updatedAt);
          const isForced = forced.delete(i.id);
          if (i.archivedAt || !states.has(i.state?.type ?? "")) { yield { item_id: i.id, deleted: true }; continue; }
          const known = ctx.known(i.id);
          if (known && !isForced && i.updatedAt <= known) { yield { item_id: i.id, version: known }; continue; }
          batch.push(i.id);
        }
        yield* flush();
        cursor = d.issues.pageInfo.hasNextPage ? d.issues.pageInfo.endCursor : null;
      } while (cursor);
      if (!ctx.full) batch.push(...forced);              // changed by a comment only
      yield* flush();
    }

    if (c.include.includes("projects")) {
      let cursor: string | null = null;
      do {
        const d: { projects: Page<Project> } = await gql(ctx, `query Projects($f: ProjectFilter, $after: String) { projects(first: 20, after: $after, filter: $f) { nodes {
            id name url description content updatedAt targetDate status { name } lead { name displayName } creator { name displayName } teams(first: 20) { nodes { key } }
            projectUpdates(first: 20) { nodes { body createdAt updatedAt user { name displayName } } } } pageInfo { hasNextPage endCursor } } }`,
          { f: { ...projectScope(c), updatedAt: { gt: after } }, after: cursor });
        for (const p of d.projects.nodes) {
          const version = (p.projectUpdates?.nodes ?? []).reduce((v, u) => later(v, u.updatedAt), p.updatedAt);
          seen(p.updatedAt);
          yield { item_id: p.id, version, title: p.name, mime: "text/markdown", url: p.url, ...(who(p.creator) ? { author: { name: who(p.creator)! } } : {}),
                  updated_at_source: version, text: renderProject(p) };
        }
        cursor = d.projects.pageInfo.hasNextPage ? d.projects.pageInfo.endCursor : null;
      } while (cursor);
    }

    if (c.include.includes("documents")) {
      let cursor: string | null = null;
      do {
        const d: { documents: Page<Doc> } = await gql(ctx, `query Documents($f: DocumentFilter, $after: String) { documents(first: 25, after: $after, filter: $f) { nodes {
            id title content url updatedAt creator { name displayName } project { name } } pageInfo { hasNextPage endCursor } } }`,
          { f: { project: projectScope(c), updatedAt: { gt: after } }, after: cursor });
        for (const doc of d.documents.nodes) {
          seen(doc.updatedAt);
          yield { item_id: doc.id, version: doc.updatedAt, title: doc.title ?? "Untitled document", mime: "text/markdown", url: doc.url,
                  ...(who(doc.creator) ? { author: { name: who(doc.creator)! } } : {}), updated_at_source: doc.updatedAt,
                  text: `# ${doc.title ?? "Untitled document"}\n\n${doc.project?.name ? `- Project: ${doc.project.name}\n\n` : ""}${(doc.content ?? "").trim()}\n` };
        }
        cursor = d.documents.pageInfo.hasNextPage ? d.documents.pageInfo.endCursor : null;
      } while (cursor);
    }
    ctx.commit(newest ? { since: newest } : prev);
  },
};
