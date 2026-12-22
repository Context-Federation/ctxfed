import { Check, ChevronRight, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { api, ApiError, kindName, type ChecklistStep, type Me, type MoveSuggestion, type OverviewEntity, type SpaceOverview } from "../api";
import { LetTools } from "../components/LetTools";
import { Button, inputCls, KindMark, Notice, spaceName } from "../components/ui";

const TYPE: Record<string, [string, string]> = { project: ["Projects", "Project"], repo: ["Repositories", "Repository"], person: ["People", "Person"],
  organization: ["Organisations", "Organisation"], system: ["Systems", "System"], tool: ["Tools", "Tool"], place: ["Places", "Place"], topic: ["Topics", "Topic"],
  concept: ["Topics", "Topic"], event: ["Events", "Event"], customer: ["Customers", "Customer"] };
const typeName = (t: string, n = 2) => (TYPE[t] ?? [t, t])[n === 1 ? 1 : 0];
const SOURCE: Record<string, string> = { github: "GitHub", linear: "Linear", twenty: "Twenty", upload: "Upload" };
const STATE: Record<string, string> = { active: "Active", paused: "Paused", error: "Needs attention", disabled: "Stopped" };
const enc = encodeURIComponent;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "3 days ago", in a <time> so tests can mask it. */
function Ago({ iso, prefix = "" }: { iso: string | null; prefix?: string }) {
  if (!iso) return null;
  const s = (Date.parse(iso) - Date.now()) / 1000;
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const [n, unit]: [number, Intl.RelativeTimeFormatUnit] = Math.abs(s) < 3600 ? [s / 60, "minute"] : Math.abs(s) < 86400 ? [s / 3600, "hour"]
    : Math.abs(s) < 86400 * 30 ? [s / 86400, "day"] : Math.abs(s) < 86400 * 365 ? [s / (86400 * 30), "month"] : [s / (86400 * 365), "year"];
  return <time dateTime={iso} title={new Date(iso).toLocaleString()}>{prefix}{rtf.format(Math.round(n), unit)}</time>;
}

function Block({ id, title, action, children, description }: { id: string; title: string; action?: ReactNode; description?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="mt-10 scroll-mt-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id={`${id}-h`} className="text-[17px] font-semibold">{title}</h2>
        {action ? <div className="text-sm">{action}</div> : null}
      </div>
      {description ? <p className="mt-1 max-w-[65ch] text-sm text-graphite">{description}</p> : null}
      <div className="mt-3">{children}</div>
    </section>
  );
}

const box = "rounded-md border border-rule bg-sheet";
const crumb = "inline-flex min-h-11 min-w-11 items-center lg:min-h-0 lg:min-w-0";
const linkCls = "text-iris underline-offset-2 hover:underline";
const btnLink = "inline-flex min-h-11 items-center rounded-md px-4 text-sm font-medium lg:min-h-9";
const Empty = ({ children }: { children: ReactNode }) => <p className={`${box} px-4 py-5 text-sm text-graphite`}>{children}</p>;

// One space at a glance: who is in it, where things stand, what it knows about, its gaps, knowledge, review, skills,
// map and latest changes. Shared spaces also get a getting-started checklist.
export function SpaceOverviewPage({ me }: { me: Me }) {
  const path = useParams()["*"] ?? "";
  const [data, setData] = useState<SpaceOverview | null>(null);
  const [error, setError] = useState<{ message: string; status: number } | null>(null);
  const [notice, setNotice] = useState("");
  const [describing, setDescribing] = useState(false);
  const load = () => api.get<SpaceOverview>(`/spaces/${enc(path)}/overview`).then((d) => { setData(d); setError(null); },
    (e: ApiError) => setError({ message: e.message, status: e.status }));
  const location = useLocation();
  const arrived = (location.state as { notice?: string } | null)?.notice ?? "";
  useEffect(() => { setData(null); setError(null); setNotice(arrived); void load(); }, [path]); // eslint-disable-line react-hooks/exhaustive-deps
  // Links from the Spaces list point at a section (#gaps, #review): go there once the page has drawn.
  const loaded = !!data;
  useEffect(() => { if (loaded && location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView(); }, [loaded, location.hash]);

  if (error && !data) return (
    <div className="max-w-[60ch]">
      <p className="text-[13px] text-graphite">{error.status === 404 ? "Error 404" : "Something went wrong"}</p>
      <h1 className="mt-1 text-[28px] font-semibold tracking-tight">{error.status === 404 ? "Space not found" : "Couldn't load this space"}</h1>
      <p className="mt-2 text-graphite">{error.status === 404 ? `There's no space called ${path} that you can see. It may have been deleted, or you may have left it.` : error.message}</p>
      <div className="mt-6 flex flex-wrap gap-2">
        {error.status !== 404 ? <Button variant="primary" onClick={() => { setError(null); void load(); }}>Try again</Button> : null}
        <Link to="/spaces" className={`${btnLink} border border-rule bg-sheet`}>Go to Spaces</Link>
      </div>
    </div>);
  if (!data) return (
    <div aria-busy aria-label="Loading the space">
      <div className="h-4 w-24 rounded bg-sheet" /><div className="mt-2 h-8 w-56 rounded bg-sheet" /><div className="mt-3 h-4 w-80 max-w-full rounded bg-sheet" />
      <div className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-4">{[0, 1, 2, 3].map((i) => <div key={i} className="h-24 rounded-md bg-sheet" />)}</div>
      <div className="mt-10 h-40 rounded-md bg-sheet" />
    </div>);

  const d = data;
  const k = d.knowledge;
  const gapsTotal = d.gaps.no_description.count + d.gaps.no_status.count + d.gaps.no_links.count + d.gaps.stale_status.count;
  return (
    <div>
      <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1 text-[13px] text-graphite">
        <Link to="/spaces" className={`${crumb} ${linkCls}`}>Spaces</Link>
        {d.space.parent ? <><span aria-hidden>/</span><Link to={`/spaces/${d.space.parent}`} className={`${crumb} ${linkCls}`}>{spaceName(d.space.parent)}</Link></> : null}
      </nav>
      <h1 className="mt-1 break-words text-[28px] font-semibold tracking-tight">{spaceName(d.space.path)}
        {d.space.restricted ? <span className="ml-2 align-middle text-sm font-normal text-graphite">(restricted)</span> : null}</h1>
      <Description d={d} editing={describing} setEditing={setDescribing} onSaved={(m) => { setNotice(m); void load(); }} />
      <p className="mt-2 text-[13px] text-graphite">{d.space.personal ? "Only you can see this space." : `You're ${d.you.role === "owner" ? "an owner" : d.you.role === "editor" ? "an editor" : "a reader"}`
        + (d.space.personal ? "" : ` · ${plural(d.members.length, "member")}`)}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Link to={`/?focus=${enc(`space:${d.space.path}`)}`} className={`${btnLink} bg-iris text-white dark:text-paper`}>Ask about this space</Link>
      </div>
      <div className="mt-4" aria-live="polite">{notice ? <Notice>{notice}</Notice> : null}{error ? <Notice tone="error">{error.message}</Notice> : null}</div>
      {d.space.personal ? null : <LetTools id="let-tools" space={d.space.path} show={arrived ? "offer" : d.checklist?.find((s) => s.available && !s.done)?.id === "tools" ? "asked" : "line"} onDone={() => void load()} />}

      {d.checklist ? <Checklist d={d} me={me} onDescribe={() => { setDescribing(true); window.scrollTo({ top: 0 }); }} /> : null}
      {d.you.can_edit && !d.space.personal ? <MoveYourItems path={d.space.path} onMoved={(m) => { setNotice(m); void load(); }} /> : null}

      <section aria-label="Health" className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Figure label="Freshness" value={d.health.freshness.active_projects ? `${d.health.freshness.fresh} of ${d.health.freshness.active_projects}` : "None"}
          note={d.health.freshness.active_projects ? `active projects with a status under ${d.stale_days} days old` : "no active projects yet"}
          href={d.health.freshness.stale_statuses ? "#gaps" : undefined} />
        <Figure label="Gaps" value={String(gapsTotal)} note={gapsTotal ? "things worth filling in" : "nothing missing"} href={gapsTotal ? "#gaps" : undefined} />
        <Figure label="Review" value={String(d.health.review.for_you)} note={d.health.review.for_you ? "waiting for you" : d.health.review.proposed ? `${d.health.review.proposed} waiting for others` : "nothing waiting"}
          href={d.health.review.for_you ? "#review" : undefined} />
        <Figure label="Library" value={k.available ? String(k.documents) : "Off"} note={k.available ? `document${k.documents === 1 ? "" : "s"}${k.sources?.enabled ? `, ${plural(k.sources.items.length, "source")}` : ""}` : "not on your plan"}
          href="#knowledge" />
      </section>

      <Block id="standing" title="Where things stand" description="The same lines your AI tools read when a conversation is about this space. Information, not instructions."
        action={<Link to={`/?focus=${enc(`space:${d.space.path}`)}`} className={linkCls}>See the whole brief</Link>}>
        {d.standing.length || d.decisions.length ? (
          <ul className={`divide-y divide-rule ${box}`}>
            {d.standing.map((s) => (
              <li key={s.id} className={`flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4 ${s.stale ? "bg-k-decision/5" : ""}`}>
                <div className="min-w-0"><KindMark kind={s.kind} label={kindName(s.kind)} /><p className="mt-0.5 font-serif text-[17px] leading-snug">{s.text}</p></div>
                <div className="flex shrink-0 items-center gap-3 text-[13px] text-graphite">
                  {s.stale ? <span className="font-medium text-k-decision">Over {d.stale_days} days old</span> : null}
                  <Ago iso={s.updated_at} />
                  {s.stale && s.about && d.you.can_write ? <Link to={`/context?about=${enc(s.about)}`} className={linkCls}>Update</Link> : null}
                </div>
              </li>))}
            {d.decisions.map((s) => (
              <li key={s.id} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                <div className="min-w-0"><KindMark kind="decision" label="Decision" /><p className="mt-0.5 font-serif text-[17px] leading-snug">{s.text}</p></div>
                <span className="shrink-0 text-[13px] text-graphite"><Ago iso={s.updated_at} /></span>
              </li>))}
          </ul>) : <Empty>No status, next step or decision in {spaceName(d.space.path)} yet. When an AI tool saves where a project stands here, it shows up in this list.</Empty>}
      </Block>

      <Block id="things" title="What it knows about" action={d.counts.entities ? <Link to={`/context?space=${enc(d.space.path)}`} className={linkCls}>See all in Context</Link> : null}
        description={d.counts.entities ? `${plural(d.counts.entities, "person, project or thing", "people, projects and things")}, ${plural(d.counts.memories, "memory", "memories")} and ${plural(d.counts.links, "link")}.` : undefined}>
        {d.types.length ? <div className="grid gap-3 sm:grid-cols-2">{d.types.map((t) => (
          <div key={t.type} className={`${box} p-4`}>
            <div className="flex items-baseline justify-between gap-2"><h3 className="font-medium">{typeName(t.type)} <span className="font-normal text-graphite">{t.count}</span></h3>
              <span className="text-[12px] text-graphite"><Ago iso={t.last_updated} prefix="updated " /></span></div>
            <ul className="mt-2 space-y-1 text-sm">{t.items.map((e) => (
              <li key={e.id} className="flex items-baseline justify-between gap-3"><Link to={`/context?about=${enc(e.id)}`} className={`min-w-0 truncate ${linkCls}`}>{e.label}</Link>
                <span className="shrink-0 text-[12px] text-graphite">{plural(e.memories, "memory", "memories")}</span></li>))}</ul>
            {t.count > t.items.length ? <p className="mt-2 text-[12px] text-graphite">and {t.count - t.items.length} more</p> : null}
          </div>))}</div>
          : <Empty>Nothing saved in {spaceName(d.space.path)} yet. People, projects and systems appear here, grouped by type, once someone saves them.</Empty>}
      </Block>

      <Block id="gaps" title="Gaps" description="What your AI tools would answer better with a little more: each list links to where you can fill it in.">
        {gapsTotal ? <div className={`divide-y divide-rule ${box}`}>
          <Gap title={`Statuses older than ${d.stale_days} days`} items={d.gaps.stale_status.items} count={d.gaps.stale_status.count}
            note={(e) => <Ago iso={(e as (typeof d.gaps.stale_status.items)[number]).status.updated_at} />} />
          <Gap title="Projects without a status" items={d.gaps.no_status.items} count={d.gaps.no_status.count} />
          <Gap title="Without a description" items={d.gaps.no_description.items} count={d.gaps.no_description.count} />
          <Gap title="Not linked to anything" items={d.gaps.no_links.items} count={d.gaps.no_links.count} />
        </div> : <Empty>{d.counts.entities ? "No gaps: every project has a current status, and everything has a description and a link." : "Gaps show up here once there's something saved."}</Empty>}
      </Block>

      <Block id="knowledge" title="Knowledge" action={k.available ? <Link to={`/knowledge?space=${enc(d.space.path)}`} className={linkCls}>Open the library</Link> : null}
        description="Long documents (runbooks, READMEs, issues) that AI tools search when the context doesn't answer a question.">
        {!k.available ? <Notice>{k.message}{me.features.includes("plan") ? <> <Link to="/billing" className="font-medium underline">See plans</Link></> : null}</Notice> : <>
          <p className="text-sm text-graphite"><span data-dynamic>{plural(k.documents, "document")}</span>
            {k.sources?.last_sync_at ? <> · last sync <Ago iso={k.sources.last_sync_at} /></> : null}
            {k.sources?.not_current ? <span className="text-danger"> · {plural(k.sources.not_current, "source")} not up to date</span> : null}</p>
          {k.sources ? (k.sources.items.length ? <ul className={`mt-3 divide-y divide-rule ${box}`}>{k.sources.items.map((s) => (
            <li key={s.id} className="px-4 py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="font-medium">{s.name} <span className="font-normal text-graphite">{SOURCE[s.kind] ?? s.kind}{s.space !== d.space.path ? `, ${s.space}` : ""}</span></p>
                <span className={`text-[13px] ${s.current ? "text-k-status" : "text-danger"}`}>{s.running ? "Syncing now" : STATE[s.state] ?? s.state}{!s.running && s.state === "active" && !s.current ? ", behind schedule" : ""}</span>
              </div>
              <p className="text-[13px] text-graphite">{s.summary} · {plural(s.documents, "document")}{s.last_ok_at ? <> · last good sync <Ago iso={s.last_ok_at} /></> : " · not synced yet"}</p>
              {s.last_run?.errors.length ? <p className="mt-1 text-[13px] text-danger">{s.last_run.errors[0].message}</p> : null}
            </li>))}</ul>
            : <Empty>{k.sources.enabled ? "No sources yet. Connect a GitHub repository or Linear, and their documents stay in step here." : "Sources are off on this server (it has no key to encrypt their credentials). You can still upload documents."}</Empty>)
            : <p className="mt-1 text-[13px] text-graphite">Editors and owners see this space's sources and their sync state.</p>}
          {k.newest.length ? <><h3 className="mt-5 text-[13px] font-semibold text-graphite">Newest documents</h3>
            <ul className={`mt-2 divide-y divide-rule ${box}`}>{k.newest.map((doc) => (
              <li key={doc.id}><Link to={`/knowledge/${doc.id}?space=${enc(doc.space)}`} className="group flex items-center justify-between gap-3 px-4 py-3 hover:bg-paper/60">
                <span className="min-w-0"><span className="block truncate font-medium group-hover:text-iris">{doc.title}</span>
                  <span className="text-[12px] text-graphite">{SOURCE[doc.source_kind] ?? doc.source_kind} · <Ago iso={doc.updated_at} /></span></span>
                <ChevronRight size={18} aria-hidden className="shrink-0 text-graphite" /></Link></li>))}</ul></> : null}
        </>}
      </Block>

      <Block id="review" title="Waiting for review" action={d.review.total ? <Link to="/review" className={linkCls}>Open Review</Link> : null}>
        {d.review.items.length ? <ul className={`divide-y divide-rule ${box}`}>{d.review.items.map((r) => (
          <li key={`${r.what}${r.id}`} className="px-4 py-3">
            <p className="text-[13px] text-graphite">{r.what === "move" ? "Move into this space" : r.what === "skill" ? `Skill, version ${r.version}` : `${kindName(r.kind)}${r.from_document ? ", drafted from a document" : ""}`}</p>
            <p className="font-serif text-[17px] leading-snug">{r.text}</p>
          </li>))}
          {d.review.total > d.review.items.length ? <li className="px-4 py-3 text-sm text-graphite">and {d.review.total - d.review.items.length} more in Review</li> : null}</ul>
          : <Empty>{d.health.review.proposed ? `${plural(d.health.review.proposed, "proposal")} ${d.health.review.proposed === 1 ? "waits" : "wait"} for an editor or owner of this space.` : "Nothing waits for review here."}</Empty>}
      </Block>

      <Block id="skills" title="Shared skills" action={d.skills.length ? <Link to="/skills" className={linkCls}>All skills</Link> : null}>
        {d.skills.length ? <ul className={`divide-y divide-rule ${box}`}>{d.skills.map((s) => (
          <li key={s.id}><Link to={`/skills/${s.id}`} className="group flex items-center justify-between gap-3 px-4 py-3 hover:bg-paper/60">
            <span className="min-w-0"><span className="block font-medium group-hover:text-iris">{s.name}</span>
              <span className="block text-[13px] text-graphite">{s.confirmed ? `Version ${s.confirmed.version}, confirmed by ${s.confirmed.by}` : "Not confirmed yet"}
                {s.pending.length ? ` · version ${s.pending.join(", ")} waiting for review` : ""}</span></span>
            <ChevronRight size={18} aria-hidden className="shrink-0 text-graphite" /></Link></li>))}</ul>
          : <Empty>No skills in this space. Ask your AI tool to share one with save_skill; an owner confirms it before anyone gets it.</Empty>}
      </Block>

      <Block id="people" title="Members" action={d.you.can_edit && !d.space.personal ? <Link to="/spaces" className={linkCls}>Invite or change roles</Link> : null}>
        <ul className={`divide-y divide-rule ${box}`}>{d.members.map((m) => (
          <li key={m.user} className="flex flex-wrap items-baseline justify-between gap-2 px-4 py-3">
            <span className="text-sm">{m.label}{m.you ? " (you)" : ""}{m.email ? <span className="text-graphite"> {m.email}</span> : null}</span>
            <span className="text-[13px] text-graphite">{m.role}{m.inherited ? ", from the parent space" : ""}</span></li>))}
          {d.invites.map((i) => <li key={i.email} className="flex flex-wrap items-baseline justify-between gap-2 px-4 py-3"><span className="text-sm">{i.email}</span>
            <span className="text-[13px] text-graphite">invited as {i.role}</span></li>)}</ul>
        {d.sub_spaces.length ? <><h3 className="mt-5 text-[13px] font-semibold text-graphite">Sub-spaces</h3>
          <ul className={`mt-2 divide-y divide-rule ${box}`}>{d.sub_spaces.map((s) => (
            <li key={s.path}><Link to={`/spaces/${s.path}`} className="group flex items-center justify-between gap-3 px-4 py-3 hover:bg-paper/60">
              <span className="min-w-0"><span className="block font-medium group-hover:text-iris">{s.path}</span>{s.description ? <span className="block text-[13px] text-graphite">{s.description}</span> : null}</span>
              <ChevronRight size={18} aria-hidden className="shrink-0 text-graphite" /></Link></li>))}</ul></> : null}
      </Block>

      <Block id="map" title="Map">
        <div className={`${box} flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between`}>
          <p className="text-sm text-graphite">{d.graph.nodes ? <>{plural(d.graph.nodes, "person, project or thing", "people, projects and things")} and {plural(d.graph.edges, "link")}
            {d.graph.neighbours ? `, with ${plural(d.graph.neighbours, "neighbour")} in other spaces` : ""}.</> : "Nothing to map in this space yet."}</p>
          {d.graph.nodes ? <Link to={`/map?space=${enc(d.space.path)}`} className={`${btnLink} shrink-0 border border-rule bg-sheet`}>Open the map of this space</Link> : null}
        </div>
      </Block>

      <Block id="recent" title="Recent changes" action={d.recent.length ? <Link to={`/timeline?space=${enc(d.space.path)}`} className={linkCls}>Full timeline</Link> : null}>
        {d.recent.length ? <ol className={`divide-y divide-rule ${box}`}>{d.recent.map((e) => (
          <li key={`${e.type}${e.record.id}${e.at}`} className="px-4 py-3">
            <p className="text-[13px] text-graphite">{e.type === "added" ? "Added" : e.type === "changed" ? "Changed" : "Ended"}{" "}
              {e.record.kind === "memory" ? kindName(e.record.type).toLowerCase() : e.record.kind === "entity" ? typeName(e.record.type, 1).toLowerCase() : "link"}
              {e.by ? ` by ${e.by}` : ""} · <Ago iso={e.at} /></p>
            <p className={`text-sm ${e.type === "ended" ? "text-graphite line-through decoration-rule" : ""}`}>{e.record.text}</p>
          </li>))}</ol> : <Empty>Nothing has changed here yet.</Empty>}
      </Block>
    </div>
  );
}

function Figure({ label, value, note, href }: { label: string; value: string; note: string; href?: string }) {
  const body = <><span className="block text-[13px] text-graphite">{label}</span><span className="mt-1 block text-[24px] font-semibold tabular-nums leading-none" data-dynamic>{value}</span>
    <span className="mt-1 block text-[12px] text-graphite">{note}</span></>;
  return href ? <a href={href} className="block rounded-md border border-rule bg-sheet p-4 hover:border-graphite">{body}</a> : <div className="rounded-md border border-rule bg-sheet p-4">{body}</div>;
}

function Gap({ title, items, count, note }: { title: string; items: OverviewEntity[]; count: number; note?: (e: OverviewEntity) => ReactNode }) {
  if (!count) return null;
  return (
    <details className="group">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-2 text-sm hover:bg-paper/60">
        <span className="font-medium">{title}</span>
        <span className="flex items-center gap-2 text-graphite">{count}<ChevronRight size={16} aria-hidden className="transition-transform group-open:rotate-90" /></span>
      </summary>
      <ul className="border-t border-rule px-4 py-2 text-sm">{items.map((e) => (
        <li key={e.id} className="flex items-baseline justify-between gap-3 py-1">
          <Link to={`/context?about=${enc(e.id)}`} className={`min-w-0 truncate ${linkCls}`}>{e.label}</Link>
          <span className="shrink-0 text-[12px] text-graphite">{typeName(e.type, 1)}{note ? <> · {note(e)}</> : null}</span></li>))}
        {count > items.length ? <li className="py-1 text-[12px] text-graphite">and {count - items.length} more</li> : null}</ul>
    </details>
  );
}

function Description({ d, editing, setEditing, onSaved }: { d: SpaceOverview; editing: boolean; setEditing: (v: boolean) => void; onSaved: (m: string) => void }) {
  const [text, setText] = useState(d.space.description);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setText(d.space.description); }, [d.space.description]);
  if (!editing) return (
    <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
      {d.space.description ? <p className="max-w-[65ch] text-graphite">{d.space.description}</p>
        : <p className="text-graphite">{d.you.can_edit ? "No description yet. One line on what this space is for helps AI tools save to the right place." : "No description yet."}</p>}
      {d.you.can_edit ? <Button variant="plain" className="text-iris" onClick={() => setEditing(true)}>{d.space.description ? "Edit" : "Add a description"}</Button> : null}
    </div>);
  const save = async () => {
    setBusy(true); setError("");
    try { const r = await api.patch<{ message: string }>(`/spaces/${enc(d.space.path)}`, { description: text }); setEditing(false); onSaved(r.message); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <form className="mt-3 max-w-[65ch]" noValidate onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <label htmlFor="space-desc" className="text-sm font-medium">What this space is for</label>
      <input id="space-desc" autoFocus value={text} maxLength={200} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setEditing(false); setText(d.space.description); } }}
        placeholder="e.g. Engineering: repos, systems, releases" aria-invalid={!!error} aria-describedby="space-desc-hint" className={`mt-1 ${inputCls}`} />
      <p id="space-desc-hint" className={`mt-1 text-[13px] ${error ? "text-danger" : "text-graphite"}`}>{error || "AI tools read it when choosing where to save. Up to 200 characters."}</p>
      <div className="mt-2 flex gap-2"><Button variant="primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save description"}</Button>
        <Button type="button" onClick={() => { setEditing(false); setText(d.space.description); setError(""); }}>Cancel</Button></div>
    </form>);
}

const STEP: Record<ChecklistStep["id"], { title: string; body: string; cta: string; to: (d: SpaceOverview) => string }> = {
  describe: { title: "Say what the space is for", body: "One line, so AI tools know what to save here.", cta: "Add a description", to: () => "#" },
  invite: { title: "Invite the people who work here", body: "Readers see, editors also save, owners also confirm rules and manage members.", cta: "Invite people", to: () => "/spaces#yours" },
  knowledge: { title: "Bring in your documents", body: "Connect a GitHub repository's docs or Linear, or upload Markdown files. Everyone in the space can read them.", cta: "Add documents",
               to: (d) => `/knowledge?space=${enc(d.space.path)}` },
  drafting: { title: "Draft memories from the documents", body: "", cta: "Turn on drafting", to: (d) => `/knowledge?space=${enc(d.space.path)}` },
  review: { title: "Review the first proposals", body: "Nothing drafted reaches AI tools until a person confirms it.", cta: "Open Review", to: () => "/review" },
  tools: { title: "Let your AI tools use this space", body: "You say which ones. Everyone here does this for their own.", cta: "Choose", to: () => "#let-tools" },
};

function Checklist({ d, me, onDescribe }: { d: SpaceOverview; me: Me; onDescribe: () => void }) {
  const key = `cf.space.checklist.hidden:${d.space.path}`;
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(key) === "1"; } catch { return false; } });
  const steps = d.checklist!;
  const counted = steps.filter((s) => s.available);
  const done = counted.filter((s) => s.done).length;
  if (hidden || done === counted.length) return null;
  const next = steps.find((s) => s.available && !s.done);
  const sp = d.knowledge.available ? d.knowledge.sources : null;
  const body = (s: ChecklistStep) => s.id === "drafting"
    ? (sp?.server_proposals ? "Set a source to draft memories after each sync; proposals cite their passages and wait in Review."
      : `Ask your AI tool to use the propose_from_knowledge prompt for ${d.space.path}. What it drafts waits in Review.`)
    : s.id === "invite" ? `${STEP.invite.body}${d.members.length > 1 ? "" : " Only you are here so far."}` : STEP[s.id].body;
  const hide = () => { setHidden(true); try { localStorage.setItem(key, "1"); } catch { /* storage off */ } };
  // Without server drafting, the person's own AI tool drafts (the body says how): nothing to click here.
  const canAct = (s: ChecklistStep) => s.id === "drafting" && !sp?.server_proposals ? false : s.id === "describe" || s.id === "invite" ? d.you.can_edit : s.id === "knowledge" || s.id === "drafting" ? d.you.role !== "reader" : true;
  return (
    <section aria-labelledby="ck-h" className="mt-6 rounded-lg border border-rule bg-sheet p-5">
      <div className="flex items-start justify-between gap-3">
        <div><h2 id="ck-h" className="text-[17px] font-semibold">Get {d.space.path} ready</h2>
          <p className="mt-0.5 text-sm text-graphite">{done} of {counted.length} done</p></div>
        <button onClick={hide} aria-label="Hide the checklist" title="Hide" className="inline-flex h-11 w-11 items-center justify-center rounded-md text-graphite hover:text-ink lg:h-9 lg:w-9"><X size={18} /></button>
      </div>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-paper" aria-hidden><div className="h-full rounded-full bg-iris" style={{ width: `${(done / counted.length) * 100}%` }} /></div>
      <ol className="mt-4 space-y-3" aria-label="Steps">{steps.map((s) => (
        <li key={s.id} className="flex gap-3" data-step={s.id} data-done={s.done ? "true" : "false"}>
          <span aria-hidden className={`mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${s.done ? "border-iris bg-iris text-white dark:text-paper" : "border-rule text-graphite"}`}>{s.done ? <Check size={14} /> : null}</span>
          <div className="min-w-0">
            <p className={`text-sm font-medium ${s.done || !s.available ? "text-graphite" : ""} ${s.done ? "line-through decoration-rule" : ""}`}>{STEP[s.id].title}<span className="sr-only">{s.done ? " (done)" : !s.available ? " (not on your plan)" : ""}</span></p>
            {!s.done && s.available ? <p className="text-[13px] text-graphite">{body(s)}</p> : null}
            {!s.available ? <p className="text-[13px] text-graphite">{s.id === "knowledge" && !d.knowledge.available ? <>{d.knowledge.message}{" "}
              {me.features.includes("plan") ? <Link to="/billing" className={linkCls}>See plans</Link> : null}</> : "Needs the knowledge library, like the step above."}</p> : null}
            {s === next && canAct(s) ? (s.id === "describe"
              ? <Button variant="primary" className="mt-2" onClick={onDescribe}>{STEP.describe.cta}</Button>
              : <Link to={STEP[s.id].to(d)} className={`${btnLink} mt-2 bg-iris text-white dark:text-paper`}>{STEP[s.id].cta}</Link>)
              : s === next && !canAct(s) && !(s.id === "drafting" && d.you.role !== "reader") ? <p className="mt-1 text-[13px] text-graphite">An owner of this space does this step.</p> : null}
          </div>
        </li>))}</ol>
    </section>
  );
}

const RECORD_TYPE: Record<string, string> = { project: "Project", repo: "Repository", person: "Person", organization: "Organisation", system: "System", tool: "Tool",
  place: "Place", topic: "Topic", concept: "Topic", event: "Event", customer: "Customer" };

/**
 * "Move your existing items" (Company brain design §2.2, step 2): personal items that look as if they belong here, for
 * the owner to pick. Nothing is ticked or moved on its own; the move is the bulk move, so moves that let more people
 * see something wait in Review as one group.
 */
function MoveYourItems({ path, onMoved }: { path: string; onMoved: (message: string) => void }) {
  const key = `cf.space.moveItems.hidden:${path}`;
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(key) === "1"; } catch { return false; } });
  const [data, setData] = useState<{ items: MoveSuggestion[]; total: number } | null>(null);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [moveError, setMoveError] = useState("");
  const [open, setOpen] = useState(false);
  const load = () => api.get<{ items: MoveSuggestion[]; total: number }>(`/spaces/${enc(path)}/move-suggestions`)
    .then((r) => { setData(r); setError(""); setPicked(new Set()); }, (e: Error) => setError(e.message));
  useEffect(() => { if (!hidden) void load(); }, [path, hidden]); // eslint-disable-line react-hooks/exhaustive-deps
  if (hidden) return null;
  if (error) return <div className="mt-6"><Notice tone="error">Couldn't look for items to move: {error} <Button variant="plain" className="ml-1 underline" onClick={() => void load()}>Try again</Button></Notice></div>;
  if (!data) return <div aria-busy aria-label="Looking for items to move" className="mt-6 h-20 rounded-lg bg-sheet" />;
  if (!data.items.length) return null;
  const hide = () => { setHidden(true); try { localStorage.setItem(key, "1"); } catch { /* storage off */ } };
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const all = picked.size === data.items.length;
  const move = async () => {
    setBusy(true); setMoveError("");
    try {
      const r = await api.bulk({ ids: [...picked], move_to: path });
      const waiting = r.moved.proposed, done = r.moved.done;
      const stayed = r.skipped.count ? ` ${plural(r.skipped.count, "item")} stayed: ${(r.skipped.reasons ?? ["something changed in between"]).join(" ")}` : "";
      onMoved((waiting ? `${plural(waiting, "item")} will move to ${path} once you confirm in Review: more people will see ${waiting === 1 ? "it" : "them"} there.${done ? ` ${plural(done, "item")} moved now.` : ""}`
        : done ? `Moved ${plural(done, "item")} to ${path}.` : "Nothing moved.") + stayed);
      await load();
    } catch (e) { setMoveError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <section aria-labelledby="mv-h" className="mt-6 rounded-lg border border-rule bg-sheet p-5" data-move-suggestions>
      <div className="flex items-start justify-between gap-3">
        <div><h2 id="mv-h" className="text-[17px] font-semibold">Move your existing items</h2>
          <p className="mt-0.5 max-w-[65ch] text-sm text-graphite">{plural(data.total, "item")} in your personal space {data.total === 1 ? "looks" : "look"} as if {data.total === 1 ? "it belongs" : "they belong"} in {path}. Pick what should move: everyone in {path} will see it, so the moves wait for you to confirm in Review.</p></div>
        <button onClick={hide} aria-label="Hide these suggestions" title="Hide" className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-graphite hover:text-ink lg:h-9 lg:w-9"><X size={18} /></button>
      </div>
      {!open ? <Button className="mt-3" onClick={() => setOpen(true)} aria-expanded={false}>Review the {plural(data.items.length, "item")}</Button> : <>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-b border-rule pb-2">
          <label className="inline-flex min-h-11 items-center gap-2 text-sm sm:min-h-0"><input type="checkbox" checked={all} onChange={() => setPicked(all ? new Set() : new Set(data.items.map((i) => i.id)))} className="h-4 w-4 accent-[var(--color-iris)]" />Select all</label>
          <span className="text-[13px] text-graphite" aria-live="polite">{picked.size} selected</span>
        </div>
        <ul className="max-h-[420px] divide-y divide-rule overflow-y-auto">{data.items.map((i) => (
          <li key={i.id}><label className="flex min-h-11 cursor-pointer items-start gap-3 py-2">
            <input type="checkbox" checked={picked.has(i.id)} onChange={() => toggle(i.id)} className="mt-1 h-4 w-4 shrink-0 accent-[var(--color-iris)]" />
            <span className="min-w-0"><span className="block text-sm">{i.text}</span>
              <span className="block text-[12px] text-graphite">{i.record === "entity" ? RECORD_TYPE[i.type] ?? i.type : kindName(i.type)} · {spaceName(i.space)} · {i.reason}</span></span>
          </label></li>))}</ul>
        {data.total > data.items.length ? <p className="mt-2 text-[12px] text-graphite">Showing the first {data.items.length}. Move these, and the rest show up next.</p> : null}
        {moveError ? <div className="mt-3"><Notice tone="error">{moveError}</Notice></div> : null}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="primary" disabled={!picked.size || busy} onClick={() => void move()}>{busy ? "Moving…" : picked.size ? `Move ${plural(picked.size, "item")} to ${path}` : "Pick items to move"}</Button>
          <Button onClick={() => setOpen(false)}>Close</Button>
        </div></>}
    </section>
  );
}
