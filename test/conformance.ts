// Runs the spec's conformance fixtures (specs/conformance) against this server.
// The fixture format is documented in specs/conformance/README.md.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CF, extensionBlock } from "../src/cf.js";
import type { Connection, ElicitResponse } from "../src/types.js";
import { clock } from "../src/util.js";
import type { KnowledgeSource, UpstreamItem } from "../src/knowledge/types.js";
import type { Embedder } from "../src/embeddings/types.js";
import type { SemanticIndexOptions } from "../src/embeddings/index.js";

/** Run with semantic search on (spec §6.2.1), with this embedder. */
export interface RunOptions { embedder?: () => Embedder; index?: SemanticIndexOptions }

export const FIXTURE_DIR = new URL("../conformance/fixtures/", import.meta.url).pathname;

type Json = unknown;
interface Assertion { path: string; [op: string]: Json }
interface Step {
  tool?: string; resource?: string; confirm?: string; reject?: string; version?: number; as?: string; by?: string; expect_ok?: boolean;
  ingest?: { source: string; items: UpstreamItem[]; full_listing?: boolean };
  args?: Record<string, Json>; elicit_response?: ElicitResponse; capture?: Record<string, string>; expect?: Assertion[];
}
export interface Fixture {
  id: string; title: string; required: boolean; seed: string; seed_extra?: Record<string, Json>;
  requires?: { capability?: string; optional_tools?: string; search_modes?: string };
  connections: Record<string, Omit<Connection, "client">>; steps: Step[];
}
export interface Outcome { id: string; title: string; required: boolean; failures: string[]; skipped?: string }
/** Fixtures for a companion spec live in a sub-folder (knowledge/, skills/) and use the seed one level up. */
export interface Fixture { dir?: string }

/** Whether this server advertises what a fixture requires (conformance/README.md, `requires`). */
export function unmetRequirement(f: Fixture, semantic = false): string | undefined {
  const r = f.requires;
  if (!r) return undefined;
  const ext = extensionBlock(true, semantic) as Record<string, unknown>;
  if (r.capability && !(r.capability in ext)) return `capability ${r.capability}`;
  if (r.optional_tools && !((ext.optional_tools as string[] | undefined) ?? []).includes(r.optional_tools)) return `optional tool ${r.optional_tools}`;
  if (r.search_modes && !((ext.search_modes as string[] | undefined) ?? []).includes(r.search_modes)) return `search mode ${r.search_modes}`;
  return undefined;
}

/** The core fixtures (F*.json), then the companion specs' fixtures in their folders (skills/SK*.json, knowledge/K*.json). */
export function loadFixtures(dir = FIXTURE_DIR): Fixture[] {
  const core = readdirSync(dir).filter((f) => /^F\d+.*\.json$/.test(f)).sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Fixture);
  // Companion specs: SK fixtures (Shared Skills) in skills/, K fixtures (Knowledge Library §13) in knowledge/.
  const companion = [["skills", /^SK\d+.*\.json$/], ["knowledge", /^K\d+.*\.json$/]] as const;
  const more = companion.flatMap(([sub, re]) => {
    const d = join(dir, sub);
    if (!existsSync(d)) return [];
    return readdirSync(d).filter((f) => re.test(f)).sort().map((f) => ({ ...JSON.parse(readFileSync(join(d, f), "utf8")), dir: sub }) as Fixture);
  });
  return [...core, ...more];
}

// ---- paths ----------------------------------------------------------------
function getDotted(v: Json, key: string): Json {
  return key.split(".").reduce<Json>((o, k) => (o && typeof o === "object" ? (o as Record<string, Json>)[k] : undefined), v);
}
/** Seed ids and captured values (strings, or numbers such as counts). */
type Vars = Record<string, string | number>;

export function evalPath(root: Json, path: string, vars: Vars): Json {
  if (path === "") return root;
  const tokens = path.match(/[^.[\]]+|\[[^\]]*\]/g) ?? [];
  let cur: Json[] = [root];
  let multi = false;
  for (const t of tokens) {
    if (t.startsWith("[")) {
      const inner = t.slice(1, -1);
      const next: Json[] = [];
      for (const c of cur) {
        if (!Array.isArray(c)) continue;
        if (inner === "*") { next.push(...c); multi = true; }
        else if (/^\d+$/.test(inner)) next.push(c[Number(inner)]);
        else {
          const [k, raw] = inner.split("=");
          const want = subst(raw, vars);
          next.push(...c.filter((x) => String(getDotted(x, k)) === want));
          multi = true;
        }
      }
      cur = next;
    } else {
      cur = cur.map((c) => (c && typeof c === "object" ? (c as Record<string, Json>)[t] : undefined));
    }
  }
  return multi ? cur.filter((x) => x !== undefined) : cur[0];
}

function subst(v: string, vars: Vars): string {
  return v.replace(/\$([a-z0-9_]+)/gi, (m, name) => (vars[name] === undefined ? m : String(vars[name])));
}
function substDeep<T>(v: T, vars: Vars): T {
  if (typeof v === "string") return (v.startsWith("$") && vars[v.slice(1)] !== undefined ? vars[v.slice(1)] : v) as T;
  if (Array.isArray(v)) return v.map((x) => substDeep(x, vars)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substDeep(x, vars)])) as T;
  return v;
}

// ---- assertions -----------------------------------------------------------
const asText = (v: Json) => (typeof v === "string" ? v : JSON.stringify(v) ?? "");
const deepEq = (a: Json, b: Json) => JSON.stringify(a) === JSON.stringify(b);

function check(result: Json, a: Assertion, vars: Vars): string | null {
  const v = evalPath(result, subst(a.path, vars), vars);
  const want = (k: string) => substDeep(a[k], vars);
  const show = (x: Json) => { const s = JSON.stringify(x); return s && s.length > 300 ? s.slice(0, 300) + "…" : s; };
  const fail = (msg: string) => `${a.path || "(result)"}: ${msg}; got ${show(v)}`;
  const list = Array.isArray(v) ? v : v === undefined ? [] : [v];
  if ("equals" in a) {
    const w = want("equals");
    const val = Array.isArray(v) && v.length === 1 && !Array.isArray(w) ? v[0] : v;
    if (!deepEq(val, w)) return fail(`expected ${show(w)}`);
  }
  if ("contains" in a && !list.some((x) => deepEq(x, want("contains")))) return fail(`expected to contain ${show(want("contains"))}`);
  if ("not_contains" in a && list.some((x) => deepEq(x, want("not_contains")))) return fail(`expected not to contain ${show(want("not_contains"))}`);
  if ("length" in a && (!Array.isArray(v) || v.length !== a.length)) return fail(`expected length ${a.length}`);
  if ("length_gte" in a && (!Array.isArray(v) || v.length < (a.length_gte as number))) return fail(`expected length ≥ ${a.length_gte}`);
  if ("lte" in a && !(typeof v === "number" && v <= (a.lte as number))) return fail(`expected ≤ ${a.lte}`);
  if ("gte" in a && !(typeof v === "number" && v >= (a.gte as number))) return fail(`expected ≥ ${a.gte}`);
  if ("empty" in a && !(v === undefined || v === null || (Array.isArray(v) && v.length === 0))) return fail("expected empty");
  const ci = a.ignore_case ? (s: string) => s.toLowerCase() : (s: string) => s;
  if ("text_contains" in a && !ci(asText(v)).includes(ci(String(want("text_contains"))))) return fail(`expected text to contain ${show(want("text_contains"))}`);
  if ("text_not_contains" in a && ci(asText(v)).includes(ci(String(want("text_not_contains"))))) return `${a.path || "(result)"}: expected text not to contain ${show(want("text_not_contains"))}`;
  for (const op of ["matches", "not_matches"] as const) {
    if (!(op in a)) continue;
    const { pattern, flags } = a[op] as { pattern: string; flags?: string };
    const hit = new RegExp(pattern, flags).test(asText(v));
    if (hit !== (op === "matches")) return fail(`expected ${op === "matches" ? "" : "no "}match for /${pattern}/${flags ?? ""}`);
  }
  if ("tokens_lte" in a && Math.ceil([...asText(v)].length / 4) > (a.tokens_lte as number)) return fail(`expected ≤ ${a.tokens_lte} tokens (chars/4), got ${Math.ceil([...asText(v)].length / 4)}`);
  if ("before" in a) {
    const [x, y] = want("before") as [Json, Json];
    const ix = list.findIndex((e) => deepEq(e, x)), iy = list.findIndex((e) => deepEq(e, y));
    if (ix < 0 || (iy >= 0 && iy < ix)) return fail(`expected ${show(x)} before ${show(y)}`);
  }
  if ("each_contained_in" in a) {
    const hay = asText(evalPath(result, a.each_contained_in as string, vars));
    const missing = list.filter((s) => !hay.includes(String(s)));
    if (missing.length) return fail(`not found whole in ${a.each_contained_in}: ${show(missing)}`);
  }
  return null;
}

// ---- running --------------------------------------------------------------
export async function runFixture(f: Fixture, dir = FIXTURE_DIR, opts: RunOptions = {}): Promise<Outcome> {
  const unmet = unmetRequirement(f, !!opts.embedder);
  if (unmet) return { id: f.id, title: f.title, required: f.required, failures: [], skipped: `needs ${unmet}` };
  const world = JSON.parse(readFileSync(join(dir, `${f.seed}.json`), "utf8"));
  const cf = new CF();
  const extra = (k: string) => ((f.seed_extra?.[k] as never[] | undefined) ?? []);
  cf.loadSeed({ ...world, memories: [...world.memories, ...extra("memories")], entities: [...world.entities, ...extra("entities")],
                links: [...(world.links ?? []), ...extra("links")] });
  // Knowledge Library sources (seed_extra.sources), loaded through the same test-only path.
  for (const s of extra("sources") as KnowledgeSource[]) cf.knowledge.putSource(s);
  // Semantic search on: everything is embedded before each step, as the background job would have done by then.
  const index = opts.embedder ? cf.enableEmbeddings(opts.embedder(), { ...opts.index, background: false }) : undefined;
  const savedNow = clock.now;
  clock.now = () => new Date(world.now);
  const vars: Vars = { ...world.ids, ...((f.seed_extra?.ids as Vars | undefined) ?? {}) };
  const failures: string[] = [];
  try {
    for (const [i, step] of f.steps.entries()) {
      const where = `step ${i + 1}`;
      if (step.ingest) {
        // One sync run of the source against a fake upstream that returns these items (conformance/README.md).
        let result: Json;
        try {
          result = await cf.knowledge.sync(subst(step.ingest.source, vars), substDeep(step.ingest.items, vars), { fullListing: !!step.ingest.full_listing, by: step.by! });
        } catch (e) { failures.push(`${where} (ingest): ${(e as Error).message}`); continue; }
        for (const a of step.expect ?? []) { const err = check(result, a, vars); if (err) failures.push(`${where} (ingest): ${err}`); }
        for (const [name, path] of Object.entries(step.capture ?? {})) {
          const v = evalPath(result, path, vars);
          const one = Array.isArray(v) && v.length === 1 ? v[0] : v;
          if (typeof one === "string" || typeof one === "number") vars[name] = one;
          else failures.push(`${where}: could not capture ${name} from ${path}`);
        }
        continue;
      }
      if (step.confirm) {
        const id = subst(step.confirm, vars);
        const ok = step.version !== undefined ? cf.confirmSkill(step.by!, id, step.version) : cf.confirm(step.by!, id);
        if (ok !== step.expect_ok) failures.push(`${where} (confirm by ${step.by}): expected ${step.expect_ok}, got ${ok}`);
        continue;
      }
      if (step.reject) {
        const ok = cf.reject(step.by!, subst(step.reject, vars));
        if (ok !== step.expect_ok) failures.push(`${where} (reject by ${step.by}): expected ${step.expect_ok}, got ${ok}`);
        continue;
      }
      await index?.drain();
      const c = f.connections[step.as!];
      const conn: Connection = { ...c, client: `fixture:${step.as}` };
      let result: Json;
      if (step.resource) {
        const r = cf.readResource(conn, step.resource);
        let json: Json; try { json = JSON.parse(r.text); } catch { json = undefined; }
        result = { text: r.text, json };
      } else {
        let elicited = false;
        result = await cf.callTool(conn, step.tool!, substDeep(step.args ?? {}, vars), async () => {
          elicited = true;
          return step.elicit_response ?? { action: "cancel" };
        });
        if (step.elicit_response && !elicited) failures.push(`${where}: expected the server to elicit, it did not`);
      }
      for (const a of step.expect ?? []) {
        const err = check(result, a, vars);
        if (err) failures.push(`${where} (${step.tool ?? step.resource}): ${err}`);
      }
      for (const [name, path] of Object.entries(step.capture ?? {})) {
        const v = evalPath(result, path, vars);
        if (typeof v === "string" || typeof v === "number") vars[name] = v;
        else failures.push(`${where}: could not capture ${name} from ${path}`);
      }
    }
  } finally {
    clock.now = savedNow;
  }
  return { id: f.id, title: f.title, required: f.required, failures };
}
