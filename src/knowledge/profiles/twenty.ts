// The `twenty` profile (Knowledge Library §6.4): a Twenty CRM workspace (twenty.com, open source; Twenty's cloud or
// self-hosted), read with its REST API (GET only: §7.1).
//
// One document per company, with its people (names and job titles only), opportunities, notes and tasks: CRM records
// are short and linked, and "where are we with Acme?" is answered by the company as a whole. Opportunities without a
// company, and notes and tasks that reach no company, are documents of their own. A document's version is a hash of
// what is rendered, so any change inside it (a note edited, linked or unlinked) is a new version.
//
// - Incremental: for each object, the records changed (updatedAt) or soft-deleted (deletedAt) after the cursor. Each
//   marks the documents it belongs to; only those are fetched again, in batches, and rendered.
// - A full listing (the first run, then daily) reads every record in scope; whatever it doesn't produce is removed.
// - People are personal data (§3.3): only names and job titles are rendered, never email addresses, phone numbers,
//   social links, cities or avatars, even when a person's extra fields are configured.
import { SourceError, type UpstreamItem } from "../types.js";
import { sha256Hex } from "../normalise.js";
import { boundedText, invalid, request, type RunContext, type SourceProfile, statusError, strings } from "./profile.js";

const OBJECTS = ["company", "person", "opportunity", "note", "task"] as const;
type Obj = (typeof OBJECTS)[number];
const PLURAL: Record<string, string> = { company: "companies", person: "people", opportunity: "opportunities", note: "notes", task: "tasks",
  noteTarget: "noteTargets", taskTarget: "taskTargets" };
const PAGE = 60;            // the REST API's largest page
const BATCH = 40;           // ids per "in" filter, so URLs stay short
const MAX_RECORDS = 100_000;
const PERSONAL = /e-?mail|phone|linkedin|twitter|xlink|whatsapp|address|city|avatar|birth/i;

interface TwentyConfig { base_url: string; objects: Obj[]; fields: Partial<Record<Obj, string[]>> }
const cfgOf = (c: Record<string, unknown>) => c as unknown as TwentyConfig;

type Rec = Record<string, unknown> & { id: string; updatedAt?: string; createdAt?: string; deletedAt?: string | null };
type Labels = Map<string, Map<string, string>>;     // "opportunity.stage" → value → label

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const day = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 10) : "");
const one = (s: string) => s.replace(/\s+/g, " ").trim();

/** A base URL from what a person typed: https by default, no path, no trailing slash. */
export function parseBaseUrl(input: unknown): string | undefined {
  let s = str(input);
  if (!s) return undefined;
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return undefined; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
  if (u.username || u.password || u.search || u.hash) return undefined;
  return `${u.protocol}//${u.host}`;
}

/** Where a person opens a record: the workspace itself, or app.twenty.com for Twenty's cloud API host. */
const appUrl = (base: string) => (/^https:\/\/api\.twenty\.com$/i.test(base) ? "https://app.twenty.com" : base);

/** A quoted value for the REST filter syntax: field[op]:"value". */
const q = (v: string) => JSON.stringify(v);
const inList = (ids: string[]) => `[${ids.map(q).join(",")}]`;

async function get(ctx: Pick<RunContext, "fetch" | "signal" | "secret">, base: string, path: string): Promise<Record<string, unknown>> {
  if (!ctx.secret) throw new SourceError("source_auth", "This Twenty source has no API key. Reconnect it with one.");
  let res: Response;
  try {
    res = await request(ctx, "Twenty", `${base}${path}`, { method: "GET", headers: { Authorization: `Bearer ${ctx.secret}`, Accept: "application/json", "User-Agent": "ctxfed-knowledge-sources" } });
  } catch (e) {
    if (e instanceof SourceError) throw e;
    throw new SourceError("upstream_unavailable", "Twenty couldn't be reached. The next run tries again.");
  }
  if (res.status >= 300 && res.status < 400) { await res.body?.cancel(); throw new SourceError("not_found", "Twenty answered with a redirect. Use the workspace's address exactly as the browser shows it after signing in."); }
  if (res.status === 401) { await res.body?.cancel(); throw new SourceError("source_auth", "Twenty refused the API key: it was revoked, expired or mistyped. Reconnect the source with a new key."); }
  if (res.status === 403) { await res.body?.cancel(); throw new SourceError("source_auth", "Twenty refused access with this API key. Give its role read access to companies, people, opportunities, notes and tasks."); }
  if (!res.ok) { await res.body?.cancel(); throw statusError("Twenty", res.status, res.headers.get("retry-after")); }
  const body = await boundedText(res, 16 * 1024 * 1024);
  if ("tooLarge" in body) throw new SourceError("upstream_unavailable", "Twenty's answer was too large.");
  try { return JSON.parse(body.text) as Record<string, unknown>; }
  catch { throw new SourceError("upstream_unavailable", "Twenty's answer wasn't JSON. Check the address is the Twenty workspace."); }
}

/** Every record of an object matching a filter, page by page (cursor pagination with starting_after). */
async function* list(ctx: RunContext, base: string, object: string, filter?: string): AsyncGenerator<Rec> {
  const plural = PLURAL[object];
  let after: string | null = null;
  let n = 0;
  do {
    const qs = new URLSearchParams({ limit: String(PAGE), depth: "0" });
    if (filter) qs.set("filter", filter);
    if (after) qs.set("starting_after", after);
    const d = await get(ctx, base, `/rest/${plural}?${qs}`);
    const data = d.data as Record<string, unknown> | undefined;
    const rows = (data?.[plural] ?? []) as Rec[];
    if (!Array.isArray(rows)) throw new SourceError("upstream_unavailable", "Twenty's answer had an unexpected shape.");
    for (const r of rows) {
      if (++n > MAX_RECORDS) throw new SourceError("limit_exceeded", `More than ${MAX_RECORDS} ${plural}: narrow the objects to read.`);
      if (r && typeof r.id === "string") yield r;
    }
    const page = d.pageInfo as { hasNextPage?: boolean; endCursor?: string | null } | undefined;
    after = page?.hasNextPage && page.endCursor && rows.length ? page.endCursor : null;
  } while (after);
}

async function all(ctx: RunContext, base: string, object: string, filter?: string): Promise<Rec[]> {
  const out: Rec[] = [];
  for await (const r of list(ctx, base, object, filter)) out.push(r);
  return out;
}

/** Records whose `field` is one of `ids`, in batches. */
async function byIds(ctx: RunContext, base: string, object: string, field: string, ids: Iterable<string>): Promise<Rec[]> {
  const list = [...new Set(ids)].filter(Boolean);
  const out: Rec[] = [];
  for (let i = 0; i < list.length; i += BATCH) out.push(...await all(ctx, base, object, `${field}[in]:${inList(list.slice(i, i + BATCH))}`));
  return out;
}

/** Select labels from the workspace's metadata, when the key can read it. Values are shown as words otherwise. */
async function labels(ctx: RunContext, base: string): Promise<Labels> {
  const out: Labels = new Map();
  try {
    const d = await get(ctx, base, "/rest/metadata/objects?limit=200");
    const data = d.data as Record<string, unknown> | undefined;
    const objects = (data?.objects ?? (data as { objects?: { edges?: { node: unknown }[] } })?.objects) as unknown;
    const arr = Array.isArray(objects) ? objects : ((objects as { edges?: { node: unknown }[] })?.edges ?? []).map((e) => e.node);
    for (const o of arr as { nameSingular?: string; fields?: unknown }[]) {
      if (!o?.nameSingular || !(OBJECTS as readonly string[]).includes(o.nameSingular)) continue;
      const fields = Array.isArray(o.fields) ? o.fields : ((o.fields as { edges?: { node: unknown }[] })?.edges ?? []).map((e) => e.node);
      for (const f of fields as { name?: string; options?: { value?: string; label?: string }[] | null }[]) {
        if (!f?.name || !Array.isArray(f.options)) continue;
        out.set(`${o.nameSingular}.${f.name}`, new Map(f.options.filter((x) => x?.value).map((x) => [String(x.value), String(x.label ?? x.value)])));
      }
    }
  } catch (e) {
    if (e instanceof SourceError && e.code === "upstream_rate_limited") throw e;
    /* metadata isn't readable with this key: values are shown as words */
  }
  return out;
}

function label(l: Labels, object: string, field: string, v: unknown): string {
  if (Array.isArray(v)) return v.map((x) => label(l, object, field, x)).filter(Boolean).join(", ");
  const s = str(v);
  if (!s) return "";
  const hit = l.get(`${object}.${field}`)?.get(s);
  if (hit) return hit;
  return /^[A-Z0-9_]+$/.test(s) ? (s.charAt(0) + s.slice(1).toLowerCase()).replace(/_/g, " ") : s;
}

const money = (v: unknown) => {
  const c = v as { amountMicros?: number | string | null; currencyCode?: string | null } | null;
  if (!c || c.amountMicros === null || c.amountMicros === undefined || c.amountMicros === "") return "";
  const n = Number(c.amountMicros) / 1_000_000;
  if (!Number.isFinite(n)) return "";
  return `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 }).format(n)}${c.currencyCode ? ` ${c.currencyCode}` : ""}`;
};
const personName = (p?: Rec) => {
  const n = p?.name as { firstName?: string; lastName?: string } | string | undefined;
  return one(typeof n === "string" ? n : `${n?.firstName ?? ""} ${n?.lastName ?? ""}`);
};
const bodyOf = (r: Rec) => {
  const b = r.bodyV2 as { markdown?: string | null; blocknote?: string | null } | undefined;
  return str(b?.markdown) || str(r.body);
};

/** An extra field a person asked for, as text; personal fields and shapes are never rendered. */
function extra(l: Labels, object: Obj, name: string, v: unknown): string {
  if (PERSONAL.test(name) || v === null || v === undefined || v === "") return "";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return /^\d{4}-\d{2}-\d{2}T/.test(v) ? day(v) : one(label(l, object, name, v)).slice(0, 500);
  if (Array.isArray(v)) return v.every((x) => typeof x === "string") ? label(l, object, name, v) : "";
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("primaryEmail" in o || "primaryPhoneNumber" in o || "addressStreet1" in o) return "";
    if ("amountMicros" in o) return money(o);
    if ("primaryLinkUrl" in o) return str(o.primaryLinkUrl);
    if ("firstName" in o || "lastName" in o) return one(`${o.firstName ?? ""} ${o.lastName ?? ""}`);
    if ("markdown" in o) return one(str(o.markdown)).slice(0, 500);
  }
  return "";
}

const humanName = (name: string) => name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase()).replace(/ ([A-Z])(?=[a-z])/g, (_, c: string) => ` ${c.toLowerCase()}`);

/** The records a set of documents is made of. */
interface Graph {
  companies: Map<string, Rec>;
  people: Map<string, Rec>;
  opportunities: Map<string, Rec>;
  notes: Map<string, Rec>;
  tasks: Map<string, Rec>;
  /** note or task id → the company, person and opportunity ids it is linked to */
  links: Map<string, { company: string[]; person: string[]; opportunity: string[]; updatedAt?: string }>;
}
const emptyGraph = (): Graph => ({ companies: new Map(), people: new Map(), opportunities: new Map(), notes: new Map(), tasks: new Map(), links: new Map() });

function addLink(g: Graph, t: Rec, kind: "note" | "task") {
  const id = str(t[`${kind}Id`]);
  if (!id) return;
  const l = g.links.get(id) ?? { company: [], person: [], opportunity: [] };
  const c = str(t.targetCompanyId) || str(t.companyId), p = str(t.targetPersonId) || str(t.personId), o = str(t.targetOpportunityId) || str(t.opportunityId);
  if (c && !l.company.includes(c)) l.company.push(c);
  if (p && !l.person.includes(p)) l.person.push(p);
  if (o && !l.opportunity.includes(o)) l.opportunity.push(o);
  if (t.updatedAt && (!l.updatedAt || String(t.updatedAt) > l.updatedAt)) l.updatedAt = String(t.updatedAt);
  g.links.set(id, l);
}

/** Which document a note or task belongs to: its company (directly, or through a person or opportunity), else an
 *  opportunity without a company, else itself. */
function homeOf(g: Graph, id: string, kind: "note" | "task"): string {
  const l = g.links.get(id);
  if (l) {
    for (const c of l.company) if (g.companies.has(c)) return `company:${c}`;
    for (const o of l.opportunity) { const c = str(g.opportunities.get(o)?.companyId); if (c && g.companies.has(c)) return `company:${c}`; }
    for (const p of l.person) { const c = str(g.people.get(p)?.companyId); if (c && g.companies.has(c)) return `company:${c}`; }
    for (const o of l.opportunity) if (g.opportunities.has(o)) return `opportunity:${o}`;
  }
  return `${kind}:${id}`;
}

function render(c: TwentyConfig, l: Labels, g: Graph, itemId: string): { title: string; text: string; updated: string } | undefined {
  const [kind, id] = itemId.split(":") as [string, string];
  const people = c.objects.includes("person");
  let updated = "";
  const seen = (r?: { updatedAt?: unknown }) => { const u = str(r?.updatedAt); if (u > updated) updated = u; };
  const extras = (object: Obj, r: Rec) => (c.fields[object] ?? []).map((f) => { const v = extra(l, object, f, r[f]); return v ? `- ${humanName(f)}: ${v}` : ""; }).filter(Boolean);
  const about = (lk?: { opportunity: string[]; person: string[] }) => {
    if (!lk) return "";
    const names = [...lk.opportunity.map((o) => str(g.opportunities.get(o)?.name)), ...(people ? lk.person.map((p) => personName(g.people.get(p))) : [])].filter(Boolean);
    return names.length ? `About: ${names.join(", ")}\n\n` : "";
  };
  const noteText = (n: Rec, level: string) => {
    seen(n); seen(g.links.get(n.id));
    const body = bodyOf(n);
    return `${level} ${one(str(n.title)) || "Note"}, ${day(n.createdAt)}\n\n${about(g.links.get(n.id))}${body}`.trim();
  };
  const taskText = (t: Rec, level: string) => {
    seen(t); seen(g.links.get(t.id));
    const meta = [label(l, "task", "status", t.status), t.dueAt ? `due ${day(t.dueAt)}` : ""].filter(Boolean).join(", ");
    return `${level} ${one(str(t.title)) || "Task"}${meta ? ` (${meta})` : ""}\n\n${about(g.links.get(t.id))}${bodyOf(t)}`.trim();
  };
  const oppText = (o: Rec, level: string) => {
    seen(o);
    const contact = people ? personName(g.people.get(str(o.pointOfContactId))) : "";
    const fields = [label(l, "opportunity", "stage", o.stage) ? `- Stage: ${label(l, "opportunity", "stage", o.stage)}` : "",
      money(o.amount) ? `- Amount: ${money(o.amount)}` : "", o.closeDate ? `- Close date: ${day(o.closeDate)}` : "",
      contact ? `- Point of contact: ${contact}` : "", ...extras("opportunity", o)].filter(Boolean);
    return `${level} ${one(str(o.name)) || "Opportunity"}${fields.length ? `\n\n${fields.join("\n")}` : ""}`;
  };
  const byDate = (a: Rec, b: Rec) => str(a.createdAt).localeCompare(str(b.createdAt)) || a.id.localeCompare(b.id);
  const notesOf = (home: string) => [...g.notes.values()].filter((n) => homeOf(g, n.id, "note") === home).sort(byDate);
  const tasksOf = (home: string) => [...g.tasks.values()].filter((t) => homeOf(g, t.id, "task") === home).sort(byDate);
  const tail = (home: string, level: string) => {
    const out: string[] = [];
    const ns = c.objects.includes("note") ? notesOf(home) : [], ts = c.objects.includes("task") ? tasksOf(home) : [];
    if (ns.length) out.push(`${level} Notes\n\n${ns.map((n) => noteText(n, `${level}#`)).join("\n\n")}`);
    if (ts.length) out.push(`${level} Tasks\n\n${ts.map((t) => taskText(t, `${level}#`)).join("\n\n")}`);
    return out;
  };

  if (kind === "company") {
    const co = g.companies.get(id);
    if (!co) return undefined;
    seen(co);
    const addr = co.address as { addressCity?: string; addressCountry?: string } | undefined;
    const fields = [str((co.domainName as { primaryLinkUrl?: string } | undefined)?.primaryLinkUrl) ? `- Website: ${str((co.domainName as { primaryLinkUrl?: string }).primaryLinkUrl)}` : "",
      typeof co.employees === "number" ? `- Employees: ${co.employees}` : "",
      [str(addr?.addressCity), str(addr?.addressCountry)].filter(Boolean).length ? `- Location: ${[str(addr?.addressCity), str(addr?.addressCountry)].filter(Boolean).join(", ")}` : "",
      co.idealCustomerProfile === true ? "- Ideal customer profile: yes" : "",
      money(co.annualRecurringRevenue) ? `- Annual recurring revenue: ${money(co.annualRecurringRevenue)}` : "",
      ...extras("company", co)].filter(Boolean);
    const parts = [`# ${one(str(co.name)) || "Company"}`];
    if (fields.length) parts.push(fields.join("\n"));
    if (people) {
      const ps = [...g.people.values()].filter((p) => str(p.companyId) === id).sort((a, b) => personName(a).localeCompare(personName(b)) || a.id.localeCompare(b.id));
      ps.forEach(seen);
      const lines = ps.map((p) => { const n = personName(p); const j = one(str(p.jobTitle)); return n ? `- ${n}${j ? `, ${j}` : ""}` : ""; }).filter(Boolean);
      if (lines.length) parts.push(`## People\n\n${lines.join("\n")}`);
    }
    if (c.objects.includes("opportunity")) {
      const os = [...g.opportunities.values()].filter((o) => str(o.companyId) === id).sort(byDate);
      if (os.length) parts.push(`## Opportunities\n\n${os.map((o) => oppText(o, "###")).join("\n\n")}`);
    }
    parts.push(...tail(itemId, "##"));
    return { title: one(str(co.name)) || "Company", text: parts.join("\n\n") + "\n", updated };
  }
  if (kind === "opportunity") {
    const o = g.opportunities.get(id);
    if (!o) return undefined;
    return { title: one(str(o.name)) || "Opportunity", text: [oppText(o, "#"), ...tail(itemId, "##")].join("\n\n") + "\n", updated };
  }
  if (kind === "note") { const n = g.notes.get(id); return n ? { title: one(str(n.title)) || "Note", text: noteText(n, "#") + "\n", updated } : undefined; }
  if (kind === "task") { const t = g.tasks.get(id); return t ? { title: one(str(t.title)) || "Task", text: taskText(t, "#") + "\n", updated } : undefined; }
  return undefined;
}

/** Reads the whole workspace in scope. */
async function loadAll(ctx: RunContext, c: TwentyConfig): Promise<Graph> {
  const g = emptyGraph();
  for (const r of await all(ctx, c.base_url, "company")) g.companies.set(r.id, r);
  if (c.objects.includes("person")) for (const r of await all(ctx, c.base_url, "person")) g.people.set(r.id, r);
  if (c.objects.includes("opportunity")) for (const r of await all(ctx, c.base_url, "opportunity")) g.opportunities.set(r.id, r);
  for (const kind of ["note", "task"] as const) {
    if (!c.objects.includes(kind)) continue;
    for (const r of await all(ctx, c.base_url, kind)) g[kind === "note" ? "notes" : "tasks"].set(r.id, r);
    for (const t of await all(ctx, c.base_url, `${kind}Target`)) addLink(g, t, kind);
  }
  return g;
}

/** Reads what the documents of these companies, opportunities, notes and tasks are made of. */
async function loadFor(ctx: RunContext, c: TwentyConfig, want: { company: Set<string>; opportunity: Set<string>; note: Set<string>; task: Set<string> }): Promise<Graph> {
  const g = emptyGraph();
  const b = c.base_url;
  // Opportunities, notes and tasks first: they may lead to companies.
  if (c.objects.includes("opportunity")) for (const r of await byIds(ctx, b, "opportunity", "id", want.opportunity)) { g.opportunities.set(r.id, r); if (str(r.companyId)) want.company.add(str(r.companyId)); }
  const linkCols = { company: "targetCompanyId", person: "targetPersonId", opportunity: "targetOpportunityId" };
  for (const kind of ["note", "task"] as const) {
    if (!c.objects.includes(kind)) continue;
    for (const t of await byIds(ctx, b, `${kind}Target`, `${kind}Id`, want[kind])) addLink(g, t, kind);
  }
  // People and opportunities named by those links, to find their companies.
  const viaPeople = new Set<string>(), viaOpps = new Set<string>();
  for (const l of g.links.values()) { l.company.forEach((x) => want.company.add(x)); l.person.forEach((x) => viaPeople.add(x)); l.opportunity.forEach((x) => viaOpps.add(x)); }
  if (c.objects.includes("person")) for (const r of await byIds(ctx, b, "person", "id", viaPeople)) { if (str(r.companyId)) want.company.add(str(r.companyId)); }
  if (c.objects.includes("opportunity")) for (const r of await byIds(ctx, b, "opportunity", "id", [...viaOpps].filter((x) => !g.opportunities.has(x)))) { g.opportunities.set(r.id, r); if (str(r.companyId)) want.company.add(str(r.companyId)); }

  // Everything the wanted companies' documents hold.
  for (const r of await byIds(ctx, b, "company", "id", want.company)) g.companies.set(r.id, r);
  const companies = [...g.companies.keys()];
  if (c.objects.includes("person")) for (const r of await byIds(ctx, b, "person", "companyId", companies)) g.people.set(r.id, r);
  if (c.objects.includes("opportunity")) for (const r of await byIds(ctx, b, "opportunity", "companyId", companies)) g.opportunities.set(r.id, r);
  const holders = { company: companies, person: [...g.people.keys()], opportunity: [...g.opportunities.keys()] };
  for (const kind of ["note", "task"] as const) {
    if (!c.objects.includes(kind)) continue;
    const ids = new Set<string>(want[kind]);
    for (const [col, list] of Object.entries(holders) as [keyof typeof linkCols, string[]][]) {
      // Links name their target as targetCompanyId (Twenty 1.x) or companyId (older workspaces); both are asked.
      for (const t of await byIds(ctx, b, `${kind}Target`, linkCols[col], list).catch(() => byIds(ctx, b, `${kind}Target`, col + "Id", list))) { addLink(g, t, kind); ids.add(str(t[`${kind}Id`])); }
    }
    for (const r of await byIds(ctx, b, kind, "id", ids)) g[kind === "note" ? "notes" : "tasks"].set(r.id, r);
  }
  // People named as points of contact, by name only.
  if (c.objects.includes("person")) {
    const contacts = [...g.opportunities.values()].map((o) => str(o.pointOfContactId)).filter((x) => x && !g.people.has(x));
    for (const r of await byIds(ctx, b, "person", "id", contacts)) g.people.set(r.id, r);
  }
  return g;
}

function* emit(c: TwentyConfig, l: Labels, g: Graph, ids: Iterable<string>, known: (id: string) => string | undefined): Generator<UpstreamItem> {
  const done = new Set<string>();
  for (const itemId of ids) {
    if (done.has(itemId)) continue;
    done.add(itemId);
    const r = render(c, l, g, itemId);
    if (!r) { if (known(itemId)) yield { item_id: itemId, deleted: true }; continue; }
    const [kind, id] = itemId.split(":");
    yield { item_id: itemId, title: r.title, mime: "text/markdown", version: `sha256:${sha256Hex(r.text).slice(0, 16)}`, text: r.text,
            url: `${appUrl(c.base_url)}/object/${kind}/${id}`, ...(r.updated ? { updated_at_source: r.updated } : {}) };
  }
}

/** Every document a graph makes: one per company, and the opportunities, notes and tasks that reach no company. */
function homes(c: TwentyConfig, g: Graph): string[] {
  const out = [...g.companies.keys()].map((id) => `company:${id}`);
  if (c.objects.includes("opportunity")) for (const o of g.opportunities.values()) if (!g.companies.has(str(o.companyId))) out.push(`opportunity:${o.id}`);
  if (c.objects.includes("note")) for (const n of g.notes.keys()) { const h = homeOf(g, n, "note"); if (h.startsWith("note:")) out.push(h); }
  if (c.objects.includes("task")) for (const t of g.tasks.keys()) { const h = homeOf(g, t, "task"); if (h.startsWith("task:")) out.push(h); }
  return out;
}

export const twenty: SourceProfile = {
  kind: "twenty",
  label: "Twenty CRM",
  userHosts: true,
  credential: { kind: "api_key", required: true, scopes: ["read"],
    hint: "A Twenty API key (Settings, APIs & Webhooks, Create API key) whose role can only read." },
  fullEveryDays: 1,

  config(input) {
    const base = parseBaseUrl(input.base_url);
    if (!base) throw invalid("base_url must be the address of the Twenty workspace, such as https://crm.example.com");
    const objects = (input.objects === undefined ? [...OBJECTS] : strings(input.objects, "objects").map((o) => o.toLowerCase())) as Obj[];
    if (objects.some((o) => !(OBJECTS as readonly string[]).includes(o))) throw invalid(`objects must list any of ${OBJECTS.join(", ")}`);
    if (!objects.includes("company")) throw invalid("objects must include company: documents are made per company");
    const fields: TwentyConfig["fields"] = {};
    if (input.fields !== undefined && input.fields !== null) {
      if (typeof input.fields !== "object" || Array.isArray(input.fields)) throw invalid("fields must map an object to a list of field names");
      for (const [o, list] of Object.entries(input.fields as Record<string, unknown>)) {
        if (!(OBJECTS as readonly string[]).includes(o)) throw invalid(`fields: ${o} isn't one of ${OBJECTS.join(", ")}`);
        const names = strings(list, `fields.${o}`, { max: 30, pattern: /^[A-Za-z][A-Za-z0-9_]{0,62}$/ });
        if (names.length) fields[o as Obj] = names;
      }
    }
    return { base_url: base, objects: OBJECTS.filter((o) => objects.includes(o)), fields };
  },

  needsCredential: () => true,
  target: (c) => cfgOf(c).base_url.toLowerCase(),
  summary: (c) => { const t = cfgOf(c); return `${new URL(t.base_url).host}; ${t.objects.join(", ")}`; },
  defaultName: (c) => `Twenty ${new URL(cfgOf(c).base_url).host}`.slice(0, 120),

  async check(ctx) {
    const c = cfgOf(ctx.config);
    const d = await get(ctx, c.base_url, "/rest/companies?limit=1&depth=0");
    if (!d.data || typeof d.data !== "object") throw new SourceError("not_found", "That address answered, but not like a Twenty workspace. Check the address.");
    return { account: `${new URL(c.base_url).host} (Twenty)` };
  },

  async *run(ctx: RunContext): AsyncGenerator<UpstreamItem> {
    const c = cfgOf(ctx.config);
    const prev = (ctx.cursor ?? {}) as { since?: string };
    let newest = prev.since ?? "";
    const note = (r: Rec) => { for (const t of [r.updatedAt, r.deletedAt]) if (typeof t === "string" && t > newest) newest = t; };
    const l = await labels(ctx, c.base_url);

    if (ctx.full || !prev.since) {
      const g = await loadAll(ctx, c);
      for (const m of [g.companies, g.people, g.opportunities, g.notes, g.tasks]) for (const r of m.values()) note(r);
      for (const x of g.links.values()) if (x.updatedAt && x.updatedAt > newest) newest = x.updatedAt;
      yield* emit(c, l, g, homes(c, g), ctx.known);
      ctx.commit(newest ? { since: newest } : prev);
      return;
    }

    // Incremental: what changed or was soft-deleted since the cursor, and the documents it belongs to.
    const since = prev.since;
    const want = { company: new Set<string>(), opportunity: new Set<string>(), note: new Set<string>(), task: new Set<string>() };
    const gone = new Set<string>();
    const changed = async (object: string) => [
      ...await all(ctx, c.base_url, object, `updatedAt[gt]:${q(since)}`),
      ...await all(ctx, c.base_url, object, `deletedAt[gt]:${q(since)}`),
    ];
    for (const r of await changed("company")) { note(r); if (r.deletedAt) gone.add(`company:${r.id}`); else want.company.add(r.id); }
    if (c.objects.includes("person")) for (const r of await changed("person")) { note(r); if (str(r.companyId)) want.company.add(str(r.companyId)); }
    if (c.objects.includes("opportunity")) for (const r of await changed("opportunity")) {
      note(r);
      if (r.deletedAt) { gone.add(`opportunity:${r.id}`); if (str(r.companyId)) want.company.add(str(r.companyId)); }
      else want.opportunity.add(r.id);
    }
    for (const kind of ["note", "task"] as const) {
      if (!c.objects.includes(kind)) continue;
      for (const r of await changed(kind)) { note(r); want[kind].add(r.id); if (r.deletedAt) gone.add(`${kind}:${r.id}`); }
      for (const t of await changed(`${kind}Target`)) {
        note(t);
        if (str(t[`${kind}Id`])) want[kind].add(str(t[`${kind}Id`]));
        for (const col of ["targetCompanyId", "companyId"]) if (str(t[col])) want.company.add(str(t[col]));
        for (const col of ["targetOpportunityId", "opportunityId"]) if (str(t[col])) want.opportunity.add(str(t[col]));
      }
    }
    if (!want.company.size && !want.opportunity.size && !want.note.size && !want.task.size && !gone.size) { ctx.commit({ since: newest }); return; }

    const asked = { opportunity: new Set(want.opportunity), note: new Set(want.note), task: new Set(want.task) };
    const g = await loadFor(ctx, c, want);
    const ids = [...gone].filter((id) => ctx.known(id));
    for (const id of ids) yield { item_id: id, deleted: true };
    // Records that moved into a company leave their own documents; records that left one get them back.
    const items = [...[...g.companies.keys()].map((id) => `company:${id}`), ...[...want.company].map((id) => `company:${id}`)];
    for (const o of asked.opportunity) items.push(`opportunity:${o}`);
    for (const kind of ["note", "task"] as const) for (const id of asked[kind]) items.push(`${kind}:${id}`);
    const out = new Set<string>();
    for (const id of items) {
      if (gone.has(id)) continue;
      const [kind, rid] = id.split(":");
      if (kind === "note" || kind === "task") {
        const home = homeOf(g, rid, kind);
        if (home !== id && ctx.known(id)) yield { item_id: id, deleted: true };
        if (g[kind === "note" ? "notes" : "tasks"].has(rid)) out.add(home);
        continue;
      }
      if (kind === "opportunity") {
        const o = g.opportunities.get(rid);
        if (o && g.companies.has(str(o.companyId))) { if (ctx.known(id)) yield { item_id: id, deleted: true }; out.add(`company:${str(o.companyId)}`); continue; }
      }
      out.add(id);
    }
    yield* emit(c, l, g, out, ctx.known);
    ctx.commit({ since: newest });
  },
};
