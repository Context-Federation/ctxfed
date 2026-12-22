import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, type ApiError, type Me, type SpacesData } from "../api";
import { useMessages } from "../components/Messages";
import { EMAIL } from "../components/PeopleSheet";
import { More } from "../components/SpacePicker";
import { type Named, type NameError, nameError, shortOf, SpaceName, takenError } from "../components/SpaceName";
import { Button, inputCls, LoadError, Notice, plural } from "../components/ui";
import { mainLink } from "./Spaces";

const AREAS = [
  { name: "Engineering", what: "Repositories, systems, runbooks and releases", restricted: false },
  { name: "Go-to-market", what: "Customers, pipeline, pricing and launches", restricted: false },
  { name: "Leadership", what: "Plans, hiring and finances", restricted: true },
];
const emailsIn = (s: string) => [...new Set(s.split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];

/** One screen for sharing with other people: a name, who is in it, and one button that makes all of it or nothing.
 *  `?in=novapay` makes a space inside another one. */
export function Share({ me, onChange }: { me: Me; onChange: () => void }) {
  const navigate = useNavigate(), inside = useSearchParams()[0].get("in") ?? "";
  const { setNotice } = useMessages();
  const [data, setData] = useState<SpacesData | null>(null);
  const [failed, setFailed] = useState("");
  const [name, setName] = useState<Named>({ name: "", slug: null });
  const [badName, setBadName] = useState<NameError | null>(null);
  const [emails, setEmails] = useState("");
  const [badEmails, setBadEmails] = useState(false);
  const [areas, setAreas] = useState<string[]>([]);
  const [restricted, setRestricted] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api.get<SpacesData>("/spaces").then((d) => { setData(d); setFailed(""); }, (e: Error) => setFailed(e.message));
  useEffect(() => { void load(); }, []);

  const to = emailsIn(emails), wrong = to.filter((e) => !EMAIL.test(e)), label = name.name.trim();
  const mine = data?.spaces.filter((s) => !s.personal && s.role === "owner") ?? [];
  const roots = mine.filter((s) => !s.path.includes("/"));
  const create = async () => {
    if (busy) return;
    const bad = nameError(name);
    setBadName(bad && { ...bad }); setBadEmails(!!wrong.length); setError("");
    if (bad) return;
    if (wrong.length) { document.getElementById("share-emails")?.focus(); return; }
    setBusy(true);
    try {
      const r = await api.post<{ path: string }>("/spaces", { name: label, ...(name.slug === null ? {} : { slug: name.slug }), invite: to, ...(inside ? { parent: inside, restricted } : {}),
        areas: AREAS.filter((a) => areas.includes(a.name)).map((a) => ({ name: a.name, description: `${a.name} at ${label}: ${a.what.charAt(0).toLowerCase()}${a.what.slice(1)}`, restricted: a.restricted })) });
      setNotice(""); onChange();
      navigate(`/spaces/${r.path}`, { state: { created: true } });
    } catch (e) {
      const taken = takenError((e as ApiError).data, shortOf(name));
      if (taken) { setName({ ...name, slug: taken.free }); setBadName(taken.error); } else setError((e as Error).message);
      setBusy(false);
    }
  };
  const title = inside ? `New space inside ${inside}` : "Share context with other people";
  const stop = !data ? "" : inside ? (mine.some((s) => s.path === inside) ? "" : `Only owners of ${inside} can add spaces inside it.`) : data.no_more ?? "";
  return (
    <div className="max-w-[560px]">
      <h1 className="break-words text-[28px] font-semibold tracking-tight">{title}</h1>
      {failed ? <div className="mt-4"><LoadError message={failed} retry={() => void load()} /></div>
        : !data ? <div aria-busy aria-label="Loading" className="mt-6 h-40 rounded-md bg-sheet" />
        : stop ? <div className="mt-4 space-y-4"><Notice>{stop}{!inside && me.features.includes("plan") ? <> <Link to="/billing" className="font-medium underline">See plans</Link></> : null}</Notice>
          {roots.length ? <p className="text-sm">You can still invite people to a space you have:</p> : null}
          {roots.length ? <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{roots.map((s) => <li key={s.path}><Link to={`/spaces/${s.path}#invite`} className="flex min-h-12 items-center px-4 text-[15px] font-medium hover:text-iris">{s.name}</Link></li>)}</ul>
            : <Link to="/spaces" className={mainLink}>Go to Spaces</Link>}</div>
        : <form noValidate onSubmit={(e) => { e.preventDefault(); void create(); }} className="mt-5 space-y-5">
          <SpaceName id="share-name" value={name} onChange={(v) => { setName(v); setBadName(null); setError(""); }} error={badName} autoFocus inside={inside ? `${inside}/` : ""} {...(inside ? { placeholder: "e.g. Engineering" } : {})} />
          {inside ? <fieldset><legend className="text-sm font-medium">Who sees it?</legend>
            {[[false, `Everyone in ${inside}`], [true, "Only the people you add"]].map(([v, l]) => (
              <label key={String(v)} className="flex min-h-11 cursor-pointer items-center gap-3 text-[15px]"><input type="radio" name="who" checked={restricted === v} onChange={() => setRestricted(v as boolean)} className="h-5 w-5 shrink-0 accent-[var(--color-iris)]" /><span className="min-w-0 break-words">{l}</span></label>))}</fieldset> : null}
          <div><label htmlFor="share-emails" className="text-sm font-medium">{inside && !restricted ? "Who else should be in it?" : "Who should be in it?"} <span className="font-normal text-graphite">(optional)</span></label>
            <textarea id="share-emails" rows={3} value={emails} onChange={(e) => { setEmails(e.target.value); setBadEmails(false); }} onBlur={() => setBadEmails(!!wrong.length)} placeholder={"rob@example.com\nana@example.com"} autoCapitalize="none" autoComplete="off" spellCheck={false}
              aria-invalid={badEmails} aria-describedby="share-emails-help" className={`mt-1 block ${inputCls} ${badEmails ? "border-danger" : ""}`} />
            <p id="share-emails-help" className={`mt-1 break-words text-[13px] ${badEmails ? "text-danger" : "text-graphite"}`}>{badEmails ? `Check ${wrong.slice(0, 3).join(", ")}: an email address looks like name@example.com.` : "One email address per line. They can read, add and edit. You can change this later."}</p></div>
          {inside ? null : <details>
            <More className="text-sm">Set up separate areas inside it</More>
            <p className="text-[13px] text-graphite">Each keeps its own memories and documents. Everyone in {label || "the space"} sees them, except where it says so.</p>
            <ul className="mt-2 divide-y divide-rule rounded-md border border-rule bg-sheet">{AREAS.map((a) => (
              <li key={a.name}><label className="flex min-h-11 cursor-pointer items-start gap-3 px-3 py-2.5"><input type="checkbox" checked={areas.includes(a.name)} onChange={(e) => setAreas(e.target.checked ? [...areas, a.name] : areas.filter((x) => x !== a.name))} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]" />
                <span><span className="block text-[15px] font-medium">{a.name}</span><span className="block text-[13px] text-graphite">{a.what}.{a.restricted ? " Only you, until you add people to it." : ""}</span></span></label></li>))}</ul></details>}
          <div>
            {error ? <div className="mb-3"><Notice tone="error">{error}</Notice></div> : null}
            <Button variant="primary" type="submit" aria-busy={busy} className="w-full sm:w-auto"><span className="min-w-0 break-words">{busy ? "Creating…" : `Create ${label || "the space"}${to.length ? ` and invite ${plural(to.length, "person", "people")}` : ""}`}</span></Button></div>
        </form>}
    </div>
  );
}
