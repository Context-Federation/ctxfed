import { ChevronRight, Plus, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, ApiError, type KnowledgeChunk, type KnowledgeDoc, type KnowledgeHit, type Me } from "../api";
import { Button, Confirm, day, inputCls, LoadError, Notice, plural, Sheet, spaceName } from "../components/ui";
import { ContextTabs } from "../components/Nav";
import { useMessages } from "../components/Messages";
import { More } from "../components/SpacePicker";
import { problem, SourcesRow, useSources } from "./KnowledgeSources";

const SOURCE: Record<string, string> = { github: "GitHub", linear: "Linear", twenty: "Twenty" };

interface ListData { documents: KnowledgeDoc[]; results: KnowledgeHit[]; usage: { documents: number; bytes: number }; limits: { max_original_bytes: number }; writable: boolean }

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
  const adding = params.has("add"), setAdding = (on: boolean) => setParams({ space, ...(on ? { add: "1" } : {}) }, { replace: true });

  const kept = sources ? <SourcesRow data={sources} to={`/knowledge/sources?${at}`} /> : null, broken = !!sources?.sources.some(problem);
  const box = "divide-y divide-rule rounded-md border border-rule bg-sheet", row = "group grid w-full grid-cols-[1fr_20px] gap-2 px-4 py-4 text-left hover:bg-paper/60";
  const arrow = <ChevronRight size={18} aria-hidden className="self-center text-graphite group-hover:text-iris" />;

  return (
    <div>
      <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-9"><h1 className="text-[28px] font-semibold tracking-tight">Documents</h1>
        {data?.writable ? <Button variant="primary" onClick={() => setAdding(true)}><Plus size={16} aria-hidden />Add documents</Button> : null}</div>
      <ContextTabs me={me} on="documents" />

      <div className="mt-4 flex gap-2">
        <label className="relative min-w-0 flex-1"><span className="sr-only">Search</span>
          <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-graphite" aria-hidden />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" className={`${inputCls} pl-9`} /></label>
        {places ? <label className="max-w-[45%] shrink-0"><span className="sr-only">Space</span><select value={space} onChange={(e) => { setQ(""); setParams({ space: e.target.value }); }} className={`${inputCls} truncate`}>
          {me.spaces.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}</select></label> : null}
      </div>
      {data && !data.writable ? <p className="mt-3 text-sm text-graphite">You can read these, not add any.</p> : null}

      {failed ? <div className="mt-4">{failed.status === 403
        ? <Notice tone="error">{failed.message}{me.features.includes("plan") ? <> <Link to="/billing" className="font-medium underline">See plans</Link></> : null}</Notice>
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
              <span className="mt-0.5 block text-[13px] text-graphite [overflow-wrap:anywhere]">{d.source_kind && d.source_kind !== "upload" ? `${SOURCE[d.source_kind] ?? d.source_kind}, ${d.source_kind === "github" ? d.item_id : day(d.updated_at)}` : d.author ? `${d.author}, ${day(d.updated_at)}` : day(d.updated_at)}</span>
              {d.redactions ? <span className="mt-0.5 block text-[13px] text-danger">{plural(d.redactions, "secret")} removed</span> : null}
            </span>{arrow}
          </button></li>))}</ul>{data.usage.documents > data.documents.length ? <p className="mt-3 text-sm text-graphite">These are the newest {data.documents.length} of {data.usage.documents}. Search to find the others.</p> : null}</>
        : <div className="border-y border-rule py-10 text-center"><p className="font-medium">No documents{places ? ` in ${spaceName(space)}` : ""} yet.</p>
            <p className="mx-auto mt-1 max-w-[46ch] text-sm text-graphite">{data.writable ? "Add runbooks, READMEs or notes. Your AI tools look in them when your memories don't answer a question." : "People who can add things in this space can add them."}</p></div>}
      </div> : !failed ? <div aria-busy className="mt-4 h-40 rounded-md bg-sheet" /> : null}
      {broken || !data ? null : <div className="mt-6 empty:hidden">{kept}</div>}

      {data?.writable ? <AddFiles open={adding} space={space} named={places} maxBytes={data.limits.max_original_bytes} onClose={() => setAdding(false)} onAdded={changed} /> : null}
      {openId ? <DocumentSheet id={openId} onClose={close} onDeleted={(m) => { close(); say({ text: m, focus: true }); changed(); }} /> : null}
    </div>
  );
}

/** Files into one space. What could not be read is said here, beside the files to choose again. */
function AddFiles({ open, space, named, maxBytes, onClose, onAdded }: { open: boolean; space: string; named: boolean; maxBytes: number; onClose: () => void; onAdded: () => void }) {
  const file = useRef<HTMLInputElement>(null), running = useRef(false);
  const [busy, setBusy] = useState(""), [problems, setProblems] = useState<string[]>([]);
  const { say } = useMessages();
  useEffect(() => { if (open) setProblems([]); }, [open]);
  const go = async () => {
    const files = [...(file.current?.files ?? [])];
    if (running.current) return;
    if (!files.length) { setProblems(["Choose one or more files first."]); file.current?.focus(); return; }
    running.current = true; setProblems([]);
    const added: { name: string; message: string; redactions: number }[] = [], not: string[] = [];
    for (const [i, f] of files.entries()) {
      setBusy(files.length > 1 ? `Reading ${i + 1} of ${files.length}…` : "Reading…");
      if (f.size > maxBytes) { not.push(`${f.name}: larger than ${Math.round(maxBytes / 1048576)} MB, not added.`); continue; }
      try { added.push({ name: f.name, ...await api.putFile<{ message: string; redactions: number }>(`/knowledge/documents?space=${encodeURIComponent(space)}&name=${encodeURIComponent(f.name)}`, f) }); }
      catch (e) { not.push(`${f.name}: ${(e as Error).message}`); }
    }
    running.current = false; setBusy("");
    if (file.current) file.current.value = "";
    if (added.length) {
      // One file: what happened to it. Several: how many, and the ones that held a secret.
      const some = added.length < 4 ? added : added.filter((a) => a.redactions);
      say({ text: [...(added.length < 4 ? [] : [`${added.length} documents added or already here.`]), ...some.map((a) => `${a.name}: ${a.message}`)].join(" "), focus: !not.length, keep: some.some((a) => a.redactions) });
      onAdded();
    }
    if (not.length) setProblems(not); else onClose();
  };
  return (
    <Sheet open={open} onOpenChange={(o) => { if (!o) onClose(); }} title="Add documents" description={named || !space.startsWith("~") ? `To ${spaceName(space)}.${space.startsWith("~") ? " Only you can read them." : " Everyone in it can read them."}` : undefined}>
      <form noValidate onSubmit={(e) => { e.preventDefault(); void go(); }} className="flex flex-col gap-4">
        <label className="text-sm font-medium">Files<input ref={file} type="file" multiple aria-describedby="add-kinds" accept=".md,.markdown,.mdx,.txt,.text,.html,.htm,.pdf,text/markdown,text/plain,text/html,application/pdf"
          className="mt-2 block w-full rounded-md border border-dashed border-rule bg-paper p-3 text-sm font-normal text-graphite file:mr-3 file:min-h-11 file:rounded-md file:border file:border-solid file:border-rule file:bg-sheet file:px-3 file:text-ink" /></label>
        <p id="add-kinds" className="-mt-2 text-sm text-graphite">PDF, Markdown, text or HTML.</p>
        {problems.length ? <ul role="alert" className="space-y-1 text-sm text-danger">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
        <div><Button variant="primary" type="submit" aria-busy={!!busy}>{busy || "Add files"}</Button></div>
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
        {d.privacy.redactions ? <p className="mt-2 text-danger">{d.privacy.redactions} secret{d.privacy.redactions === 1 ? " was" : "s were"} replaced with [REDACTED]. Rotate {d.privacy.redactions === 1 ? "it" : "them"} where the file came from.</p> : null}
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
