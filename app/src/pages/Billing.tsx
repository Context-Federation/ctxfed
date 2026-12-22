import { Check, Minus } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type PlanInfo } from "../api";
import { Link } from "react-router-dom";
import { Back } from "../components/Nav";
import { Button, Confirm, LoadError, Notice, Section } from "../components/ui";
import { useMessages } from "../components/Messages";

const n = (x: number) => x.toLocaleString();
const bytes = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(b % 1024 ** 3 ? 1 : 0)} GB` : b >= 1024 ** 2 ? `${Math.round(b / 1024 ** 2)} MB` : b ? `${Math.max(1, Math.round(b / 1024))} KB` : "0 MB");
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
const money = (cents: number, cur: string) => new Intl.NumberFormat(undefined, { style: "currency", currency: cur.toUpperCase() }).format(cents / 100);

// Billing: the plan you're on and what it includes, how much of it you use, the other plans side by side,
// switching, cancelling and invoices right here; only the payment card is changed on Stripe's page.
type Invoice = { id: string; number: string | null; date: string; total: number; currency: string; status: string; url: string | null; pdf: string | null };
export function Billing() {
  const [p, setP] = useState<PlanInfo | null>(null);
  const [failed, setFailed] = useState("");
  const { setNotice, setError } = useMessages();
  const [busy, setBusy] = useState("");
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const upgraded = new URLSearchParams(location.search).has("upgraded");
  const load = () => {
    api.get<{ invoices: Invoice[] }>("/plan/invoices").then((r) => setInvoices(r.invoices), () => setInvoices([]));
    return api.get<PlanInfo>("/plan").then((x) => { setP(x); setFailed(""); }, (e: Error) => setFailed(e.message));
  };
  useEffect(() => {
    void load();
    // After checkout, Stripe tells us by webhook a moment later; look again a few times.
    if (upgraded) { let i = 0; const t = setInterval(() => { if (++i > 5) clearInterval(t); void load(); }, 2000); return () => clearInterval(t); }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Changes made here: the server talks to Stripe and answers with a message.
  const change = (path: string, body: unknown) => {
    setBusy(path); setError(""); setNotice("");
    api.post<{ message: string }>(path, body).then((r) => { setNotice(r.message); return load(); }, (e: Error) => setError(e.message)).finally(() => setBusy(""));
  };
  const go = (path: string, body?: unknown) => { setBusy(path); api.post<{ url: string }>(path, body).then((r) => { location.href = r.url; }, (e: Error) => { setError(e.message); setBusy(""); }); };

  if (!p) return <div><Back to="/settings">Settings</Back><h1 className="text-[28px] font-semibold tracking-tight">Billing</h1>{failed ? <div className="mt-4"><LoadError message={failed} retry={() => void load()} /></div> : <div aria-busy className="mt-6 h-40 rounded-md bg-sheet" />}</div>;
  const sub = p.subscription, paid = p.plan.id !== "free";
  const lapsed = p.status !== "active";
  return (
    <div>
      <Back to="/settings">Settings</Back><h1 className="text-[28px] font-semibold tracking-tight">Billing</h1>
      <p className="mt-1 text-graphite">Your plan, what you use, and how you pay.</p>
      <div className="mt-4" aria-live="polite">
        {p.covered_by ? <Notice>{p.covered_by}'s Team plan covers you. <Link className="underline" to="/team">Team</Link></Notice> : null}
        {upgraded && paid ? <Notice>Thanks! You're on {p.plan.label} now.</Notice> : upgraded ? <Notice>Payment received. Your new plan shows here in a few seconds.</Notice> : null}
      </div>

      <section aria-labelledby="current-h" className="mt-6 rounded-lg border border-rule bg-sheet p-5">
        <p className="text-[13px] font-medium uppercase tracking-wide text-graphite">Current plan</p>
        <div className="mt-1 flex flex-wrap items-baseline justify-between gap-3">
          <h2 id="current-h" className="text-[24px] font-semibold">{p.plan.label}</h2>
          <span className="text-graphite">{sub?.amount != null && sub.currency ? `${money(sub.amount * (sub.seats ?? 1), sub.currency)} a month${sub.seats && sub.seats > 1 ? ` for ${sub.seats} people` : ""}${sub.tax_included === true ? ", VAT included" : sub.tax_included === false ? " plus VAT where it applies" : ""}` : p.plan.price ?? ""}</span>
        </div>
        <p className="mt-2 text-sm">
          {lapsed ? <span className="text-danger">Your last payment didn't go through, so free limits apply until it does. Update your card below.</span>
            : sub?.ends_at ? <>Cancelled: you keep {p.plan.label} until <strong>{day(sub.ends_at)}</strong>, then move to Free. Nothing is deleted.</>
            : sub?.renews_at ? <>Renews on <strong>{day(sub.renews_at)}</strong>.</>
            : paid ? "Active." : "Free forever. Upgrade any time."}
        </p>
        {p.billing?.canManage ? <div className="mt-4 flex flex-wrap gap-2">
          {paid && sub ? (sub.ends_at
            ? <Button variant="primary" onClick={() => change("/plan/cancel", { cancel: false })} disabled={!!busy}>Keep {p.plan.label}</Button>
            : <Confirm title={`Cancel ${p.plan.label}?`} action="Cancel plan" onConfirm={() => change("/plan/cancel", { cancel: true })}
                body={<>You keep {p.plan.label} until the end of the period you paid for, then move to Free. Nothing is deleted, and you can change your mind until then.{p.plan.id === "team" ? " Your team moves to Free too." : ""}</>}
                trigger={<Button disabled={!!busy}>Cancel plan</Button>} />) : null}
          {p.plan.id === "team" ? <Link to="/team" className="inline-flex min-h-11 items-center rounded-md border border-rule px-4 text-sm font-medium hover:border-graphite sm:min-h-9">People and seats</Link> : null}
          <Button onClick={() => go("/plan/portal")} disabled={!!busy}>{busy === "/plan/portal" ? "Opening…" : "Change card"}</Button>
        </div> : null}
        {p.billing?.canManage ? <p className="mt-2 text-[13px] text-graphite">Your card is changed on Stripe's secure page; it never reaches our server.</p> : null}
      </section>

      <Section id="usage" title="What you use">
        <div className="space-y-4 rounded-md border border-rule bg-sheet p-4">
          {p.usage.map((u) => {
            const fmt = (v: number) => (u.unit === "bytes" ? bytes(v) : n(v));
            if (u.max === null) return <div key={u.label} className="flex justify-between text-sm"><span>{u.label}</span><span className="text-graphite">{fmt(u.used)} · unlimited</span></div>;
            const pct = Math.min(100, Math.round((u.used / Math.max(1, u.max)) * 100));
            return (<div key={u.label}>
              <div className="flex justify-between text-sm"><span>{u.label}</span><span className="text-graphite">{fmt(u.used)} of {fmt(u.max)}</span></div>
              <div className="mt-1 h-2 overflow-hidden rounded-full bg-paper" role="progressbar" aria-label={u.label} aria-valuenow={u.used} aria-valuemin={0} aria-valuemax={u.max}>
                <div className={`h-full rounded-full ${pct >= 90 ? "bg-danger" : pct >= 75 ? "bg-k-decision" : "bg-iris"}`} style={{ width: `${pct}%` }} /></div></div>);
          })}
        </div>
      </Section>

      {p.plans?.length ? <Section id="plans" title="Plans">
        <ul className="grid gap-4 md:grid-cols-3">{p.plans.map((pl) => {
          const free = pl.id === "free";
          return (
            <li key={pl.id} className={`flex flex-col rounded-lg border bg-sheet p-5 ${pl.current ? "border-iris ring-1 ring-iris" : "border-rule"}`}>
              <div className="flex items-center justify-between gap-2"><h3 className="text-lg font-semibold">{pl.label}</h3>
                {pl.current ? <span className="rounded-full bg-iris-soft px-2 py-0.5 text-[12px] font-medium text-iris">Your plan</span> : null}</div>
              <p className="mt-1 text-sm text-graphite">{pl.price}</p>
              <ul className="mt-4 flex-1 space-y-2 text-sm">{pl.features.map((f) => /^No /.test(f)
                ? <li key={f} className="flex gap-2 text-graphite"><Minus size={16} aria-hidden className="mt-0.5 shrink-0" />{f}</li>
                : <li key={f} className="flex gap-2"><Check size={16} aria-hidden className="mt-0.5 shrink-0 text-iris" />{f}</li>)}</ul>
              <div className="mt-5">
                {pl.current ? <Button disabled className="w-full">Current plan</Button>
                  : free ? (paid && sub && !sub.ends_at ? <Confirm title={`Cancel ${p.plan.label}?`} action="Cancel plan" onConfirm={() => change("/plan/cancel", { cancel: true })}
                      body="You keep your plan until the end of the period you paid for, then move to Free. Nothing is deleted."
                      trigger={<Button className="w-full" disabled={!!busy}>Move to Free</Button>} /> : null)
                  : !pl.purchasable ? <Button disabled className="w-full">Coming soon</Button>
                  : paid && p.billing?.canManage ? <Confirm title={`Switch to ${pl.label}?`} action={`Switch to ${pl.label}`} onConfirm={() => change("/plan/switch", { plan: pl.id, seats: 3 })}
                      body={pl.id === "team" ? "Team starts with 3 seats (you and two more); add people and seats on the Team page. You pay the difference for the rest of this month." : "Personal is for one person. You get the unused part of Team back as credit on your next invoice."}
                      trigger={<Button variant="primary" className="w-full" disabled={!!busy}>Switch to {pl.label}</Button>} />
                  : <Button variant="primary" className="w-full" onClick={() => go("/plan/checkout", { plan: pl.id })} disabled={!!busy}>{busy && busy === "/plan/checkout" ? "Opening checkout…" : `Upgrade to ${pl.label}`}</Button>}
              </div>
            </li>);
        })}</ul>
      </Section> : null}

      {invoices.length ? <Section id="invoices" title="Invoices">
        <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{invoices.map((i) => (
          <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
            <span>{day(i.date)} <span className="text-graphite">· {i.number ?? "invoice"} · {money(i.total, i.currency)}{i.status !== "paid" ? ` · ${i.status}` : ""}</span></span>
            <span className="flex gap-3">{i.url ? <a className="text-iris underline" href={i.url} target="_blank" rel="noreferrer">View</a> : null}{i.pdf ? <a className="text-iris underline" href={i.pdf}>PDF</a> : null}</span>
          </li>))}</ul>
      </Section> : null}

      <Section id="faq" title="Questions">
        <dl className="space-y-4 text-sm">
          <div><dt className="font-medium">Is VAT included?</dt><dd className="mt-1 text-graphite">Personal: yes, you pay the price shown. Team: prices are without VAT; it's added where it applies, and businesses with a VAT number in the EU usually don't pay it. Stripe is the seller of record and handles sales tax and VAT.</dd></div>
          <div><dt className="font-medium">Can I cancel any time?</dt><dd className="mt-1 text-graphite">Yes, here on this page. You keep the plan until the end of the period you paid for, then move to Free, and you can change your mind until then.</dd></div>
          <div><dt className="font-medium">What happens to my data if I go back to Free?</dt><dd className="mt-1 text-graphite">Nothing is deleted. If you're over a Free limit, you can still read and remove things, but not add new ones until you're under it.</dd></div>
          <div><dt className="font-medium">How does Team work?</dt><dd className="mt-1 text-graphite">You pay for seats (from 3) and add people by email on the Team page. Everyone gets Team limits and the assistant, and can use it for work. Add or remove seats any time; changes are prorated.</dd></div>
        </dl>
      </Section>
    </div>
  );
}
