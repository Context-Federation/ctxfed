// Recorded GitHub and Linear answers (github.json, linear.json) served by an injectable fetch, so source tests never
// touch the network. The Linear fake applies the filters the profile sends (team, project, updatedAt, ids, archived),
// as Linear's API does. Every request is recorded for assertions.
import { readFileSync } from "node:fs";

const load = (f: string) => JSON.parse(readFileSync(new URL(`./${f}`, import.meta.url), "utf8"));

export interface Seen { method: string; url: string; headers: Record<string, string>; body?: { query: string; variables: Record<string, unknown> } }

export function fakeUpstreams() {
  const gh = load("github.json");
  const ln = load("linear.json");
  const seen: Seen[] = [];
  const state = { gh, ln, etag: '"e1"', ghStatus: 0 as number, lnStatus: 0 as number, lnError: "" as string, privateRepo: false, token: "github_pat_TESTONLY", linearKey: "lin_api_TESTONLY" };

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  function github(url: URL, headers: Record<string, string>): Response {
    if (state.ghStatus) return new Response("{}", { status: state.ghStatus, headers: state.ghStatus === 403 ? { "x-ratelimit-remaining": "0" } : {} });
    const authed = headers.authorization === `Bearer ${state.token}`;
    if (headers.authorization && !authed) return new Response("{}", { status: 401 });
    if (state.privateRepo && !authed && url.hostname !== "raw.githubusercontent.com") return new Response("{}", { status: 404 });
    const p = url.pathname;
    if (url.hostname === "raw.githubusercontent.com") {
      if (state.privateRepo) return new Response("", { status: 404 });
      const path = decodeURIComponent(p.split("/").slice(4).join("/"));
      const entry = state.gh.tree.tree.find((e: { path: string }) => e.path === path);
      const text = entry && state.gh.blobs[entry.sha];
      return text === undefined ? new Response("", { status: 404 }) : new Response(text);
    }
    if (p === "/repos/novapay/expense-api") return json({ ...state.gh.repo, private: state.privateRepo });
    if (p.startsWith("/repos/novapay/expense-api/commits/")) {
      if (headers["if-none-match"] === state.etag) return new Response(null, { status: 304 });
      return new Response(state.gh.commit, { headers: { etag: state.etag } });
    }
    if (p === `/repos/novapay/expense-api/git/trees/${state.gh.commit}`) return json(state.gh.tree);
    const blob = /^\/repos\/novapay\/expense-api\/git\/blobs\/([0-9a-f]+)$/.exec(p);
    if (blob) return state.gh.blobs[blob[1]] === undefined ? new Response("", { status: 404 }) : new Response(state.gh.blobs[blob[1]]);
    return new Response("{}", { status: 404 });
  }

  type Item = { id: string; updatedAt: string; archivedAt?: string | null; team?: string; project?: unknown; slugId?: string; name?: string; teams?: { nodes: { key: string }[] } };
  const gt = (f: Record<string, unknown> | undefined, x: Item) => { const g = (f?.updatedAt as { gt?: string } | undefined)?.gt; return !g || x.updatedAt > g; };
  const projMatch = (pf: Record<string, unknown> | undefined, p: Item | undefined): boolean => {
    if (!pf) return true;
    if (!p) return false;
    const teams = (pf.accessibleTeams as { some: { key: { in: string[] } } } | undefined)?.some.key.in;
    if (teams && !p.teams?.nodes.some((t) => teams.includes(t.key))) return false;
    const or = pf.or as Record<string, { in: string[] }>[] | undefined;
    if (or && !or.some((c) => (c.id && c.id.in.includes(p.id)) || (c.slugId && c.slugId.in.includes(p.slugId!)) || (c.name && c.name.in.includes(p.name!)))) return false;
    return true;
  };
  const projectOf = (name?: string) => state.ln.projects.find((p: Item) => p.name === name);
  const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });

  function linear(headers: Record<string, string>, body: { query: string; variables: Record<string, unknown> }): Response {
    if (state.lnStatus) return json({ errors: [{ message: "x", extensions: { code: state.lnError } }] }, state.lnStatus);
    if (headers.authorization !== state.linearKey) return json({ errors: [{ message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } }] }, 400);
    const q = body.query, v = body.variables;
    const name = /query (\w+)/.exec(q)?.[1];
    if (name === "Check") return json({ data: { organization: state.ln.organization, teams: { nodes: state.ln.teams.filter((t: { key: string }) => (v.teams as string[]).includes(t.key)) } } });
    const issueOk = (f: Record<string, unknown>, i: Item) => {
      const team = (f.team as { key: { in: string[] } } | undefined)?.key.in;
      if (team && !team.includes(i.team!)) return false;
      if (f.project && !projMatch(f.project as Record<string, unknown>, projectOf((i.project as { name?: string } | null | undefined)?.name))) return false;
      return gt(f, i);
    };
    if (name === "Comments") {
      const f = v.f as Record<string, unknown>;
      const out: unknown[] = [];
      for (const i of state.ln.issues) if (issueOk(f.issue as Record<string, unknown>, { ...i, updatedAt: "9" })) for (const c of i.comments.nodes) if (gt(f, c)) out.push({ updatedAt: c.updatedAt, issue: { id: i.id } });
      return json({ data: { comments: page(out) } });
    }
    if (name === "List") {
      const f = v.f as Record<string, unknown>;
      return json({ data: { issues: page(state.ln.issues.filter((i: Item) => (v.archived || !i.archivedAt) && issueOk(f, i)).map((i: Item & { state: unknown }) => ({ id: i.id, updatedAt: i.updatedAt, archivedAt: i.archivedAt, state: i.state }))) } });
    }
    if (name === "Issues") return json({ data: { issues: page(state.ln.issues.filter((i: Item) => (v.ids as string[]).includes(i.id))) } });
    if (name === "Projects") {
      const f = v.f as Record<string, unknown>;
      return json({ data: { projects: page(state.ln.projects.filter((p: Item) => projMatch(f, p) && gt(f, p))) } });
    }
    if (name === "Documents") {
      const f = v.f as Record<string, unknown>;
      return json({ data: { documents: page(state.ln.documents.filter((d: Item & { project: string }) => projMatch(f.project as Record<string, unknown>, state.ln.projects.find((p: Item) => p.id === d.project)) && gt(f, d))
        .map((d: Item & { project: string }) => ({ ...d, project: { name: state.ln.projects.find((p: Item) => p.id === d.project)?.name } }))) } });
    }
    return json({ errors: [{ message: "unknown query" }] }, 400);
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ method, url: url.href, headers, ...(body ? { body } : {}) });
    if (url.hostname === "api.linear.app") return linear(headers, body);
    if (url.hostname === "api.github.com" || url.hostname === "raw.githubusercontent.com") return github(url, headers);
    throw new TypeError("fetch failed: no recorded answer for " + url.hostname);
  }) as typeof fetch;

  return { fetch: fetchImpl, seen, state };
}
