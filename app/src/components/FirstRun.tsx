import { Check, X } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { Me } from "../api";

const KEY = "cf.firstRun.hidden";

// The first-run checklist on Home: the four steps that make Context Federation work, ticked from what the server sees.
export function FirstRun({ me }: { me: Me }) {
  const o = me.onboarding;
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(KEY) === "1"; } catch { return false; } });
  if (!o || hidden) return null;
  const steps = [
    { done: o.connected > 0, title: "Connect your first AI tool", body: "Claude, ChatGPT, Claude Code or another one. Pick it and follow the steps.", to: "/connections#add", cta: "Add an AI tool" },
    { done: o.setup_done > 0, title: "See it read your context", body: "Copy one line into the tool's settings, then ask it what it knows about you. This ticks itself.", to: "/connections#tools", cta: "Show me how" },
    { done: o.saved_from_tools > 0, title: "Save something from a conversation", body: "In that tool, say something like \"Remember that I prefer short answers\". It appears here.", to: "/context", cta: "See your context" },
    { done: o.connected > 1, title: "Use it in a second tool", body: "Connect another AI tool and ask it what it knows about you. That's the point: one context, every tool.", to: "/connections#add", cta: "Connect another" },
    ...(o.devices !== null ? [{ done: o.devices > 0, title: "Keep your coding sessions (optional)", body: "Claude Code, Codex and Gemini CLI delete sessions after about 30 days. The chat library keeps them and lets you resume or hand them over.", to: "/connections#claude-code", cta: "Set up a computer" }] : []),
  ];
  const left = steps.filter((s) => !s.done).length;
  if (!left) return null;
  const next = steps.find((s) => !s.done)!;
  const hide = () => { setHidden(true); try { localStorage.setItem(KEY, "1"); } catch { /* storage off */ } };
  return (
    <section aria-labelledby="fr-h" className="mt-6 rounded-lg border border-rule bg-sheet p-5">
      <div className="flex items-start justify-between gap-3">
        <div><h2 id="fr-h" className="text-[17px] font-semibold">Get set up</h2>
          <p className="mt-0.5 text-sm text-graphite">{steps.length - left} of {steps.length} done</p></div>
        <button onClick={hide} aria-label="Hide the checklist" title="Hide" className="inline-flex h-11 w-11 items-center justify-center rounded-md text-graphite hover:text-ink lg:h-9 lg:w-9"><X size={18} /></button>
      </div>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-paper" aria-hidden><div className="h-full rounded-full bg-iris" style={{ width: `${((steps.length - left) / steps.length) * 100}%` }} /></div>
      <ol className="mt-4 space-y-3">{steps.map((s) => (
        <li key={s.title} className="flex gap-3">
          <span aria-hidden className={`mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${s.done ? "border-iris bg-iris text-white dark:text-paper" : "border-rule text-graphite"}`}>{s.done ? <Check size={14} /> : null}</span>
          <div className="min-w-0">
            <p className={`text-sm font-medium ${s.done ? "text-graphite line-through decoration-rule" : ""}`}>{s.title}<span className="sr-only">{s.done ? " (done)" : ""}</span></p>
            {!s.done ? <p className="text-[13px] text-graphite">{s.body}</p> : null}
            {s === next ? <Link to={s.to} className="mt-2 inline-flex min-h-11 items-center rounded-md bg-iris px-4 text-sm font-medium text-white dark:text-paper lg:min-h-9">{s.cta}</Link> : null}
          </div>
        </li>))}</ol>
    </section>
  );
}
