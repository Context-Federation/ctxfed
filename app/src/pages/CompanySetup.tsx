import { Check, Loader2, Lock, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, type Me } from "../api";
import { Button, inputCls, Notice } from "../components/ui";
import { useMessages } from "../components/Messages";

// "Set up your company" (Company brain design §2.2, step 1): a company space with suggested sub-spaces, then invites,
// then the company space's overview with its getting-started checklist. Uses the same calls as the Spaces page:
// POST /spaces (with parent and restricted for sub-spaces) and POST /spaces/:path/invites.

type Row = { key: string; name: string; description: string; restricted: boolean; on: boolean; custom: boolean };
type Op = { key: string; label: string; run: () => Promise<unknown>; state: "waiting" | "working" | "done" | "failed"; error?: string };

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ROLES = ["reader", "editor", "owner"] as const;
const enc = encodeURIComponent;
/** "Queri Ltd." → "queri-ltd": the space name suggested from the company's name. */
export const slugify = (s: string) => s.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
const splitEmails = (s: string) => [...new Set(s.split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];

const suggested = (company: string): Row[] => [
  { key: "engineering", name: "engineering", description: `Engineering at ${company}: repositories, systems, runbooks and releases`, restricted: false, on: true, custom: false },
  { key: "go-to-market", name: "go-to-market", description: `Sales and marketing at ${company}: customers, pipeline, pricing and launches`, restricted: false, on: true, custom: false },
  { key: "leadership", name: "leadership", description: `Leadership at ${company}: plans, hiring and finances`, restricted: true, on: false, custom: false },
];

export function CompanySetup({ me, onChange }: { me: Me; onChange: () => void }) {
  const navigate = useNavigate();
  const { setNotice } = useMessages();
  const [step, setStep] = useState(1);
  const [company, setCompany] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [rootDesc, setRootDesc] = useState("");
  const [rootDescEdited, setRootDescEdited] = useState(false);
  const [rows, setRows] = useState<Row[]>(suggested("your company"));
  const [rowsEdited, setRowsEdited] = useState(false);
  const [invites, setInvites] = useState<Record<string, { emails: string; role: string }>>({});
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [ops, setOps] = useState<Op[] | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);

  // Suggestions follow the company's name until the person edits them.
  useEffect(() => {
    const name = company.trim() || "your company";
    if (!slugEdited) setSlug(slugify(company));
    if (!rootDescEdited) setRootDesc(company.trim() ? `${name}: the company, its people, policies and how we work` : "");
    if (!rowsEdited) setRows(suggested(name));
  }, [company]); // eslint-disable-line react-hooks/exhaustive-deps
  // Each new step announces itself: focus moves to its heading (not on first load, where the name field has it).
  const first = useRef(true);
  useEffect(() => { if (first.current) { first.current = false; return; } heading.current?.focus(); }, [step]);

  const companyBad = !company.trim();
  const slugBad = !SLUG.test(slug);
  const chosen = rows.filter((r) => r.on);
  const rowBad = (r: Row) => !SLUG.test(r.name) || rows.filter((x) => x.on && x.name === r.name).length > 1;
  const paths = [slug, ...chosen.map((r) => `${slug}/${r.name}`)];
  const badEmails = (p: string) => splitEmails(invites[p]?.emails ?? "").filter((e) => !EMAIL.test(e));
  const editRow = (key: string, patch: Partial<Row>) => { setRowsEdited(true); setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r))); };

  const next1 = () => { setTouched({ company: true, slug: true }); if (!companyBad && !slugBad) { setError(""); setStep(2); } };
  const next2 = () => { setTouched((t) => ({ ...t, rows: true })); if (!chosen.some(rowBad)) { setError(""); setStep(3); } };

  const plan = (): Op[] => {
    const list: Op[] = [{ key: `space:${slug}`, label: `Create ${slug}`, state: "waiting", run: () => api.post("/spaces", { name: slug, description: rootDesc }) }];
    for (const r of chosen) list.push({ key: `space:${slug}/${r.name}`, label: `Create ${slug}/${r.name}${r.restricted ? " (restricted)" : ""}`, state: "waiting",
      run: () => api.post("/spaces", { name: r.name, parent: slug, description: r.description, restricted: r.restricted }) });
    for (const p of paths) for (const email of splitEmails(invites[p]?.emails ?? "")) {
      const role = invites[p]?.role ?? "editor";
      list.push({ key: `invite:${p}:${email}`, label: `Invite ${email} to ${p} as ${role}`, state: "waiting", run: () => api.post(`/spaces/${enc(p)}/invites`, { email, role }) });
    }
    return list;
  };

  // Runs what isn't done yet, in order; stops at the first failure so the person can fix it and try again.
  const create = async () => {
    setTouched((t) => ({ ...t, invites: true }));
    if (paths.some((p) => badEmails(p).length)) return;
    // A retry keeps what was done; a changed plan (after going back) starts from what is new.
    const fresh = plan();
    const done = new Set((ops ?? []).filter((o) => o.state === "done").map((o) => o.key));
    let list = fresh.map((o) => (done.has(o.key) ? { ...o, state: "done" as const } : o));
    setOps(list); setRunning(true); setError("");
    for (let i = 0; i < list.length; i++) {
      if (list[i].state === "done") continue;
      list = list.map((o, j) => (j === i ? { ...o, state: "working" } : o)); setOps(list);
      try { await list[i].run(); list = list.map((o, j) => (j === i ? { ...o, state: "done" } : o)); setOps(list); }
      catch (e) {
        const message = (e as Error).message;
        list = list.map((o, j) => (j === i ? { ...o, state: "failed", error: message } : o)); setOps(list); setRunning(false);
        setError(i === 0 ? `${message}` : `Stopped at "${list[i].label}": ${message}`);
        // Nothing was made: start over from whatever the person changes. A taken name is fixed on the first step.
        if (i === 0) setOps(null);
        if (i === 0 && /taken/.test(message)) { setStep(1); setTouched({ company: true, slug: true }); }
        if (i > 0) onChange();
        return;
      }
    }
    setRunning(false);
    onChange();
    setNotice(`${slug} is ready${chosen.length ? ` with ${chosen.length} space${chosen.length === 1 ? "" : "s"} inside it` : ""}. Next: bring in your documents.`);
    navigate(`/spaces/${slug}`);
  };

  const stepTitle = ["Name your company", "Choose its spaces", "Invite your team"][step - 1];
  const failedAt = ops?.findIndex((o) => o.state === "failed") ?? -1;
  return (
    <div className="max-w-[720px]">
      <nav aria-label="Breadcrumb" className="text-[13px] text-graphite"><Link to="/spaces" className="inline-flex min-h-11 items-center text-iris underline-offset-2 hover:underline lg:min-h-0">Spaces</Link></nav>
      <h1 className="mt-1 text-[28px] font-semibold tracking-tight">Set up your company</h1>
      <p className="mt-1 max-w-[65ch] text-graphite">A shared space for the company, with a space for each part of it. Members see the context and documents of the spaces they're in, and their AI tools do too.</p>

      <ol aria-label="Steps" className="mt-6 flex gap-2 text-[13px]">{[1, 2, 3].map((n) => (
        <li key={n} aria-current={n === step ? "step" : undefined} className={`flex-1 border-t-2 pt-2 ${n <= step ? "border-iris text-ink" : "border-rule text-graphite"}`}>
          <span className="sr-only">Step </span>{n}<span className="hidden sm:inline">. {["Company", "Spaces", "People"][n - 1]}</span></li>))}</ol>

      <h2 ref={heading} tabIndex={-1} className="mt-6 text-[17px] font-semibold outline-none">{stepTitle}<span className="sr-only">, step {step} of 3</span></h2>
      <div className="mt-3" aria-live="polite">{error ? <Notice tone="error">{error}{/plan|Team|limit/i.test(error) && me.features.includes("plan") ? <> <Link to="/billing" className="font-medium underline">See plans</Link></> : null}</Notice> : null}</div>

      {step === 1 ? (
        <form noValidate onSubmit={(e) => { e.preventDefault(); next1(); }} className="mt-3 grid gap-4 rounded-md border border-rule bg-sheet p-4">
          <div><label htmlFor="co-name" className="text-sm font-medium">Company name</label>
            <input id="co-name" autoFocus value={company} onChange={(e) => setCompany(e.target.value)} onBlur={() => setTouched((t) => ({ ...t, company: !!company || !!t.company }))}
              placeholder="e.g. Queri" maxLength={80} aria-invalid={touched.company && companyBad} aria-describedby="co-name-hint" className={`mt-1 ${inputCls} ${touched.company && companyBad ? "border-danger" : ""}`} />
            <p id="co-name-hint" className={`mt-1 text-[13px] ${touched.company && companyBad ? "text-danger" : "text-graphite"}`}>{touched.company && companyBad ? "Enter your company's name." : "As your team says it."}</p></div>
          <div><label htmlFor="co-slug" className="text-sm font-medium">Space name</label>
            <input id="co-slug" value={slug} onChange={(e) => { setSlugEdited(true); setSlug(e.target.value.toLowerCase()); }} onBlur={() => setTouched((t) => ({ ...t, slug: !!slug || !!t.slug }))}
              aria-invalid={touched.slug && slugBad} aria-describedby="co-slug-hint" className={`mt-1 font-mono ${inputCls} ${touched.slug && slugBad ? "border-danger" : ""}`} />
            <p id="co-slug-hint" className={`mt-1 text-[13px] ${touched.slug && slugBad ? "text-danger" : "text-graphite"}`}>Lowercase letters, digits and dashes. AI tools and the spaces inside use it, like {slug || "queri"}/engineering.</p></div>
          <div><label htmlFor="co-desc" className="text-sm font-medium">What it's for <span className="font-normal text-graphite">(optional)</span></label>
            <input id="co-desc" value={rootDesc} onChange={(e) => { setRootDescEdited(true); setRootDesc(e.target.value); }} maxLength={200} className={`mt-1 ${inputCls}`} />
            <p className="mt-1 text-[13px] text-graphite">AI tools read it when choosing where to save.</p></div>
          <div className="flex flex-wrap gap-2"><Button variant="primary" type="submit">Next: choose spaces</Button><Link to="/spaces" className="inline-flex min-h-11 items-center rounded-md border border-rule bg-sheet px-4 text-sm font-medium sm:min-h-9">Cancel</Link></div>
        </form>) : null}

      {step === 2 ? (
        <form noValidate onSubmit={(e) => { e.preventDefault(); next2(); }} className="mt-3">
          <p className="max-w-[65ch] text-sm text-graphite">Everyone in {slug} also sees the spaces inside it, except restricted ones, which only the people you add can see. Untick what you don't need; you can add spaces later.</p>
          <ul className="mt-3 divide-y divide-rule rounded-md border border-rule bg-sheet">
            <li className="flex gap-3 px-4 py-3">
              <span aria-hidden className="mt-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-iris bg-iris text-white dark:text-paper"><Check size={14} /></span>
              <div className="min-w-0"><p className="font-mono text-sm font-medium">{slug}</p><p className="text-[13px] text-graphite">{rootDesc || "The company space"} · you're its owner</p></div>
            </li>
            {rows.map((r) => (
              <li key={r.key} className="flex gap-3 px-4 py-3" data-row={r.key}>
                <input type="checkbox" id={`on-${r.key}`} checked={r.on} onChange={(e) => editRow(r.key, { on: e.target.checked })}
                  className="mt-1 h-5 w-5 shrink-0 accent-[var(--color-iris)]" aria-describedby={`desc-${r.key}-hint`} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    {r.custom ? <div className="flex min-w-0 flex-1 items-center gap-1"><label htmlFor={`name-${r.key}`} className="sr-only">Name of the new space</label>
                      <span className="font-mono text-sm text-graphite">{slug}/</span>
                      <input id={`name-${r.key}`} value={r.name} onChange={(e) => editRow(r.key, { name: e.target.value.toLowerCase() })} placeholder="e.g. support"
                        aria-invalid={touched.rows && r.on && rowBad(r)} className={`font-mono ${inputCls} max-w-[16rem] ${touched.rows && r.on && rowBad(r) ? "border-danger" : ""}`} /></div>
                      : <label htmlFor={`on-${r.key}`} className="font-mono text-sm font-medium">{slug}/{r.name}</label>}
                    {r.restricted ? <span className="inline-flex items-center gap-1 rounded bg-paper px-1.5 py-0.5 text-[12px] text-graphite"><Lock size={12} aria-hidden />Restricted</span> : null}
                    {r.custom ? <Button type="button" variant="plain" className="text-graphite" aria-label={`Remove ${r.name || "this space"}`}
                      onClick={() => { setRowsEdited(true); setRows((rs) => rs.filter((x) => x.key !== r.key)); }}><X size={16} aria-hidden />Remove</Button> : null}
                  </div>
                  {touched.rows && r.on && rowBad(r) ? <p className="mt-1 text-[13px] text-danger">{SLUG.test(r.name) ? "Two spaces have this name." : "Use lowercase letters, digits and dashes."}</p> : null}
                  <label htmlFor={`desc-${r.key}`} className="sr-only">What {slug}/{r.name || "the new space"} is for</label>
                  <input id={`desc-${r.key}`} value={r.description} maxLength={200} disabled={!r.on} onChange={(e) => editRow(r.key, { description: e.target.value })}
                    placeholder="What it's for" className={`mt-2 text-sm ${inputCls} disabled:opacity-60`} />
                  <p id={`desc-${r.key}-hint`} className="mt-1 text-[12px] text-graphite">{r.restricted ? `Only the people you add see it, not everyone in ${slug}.` : `Everyone in ${slug} sees it.`}
                    {r.custom ? <> <label className="ml-1 inline-flex min-h-11 items-center gap-1.5 sm:min-h-0"><input type="checkbox" checked={r.restricted} onChange={(e) => editRow(r.key, { restricted: e.target.checked })} className="h-4 w-4 accent-[var(--color-iris)]" />Restricted</label></> : null}</p>
                </div>
              </li>))}
          </ul>
          <Button type="button" className="mt-3" onClick={() => { setRowsEdited(true); setRows((rs) => [...rs, { key: `c${Date.now()}`, name: "", description: "", restricted: false, on: true, custom: true }]); }}>
            <Plus size={16} aria-hidden />Add another space</Button>
          <div className="mt-6 flex flex-wrap gap-2"><Button variant="primary" type="submit">Next: invite your team</Button><Button type="button" onClick={() => setStep(1)}>Back</Button></div>
        </form>) : null}

      {step === 3 ? (
        <form noValidate onSubmit={(e) => { e.preventDefault(); void create(); }} className="mt-3">
          <p className="max-w-[65ch] text-sm text-graphite">Optional: you can invite people later from Spaces. They join when they accept, signed in with that email. Inviting someone to {slug} gives them every space inside it except restricted ones.</p>
          <ul className="mt-3 space-y-3">{paths.map((p) => {
            const id = p.replace(/[^a-z0-9]/g, "-");
            const bad = badEmails(p);
            const show = touched.invites && bad.length > 0;
            const restricted = rows.find((r) => r.on && `${slug}/${r.name}` === p)?.restricted;
            return (
              <li key={p} className="rounded-md border border-rule bg-sheet p-4" data-invite={p}>
                <p className="font-mono text-sm font-medium">{p}{restricted ? <span className="ml-2 font-sans text-[12px] font-normal text-graphite">restricted</span> : null}</p>
                <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-start">
                  <div className="flex-1"><label htmlFor={`em-${id}`} className="text-sm font-medium">Emails</label>
                    <textarea id={`em-${id}`} rows={2} value={invites[p]?.emails ?? ""} onChange={(e) => setInvites((v) => ({ ...v, [p]: { role: v[p]?.role ?? "editor", emails: e.target.value } }))}
                      onBlur={() => setTouched((t) => ({ ...t, invites: true }))} placeholder="ana@example.com, rob@example.com" aria-invalid={show} aria-describedby={`em-${id}-hint`}
                      className={`mt-1 ${inputCls} ${show ? "border-danger" : ""}`} />
                    <p id={`em-${id}-hint`} className={`mt-1 text-[13px] ${show ? "text-danger" : "text-graphite"}`}>{show ? `Check ${bad.join(", ")}: an email address looks like name@example.com.` : "Separate them with commas or new lines."}</p></div>
                  <div><label htmlFor={`ro-${id}`} className="text-sm font-medium">As</label>
                    <select id={`ro-${id}`} value={invites[p]?.role ?? "editor"} onChange={(e) => setInvites((v) => ({ ...v, [p]: { emails: v[p]?.emails ?? "", role: e.target.value } }))}
                      className={`mt-1 ${inputCls}`}>{ROLES.map((r) => <option key={r} value={r}>{r}</option>)}</select></div>
                </div>
              </li>);
          })}</ul>
          {ops ? <ol aria-label="Progress" className="mt-4 space-y-1 rounded-md border border-rule bg-sheet p-4 text-sm">{ops.map((o) => (
            <li key={o.key} className="flex items-start gap-2" data-state={o.state}>
              <span aria-hidden className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center">{o.state === "done" ? <Check size={14} className="text-k-status" />
                : o.state === "working" ? <Loader2 size={14} className="animate-spin text-graphite motion-reduce:animate-none" /> : o.state === "failed" ? <X size={14} className="text-danger" /> : <span className="h-1.5 w-1.5 rounded-full bg-rule" />}</span>
              <span className={o.state === "failed" ? "text-danger" : o.state === "done" ? "" : "text-graphite"}>{o.label}<span className="sr-only"> ({o.state})</span></span>
            </li>))}</ol> : null}
          <div className="mt-6 flex flex-wrap gap-2">
            <Button variant="primary" type="submit" disabled={running}>{running ? "Setting up…" : failedAt >= 0 ? "Try again" : `Create ${paths.length} space${paths.length === 1 ? "" : "s"}`}</Button>
            <Button type="button" disabled={running} onClick={() => { setOps((o) => o?.map((x) => (x.state === "failed" ? { ...x, state: "waiting" as const, error: undefined } : x)) ?? null); setStep(2); }}>Back</Button>
          </div>
        </form>) : null}
    </div>
  );
}
