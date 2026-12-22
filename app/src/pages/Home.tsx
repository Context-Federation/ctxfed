import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type Me } from "../api";
import { Markdown } from "../components/Markdown";
import { list, LoadError, Notice, plural, spaceName } from "../components/ui";
import { Assistant } from "../components/Assistant";
import { FirstRun } from "../components/FirstRun";

/** "1 rule and 4 moves are". */
function waitingFor(me: Me): string {
  const w = me.counts.waiting ?? { rules: 0, memories: me.counts.review, moves: 0, skills: 0, sources: 0 };
  const parts = ([[w.rules, "rule"], [w.memories, "suggestion"], [w.moves, "move"], [w.skills, "skill"], [w.sources, "memory to check", "memories to check"]] as [number, string, string?][])
    .filter(([n]) => n).map(([n, one, many]) => plural(n, one, many));
  return `${list(parts)} ${me.counts.review === 1 ? "is" : "are"}`;
}

// Home leads with the one thing that matters: the brief your AI tools actually read.
export function Home({ me, onChange }: { me: Me; onChange?: () => void }) {
  const [brief, setBrief] = useState<string | null>(null);
  const [error, setError] = useState("");
  // The brief for everything, or for one space ("what's going on in novapay?"): ?focus=space:<path>.
  const [params, setParams] = useSearchParams();
  const focus = params.get("focus") ?? "";
  const focusSpace = focus.startsWith("space:") ? focus.slice(6) : "";
  // The brief as the AI reads it, minus the plumbing meant only for tools (save targets, ids, review URLs).
  const loadBrief = () => api.brief(focus || undefined).then((b) => typeof b.markdown === "string" && setBrief(b.markdown.split("\n")
    .filter((l) => !/^Spaces you can save to:/.test(l.trim()) && !/^_.*_$/.test(l.trim())).join("\n")), (e: Error) => setError(e.message));
  useEffect(() => { setBrief(null); void loadBrief(); }, [focus]); // eslint-disable-line react-hooks/exhaustive-deps
  const firstName = me.label.split(" ")[0];
  const fresh = me.counts.memories < 3;

  return (
    <div>
      <h1 className="text-[28px] font-semibold tracking-tight">Hello, {firstName}</h1>
      <p className="mt-1 text-graphite">
        Your AI tools know {me.counts.memories === 1 ? "one thing" : `${me.counts.memories} things`} about you.{" "}
        <Link to="/context" className="text-iris underline">See and edit them</Link>.
      </p>

      <FirstRun me={me} />

      {me.counts.review > 0 ? (
        <div className="mt-6"><Notice>
          <strong className="font-semibold">{waitingFor(me)} waiting for you.</strong>{" "}
          {me.counts.waiting?.rules ? `Your AI tools won't follow ${me.counts.waiting.rules === 1 ? "the rule" : "the rules"} until you confirm.` : "Nothing changes until you decide."} <Link to="/review" className="text-iris underline">Review now</Link>
        </Notice></div>
      ) : null}

      {me.counts.setup ? (
        <div className="mt-4"><Notice>
          <strong className="font-semibold">{me.counts.setup === 1 ? "One AI tool needs" : `${me.counts.setup} AI tools need`} one more step.</strong>{" "}
          A line in its settings makes it use your context instead of its own memory. <Link to="/connections#tools" className="text-iris underline">Finish setup</Link>
        </Notice></div>
      ) : null}

      {me.counts.duplicates > 0 ? (
        <div className="mt-4"><Notice>
          <strong className="font-semibold">{me.counts.duplicates === 1 ? "Two entries look like the same thing." : `${me.counts.duplicates} pairs of entries look like the same thing.`}</strong>{" "}
          Merging them keeps your AI tools from splitting what they know. <Link to="/review" className="text-iris underline">Check them</Link>
        </Notice></div>
      ) : null}

      <Assistant me={me} onChange={() => { onChange?.(); void loadBrief(); }} />

      <section aria-labelledby="brief-h" className="mt-10">
        <div className="flex items-baseline justify-between gap-4">
          <h2 id="brief-h" className="text-[15px] font-semibold">{focusSpace ? `What your AI tools read about ${spaceName(focusSpace)}` : "What your AI tools read first"}</h2>
          <span className="text-[13px] text-graphite">{focusSpace ? "when a conversation is about this space" : "at the start of every conversation"}</span>
        </div>
        {me.spaces.length > 1 ? (
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2"><label className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-sm font-medium">Brief for
            <select value={focusSpace} onChange={(e) => { const next = new URLSearchParams(params); if (e.target.value) next.set("focus", `space:${e.target.value}`); else next.delete("focus"); setParams(next, { replace: true }); }}
              className="min-h-11 min-w-0 max-w-full truncate rounded-md border border-rule bg-sheet px-3 py-1 font-normal text-ink sm:min-h-9">
              <option value="">Everything</option>{me.spaces.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}
            </select></label>
            {focusSpace ? <Link to={`/spaces/${focusSpace}`} className="text-sm text-iris underline">Open the overview of {spaceName(focusSpace)}</Link> : null}</div>) : null}
        <article className="mt-3 rounded-sm border border-rule bg-sheet px-6 py-7 font-serif text-[18px] leading-[1.6] sm:px-10 sm:py-9
                            shadow-[0_1px_0_var(--color-rule),0_6px_0_-3px_var(--color-sheet),0_7px_0_-3px_var(--color-rule)]">
          {error ? <div className="font-sans"><LoadError message={error} retry={() => { setError(""); void loadBrief(); }} /></div>
            : brief === null ? <div aria-busy className="space-y-3">{[80, 95, 60, 88].map((w) => <div key={w} className="h-4 rounded bg-paper" style={{ width: `${w}%` }} />)}</div>
            : <Markdown text={brief} />}
        </article>
        <p className="mt-3 text-[13px] text-graphite">Something wrong or missing? Fix it in <Link to="/context" className="text-iris underline">Context</Link>, and every connected tool gets the change.</p>
      </section>

      {fresh ? (
        <section aria-labelledby="start-h" className="mt-12">
          <h2 id="start-h" className="text-[15px] font-semibold">Fill it in</h2>
          <ol className="mt-3 divide-y divide-rule border-y border-rule">
            {[
              ["Connect an AI tool", "Add Context Federation to claude.ai, ChatGPT or Claude Code.", "/app/connections"],
              ["Bring what your AI tools already know", "One prompt in ChatGPT, Claude or Gemini, then paste the answer back.", "/app/settings#import"],
              ["Or write something yourself", "A preference, a rule, a fact about a project.", "/app/context?add=1"],
            ].map(([t, d, href], i) => (
              <li key={t} className="flex gap-4 py-4">
                <span className="mt-0.5 font-serif text-[20px] leading-none text-graphite" aria-hidden>{i + 1}</span>
                <div><a href={href} className="font-medium text-iris hover:underline">{t}</a><p className="text-sm text-graphite">{d}</p></div>
              </li>))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}
