import { Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type Me } from "../api";
import { Button, Notice } from "./ui";

interface Draft { id: string; summary: string; labels: { index: number; label: string; why: string }[] }

/**
 * "Tell it what changed": an AI drafts the updates, the person ticks what to keep, nothing is saved before that.
 * Shown only when the server offers the assistant to this person (products decide who; core has none of its own).
 */
export function Assistant({ me, onChange }: { me: Me; onChange: () => void }) {
  const [status, setStatus] = useState<{ enabled: boolean; remaining_usd?: number } | null>(null);
  const [text, setText] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [keep, setKeep] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState<"" | "drafting" | "saving">("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => { if (me.features.includes("assistant")) api.get<{ enabled: boolean; remaining_usd?: number }>("/assistant/status").then(setStatus, () => setStatus(null)); }, [me]);
  if (!status?.enabled) return null;

  const ask = async () => {
    setError(""); setNotice("");
    if (!text.trim()) { setError("Say what changed, or what to add."); return; }
    setBusy("drafting");
    try { const d = await api.post<Draft>("/assistant/plan", { message: text }); setDraft(d); setKeep(new Set(d.labels.map((l) => l.index))); }
    catch (e) { setError((e as Error).message); } finally { setBusy(""); }
  };
  const save = async () => {
    setError(""); setBusy("saving");
    try {
      const r = await api.post<{ message: string; skipped: string[] }>("/assistant/apply", { id: draft!.id, indices: [...keep] });
      setNotice(r.message + (r.skipped.length ? ` (${r.skipped.slice(0, 2).join("; ")})` : "")); setDraft(null); setText(""); onChange();
    } catch (e) { setError((e as Error).message); } finally { setBusy(""); }
  };

  return (
    <section aria-labelledby="assistant-h" className="mt-8 rounded-md border border-rule bg-sheet p-4 sm:p-5">
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="assistant-h" className="flex items-center gap-2 text-[15px] font-semibold"><Sparkles size={16} aria-hidden className="text-iris" />Tell it what changed</h2>
        {status.remaining_usd !== undefined ? <span className="text-[12px] text-graphite">${status.remaining_usd.toFixed(2)} left this month</span> : null}
      </div>
      <p className="mt-1 text-sm text-graphite">Write it in your own words. An AI drafts the updates; you choose what to save.</p>
      <div aria-live="polite" className="mt-3 space-y-2">{notice ? <Notice>{notice}</Notice> : null}{error ? <Notice tone="error">{error}</Notice> : null}</div>
      {!draft ? (
        <form noValidate onSubmit={(e) => { e.preventDefault(); void ask(); }} className="mt-3">
          <label htmlFor="assistant-text" className="sr-only">What changed</label>
          <textarea id="assistant-text" value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={4000}
            placeholder="e.g. I finished my choir role in 2024. Vlad is my brother; he likes tennis."
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void ask(); }}
            className="w-full rounded-md border border-rule bg-sheet px-3 py-2 font-serif text-[17px] leading-snug" />
          <div className="mt-2 flex items-center gap-3">
            <Button variant="primary" type="submit" aria-busy={busy === "drafting"}>{busy === "drafting" ? "Drafting…" : "Draft the changes"}</Button>
            <span className="text-[12px] text-graphite">Your message and the context it needs go to Anthropic to draft this.</span>
          </div>
        </form>
      ) : (
        <div className="mt-3">
          <p className="text-sm">{draft.summary}</p>
          {draft.labels.length ? (
            <ul className="mt-3 divide-y divide-rule rounded-md border border-rule">{draft.labels.map((l) => (
              <li key={l.index}>
                <label className="flex cursor-pointer gap-3 px-3 py-3">
                  <input type="checkbox" checked={keep.has(l.index)} className="mt-1 h-4 w-4 accent-[var(--color-iris)]"
                    onChange={(e) => { const k = new Set(keep); if (e.target.checked) k.add(l.index); else k.delete(l.index); setKeep(k); }} />
                  <span><span className="block font-serif text-[16px] leading-snug">{l.label}</span>{l.why ? <span className="text-[12px] text-graphite">{l.why}</span> : null}</span>
                </label>
              </li>))}</ul>
          ) : <p className="mt-2 text-sm text-graphite">Nothing to change.</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            {draft.labels.length ? <Button variant="primary" onClick={save} disabled={busy === "saving"}>{busy === "saving" ? "Saving…" : `Save ${keep.size} change${keep.size === 1 ? "" : "s"}`}</Button> : null}
            <Button onClick={() => { setDraft(null); }}>{draft.labels.length ? "Discard" : "Back"}</Button>
          </div>
        </div>
      )}
    </section>
  );
}
