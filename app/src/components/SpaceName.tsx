import { useEffect, useRef, useState } from "react";
import { SHORT_NAME, slugify } from "./slug";
import { inputCls } from "./ui";

/** A new space's name as typed, and its short name: made from it (null), or the person's own. `suggested`: the app put it
 *  there because the first one was taken, so it goes with the name it was made for. */
export interface Named { name: string; slug: string | null; suggested?: boolean }
export const shortOf = (v: Named) => v.slug ?? slugify(v.name);
export type NameError = { field: "name" | "slug"; text: string };

/** What is wrong with it, or null. */
export function nameError(v: Named): NameError | null {
  if (!v.name.trim()) return { field: "name", text: "Give it a name first." };
  if (SHORT_NAME.test(shortOf(v))) return null;
  return { field: "slug", text: v.slug ? "Use lowercase letters, digits and dashes, up to 40 characters." : "Give it a short name too. AI tools need one in lowercase letters, digits and dashes." };
}
/** What the server has against the name, to say beside it: the short name is taken (it knows a free one like it), or it can't be used. */
export const nameRefused = (data: unknown, v: Named): { name: Named; error: NameError } | null => {
  const d = data as { error?: string; suggestion?: string; field?: string; message?: string } | undefined, slug = shortOf(v);
  if (d?.error === "taken") return d.suggestion ? { name: { ...v, slug: d.suggestion, suggested: true }, error: { field: "slug", text: `The short name ${slug} is taken. ${d.suggestion} is free, or choose another.` } }
    : { name: { ...v, slug }, error: { field: "slug", text: `The short name ${slug} is taken. Choose another.` } };
  return d?.message && (d.field === "name" || d.field === "slug") ? { name: v, error: { field: d.field, text: d.message } } : null;
};

/** The name of a new space: any words, with the short name AI tools and links use under it. */
export function SpaceName({ id, value, onChange, error, onEnter, autoFocus = false, placeholder = "e.g. Apollo Labs or Family", inside = "" }: { id: string; value: Named; onChange: (v: Named) => void; error: NameError | null;
  onEnter?: () => void; autoFocus?: boolean; placeholder?: string; inside?: string }) {
  const [changing, setChanging] = useState(false);
  const short = useRef<HTMLInputElement>(null), slug = shortOf(value);
  const open = changing || value.slug !== null || error?.field === "slug";
  useEffect(() => { if (error) document.getElementById(error.field === "slug" ? `${id}-short` : id)?.focus(); }, [error, id]);
  useEffect(() => { if (changing) short.current?.focus(); }, [changing]);
  const enter = (e: { key: string; preventDefault: () => void }) => { if (e.key === "Enter" && onEnter) { e.preventDefault(); onEnter(); } };
  const bad = (f: NameError["field"]) => error?.field === f;
  return (
    <div>
      <label htmlFor={id} className="text-sm font-medium">Name</label>
      <input id={id} value={value.name} maxLength={60} autoFocus={autoFocus} autoComplete="off" placeholder={placeholder} onKeyDown={enter} onChange={(e) => onChange(value.suggested ? { name: e.target.value, slug: null } : { ...value, name: e.target.value })}
        aria-invalid={bad("name")} aria-describedby={bad("name") ? `${id}-help` : undefined} className={`mt-1 ${inputCls} ${bad("name") ? "border-danger" : ""}`} />
      {bad("name") ? <p id={`${id}-help`} className="mt-1 text-[13px] text-danger">{error!.text}</p> : null}
      {open ? <div className="mt-3">
        <label htmlFor={`${id}-short`} className="text-sm font-medium">Short name</label>
        <input id={`${id}-short`} ref={short} value={slug} maxLength={40} autoComplete="off" autoCapitalize="none" spellCheck={false} onKeyDown={enter} onChange={(e) => onChange({ name: value.name, slug: e.target.value.toLowerCase().replace(/\s/g, "-") })}
          aria-invalid={bad("slug")} aria-describedby={`${id}-short-help`} className={`mt-1 ${inputCls} ${bad("slug") ? "border-danger" : ""}`} />
        <p id={`${id}-short-help`} className={`mt-1 text-[13px] ${bad("slug") ? "text-danger" : "text-graphite"}`}>{bad("slug") ? error!.text : "What links and AI tools call it. It can't be changed later."}</p>
      </div> : slug ? <p className="flex flex-wrap items-center gap-x-2 text-[13px] text-graphite"><span className="min-w-0 break-words">Short name: {inside}{slug}</span>
        <button type="button" aria-label="Change the short name" onClick={() => setChanging(true)} className="inline-flex min-h-11 min-w-11 items-center text-iris underline underline-offset-2 sm:min-h-8">Change</button></p> : null}
    </div>
  );
}
