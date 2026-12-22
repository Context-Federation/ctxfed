import { ChevronRight, Plus, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, ApiError, type Closed, type KnowledgeChunk, type KnowledgeDoc, type KnowledgeHit, type Me } from "../api";
import { Button, Confirm, day, inputCls, LoadError, Notice, plural, Sheet, spaceName } from "../components/ui";
import { ContextTabs } from "../components/Nav";
import { usePanel } from "../components/panel";
import { useMessages } from "../components/Messages";
import { More } from "../components/SpacePicker";
import { problem, SourcesRow, useSources } from "./KnowledgeSources";

const SOURCE: Record<string, string> = { github: "GitHub", linear: "Linear", twenty: "Twenty" };

interface ListData { documents: KnowledgeDoc[]; results: KnowledgeHit[]; usage: { documents: number; bytes: number }; limits: { max_original_bytes: number }; writable: boolean; closed: Closed | null }

/** Why documents are only here to open, and where to do something about it. */
export function ClosedCard({ c, plans }: { c: Closed; plans: boolean }) {
  const link = c.details?.link === undefined ? plans ? { to: "/billing#plans", label: "See plans" } : null : c.details.link;
  return <div className="rounded-md border border-rule bg-sheet px-4 py-3 text-sm"><p>{c.message}</p>
    {link ? <Link to={link.to} className="mt-1 inline-flex min-h-11 items-center font-medium text-iris underline sm:min-h-8">{link.label}</Link> : null}</div>;
}
/** The headings a passage is under, without the document's own title. */
const within = (r: KnowledgeHit) => r.chunk.heading_path.filter((h, i) => i > 0 || h !== r.document.title);
/** The place whose documents are on the page: the one in the address, else the first that has some. */
export const placeOf = (params: URLSearchParams, me: Me) => params.get("space") ?? me.documents_in ?? me.spaces[0]?.path ?? "~";

// The documents of one space: long documents AI tools read with search_knowledge and get_document. They are never part
// of the brief. The list and the search come first; adding and what keeps them up to date open from here.
export function Knowledge({ me, onChange }: { me: Me; onChange: () => void }) {
  const [params, setParams] = useSearchParams();
  const { id: openId } = useParams();
  const navigate = useNavigate();
  const space = placeOf(params, me), places = me.spaces.length > 1;
  const [q, setQ] = useState("");
  const [data, setData] = useState<ListData | null>(null);
  const [failed, setFailed] = useState<ApiError | null>(null);
  const { say } = useMessages();
  // Only the latest request's answer is shown: a slower, older one (the list after an upload) never replaces it.
  const latest = useRef(0);
  const load = () => {
    const p = new URLSearchParams({ space, ...(q.trim() ? { q: q.trim() } : {}) });
    const n = ++latest.current;
    api.get<ListData>(`/knowledge?${p}`).then((d) => { if (n === latest.current) { setData(d); setFailed(null); } },
      (e: ApiError) => { if (n === latest.current) { setData(null); setFailed(e); } });
  };
  useEffect(() => { const t = setTimeout(load, q ? 250 : 0); return () => clearTimeout(t); }, [space, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const changed = () => { load(); onChange(); };
  const { data: sources } = useSources(space, changed);
  const at = `space=${encodeURIComponent(space)}`;
  const open = (id: string, anchor?: string) => navigate(`/knowledge/${id}?${at}${anchor ? `#${anchor}` : ""}`);
  const close = () => navigate(`/knowledge?${at}`);
  const add = usePanel("add");

  const closed = data?.closed ?? null, canAdd = !!data?.writable && !closed, plans = me.features.includes("plan");
  const kept = sources ? <SourcesRow data={sources} to={`/knowledge/sources?${at}`} /> : null, broken = !!sources?.sources.some(problem);
  const box = "divide-y divide-rule rounded-md border border-rule bg-sheet", row = "group grid w-full grid-cols-[1fr_20px] gap-2 px-4 py-4 text-left hover:bg-paper/60";
  const arrow = <ChevronRight size={18} aria-hidden className="self-center text-graphite group-hover:text-iris" />;

  return (
    <div>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-3 sm:min-h-9"><h1 className="text-[28px] font-semibold tracking-tight">Documents</h1>
        {canAdd ? <Button variant="primary" onClick={() => add.open("1")}><Plus size={16} aria-hidden />Add documents</Button> : null}</div>
      <ContextTabs me={me} on="documents" />

      <div className="mt-4 flex gap-2">
        {closed ? null : <label className="relative min-w-0 flex-1"><span className="sr-only">Search</span>
          <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-graphite" aria-hidden />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" className={`${inputCls} pl-9`} /></label>}
        {places ? <label className="max-w-[45%] shrink-0"><span className="sr-only">Space</span><select value={space} onChange={(e) => { setQ(""); setParams({ space: e.target.value }); }} className={`${inputCls} truncate`}>
          {me.spaces.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}</select></label> : null}
      </div>
      {closed ? <div className="mt-4"><ClosedCard c={closed} plans={plans} /></div> : data && !data.writable ? <p className="mt-3 text-sm text-graphite">You can read these, not add any.</p> : null}

      {failed ? <div className="mt-4">{failed.status === 403
        ? <ClosedCard c={{ message: failed.message }} plans={plans} />
        : <LoadError message={failed.message} retry={load} />}</div> : null}
      {broken ? <div className="mt-4">{kept}</div> : null}

      {data ? <div className="mt-4">
        {q.trim() ? (data.results.length ? <ul className={box}>{data.results.map((r) => (
          <li key={r.citation}><button onClick={() => open(r.document.id, r.chunk.anchor)} className={row}>
            <span className="min-w-0"><span className="block font-medium group-hover:text-iris">{r.document.title}{within(r).length ? <span className="font-normal text-graphite"> / {within(r).join(" / ")}</span> : null}</span>
              <span className="mt-1 line-clamp-3 block whitespace-pre-line text-sm text-graphite">{r.chunk.text.replace(/^\s*#{1,6} .*\n+(?=\S)/, "").trim()}</span></span>{arrow}
          </button></li>))}</ul>
          : <p className="border-y border-rule py-10 text-center text-sm text-graphite">Nothing matches. Try fewer or other words.</p>)
        : data.documents.length ? <><ul className={box}>{data.documents.map((d) => (
          <li key={d.id}><button onClick={() => open(d.id)} className={row}>
            <span className="min-w-0">
              <span className="block font-medium [overflow-wrap:anywhere] group-hover:text-iris">{d.title}</span>
              <span data-dynamic className="mt-0.5 block text-[13px] text-graphite [overflow-wrap:anywhere]">{d.source_kind && d.source_kind !== "upload" ? `${SOURCE[d.source_kind] ?? d.source_kind}, ${d.source_kind === "github" ? d.item_id : day(d.updated_at)}` : d.author ? `${d.author}, ${day(d.updated_at)}` : day(d.updated_at)}</span>
              {d.redactions ? <span className="mt-0.5 block text-[13px] text-danger">{plural(d.redactions, "password or key", "passwords or keys")} taken out</span> : null}
            </span>{arrow}
          </button></li>))}</ul>{data.usage.documents > data.documents.length ? <p className="mt-3 text-sm text-graphite">These are the newest {data.documents.length} of {data.usage.documents}. {closed ? "" : "Search to find the others."}</p> : null}</>
        : <div className="border-y border-rule py-10 text-center"><p className="font-medium">No documents{places ? ` in ${spaceName(space)}` : ""} yet.</p>
            <p className="mx-auto mt-1 max-w-[46ch] text-sm text-graphite">{closed ? "Runbooks, READMEs or notes, for your AI tools to look in when your memories don't answer a question." : data.writable ? "Add runbooks, READMEs or notes. Your AI tools look in them when your memories don't answer a question." : "People who can add things in this space can add them."}</p></div>}
      </div> : !failed ? <div aria-busy className="mt-4 h-40 rounded-md bg-sheet" /> : null}
      {broken || !data ? null : <div className="mt-6 empty:hidden">{kept}</div>}

      {canAdd ? <AddFiles open={!!add.value} space={space} note={me.documents_note} named={places} maxBytes={data.limits.max_original_bytes} onClose={add.close} onAdded={changed} /> : null}
      {openId ? <DocumentSheet id={openId} onClose={close} onDeleted={(m) => { close(); say({ text: m, focus: true }); changed(); }} /> : null}
    </div>
  );
}

interface Added { name: string; message: string; redactions: number }
interface NotAdded { name: string; why: string; file?: File }
/** One line for the files that simply arrived, and one for each with more to say. */
const told = (added: Added[]) => {
  const plain = added.filter((a) => a.message === "Added.").map((a) => a.name), more = added.filter((a) => a.message !== "Added.");
  return [...(plain.length ? [plain.length < 4 ? `Added: ${plain.join(", ")}.` : `${plain.length} documents added.`] : []),
    ...(more.length < 4 ? more : more.filter((a) => a.redactions)).map((a) => `${a.name}: ${a.message}`), ...(more.length < 4 ? [] : [`${more.length} were here already.`])];
};

/** Files into one space. While the panel is open everything is said in it; closed, in the message on the page. */
function AddFiles({ open, space, named, note, maxBytes, onClose, onAdded }: { open: boolean; space: string; named: boolean; note?: string; maxBytes: number; onClose: (then?: () => void) => void; onAdded: () => void }) {
  const file = useRef<HTMLInputElement>(null), left = useRef(0), shown = useRef(open);      // `left`: files still on their way
  const [busy, setBusy] = useState(""), [missing, setMissing] = useState(false), [done, setDone] = useState<string[]>([]), [not, setNot] = useState<NotAdded[]>([]);
  const { say } = useMessages();
  const again = not.flatMap((n) => n.file ?? []);
  useEffect(() => { shown.current = open; if (open && !left.current) { setMissing(false); setDone([]); setNot([]); } }, [open]);
  const still = () => { if (left.current) say({ text: `Still adding ${plural(left.current, "document")}.`, keep: true }); };
  // Leaving the page doesn't stop it either.
  useEffect(() => () => { if (shown.current) { shown.current = false; still(); } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const go = async () => {
    const files = again.length ? again : [...(file.current?.files ?? [])];
    if (left.current) return;
    if (!files.length) { setMissing(true); file.current?.focus(); return; }
    left.current = files.length; setDone([]); setNot([]);
    const added: Added[] = [], failed: NotAdded[] = [];
    for (const [i, f] of files.entries()) {
      setBusy(files.length > 1 ? `Reading ${i + 1} of ${files.length}…` : "Reading…");
      if (f.size > maxBytes) failed.push({ name: f.name, why: `larger than ${Math.round(maxBytes / 1048576)} MB.` });
      else try { added.push({ name: f.name, ...await api.putFile<{ message: string; redactions: number }>(`/knowledge/documents?space=${encodeURIComponent(space)}&name=${encodeURIComponent(f.name)}`, f) }); }
      catch (e) { const { status, message } = e as ApiError; failed.push({ name: f.name, why: message, ...(!status || status === 408 || status === 429 || status >= 500 ? { file: f } : {}) }); }
      left.current--;
    }
    setBusy("");
    // Files that can be tried again stay chosen; one that can't be read doesn't.
    if (file.current && failed.filter((n) => n.file).length < files.length) file.current.value = "";
    const lines = told(added), secret = added.some((a) => a.redactions);
    if (added.length) onAdded();
    if (!failed.length) { const text = lines.join(" "); if (shown.current) onClose(() => say({ text, focus: true, keep: secret })); else say({ text, keep: secret }); return; }
    setDone(lines); setNot(failed);
    if (!shown.current) say({ text: [...lines, `Not added: ${failed.map((n) => `${n.name}: ${n.why}`).join(" ")}`].join(" "), tone: "error" });
  };
  return (
    <Sheet open={open} onOpenChange={(o) => { if (!o) onClose(still); }} title="Add documents" description={named || !space.startsWith("~") ? `To ${spaceName(space)}.${space.startsWith("~") ? " Only you can read them." : ` Everyone in it can open them. ${note ?? ""}`}` : undefined}>
      <form noValidate onSubmit={(e) => { e.preventDefault(); void go(); }} className="flex flex-col gap-4">
        <label className="text-sm font-medium">Files<input ref={file} type="file" multiple onChange={() => { setMissing(false); setDone([]); setNot([]); }} aria-invalid={missing || undefined} aria-describedby="add-kinds" accept=".md,.markdown,.mdx,.txt,.text,.html,.htm,.pdf,text/markdown,text/plain,text/html,application/pdf"
          className="mt-2 block w-full rounded-md border border-dashed border-rule bg-paper p-3 text-sm font-normal text-graphite file:mr-3 file:min-h-11 file:rounded-md file:border file:border-solid file:border-rule file:bg-sheet file:px-3 file:text-ink" /></label>
        <p id="add-kinds" className="-mt-2 text-sm text-graphite">PDF, Markdown, text or HTML.</p>
        <div role="alert" className="space-y-2 text-sm empty:hidden">
          {missing ? <p className="text-danger">Choose one or more files first.</p> : null}
          {done.map((d) => <p key={d}>{d}</p>)}
          {not.length ? <div className="text-danger"><p className="font-medium">Not added:</p><ul className="mt-1 space-y-1">{not.map((n, i) => <li key={i} className="[overflow-wrap:anywhere]">{n.name}: {n.why}</li>)}</ul></div> : null}</div>
        <div><Button variant="primary" type="submit" aria-busy={!!busy}>{busy || (again.length > 1 ? `Try ${again.length} files again` : again.length ? "Try again" : "Add files")}</Button></div>
        <details><More className="text-sm">More about files</More>
          <ul className="mt-1 list-disc space-y-1.5 pl-5 text-sm text-graphite">
            <li>Word and other office files: save them as PDF first.</li>
            <li>A scanned PDF needs text recognition first.</li>
            <li>The same file name again replaces the document.</li>
            <li>Passwords and keys in a file are taken out before it is saved.</li>
            <li>A whole folder, from a terminal: <code className="mt-1 block break-all rounded bg-paper px-3 py-2 font-mono text-[13px] text-ink">npx -y ctxfed knowledge import ./docs --space {space}</code></li>
          </ul></details>
      </form>
    </Sheet>
  );
}

function DocumentSheet({ id, onClose, onDeleted }: { id: string; onClose: () => void; onDeleted: (m: string) => void }) {
  const [doc, setDoc] = useState<{ document: { id: string; title: string; space: string; mime: string; source: { item_id: string; kind: string; fetched_at: string; url?: string };
    privacy: { redactions: number }; truncated: boolean; chars: number; author?: { name: string } }; chunks: KnowledgeChunk[]; writable: boolean; can_draft?: boolean } | null>(null);
  const [error, setError] = useState("");
  const [drafted, setDrafted] = useState("");
  const { hash } = useLocation();
  useEffect(() => { api.get<NonNullable<typeof doc>>(`/knowledge/documents/${encodeURIComponent(id)}`).then(setDoc, (e: Error) => setError(e.message)); }, [id]);
  // A link to one passage (doc#c3, e.g. from Needs you's "source changed") scrolls to it once the text is in.
  useEffect(() => { if (doc && hash) document.getElementById(hash.slice(1))?.scrollIntoView({ block: "start" }); }, [doc, hash]);
  const draftNow = async () => {
    setError(""); setDrafted("");
    try { setDrafted((await api.post<{ message: string }>(`/knowledge/documents/${encodeURIComponent(id)}/draft`)).message); } catch (e) { setError((e as Error).message); }
  };
  const d = doc?.document;
  return (
    <Sheet open onOpenChange={(o) => { if (!o) onClose(); }} title={d?.title ?? "Document"} description={d ? `${spaceName(d.space)}, ${d.source.item_id}` : undefined}>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {drafted ? <Notice>{drafted}</Notice> : null}
      {doc && d ? <div className="text-sm">
        <p className="text-graphite">{d.source.kind === "upload" ? "Added" : `From ${SOURCE[d.source.kind] ?? d.source.kind}, fetched`} <time dateTime={d.source.fetched_at}>{day(d.source.fetched_at)}</time>{d.author ? ` by ${d.author.name}` : ""}</p>
        {d.source.url ? <p className="mt-1"><a href={d.source.url} target="_blank" rel="noreferrer noopener" className="font-medium text-iris underline">Open in {SOURCE[d.source.kind] ?? "the original"}</a></p> : null}
        {d.privacy.redactions ? <p className="mt-2 text-danger">We took out {plural(d.privacy.redactions, "password or key", "passwords or keys")} before saving. Change {d.privacy.redactions === 1 ? "it where it is" : "them where they are"} used, because {d.privacy.redactions === 1 ? "it was" : "they were"} in a file.</p> : null}
        {d.truncated ? <p className="mt-2 text-graphite">This file was longer than we keep; the end was left out.</p> : null}
        {doc.can_draft ? <div className="mt-3"><Button onClick={() => void draftNow()}>Draft memories now</Button>
          <p className="mt-1 text-[12px] text-graphite">An AI reads this document and suggests memories. They wait for your answer.</p></div> : null}
        <ol className="mt-4 flex flex-col gap-4">{doc.chunks.map((c) => (
          <li key={c.anchor} id={c.anchor} className={`scroll-mt-4 rounded-md border bg-paper p-3 ${hash === `#${c.anchor}` ? "border-iris" : "border-rule"}`}>
            <p className="text-[13px] text-graphite"><span className="font-mono">{c.anchor}</span>{c.page ? ` · page ${c.page}` : ""}{c.heading_path.length ? ` · ${c.heading_path.join(" / ")}` : ""}</p>
            <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-[14px] leading-relaxed text-ink">{c.text.trim()}</pre>
          </li>))}</ol>
        {doc.writable ? <div className="mt-6">
          <Confirm title={`Delete ${d.title}?`} action="Delete document" trigger={<Button>Delete for good</Button>}
            body={<p>Its text is deleted now. This can't be undone. Memories that cite it keep the citation, shown as a deleted document. {d.source.kind === "upload" ? "You can add the file again." : "The source leaves it out from now on, so the next sync doesn't bring it back."}</p>}
            onConfirm={async () => { try { const r = await api.del<{ message: string }>(`/knowledge/documents/${encodeURIComponent(d.id)}`); onDeleted(r.message); } catch (e) { setError((e as Error).message); } }} />
        </div> : null}
      </div> : !error ? <div aria-busy className="h-40 rounded-md bg-paper" /> : null}
    </Sheet>
  );
}
