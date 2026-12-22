import { ChevronRight, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, ApiError, type KnowledgeChunk, type KnowledgeDoc, type KnowledgeHit, type Me } from "../api";
import { Button, Confirm, inputCls, LoadError, Notice, Sheet, spaceName } from "../components/ui";
import { sharing } from "../components/Layout";
import { ContextTabs } from "../components/Nav";
import { useMessages } from "../components/Messages";
import { Sources } from "./KnowledgeSources";

const when = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const size = (chars: number) => (chars < 1000 ? `${chars} characters` : `${Math.round(chars / 1000)}k characters`);
const SOURCE: Record<string, string> = { github: "GitHub", linear: "Linear", twenty: "Twenty" };
const mb = (b: number) => (b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} KB` : `${(b / 1e6).toFixed(1)} MB`);

interface ListData { documents: KnowledgeDoc[]; results: KnowledgeHit[]; usage: { documents: number; bytes: number }; limits: { max_original_bytes: number }; writable: boolean }

// The documents of one space: long documents AI tools read with search_knowledge and get_document. They are
// never part of the brief.
export function Knowledge({ me }: { me: Me }) {
  const [params, setParams] = useSearchParams();
  const { id: openId } = useParams();
  const navigate = useNavigate();
  const shares = sharing(me);
  const space = params.get("space") ?? me.documents_in ?? me.spaces[0]?.path ?? "~";
  const [q, setQ] = useState("");
  const [data, setData] = useState<ListData | null>(null);
  const [failed, setFailed] = useState<ApiError | null>(null);
  const { setNotice, setError } = useMessages();
  // Only the latest request's answer is shown: a slower, older one (the list after an upload) never replaces it.
  const latest = useRef(0);
  const load = () => {
    const p = new URLSearchParams({ space, ...(q.trim() ? { q: q.trim() } : {}) });
    const n = ++latest.current;
    api.get<ListData>(`/knowledge?${p}`).then((d) => { if (n === latest.current) { setData(d); setFailed(null); } },
      (e: ApiError) => { if (n === latest.current) { setData(null); setFailed(e); } });
  };
  useEffect(() => { const t = setTimeout(load, q ? 250 : 0); return () => clearTimeout(t); }, [space, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const open = (id: string) => navigate(`/knowledge/${id}?space=${encodeURIComponent(space)}`);
  const close = () => navigate(`/knowledge?space=${encodeURIComponent(space)}`);

  // What is there comes first; adding comes first only where there is nothing yet. The same element, so it keeps what is chosen.
  const full = !!q.trim() || !!data?.usage.documents;
  const adding = <div key="add" id="add" className="scroll-mt-2">
    <Sources space={space} onNotice={setNotice} onError={setError} onSynced={load} />
    {data?.writable ? <AddFiles space={space} maxBytes={data.limits.max_original_bytes} onDone={(m) => { setNotice(m); load(); }} onError={setError} /> : null}
  </div>;

  return (
    <div>
      <div className="flex items-center justify-between gap-3"><h1 className="text-[28px] font-semibold tracking-tight">Documents</h1>
        {full && data?.writable ? <Button onClick={() => { const el = document.getElementById("add"); el?.scrollIntoView(); el?.querySelector<HTMLElement>("input,button")?.focus({ preventScroll: true }); }}>Add documents</Button> : null}</div>
      <ContextTabs me={me} on="documents" />
      <p className="mt-4 max-w-[65ch] text-graphite">Runbooks, READMEs, notes. AI tools search them when your memories don't answer a question.{shares ? ` Everyone in ${space.startsWith("~") ? "a shared space" : spaceName(space)} can read what is in it.` : ""}</p>

      <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-end">
        {shares ? <label className="text-sm font-medium sm:w-64">Space<select value={space} onChange={(e) => { setQ(""); setParams({ space: e.target.value }); }} className={`${inputCls} mt-1`}>
          {me.spaces.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}</select></label> : null}
        <label className="flex-1 text-sm font-medium">Search<input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Words from a passage" className={`${inputCls} mt-1`} /></label>
      </div>

      {failed ? <div className="mt-4">{failed.status === 403
        ? <Notice tone="error">{failed.message}{me.features.includes("plan") ? <> <Link to="/billing#plans" className="font-medium underline">See plans</Link></> : null}</Notice>
        : <LoadError message={failed.message} retry={load} />}</div> : null}

      {full ? null : adding}

      {data ? <>
        <p className="mt-6 text-[13px] text-graphite" data-dynamic>{data.usage.documents} document{data.usage.documents === 1 ? "" : "s"} · {mb(data.usage.bytes)}{data.writable ? "" : " · you can read them, not add any"}</p>
        {q.trim() ? (data.results.length ? <ul className="mt-2 divide-y divide-rule rounded-md border border-rule bg-sheet">{data.results.map((r) => (
          <li key={r.citation}><button onClick={() => open(r.document.id)} className="group w-full px-4 py-4 text-left hover:bg-paper/60">
            <span className="block font-medium group-hover:text-iris">{r.document.title}{r.chunk.heading_path.length ? <span className="font-normal text-graphite"> / {r.chunk.heading_path.join(" / ")}</span> : null}</span>
            <span className="mt-1 line-clamp-3 block whitespace-pre-line text-sm text-graphite">{r.chunk.text.trim()}</span>
            <span className="mt-1 block font-mono text-[12px] text-graphite">{r.citation}</span>
          </button></li>))}</ul>
          : <p className="mt-2 rounded-md border border-rule bg-sheet px-4 py-6 text-sm text-graphite">No passages match. Try fewer or other words.</p>)
        : data.documents.length ? <ul className="mt-2 divide-y divide-rule rounded-md border border-rule bg-sheet">{data.documents.map((d) => (
          <li key={d.id}><button onClick={() => open(d.id)} className="group grid w-full grid-cols-[1fr_20px] gap-1 px-4 py-4 text-left hover:bg-paper/60">
            <span className="min-w-0">
              <span className="block truncate font-medium group-hover:text-iris">{d.title}</span>
              <span className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-graphite">
                <span className="max-w-[40ch] truncate">{d.item_id}</span><span>{d.chunk_count} passage{d.chunk_count === 1 ? "" : "s"}</span>
                <time dateTime={d.updated_at}>{when(d.updated_at)}</time>{d.author ? <span>{d.author}</span> : null}
                {d.source_kind && d.source_kind !== "upload" ? <span>{SOURCE[d.source_kind] ?? d.source_kind}</span> : null}
                {d.redactions ? <span className="text-danger">{d.redactions} secret{d.redactions === 1 ? "" : "s"} removed</span> : null}
              </span>
            </span>
            <ChevronRight size={18} aria-hidden className="self-center text-graphite group-hover:text-iris" />
          </button></li>))}</ul>
        : <div className="mt-2 rounded-md border border-rule bg-sheet px-4 py-6 text-sm text-graphite">
            <p className="font-medium text-ink">No documents{shares ? ` in ${spaceName(space)}` : ""} yet</p>
            <p className="mt-1">{data.writable ? "Add Markdown, text, HTML or PDF files above, or a whole folder from a terminal:" : "People who can add and edit in this space can add them."}</p>
            {data.writable ? <code className="mt-2 block break-all rounded bg-paper px-3 py-2 font-mono text-[13px] text-ink">npx -y ctxfed knowledge import ./docs --space {space}</code> : null}
          </div>}
      </> : !failed ? <div aria-busy className="mt-6 h-40 rounded-md bg-sheet" /> : null}
      {full ? adding : null}

      {openId ? <DocumentSheet id={openId} onClose={close} onDeleted={(m) => { close(); setNotice(m); load(); }} /> : null}
    </div>
  );
}

function AddFiles({ space, maxBytes, onDone, onError }: { space: string; maxBytes: number; onDone: (m: string) => void; onError: (m: string) => void }) {
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState("");
  const go = async () => {
    const files = [...(file.current?.files ?? [])];
    if (!files.length) { onError("Choose one or more files first."); return; }
    const lines: string[] = [];
    for (const [i, f] of files.entries()) {
      setBusy(`Reading ${i + 1} of ${files.length}…`);
      if (f.size > maxBytes) { lines.push(`${f.name}: larger than ${Math.round(maxBytes / 1048576)} MB, not added.`); continue; }
      try {
        const r = await api.putFile<{ message: string }>(`/knowledge/documents?space=${encodeURIComponent(space)}&name=${encodeURIComponent(f.name)}`, f);
        lines.push(`${f.name}: ${r.message}`);
      } catch (e) { lines.push(`${f.name}: ${(e as Error).message}`); }
    }
    setBusy("");
    if (file.current) file.current.value = "";
    onDone(lines.join(" "));
  };
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); void go(); }} className="mt-6 rounded-md border border-rule bg-sheet p-4">
      <p className="font-medium">Add documents</p>
      <p className="mt-1 text-sm text-graphite">Markdown (.md), plain text (.txt), HTML (.html) and PDF (.pdf; scans need text recognition first). Word and other office files: save them as PDF first. Adding a file with the same name again replaces it with the new version. Secrets in a file are replaced with [REDACTED] before it's stored.</p>
      <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="flex-1 text-sm font-medium">Files<input ref={file} type="file" multiple accept=".md,.markdown,.mdx,.txt,.text,.html,.htm,.pdf,text/markdown,text/plain,text/html,application/pdf" className={`${inputCls} mt-1`} /></label>
        <Button variant="primary" type="submit" disabled={!!busy}><Upload size={15} aria-hidden />{busy || "Add files"}</Button>
      </div>
    </form>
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
    <Sheet open onOpenChange={(o) => { if (!o) onClose(); }} title={d?.title ?? "Document"} description={d ? `${spaceName(d.space)} · ${d.source.item_id}` : undefined}>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {drafted ? <Notice>{drafted}</Notice> : null}
      {doc && d ? <div className="text-sm">
        <p className="text-graphite">{d.source.kind === "upload" ? "Added" : `From ${SOURCE[d.source.kind] ?? d.source.kind}, fetched`} <time dateTime={d.source.fetched_at}>{when(d.source.fetched_at)}</time>{d.author ? ` by ${d.author.name}` : ""} · {size(d.chars)} · {doc.chunks.length} passage{doc.chunks.length === 1 ? "" : "s"}</p>
        {d.source.url ? <p className="mt-1"><a href={d.source.url} target="_blank" rel="noreferrer noopener" className="font-medium text-iris underline">Open in {SOURCE[d.source.kind] ?? "the original"}</a></p> : null}
        {d.privacy.redactions ? <p className="mt-2 text-danger">{d.privacy.redactions} secret{d.privacy.redactions === 1 ? " was" : "s were"} replaced with [REDACTED]. Rotate {d.privacy.redactions === 1 ? "it" : "them"} where the file came from.</p> : null}
        {d.truncated ? <p className="mt-2 text-graphite">This file was longer than we keep; the end was left out.</p> : null}
        {doc.can_draft ? <div className="mt-3"><Button onClick={() => void draftNow()}>Draft memories now</Button>
          <p className="mt-1 text-[12px] text-graphite">An AI reads this document and suggests memories. They wait on Home until you accept them.</p></div> : null}
        <p className="mt-3 text-graphite">AI tools cite a passage as <span className="font-mono text-[12px] text-ink">{d.id}#c1</span>.</p>
        <ol className="mt-4 flex flex-col gap-4">{doc.chunks.map((c) => (
          <li key={c.anchor} id={c.anchor} className={`scroll-mt-4 rounded-md border bg-paper p-3 ${hash === `#${c.anchor}` ? "border-iris" : "border-rule"}`}>
            <p className="text-[12px] text-graphite"><span className="font-mono">{c.anchor}</span>{c.page ? ` · page ${c.page}` : ""}{c.heading_path.length ? ` · ${c.heading_path.join(" / ")}` : ""}</p>
            <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-[14px] leading-relaxed text-ink">{c.text.trim()}</pre>
          </li>))}</ol>
        {doc.writable ? <div className="mt-6">
          <Confirm title={`Delete ${d.title}?`} action="Delete document" trigger={<Button variant="danger">Delete…</Button>}
            body={<p>Its text and passages are deleted now. Memories that cite it keep the citation, shown as a deleted document. {d.source.kind === "upload" ? "Adding the file again brings it back." : "The source leaves it out from now on, so the next sync doesn't bring it back."}</p>}
            onConfirm={async () => { try { const r = await api.del<{ message: string }>(`/knowledge/documents/${encodeURIComponent(d.id)}`); onDeleted(r.message); } catch (e) { setError((e as Error).message); } }} />
        </div> : null}
      </div> : !error ? <div aria-busy className="h-40 rounded-md bg-paper" /> : null}
    </Sheet>
  );
}
