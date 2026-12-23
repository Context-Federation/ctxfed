import { ChevronRight, Lock, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { api, ApiError, kindName, type Me, type MoveSuggestion, type SpaceOverview } from "../api";
import { ActionMenu } from "../components/ActionMenu";
import { CopyInvitation } from "../components/Invitation";
import { giveBack, useGivesBack } from "../components/focus";
import { LetTools } from "../components/LetTools";
import { Markdown } from "../components/Markdown";
import { useChanges, useMessages } from "../components/Messages";
import { MoveIn, typeName } from "../components/MoveIn";
import { MoveSheet } from "../components/MoveSheet";
import { PeopleSheet } from "../components/PeopleSheet";
import { goes, planOf } from "../components/plan";
import { slugify } from "../components/slug";
import { StepRow } from "../components/StepRow";
import { Button, Confirm, inputCls, KindMark, list, LoadError, plural, TypedConfirm } from "../components/ui";
import { mainLink, whoIsIn } from "./Spaces";

const enc = encodeURIComponent;
const NEW_FOR = 14 * 86_400_000, SHOWN = 4;
/** Two or three of them, or two and how many more. */
const who = (xs: string[]) => list(xs.length > 3 ? [...xs.slice(0, 2), plural(xs.length - 2, "other")] : xs);
const box = "rounded-md border border-rule bg-sheet";
const linkCls = "text-iris underline underline-offset-2";
const tapLink = `inline-flex min-h-11 min-w-11 items-center ${linkCls} sm:min-h-8`;

/** "3 days ago", in a <time> so tests can mask it. */
function Ago({ iso }: { iso: string }) {
  const s = (Date.parse(iso) - Date.now()) / 1000, a = Math.abs(s);
  const [n, unit]: [number, Intl.RelativeTimeFormatUnit] = a < 3600 ? [s / 60, "minute"] : a < 86400 ? [s / 3600, "hour"] : a < 86400 * 30 ? [s / 86400, "day"] : a < 86400 * 365 ? [s / (86400 * 30), "month"] : [s / (86400 * 365), "year"];
  return <time dateTime={iso} title={new Date(iso).toLocaleString()}>{new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(Math.round(n), unit)}</time>;
}

const Block = ({ id, title, children }: { id: string; title: string; children: ReactNode }) => (
  <section id={id} aria-labelledby={`${id}-h`} className="mt-8 scroll-mt-6"><h2 id={`${id}-h`} className="text-[17px] font-semibold">{title}</h2><div className="mt-2">{children}</div></section>);
const Old = () => <span className="shrink-0 rounded-full bg-k-decision/15 px-2 py-0.5 text-[12px] font-medium text-ink">Needs an update</span>;

/** A row that opens into a list on this page. */
const Fold = ({ id, title, children }: { id: string; title: string; children: ReactNode }) => (
  <details id={id} className="group scroll-mt-6"><summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 px-4 text-[15px] font-medium hover:bg-paper/60 [&::-webkit-details-marker]:hidden">
    {title}<ChevronRight size={18} aria-hidden className="shrink-0 text-graphite transition-transform group-open:rotate-90 motion-reduce:transition-none" /></summary>
    <ul className="border-t border-rule pb-1">{children}</ul></details>);

// Links from other pages and older ones point at a part of this page: the first of these that is there.
const PARTS: Record<string, string[]> = { gaps: ["standing", "things"], review: ["review"], knowledge: ["documents", "source-errors"], sources: ["source-errors", "documents"], recent: ["standing"], map: ["things"], "sub-spaces": ["inside"] };
const PEOPLE = new Set(["people", "members", "invite"]);

export function SpaceOverviewPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const path = useParams()["*"] ?? "";
  // Your own space needs no page of its own: it is what Context shows.
  if (path === "~" || path.startsWith("~/")) return <Navigate to={`/context?space=${enc(path)}`} replace />;
  return <SpacePage key={path} path={path} me={me} onChange={onChange} />;
}

// A shared space on one page: who is in it, what needs you, where things stand and what it knows. A part with nothing in
// it is not drawn. While it is new, its owner gets the first steps, each done here.
function SpacePage({ path, me, onChange }: { path: string; me: Me; onChange: () => void }) {
  const [d, setData] = useState<SpaceOverview | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [moves, setMoves] = useState<{ items: MoveSuggestion[]; total: number } | null>(null);
  const [people, setPeople] = useState(false);
  const [picking, setPicking] = useState(false);
  const [moving, setMoving] = useState<string[] | null>(null);
  const [movedIn, setMovedIn] = useState<string[]>([]);
  const [sent, setSent] = useState(false);
  const [describing, setDescribing] = useState(false);
  const [asking, setAsking] = useState<"leave" | "delete" | null>(null);
  const more = useRef<HTMLElement | null>(null);
  const { setNotice, setError: say } = useMessages();
  const navigate = useNavigate(), { hash, state } = useLocation();
  // Just made or just joined: said once, not again after a reload or on the way back.
  const [{ created = false, joined = false }] = useState((state ?? {}) as { created?: boolean; joined?: boolean });
  useEffect(() => { if (created || joined) window.history.replaceState({ ...window.history.state, usr: null }, ""); }, [created, joined]);

  const load = useCallback(() => api.get<SpaceOverview>(`/spaces/${enc(path)}/overview`).then((x) => {
    setData(x); setError(null);
    if (x.you.can_edit) api.get<{ items: MoveSuggestion[]; total: number }>(`/spaces/${enc(path)}/move-suggestions`).then(setMoves, () => { /* an offer: without an answer there is none */ });
  }, (e: ApiError) => setError(e)), [path]);
  const changed = () => { onChange(); return load(); };
  useChanges(() => void changed());
  useEffect(() => { void load(); }, [load]);
  const loaded = !!d;
  useEffect(() => {
    const at = hash.slice(1);
    if (!loaded || !at || at === "let-tools") return;             // LetTools goes there itself, once it knows the tools
    if (PEOPLE.has(at)) { setPeople(true); if (at === "invite") focusInvite(); return; }
    const el = (PARTS[at] ?? [at]).map((id) => document.getElementById(id)).find(Boolean);
    if (el instanceof HTMLDetailsElement) el.open = true;
    el?.scrollIntoView();
  }, [loaded, hash]);

  if (error && !d) return <Failed error={error} path={path} retry={() => { setError(null); void load(); }} />;
  if (!d) return <div aria-busy aria-label="Loading the space"><div className="h-9 w-56 rounded bg-sheet" /><div className="mt-3 h-12 rounded-md bg-sheet" /><div className="mt-8 h-40 rounded-md bg-sheet" /></div>;

  const { space, you } = d, name = space.name, own = you.can_edit, k = d.knowledge;
  const others = d.members.filter((m) => !m.you), self = d.members.find((m) => m.you);
  const isNew = own && (created || Date.now() - Date.parse(space.created_at) < NEW_FOR);

  // The first steps. "Invite people" stays as what it led to until someone joins.
  const waitingFor = own && !others.length ? d.invites : [];
  // Moved from here and still there: what Undo took back is offered again.
  const left = moves?.total ?? 0, moved = movedIn.some((id) => !moves?.items.some((i) => i.id === id));
  const step = { invite: waitingFor.length ? !sent && created : isNew && !others.length, move: isNew && !moved && left > 0 };
  const inviteRow = waitingFor.length
    ? <StepRow key="invite" data-step="invite" title={created ? `Send this to ${who(waitingFor.map((i) => i.email))}` : `${waitingFor.length} invited, none joined yet`}
        note={sent ? "Copied. Now paste it in a message to them." : created ? `${waitingFor.length} invited, none joined yet. We don't send emails.` : who(waitingFor.map((i) => i.email))}><CopyInvitation names={[name]} to={waitingFor.length === 1 ? waitingFor[0].email : undefined} primary={step.invite} onCopied={() => setSent(true)} /></StepRow>
    : step.invite ? <StepRow key="invite" data-step="invite" title="Invite people"><Button variant={step.move ? "quiet" : "primary"} onClick={() => { setPeople(true); focusInvite(); }}>Invite</Button></StepRow> : null;
  const moveRow = isNew && (left || moved)
    ? <StepRow key="move" data-step="move" done={moved} title={moved ? "You moved things in" : "Move in what you already know"}>
        {left ? <Button variant={step.move && !(waitingFor.length && step.invite) ? "primary" : "quiet"} onClick={() => setPicking(true)}>{moved ? `Choose from ${left} more` : `Choose from ${left}`}</Button> : null}</StepRow> : null;

  const failed = (k.available ? k.sources?.items ?? [] : []).filter((s) => !s.running && (s.state === "error" || !s.current || s.last_run?.outcome === "failed" || !!s.last_run?.errors.length));
  const canLeave = !!self && !self.inherited && (you.role !== "owner" || others.some((m) => m.role === "owner"));
  const gone = async (f: () => Promise<{ message: string }>) => { say(""); try { const r = await f(); setNotice(r.message); onChange(); navigate("/spaces", { replace: true }); } catch (e) { say((e as Error).message); } };
  const rules = d.review.items.length === d.review.total && d.review.items.every((i) => i.kind === "rule");
  const closed = k.available ? k.closed : k;
  const slug = space.path.split("/").at(-1)!, lost = goes({ memories: d.counts.memories, documents: k.available ? k.documents : 0, skills: d.skills.length });
  return (
    <div>
      <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1 text-[13px] text-graphite"><Link to="/spaces" className={tapLink}>Spaces</Link>
        {space.parent ? <><span aria-hidden>/</span><Link to={`/spaces/${space.parent}`} className={`${tapLink} min-w-0 break-words`}>{space.outer}</Link></> : null}</nav>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <h1 className="min-w-0 max-w-full break-words text-[28px] font-semibold leading-tight tracking-tight">{name}</h1>
        <div className="relative ml-auto flex shrink-0 gap-2">
          <ActionMenu label="Add" icon={<Plus size={16} aria-hidden />} items={[
            you.can_write && { label: "A memory", to: `/context?space=${enc(path)}&add=1` },
            you.can_write && { label: "Documents", note: closed ? planOf(closed) : undefined, to: `/knowledge?space=${enc(path)}${closed ? "" : "&add=1"}` },
            you.can_write && (own ? { label: "Move things here", run: () => setPicking(true) } : { label: "Move things here", to: "/context?space=~" })]} />
          <ActionMenu label="More" items={[
            own && { label: "Edit name and description", run: (b) => { more.current = b; setDescribing(true); } },
            { label: "Map", to: `/map?space=${enc(path)}` }, { label: "History", to: `/timeline?space=${enc(path)}` },
            own && { label: "New space inside", to: `/share?in=${enc(path)}` },
            canLeave && { label: "Leave…", run: (b) => { more.current = b; setAsking("leave"); } },
            own && !self?.inherited && { label: "Delete…", danger: true, run: (b) => { more.current = b; setAsking("delete"); } }]} />
        </div>
      </div>
      {describing ? <Describe d={d} onDone={(m) => { setDescribing(false); giveBack(more.current); if (m) { setNotice(m); void changed(); } }} /> : space.description ? <p className="mt-1 max-w-[65ch] break-words text-graphite">{space.description}</p> : null}
      {name.toLowerCase() !== slug && !name.endsWith(`(${space.path})`) ? <p className="mt-1 break-words text-[13px] text-graphite">Your AI tools call it {space.path}.</p> : null}

      <div id="people" className="mt-3 flex items-center gap-2">
        <button type="button" onClick={() => setPeople(true)} className={`group flex min-h-12 min-w-0 flex-1 items-center justify-between gap-3 px-4 py-2 text-left ${box} hover:border-graphite`}>
          <span className="min-w-0"><span className="sr-only">People: </span><span className="block break-words text-[15px]">{whoIsIn(others.map((m) => m.label).sort((a, b) => a.localeCompare(b)), others.length, d.invites.length)}</span>
            {self?.through && self.inherited && own ? <span className="block text-[13px] text-graphite">You manage this through {self.through.name}</span> : !own ? <span className="block text-[13px] text-graphite">{you.role === "editor" ? "You can read, add and edit" : "You can read"}</span> : null}
            {space.restricted ? <span className="flex items-center gap-1 text-[13px] text-graphite"><Lock size={13} aria-hidden />Not everyone in {space.outer} sees it</span> : null}</span>
          <ChevronRight size={18} aria-hidden className="shrink-0 text-graphite group-hover:text-ink" /></button>
        {own && inviteRow === null ? <Button className="min-h-12 shrink-0 sm:min-h-12" onClick={() => { setPeople(true); focusInvite(); }}>Invite</Button> : null}
      </div>

      {d.review.total ? <div id="review" className="mt-3 flex min-h-12 scroll-mt-6 items-center justify-between gap-3 rounded-md bg-iris-soft px-4 py-2">
        <p className="text-[15px] font-medium">{plural(d.review.total, rules ? "rule" : "thing")} {d.review.total === 1 ? "needs" : "need"} you</p>
        <Link to="/review" className={`${tapLink} font-medium`}>Look</Link></div> : null}

      {created ? <h2 className="mt-6 text-[17px] font-semibold">{name} is ready.</h2> : null}
      <div className={`${created ? "mt-2" : "mt-3"} divide-y divide-rule ${box} empty:hidden`} data-first-steps>
        {waitingFor.length ? <>{inviteRow}{moveRow}</> : <>{moveRow}{inviteRow}</>}
        <LetTools id="let-tools" space={path} name={name} always={isNew || joined} focus={joined} main={(isNew || joined) && !step.invite && !step.move} onDone={() => void changed()} /></div>

      {d.standing.length ? <Block id="standing" title="Where things stand"><Standing d={d} /></Block> : null}

      {d.counts.memories || d.things.length ? <Block id="things" title="What it knows">
        <ul className={`divide-y divide-rule ${box}`}>{d.things.slice(0, 6).map((t) => (
          <li key={t.id}><Link to={`/context?about=${enc(t.id)}`} className="group flex min-h-12 items-center justify-between gap-3 px-4 py-2 hover:bg-paper/60">
            <span className="min-w-0"><span className="block break-words text-[15px] font-medium group-hover:text-iris">{t.label}</span>
              <span className="block text-[13px] text-graphite">{typeName(t.type)}{t.memories ? `, ${plural(t.memories, "memory", "memories")}` : ""}</span></span>
            <span className="flex shrink-0 items-center gap-2">{t.stale ? <Old /> : null}<ChevronRight size={18} aria-hidden className="text-graphite" /></span></Link></li>))}
          <li><Link to={`/context?space=${enc(path)}`} className="flex min-h-12 items-center px-4 text-[15px] text-iris hover:bg-paper/60">{d.counts.memories > 1 ? `See all ${plural(d.counts.memories, "memory", "memories")}` : d.counts.memories ? "See the memory" : "See it in Context"}</Link></li></ul></Block> : null}

      <div className={`mt-6 divide-y divide-rule ${box} empty:hidden`}>
        {k.available && k.documents ? <Link id="documents" to={`/knowledge?space=${enc(path)}`} className="flex min-h-12 scroll-mt-6 items-center justify-between gap-3 px-4 py-2 hover:bg-paper/60">
          <span className="text-[15px] font-medium">Documents ({k.documents}){k.updated_at ? <span className="font-normal text-graphite">, updated <Ago iso={k.updated_at} /></span> : null}</span><ChevronRight size={18} aria-hidden className="shrink-0 text-graphite" /></Link> : null}
        {failed.length ? <ul id="source-errors" className="scroll-mt-6 divide-y divide-rule">{failed.map((s) => (
          <li key={s.id} className="flex items-center justify-between gap-3 px-4 py-2 text-sm text-danger"><span className="min-w-0 break-words">{s.name}: {s.state === "disabled" ? "stopped" : s.state === "paused" ? "paused" : s.last_run?.errors[0] ? s.last_run.errors[0].message : s.last_run?.outcome === "failed" ? "the last update failed" : "not up to date"}</span>
            <Link to={`/knowledge/sources?space=${enc(s.space)}`} aria-label={`Look at ${s.name}`} className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-end underline underline-offset-2">Look</Link></li>))}</ul> : null}
        {d.skills.length ? <Fold id="skills" title={`Skills (${d.skills.length})`}>{d.skills.map((s) => <li key={s.id}><Link to={`/skills/${s.id}`} className="flex min-h-11 flex-wrap items-center gap-x-2 px-4 text-[15px] text-iris hover:bg-paper/60">{s.name}
          {s.confirmed ? null : <span className="text-[13px] text-graphite">not accepted yet</span>}</Link></li>)}</Fold> : null}
        {d.sub_spaces.length ? <Fold id="inside" title={`Spaces inside (${d.sub_spaces.length})`}>{d.sub_spaces.map((s) => <li key={s.path}><Link to={`/spaces/${s.path}`} className="block min-h-11 py-2 pr-4 hover:bg-paper/60" style={{ paddingLeft: `${1 + 1.25 * d.sub_spaces.filter((x) => s.path.startsWith(`${x.path}/`)).length}rem` }}>
          <span className="flex items-center gap-1.5 text-[15px] text-iris"><span className="min-w-0 break-words">{s.name}</span>{s.restricted ? <><Lock size={14} aria-hidden className="shrink-0 text-graphite" /><span className="sr-only">(only some members)</span></> : null}</span>
          {s.description ? <span className="block break-words text-[13px] text-graphite">{s.description}</span> : null}</Link></li>)}</Fold> : null}
      </div>
      <Brief path={path} name={name} tools={d.tools} />

      <PeopleSheet d={d} open={people} onClose={() => setPeople(false)} onChange={changed} />
      <MoveIn name={name} items={moves?.items ?? []} total={moves?.total ?? 0} open={picking} onClose={() => setPicking(false)} onPick={(ids) => { setPicking(false); setMoving(ids); }} />
      <MoveSheet ids={moving} to={path} onClose={() => setMoving(null)} onMoved={() => setMovedIn((x) => [...x, ...(moving ?? [])])} />
      <Confirm open={asking === "leave"} onOpenChange={(v) => { if (!v) setAsking(null); }} from={more.current} title={`Leave ${name}?`} action="Leave" onConfirm={() => void gone(() => api.del(`/spaces/${enc(path)}/members/me`))}
        body={<p>{self?.through ? `You still see it through ${self.through.name}.` : `Your AI tools stop seeing ${name}. What you saved there stays for the others. An owner can invite you again.`}</p>} />
      <TypedConfirm open={asking === "delete"} onOpenChange={(v) => { if (!v) setAsking(null); }} from={more.current} word={path} title={`Delete ${name}?`} action="Delete" onConfirm={() => void gone(() => api.del(`/spaces/${enc(path)}?confirm=${enc(path)}`))}
        body={<ul className="list-disc space-y-1 pl-5">
          <li>Deletes {name}{" "}with everything in it, and every space inside it, also one you can't see.</li>
          {lost ? <li>{lost}</li> : null}
          {others.length ? <li>{who(others.map((m) => m.label))} {others.length === 1 ? "loses" : "lose"} it right away.</li> : null}
          <li>Chats kept there move to the Personal space of the person who saved them.</li>
          <li>This can't be undone. To keep what is in it, use Download everything in Settings first, and check that the file opens.</li></ul>} />
    </div>
  );
}

/** Instead of the space. When it goes away, the page that comes takes the focus. */
function Failed({ error, path, retry }: { error: ApiError; path: string; retry: () => void }) {
  const box = useGivesBack<HTMLDivElement>(), gone = error.status === 404;
  return (
    <div ref={box} className="max-w-[60ch]">
      <h1 className="text-[28px] font-semibold tracking-tight">{gone ? "Space not found" : "We couldn't load this space"}</h1>
      <p className="mt-2 break-words text-graphite">{gone ? `There's no space called ${path} that you can see. It may have been deleted, or you may have left it.` : error.message}</p>
      <div className="mt-6 flex flex-wrap items-center gap-4">{gone ? null : <Button variant="primary" onClick={retry}>Try again</Button>}
        <Link to="/spaces" className={gone ? mainLink : tapLink}>Go to Spaces</Link></div>
    </div>);
}

/** The invite field, once the sheet is there. */
const focusInvite = () => setTimeout(() => document.getElementById("invite-email")?.focus(), 50);

function Standing({ d }: { d: SpaceOverview }) {
  const [all, setAll] = useState(false);
  const shown = all || d.standing.length <= SHOWN + 1 ? d.standing : d.standing.slice(0, SHOWN);
  return (
    <ul className={`divide-y divide-rule ${box}`}>{shown.map((s) => (
      <li key={s.id} className="px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-x-3"><KindMark kind={s.kind} label={kindName(s.kind)} />{s.stale ? <Old /> : null}</div>
        <p className="mt-0.5 break-words font-serif text-[17px] leading-snug">{s.text}</p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[13px] text-graphite"><span>{s.about ? `${s.about.label}, ` : ""}{s.by}, <Ago iso={s.updated_at} /></span>
          {s.stale && s.about && d.you.can_write ? <Link to={`/context?about=${enc(s.about.id)}`} className={`${tapLink} -my-3 sm:-my-1.5`}>See {s.about.label}</Link> : null}</p></li>))}
      {shown.length < d.standing.length ? <li><button type="button" onClick={() => setAll(true)} className="flex min-h-12 w-full items-center px-4 text-left text-[15px] text-iris hover:bg-paper/60">Show all {d.standing.length}</button></li> : null}</ul>);
}

/** What this person's AI tools get when a conversation is about the space, read when it is opened. */
function Brief({ path, name, tools }: { path: string; name: string; tools: number }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const load = () => { setError(""); void api.brief(`space:${path}`).then((b) => setText(b.markdown.split("\n").filter((l) => !/^Spaces you can save to:/.test(l.trim()) && !/^_.*_$/.test(l.trim())).join("\n")), (e: Error) => setError(e.message)); };
  return (
    <details id="brief" className="mt-4 scroll-mt-6" onToggle={(e) => { if (e.currentTarget.open) load(); }}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 text-[15px] text-iris [&::-webkit-details-marker]:hidden"><ChevronRight size={16} aria-hidden className="shrink-0 transition-transform [[open]>summary>&]:rotate-90 motion-reduce:transition-none" /><span className="min-w-0 break-words">What AI tools read about {name}</span></summary>
      <div className={`mt-1 px-5 py-5 font-serif text-[17px] leading-[1.6] ${box}`}>{error ? <div className="font-sans"><LoadError message={error} retry={load} /></div> : text === null ? <p aria-busy className="font-sans text-sm text-graphite">Loading…</p> : <><p className="mb-3 font-sans text-[13px] text-graphite">{tools ? `What your own AI tools read, with your Personal context. Nobody else in ${name} gets this.` : `None of your AI tools can use ${name} yet. This is what they would read.`}</p><Markdown text={text} /></>}</div>
    </details>);
}

function Describe({ d, onDone }: { d: SpaceOverview; onDone: (message?: string) => void }) {
  const was = d.space.typed, slug = d.space.path.split("/").at(-1)!;
  const [text, setText] = useState(d.space.description), [name, setName] = useState(was);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { const t = setTimeout(() => field.current?.focus(), 0); return () => clearTimeout(t); }, []);   // after the menu gave the focus back
  const save = async () => {
    setBusy(true); setError("");
    try { onDone((await api.patch<{ message: string }>(`/spaces/${enc(d.space.path)}`, { description: text, ...(name.trim() !== was ? { name } : {}) })).message); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <form className="mt-2 max-w-[65ch]" noValidate onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <label htmlFor="space-name" className="text-sm font-medium">Name</label>
      <input id="space-name" ref={field} value={name} maxLength={60} autoComplete="off" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") onDone(); }} aria-describedby="space-name-hint" className={`mt-1 ${inputCls}`} />
      <p id="space-name-hint" className="mt-1 text-[13px] text-graphite empty:hidden [overflow-wrap:anywhere]">{name.trim() && name.trim() !== was ? `People will see ${slugify(name) === slug ? name.trim() : `${name.trim()} (${slug})`}. Links and AI tools keep the short name ${slug}.` : ""}</p>
      <label htmlFor="space-desc" className="mt-3 block text-sm font-medium">What this space is for</label>
      <input id="space-desc" value={text} maxLength={200} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") onDone(); }} placeholder="e.g. Engineering: repositories, systems, releases"
        aria-describedby="space-desc-hint" className={`mt-1 ${inputCls}`} />
      <p id="space-desc-hint" className="mt-1 text-[13px] text-graphite">AI tools read it when they choose where to save.</p>
      <p role="alert" className="mt-1 text-[13px] text-danger empty:hidden">{error}</p>
      <div className="mt-2 flex gap-2"><Button variant="primary" type="submit" aria-busy={busy}>{busy ? "Saving…" : "Save"}</Button><Button type="button" onClick={() => onDone()}>Cancel</Button></div>
    </form>);
}
