import { useEffect, useState } from "react";
import { api, type Me } from "../api";
import { useMessages } from "./Messages";
import { Button, inputCls, Notice, plural } from "./ui";

interface Draft { id: string; summary: string; labels: { index: number; label: string; why: string }[] }

/**
 * The one field on Home. Where the server has an assistant for this person (a product decides who), it drafts the
 * changes and they tick what to keep; everywhere else their words open Add, and stay here until that is done. Nothing is saved before they say so.
 */
export function Tell({ me, text, setText, onAdd, onSaved }: { me: Me; text: string; setText: (t: string) => void; onAdd: () => void; onSaved: () => void }) {
  const [drafts, setDrafts] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [keep, setKeep] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { say } = useMessages();
  const has = me.features.includes("assistant");
  useEffect(() => { if (has) api.get<{ enabled: boolean }>("/assistant/status").then((s) => setDrafts(s.enabled), () => setDrafts(false)); }, [has]);

  const go = async () => {
    setError("");
    if (!text.trim()) { setError("Write what they should know first."); document.getElementById("tell")?.focus(); return; }
    if (!drafts) { onAdd(); return; }
    setBusy(true);
    try { const d = await api.post<Draft>("/assistant/plan", { message: text }); setDraft(d); setKeep(new Set(d.labels.map((l) => l.index))); requestAnimationFrame(() => { const b = document.getElementById("tell-draft"); b?.focus({ preventScroll: true }); b?.scrollIntoView({ block: "nearest" }); }); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const save = async () => {
    setError(""); setBusy(true);
    try {
      const r = await api.post<{ message: string; skipped: string[] }>("/assistant/apply", { id: draft!.id, indices: [...keep] });
      say({ text: r.message + (r.skipped.length ? ` (${r.skipped.slice(0, 2).join("; ")})` : ""), focus: true }); setDraft(null); setText(""); onSaved();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="mt-8">
      <h2 className="text-[17px] font-semibold"><label htmlFor="tell">Tell your AI tools something new</label></h2>
      <form noValidate onSubmit={(e) => { e.preventDefault(); void go(); }} className={`mt-3 flex gap-2 sm:flex-row sm:items-start ${drafts ? "flex-col" : ""}`}>
        <textarea id="tell" value={text} onChange={(e) => { setText(e.target.value); setError(""); }} rows={drafts ? 2 : 1} maxLength={drafts ? 4000 : 2000} aria-invalid={!!error} aria-describedby="tell-help"
          placeholder={drafts ? "e.g. I left the choir. Vlad is my brother; he likes tennis." : "e.g. Allergic to peanuts"} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && (!drafts || e.metaKey || e.ctrlKey)) { e.preventDefault(); void go(); } }}
          className={`${inputCls} [field-sizing:content] max-h-60 min-w-0 sm:min-h-11 flex-1 resize-none ${error ? "border-danger" : ""}`} />
        <Button type="submit" aria-busy={busy} className="shrink-0 self-start sm:min-h-11">{draft ? "Draft again" : drafts ? busy ? "Drafting…" : "Draft the changes" : "Add"}</Button>
      </form>
      <div id="tell-help" aria-live="polite">{error ? <div className="mt-2"><Notice tone="error">{error}</Notice></div> : null}
        {drafts && !draft ? <p className="mt-1.5 text-[13px] text-graphite">Your message goes to Anthropic to draft this. You choose what is saved.</p> : null}</div>
      {draft ? (
        <div id="tell-draft" tabIndex={-1} className="mt-4 scroll-mb-28 rounded-lg border border-rule bg-sheet p-4">
          <p className="text-[15px]">{draft.summary}</p>
          {draft.labels.length ? <ul className="mt-2 divide-y divide-rule border-y border-rule">{draft.labels.map((l) => (
            <li key={l.index}><label className="flex min-h-11 cursor-pointer items-start gap-3 py-2.5">
              <input type="checkbox" checked={keep.has(l.index)} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]" onChange={(e) => { const k = new Set(keep); if (e.target.checked) k.add(l.index); else k.delete(l.index); setKeep(k); }} />
              <span><span className="block font-serif text-[16px] leading-snug">{l.label}</span>{l.why ? <span className="text-[13px] text-graphite">{l.why}</span> : null}</span></label></li>))}</ul>
            : <p className="mt-2 text-sm text-graphite">Nothing to change.</p>}
          <div className="mt-4 flex flex-wrap gap-2">
            {draft.labels.length ? <Button variant="primary" onClick={save} disabled={busy || !keep.size}>{busy ? "Saving…" : `Save ${plural(keep.size, "change")}`}</Button> : null}
            <Button onClick={() => setDraft(null)}>{draft.labels.length ? "Discard" : "Close"}</Button></div>
        </div>) : null}
    </div>
  );
}
