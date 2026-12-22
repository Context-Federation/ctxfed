import { Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, type KnowledgeSourceItem, type Me, type SourcesData } from "../api";
import { ActionMenu } from "../components/ActionMenu";
import { useMessages } from "../components/Messages";
import { Back, Row, Rows } from "../components/Nav";
import { More } from "../components/SpacePicker";
import { Button, Confirm, inputCls, list, LoadError, plural, spaceName } from "../components/ui";
import { placeOf } from "./Knowledge";

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const every = (m: number) => (m < 60 ? `Every ${m} minutes` : m === 60 ? "Every hour" : m < 1440 ? `Every ${m / 60} hours` : m === 1440 ? "Every day" : `Every ${m / 1440} days`);
const KIND: Record<string, string> = { github: "GitHub", linear: "Linear", twenty: "Twenty" };
const TWENTY_OBJECTS = [
  { key: "person", label: "People", hint: "names and job titles only" },
  { key: "opportunity", label: "Opportunities" },
  { key: "note", label: "Notes" },
  { key: "task", label: "Tasks" },
];

/** What stops a source from keeping up, if anything does. A source someone paused is fine. */
export const problem = (s: KnowledgeSourceItem) => (s.running ? "" : s.last_run?.errors[0]?.message ?? (s.state === "error" || s.last_run?.outcome === "failed" ? "It stopped, and its documents are not up to date." : ""));

/** It could be read before, or never, and has no key: a private repository looks like one that isn't there. */
const needsToken = (s: KnowledgeSourceItem) => s.kind === "github" && !s.credential && !s.running && s.last_run?.errors[0]?.code === "not_found";
/** The same, with who can do something about it when this person can't. */
const wrongWith = (s: KnowledgeSourceItem, data: SourcesData, space: string) => { const by = data.owners ?? [];
  return `${problem(s)}${needsToken(s) && !s.can_manage ? ` An owner of ${spaceName(space)}${by.length && by.length < 4 ? ` (${list(by, "or")})` : ""} can add one.` : ""}`; };

/** The sources of a space, for editors and owners (Knowledge Library §7.4, §7.5). Looks again every few seconds while one
 *  syncs, and says when the documents changed. */
export function useSources(space: string, onSynced: () => void) {
  const [data, setData] = useState<SourcesData | null>(null), [failed, setFailed] = useState("");
  const latest = useRef(0), seen = useRef<string | undefined>(undefined), synced = useRef(onSynced);
  synced.current = onSynced;
  const load = useCallback(() => {
    const n = ++latest.current;
    api.get<SourcesData>(`/knowledge/sources?space=${encodeURIComponent(space)}`).then((d) => { if (n === latest.current) { setData(d); setFailed(""); } }, (e: Error) => { if (n === latest.current) { setData(null); setFailed(e.message); } });
  }, [space]);
  useEffect(() => { seen.current = undefined; setData(null); load(); }, [load]);
  useEffect(() => {
    const sig = data ? data.sources.map((s) => `${s.id}:${s.documents}:${s.last_run?.finished_at ?? ""}`).join(",") : undefined;
    if (seen.current !== undefined && sig !== undefined && sig !== seen.current) synced.current();
    if (sig !== undefined) seen.current = sig;
    if (!data?.sources.some((s) => s.running)) return;
    const t = setTimeout(load, 2500);
    return () => clearTimeout(t);
  }, [data, load]);
  return { data, failed, load };
}

/** One quiet row on the Documents page, for people who can do something about it. A source that failed says so here. */
export function SourcesRow({ data, to }: { data: SourcesData; to: string }) {
  if (!data.visible || (data.enabled && !data.can_manage && !data.sources.length)) return null;
  const bad = data.sources.filter(problem), kinds = (xs: KnowledgeSourceItem[]) => [...new Set(xs.map((s) => KIND[s.kind] ?? s.kind))];
  const from = kinds(data.sources.filter((s) => s.state === "active")), off = kinds(data.sources.filter((s) => s.state !== "active"));
  return <Rows><Row to={to} title="Sources">{bad.length ? <span className="text-danger [overflow-wrap:anywhere]">{bad[0].name}: {wrongWith(bad[0], data, data.space ?? "")}{bad.length > 1 ? ` ${bad.length - 1} more need a look.` : ""}</span>
    : !data.enabled ? "Off on this server" : data.sources.some((s) => s.running) ? "Updating now" : from.length ? `Kept up to date from ${list(from)}${off.length ? `. ${list(off)} ${off.length > 1 ? "are" : "is"} paused.` : ""}` : off.length ? `Paused. Documents from ${list(off)} are not being updated.` : `Keep documents up to date from ${list(data.kinds.map((k) => KIND[k.kind] ?? k.label), "or")}`}</Row></Rows>;
}

/** Where a space's documents come from by themselves: editors run and pause a source, owners connect and remove one. */
export function SourcesPage({ me }: { me: Me }) {
  const [params] = useSearchParams(), space = placeOf(params, me);
  const { data, failed, load } = useSources(space, () => undefined);
  const { say, setNotice, setError } = useMessages();
  const [adding, setAdding] = useState(false), [keyFor, setKeyFor] = useState<string | null>(null), [removing, setRemoving] = useState<{ s: KnowledgeSourceItem; from: HTMLElement | null } | null>(null);
  useEffect(() => { setAdding(false); setKeyFor(null); }, [space]);
  const act = async (fn: () => Promise<{ message: string }>) => {
    try { setNotice((await fn()).message); } catch (e) { setError((e as Error).message); }
    load();
  };
  const set = (s: KnowledgeSourceItem, b: Record<string, string>) => act(() => api.patch(`/knowledge/sources/${s.id}`, b));
  return (
    <div>
      <Back to={`/knowledge?space=${encodeURIComponent(space)}`}>Documents</Back>
      <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-9"><h1 className="text-[28px] font-semibold tracking-tight">Sources</h1>
        {data?.enabled && data.can_manage && !adding ? <Button id="src-add" variant="primary" onClick={() => setAdding(true)}><Plus size={16} aria-hidden />Connect a source</Button> : null}</div>
      <p className="mt-2 max-w-[60ch] text-graphite">They keep the documents in {spaceName(space)} up to date. They only read, and never change anything there.</p>
      {failed ? <div className="mt-4"><LoadError message={failed} retry={load} /></div> : !data ? <div aria-busy className="mt-6 h-40 rounded-md bg-sheet" />
        : !data.enabled ? <p className="mt-6 text-sm">{data.message}</p> : !data.visible ? <p className="mt-6 text-sm">People who can add things in this space see its sources.</p> : null}
      {adding && data ? <AddSource data={data} space={space} note={me.documents_note} onCancel={() => { setAdding(false); setTimeout(() => document.getElementById("src-add")?.focus()); }}
        onDone={(m) => { setAdding(false); say({ text: m, link: { to: `/knowledge?space=${encodeURIComponent(space)}`, label: "See documents" }, focus: true }); load(); }} /> : null}

      {data?.enabled && data.visible ? data.sources.length ? <ul className="mt-6 divide-y divide-rule rounded-lg border border-rule bg-sheet">{data.sources.map((s) => {
        const wrong = wrongWith(s, data, space), cred = data.kinds.find((k) => k.kind === s.kind)?.credential;
        const usesKey = !!cred && (cred.required || !!s.credential || s.config.private === true);
        const keyGone = usesKey && !s.credential;                    // whoever connected it left: resuming needs a new key
        const word = s.kind === "github" ? "token" : "API key", left = s.last_run ? s.last_run.counts.skipped + s.last_run.counts.failed : 0;
        const state = s.running ? "Syncing…" : s.state === "paused" ? "Paused" : s.state === "error" ? "Stopped" : s.state === "disabled" ? "Off" : "";
        return (
          <li key={s.id} aria-label={s.name} className="px-4 py-4">
            <p className="flex flex-wrap items-baseline gap-x-3"><span className="font-medium [overflow-wrap:anywhere]">{s.name}</span>{state ? <span className={`text-[13px] font-medium ${s.state === "error" && !s.running ? "text-danger" : "text-graphite"}`}>{state}</span> : null}</p>
            {wrong ? <p className="mt-1 text-sm text-danger">{wrong}</p> : null}
            <p className="mt-1 text-[13px] text-graphite [overflow-wrap:anywhere]">{[KIND[s.kind] ?? s.kind, ...s.summary.split(", ").filter((x, i) => x && (i || x !== s.name))].join(", ")}</p>
            <p className="mt-0.5 text-[13px] text-graphite">{plural(s.documents, "document")}, {s.last_ok_at ? <>last synced <time dateTime={s.last_ok_at}>{when(s.last_ok_at)}</time></> : "not synced yet"}. {"every_minutes" in s.schedule ? every(s.schedule.every_minutes) : "Only when you sync it"}.{s.propose === "on_change" ? " Drafts memories after each sync." : ""}</p>
            {s.credential ? <p className="mt-0.5 text-[13px] text-graphite">Signed in as {s.credential.account}, connected by {s.credential.owner}.</p> : null}
            {!wrong && left ? <p className="mt-0.5 text-[13px] text-graphite">{plural(left, "item")} left out: too large, or not readable.</p> : null}
            <div className="relative mt-3 flex flex-wrap gap-2">
              {needsToken(s) && !keyGone && s.can_manage && keyFor !== s.id ? <Button id={`src-key-open-${s.id}`} variant="primary" onClick={() => setKeyFor(s.id)}>Add a token</Button> : null}
              {keyGone ? s.can_manage && keyFor !== s.id ? <Button id={`src-key-open-${s.id}`} variant="primary" onClick={() => setKeyFor(s.id)}>Enter your {word}</Button> : null
                : s.state === "active" || s.state === "error" ? <Button disabled={s.running} onClick={() => void act(() => api.post(`/knowledge/sources/${s.id}/sync`))}><RefreshCw size={14} aria-hidden />Sync now</Button>
                : <Button onClick={() => void set(s, { state: "active" })}>Resume</Button>}
              {s.can_manage && usesKey && !keyGone && s.state === "error" && keyFor !== s.id ? <Button id={`src-key-open-${s.id}`} onClick={() => setKeyFor(s.id)}>Replace {word}</Button> : null}
              <ActionMenu label="More" items={[
                !keyGone && s.state === "active" && { label: "Pause", run: () => void set(s, { state: "paused" }) },
                !keyGone && s.state === "error" && { label: "Resume", run: () => void set(s, { state: "active" }) },
                data.server_proposals && s.propose !== "off" && !s.running && !!s.documents && { label: "Draft memories now", run: () => void act(() => api.post(`/knowledge/sources/${s.id}/draft`)) },
                s.can_manage && data.server_proposals && (s.propose === "on_change" ? { label: "Stop drafting memories", run: () => void set(s, { propose: "manual" }) } : { label: "Draft after each sync", run: () => void set(s, { propose: "on_change" }) }),
                s.can_manage && usesKey && !keyGone && s.state !== "error" && { label: `Replace ${word}`, run: () => setKeyFor(s.id) },
                s.can_manage && { label: "Remove", danger: true, run: (from) => setRemoving({ s, from }) }]} />
            </div>
            {keyFor === s.id ? <SourceKey source={s} first={!usesKey} word={word} hint={cred?.hint ?? ""} onCancel={(form) => { const li = form?.closest("li"); setKeyFor(null); setTimeout(() => (document.getElementById(`src-key-open-${s.id}`) ?? li?.querySelector<HTMLElement>("[aria-expanded]"))?.focus()); }}
              onDone={(m) => { setKeyFor(null); say({ text: m, focus: true }); load(); }} /> : null}
          </li>);
      })}</ul> : adding ? null : <p className="mt-6 border-y border-rule py-10 text-center text-sm text-graphite">{data.can_manage ? `None yet. Connect ${list(data.kinds.map((k) => KIND[k.kind] ?? k.label), "or")}.` : "None yet. Owners of this space can connect one."}</p> : null}
      <Confirm open={!!removing} onOpenChange={(o) => { if (!o) setRemoving(null); }} from={removing?.from} title={`Remove ${removing?.s.name ?? ""}?`} action="Remove source"
        body={<p>Its {plural(removing?.s.documents ?? 0, "document")}{removing?.s.credential ? " and its saved key" : ""} {removing?.s.credential || removing?.s.documents !== 1 ? "are" : "is"} deleted here. This can't be undone. Memories drafted from them stay.</p>}
        onConfirm={() => { const s = removing!.s; void act(() => api.del<{ message: string }>(`/knowledge/sources/${s.id}`)); }} />
    </div>
  );
}

/** A new token or API key for a source: the old one expired, or the person who connected it left. Its documents stay. */
function SourceKey({ source, first, word, hint, onCancel, onDone }: { source: KnowledgeSourceItem; first: boolean; word: string; hint: string; onCancel: (form: HTMLElement | null) => void; onDone: (m: string) => void }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { const t = setTimeout(() => field.current?.focus()); return () => clearTimeout(t); }, []);
  const submit = async () => {
    if (!key.trim()) { setProblem(`Enter the ${first ? "" : "new "}${word}.`); field.current?.focus(); return; }
    setBusy(true);
    try { onDone((await api.patch<{ message: string }>(`/knowledge/sources/${source.id}`, { secret: key.trim() })).message); }
    catch (e) { setProblem((e as Error).message); setBusy(false); }
  };
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }} className="mt-4 max-w-[65ch] border-t border-rule pt-3">
      <label className="text-sm font-medium">{first ? "Token" : `New ${word}`} for {source.name}
        <input ref={field} type="password" value={key} onChange={(e) => { setKey(e.target.value); setProblem(""); }} autoComplete="off" aria-invalid={!!problem} aria-describedby={`src-new-key-${source.id}`} className={`${inputCls} mt-1`} /></label>
      <p id={`src-new-key-${source.id}`} className="mt-1 text-sm text-graphite">{hint} It is checked first, then {source.credential ? "it replaces the saved one" : "saved"} encrypted and used for every sync from now on. The documents stay.</p>
      {problem ? <p role="alert" className="mt-2 text-sm text-danger">{problem}</p> : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" type="submit" disabled={busy}>{busy ? "Checking…" : `Save ${word}`}</Button>
        <Button type="button" onClick={() => onCancel(field.current)}>Cancel</Button>
      </div>
    </form>
  );
}

function AddSource({ data, space, note, onCancel, onDone }: { data: SourcesData; space: string; note?: string; onCancel: () => void; onDone: (m: string) => void }) {
  const [kind, setKind] = useState(data.kinds[0]?.kind ?? "github");
  const [f, setF] = useState({ repo: "", ref: "", include: "", token: "", key: "", teams: "", projects: "", base: "", every: "360" });
  const [objects, setObjects] = useState<string[]>(TWENTY_OBJECTS.map((o) => o.key));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => { setF({ ...f, [k]: e.target.value }); setProblem(""); };
  const lines = (s: string) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
  const cred = data.kinds.find((k) => k.kind === kind)?.credential, form = useRef<HTMLFormElement>(null);
  useEffect(() => { form.current?.querySelector("select")?.focus(); }, []);
  const submit = async () => {
    if (kind === "github" && !f.repo.trim()) { setProblem("Enter the repository, as owner/repo."); return; }
    if (kind === "linear" && (!f.key.trim() || (!f.teams.trim() && !f.projects.trim()))) { setProblem("Enter the API key and at least one team or project."); return; }
    if (kind === "twenty" && (!f.base.trim() || !f.key.trim())) { setProblem("Enter the workspace's address and an API key."); return; }
    setBusy(true);
    try {
      const config = kind === "github" ? { repo: f.repo.trim(), ...(f.ref.trim() ? { ref: f.ref.trim() } : {}), ...(lines(f.include).length ? { include: lines(f.include) } : {}) }
        : kind === "twenty" ? { base_url: f.base.trim(), objects: ["company", ...objects] }
        : { teams: lines(f.teams), projects: lines(f.projects) };
      const r = await api.post<{ message: string }>("/knowledge/sources", { space, kind, config, every_minutes: f.every === "manual" ? null : Number(f.every),
        ...(kind === "github" ? (f.token.trim() ? { secret: f.token.trim() } : {}) : { secret: f.key.trim() }) });
      onDone(r.message);
    } catch (e) { setProblem((e as Error).message); }
    finally { setBusy(false); }
  };
  const field = (id: string, label: string, k: keyof typeof f, o: { hint?: string; placeholder?: string; secret?: boolean; note?: string; url?: boolean } = {}) => (
    <div><label className="text-sm font-medium">{label}{o.note ? <span className="font-normal text-graphite"> ({o.note})</span> : null}
      <input value={f[k]} onChange={set(k)} type={o.secret ? "password" : "text"} placeholder={o.placeholder} autoComplete="off" inputMode={o.url ? "url" : undefined} aria-describedby={o.hint ? id : undefined} className={`${inputCls} mt-1`} /></label>
      {o.hint ? <p id={id} className="mt-1 text-[13px] text-graphite">{o.hint}</p> : null}</div>);
  return (
    <form ref={form} noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }} className="mt-6 max-w-[34rem] space-y-4">
      <label className="block text-sm font-medium">From<select value={kind} onChange={(e) => { setKind(e.target.value); setProblem(""); }} className={`${inputCls} mt-1`}>
        {data.kinds.map((k) => <option key={k.kind} value={k.kind}>{k.label}</option>)}</select></label>
      {kind === "github" ? <>{field("src-repo-hint", "Repository", "repo", { placeholder: "owner/repo" })}{field("src-token-hint", "Token", "token", { secret: true, note: "private repositories only", hint: cred?.hint })}</>
        : kind === "twenty" ? <>{field("src-base-hint", "Workspace address", "base", { placeholder: "https://crm.example.com", url: true, hint: "The address you open Twenty at. For Twenty's cloud, use https://api.twenty.com." })}{field("src-tkey-hint", "API key", "key", { secret: true, hint: cred?.hint })}</>
        : <>{field("src-teams-hint", "Teams", "teams", { placeholder: "ENG, OPS" })}{field("src-projects-hint", "Projects", "projects", { note: "optional", placeholder: "Project names" })}{field("src-key-hint", "API key", "key", { secret: true, hint: `${cred?.hint ?? ""} Issues, projects and their documents are read; cancelled issues are left out.`.trim() })}</>}
      <details><More className="text-sm">More choices</More><div className="mt-2 space-y-4">
        {kind === "github" ? <>{field("src-ref-hint", "Branch", "ref", { placeholder: "The default branch" })}
          <div><label className="text-sm font-medium">Files<span className="font-normal text-graphite"> (one pattern a line)</span>
            <textarea value={f.include} onChange={set("include")} rows={3} placeholder={"README*\nAGENTS.md\ndocs/**/*.md"} aria-describedby="src-files-hint" className={`${inputCls} mt-1 font-mono text-[13px]`} /></label>
            <p id="src-files-hint" className="mt-1 text-[13px] text-graphite">Leave empty for READMEs, AGENTS.md and CLAUDE.md files, and Markdown under docs/, adr/ and rfc/.</p></div></> : null}
        {kind === "twenty" ? <fieldset><legend className="text-sm font-medium">What to read<span className="font-normal text-graphite"> (one document per company, with these in it)</span></legend>
          <div className="mt-1 flex flex-wrap gap-x-4">{TWENTY_OBJECTS.map((o) => (
            <label key={o.key} className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={objects.includes(o.key)} className="h-5 w-5 accent-[var(--color-iris)]"
              onChange={(e) => setObjects(e.target.checked ? [...objects, o.key] : objects.filter((x) => x !== o.key))} />{o.label}{o.hint ? <span className="text-graphite">({o.hint})</span> : null}</label>))}</div>
          <p className="mt-1 text-[13px] text-graphite">Email addresses and phone numbers are never read into documents.</p></fieldset> : null}
        <label className="block text-sm font-medium">Sync<select value={f.every} onChange={set("every")} className={`${inputCls} mt-1`}>
          {(data.schedules ?? []).map((m) => <option key={m} value={m}>{every(m)}</option>)}<option value="manual">Only when I sync it</option></select></label>
      </div></details>
      <p className="text-sm text-graphite">{space.startsWith("~") ? "Only you can read what it brings in." : `Everyone in ${spaceName(space)} (${plural(data.members ?? 1, "person", "people")}) can open what it brings in. ${note ?? "Their AI tools can read it."}`} {kind === "github" ? "A token" : "The key"} is saved encrypted and never shown again.</p>
      {problem ? <p role="alert" className="text-sm text-danger">{problem}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" type="submit" disabled={busy}>{busy ? "Checking…" : "Connect source"}</Button>
        <Button type="button" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
