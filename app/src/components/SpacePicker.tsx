import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import type { ToolSpace } from "../api";
import { inputCls } from "./ui";

/** A space the way the person says it: "~" is their Personal space. The same words as the server's Allow page. */
export const placeName = (p: string) => (p === "~" ? "Personal" : p.startsWith("~/") ? `Personal, ${p.slice(2)}` : p);
/** "Personal, novapay and family" */
export const placeList = (paths: string[], and = "and") => paths.map(placeName).join(", ").replace(/, ([^,]*)$/, ` ${and} $1`);
export const isShared = (p: string) => !p.startsWith("~");

/** Whether someone who ticked these also gets this space: itself, or a space around it that brings it along. */
export const covers = (ticked: string[], s: ToolSpace) => ticked.includes(s.path) || s.comes_with.some((p) => ticked.includes(p));

const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", ...(new Date(iso).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
/** What tells tools with the same name apart, by id: "connected today 17:41". Nothing for a name used once. */
export function toolTimes(tools: { id: string; name: string; since: string }[], word = "connected"): Map<string, string> {
  const out = new Map<string, string>(), used = new Set<string>();
  for (const t of tools) {
    if (tools.filter((x) => x.name === t.name).length < 2) continue;
    const said = `${word} ${new Date(t.since).toDateString() === new Date().toDateString() ? "today" : date(t.since)}, ${time(t.since)}`;
    let text = said;
    for (let n = 2; used.has(`${t.name}\n${text}`); n++) text = `${said} (${n})`;                // twice in one minute
    used.add(`${t.name}\n${text}`); out.set(t.id, text);
  }
  return out;
}

/** The line that opens a <details>, with an arrow that says so. */
export const More = ({ children, className = "" }: { children: ReactNode; className?: string }) => (
  <summary className={`flex min-h-11 cursor-pointer list-none items-center gap-1 text-iris [&::-webkit-details-marker]:hidden ${className}`}>
    <ChevronRight size={16} aria-hidden className="shrink-0 transition-transform [[open]>summary>&]:rotate-90 motion-reduce:transition-none" />{children}</summary>);

const row = "flex min-h-11 cursor-pointer items-start gap-3 px-3 py-2.5 text-sm";
const box = "mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]";

/** Tick boxes for what a tool can use. A space brings the ones inside it; restricted ones are listed apart, on their own. `saves`: the tool can save too. */
export function SpacePicker({ spaces, value, onChange, tool, legend = "What it can use", saves = false }: { spaces: ToolSpace[]; value: string[]; onChange: (v: string[]) => void; tool: string; legend?: string; saves?: boolean }) {
  const toggle = (s: ToolSpace, on: boolean) => {
    const inside = new Set(spaces.filter((x) => x.comes_with.includes(s.path)).map((x) => x.path));
    onChange(on ? [...value.filter((p) => !inside.has(p)), s.path] : value.filter((p) => p !== s.path));
  };
  const one = (s: ToolSpace, inside: ToolSpace[] = [], indent = false) => (
    <label key={s.path} className={`${row} ${indent ? "pl-11" : ""}`}>
      <input type="checkbox" checked={value.includes(s.path)} onChange={(e) => toggle(s, e.target.checked)} className={box} />
      <span className="min-w-0 break-words"><span className="font-medium">{placeName(s.path)}</span>
        {s.path === "~" ? <span className="block text-[13px] text-graphite">Only you can see it</span> : s.description ? <span className="block text-[13px] text-graphite">{s.description}</span> : null}
        {inside.length ? <span className="block text-[13px] text-graphite">Includes {placeList(inside.map((x) => x.path))}</span> : null}
        {saves && !s.writable ? <span className="block text-[13px] text-graphite">You can read here, not save</span> : null}</span>
    </label>);
  const group = (s: ToolSpace) => {
    const inside = spaces.filter((x) => x.comes_with.includes(s.path));
    return (
      <div key={s.path}>{one(s, inside)}
        {inside.length && !value.includes(s.path) ? (
          <details open={inside.some((x) => value.includes(x.path)) || undefined}>
            <More className="pl-10 pr-3 text-[13px]">Only some of the spaces inside</More>
            {inside.map((x) => one(x, [], true))}</details>) : null}</div>);
  };
  const apart = spaces.filter((s) => s.restricted), top = spaces.filter((s) => !s.restricted && !s.comes_with.length);
  const outer = [...new Set(apart.map((s) => s.path.slice(0, s.path.lastIndexOf("/"))))].filter((p) => spaces.some((s) => s.path === p));
  const rules = spaces.filter((s) => s.others && value.includes(s.path)).map((s) => s.path);
  const list = "mt-2 divide-y divide-rule rounded-md border border-rule";
  return (
    <div className="space-y-5">
      <fieldset><legend className="text-sm font-medium">{legend}</legend>
        <div className={list}>{top.map(group)}</div>
        {rules.length ? <p className="mt-2 text-[13px] text-graphite">Rules other people wrote in {placeList(rules)} will reach {tool}.</p> : null}</fieldset>
      {apart.length ? <fieldset><legend className="text-sm font-medium">Only some members see these</legend>
        <div className={list}>{apart.map(group)}</div>
        {outer.length ? <p className="mt-2 text-[13px] text-graphite">Ticking {placeList(outer, "or")} doesn't include {apart.length === 1 ? "it" : "these"}.</p> : null}</fieldset> : null}
    </div>
  );
}

/** Where a tool could save with these spaces ticked. */
export const saveChoices = (spaces: ToolSpace[], ticked: string[]) => spaces.filter((s) => s.writable && covers(ticked, s)).map((s) => s.path);

/** "New things are saved to": only a question when there is more than one answer. `value` "" means not chosen yet. */
export function SavePlace({ choices, value, onChange, invalid }: { choices: string[]; value: string; onChange: (v: string) => void; invalid: boolean }) {
  if (!choices.length) return <p className="text-sm text-graphite">It can read here, not save.</p>;
  const shared = choices.length === 1 ? choices[0] : value;
  const seen = shared && shared !== "ask" && isShared(shared) ? <p className="mt-2 text-[13px] text-graphite">Members of {placeName(shared)} see what is saved there.</p> : null;
  if (choices.length === 1) return isShared(choices[0]) ? <div><p className="text-sm">New things are saved in {placeName(choices[0])}.</p>{seen}</div> : null;
  return (
    <div><label htmlFor="saves-to" className="text-sm font-medium">New things are saved to</label>
      <select id="saves-to" value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid} className={`mt-2 ${inputCls} ${invalid ? "border-danger" : ""}`}>
        {value ? null : <option value="">Choose…</option>}
        {choices.map((p) => <option key={p} value={p}>{placeName(p)}</option>)}<option value="ask">Ask me each time</option></select>
      {seen}</div>
  );
}
