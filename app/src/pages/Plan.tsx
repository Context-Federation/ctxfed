import { Check } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { api, ApiError, type Me, type OwnTeam, type PlanInfo, type Quote, type TeamInfo, type TeamPerson } from "../api";
import { ActionMenu } from "../components/ActionMenu";
import { checkEmails, readEmails } from "../components/emails";
import { CopyInvitation } from "../components/Invitation";
import { useMessages } from "../components/Messages";
import { Back } from "../components/Nav";
import { More } from "../components/SpacePicker";
import { Button, Confirm, inputCls, list, LoadError, Notice, plural, Section, Sheet, TextButton } from "../components/ui";

const bytes = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(b % 1024 ** 3 ? 1 : 0)} GB` : b >= 1024 ** 2 ? `${Math.round(b / 1024 ** 2)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "long", ...(new Date(iso).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
const money = (cents: number, cur: string) => new Intl.NumberFormat(undefined, { style: "currency", currencyDisplay: "narrowSymbol", currency: cur.toUpperCase(), ...(cents % 100 ? {} : { minimumFractionDigits: 0 }) }).format(cents / 100);
const vat = (included: boolean | null, discount = false) => `${included === null ? "" : included ? ", VAT included" : " plus VAT"}${discount ? ", before your discount" : ""}`;
const enc = encodeURIComponent;
type Invoice = { id: string; number: string | null; date: string; total: number; currency: string; status: string; url: string | null; pdf: string | null };

/** One page: the plan and what it costs, what is used of it, and with seats the people. Everything that changes what is paid says the
 *  amount and the date first. */
export function Plan({ me, onChange }: { me: Me; onChange: () => void }) {
  const { hash, search } = useLocation(), { say, setError } = useMessages();
  const [p, setP] = useState<PlanInfo | null>(null);
  const [team, setTeam] = useState<TeamInfo>({ role: null });
  const [failed, setFailed] = useState("");
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [busy, setBusy] = useState("");
  const [change, setChange] = useState<{ id: string; label: string } | null>(null);
  const upgraded = new URLSearchParams(search).has("upgraded");
  const load = async () => {
    try {
      const [plan, t] = await Promise.all([api.get<PlanInfo>("/plan"), me.features.includes("team") ? api.get<TeamInfo>("/team") : { role: null } as TeamInfo]);
      setP(plan); setTeam(t); setFailed("");
      if (plan.subscription || plan.billing?.canManage) api.get<{ invoices: Invoice[] }>("/plan/invoices").then((r) => setInvoices(r.invoices), () => undefined);
    } catch (e) { setFailed((e as Error).message); }
  };
  useEffect(() => {
    void load();
    // After paying, Stripe tells the server a moment later: look again a few times.
    if (!upgraded) return;
    let i = 0; const t = setInterval(() => { if (++i > 5) clearInterval(t); void load(); }, 2000);
    return () => clearInterval(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const there = !!p;
  useEffect(() => { if (there && hash) document.getElementById(hash.slice(1))?.scrollIntoView(); }, [there, hash]);

  const changed = () => { onChange(); return load(); };
  const cancel = (yes: boolean) => { if (busy) return; setBusy("cancel"); api.post<{ message: string }>("/plan/cancel", { cancel: yes }).then((r) => { say({ text: r.message, focus: true }); return changed(); }, (e: Error) => setError(e.message)).finally(() => setBusy("")); };
  const go = (path: string, body?: unknown) => { if (busy) return; setBusy(path + JSON.stringify(body ?? "")); api.post<{ url: string }>(path, body).then((r) => { location.href = r.url; }, (e: Error) => { setError(e.message); setBusy(""); }); };

  const head = <><Back to="/settings">Settings</Back><h1 className="text-[28px] font-semibold tracking-tight">Plan and people</h1></>;
  if (!p) return <div>{head}{failed ? <div className="mt-4"><LoadError message={failed} retry={() => void load()} /></div> : <div aria-busy className="mt-6 h-40 rounded-md bg-sheet" />}</div>;

  const sub = p.subscription, paid = !!sub && p.plan.id !== "free", own = team.role === "owner" ? team : null, lapsed = p.status !== "active";
  const until = sub?.ends_at ?? sub?.renews_at, buy = lapsed ? [] : (p.plans ?? []).filter((x) => x.purchasable && !x.current), mine = sub?.label ?? p.plan.label;
  const cancelIt = <Confirm title={`End ${mine}?`} action="End the plan" onConfirm={() => cancel(true)} trigger={<TextButton>End the plan</TextButton>}
    body={<div className="space-y-2"><p>You pay nothing more. You keep {mine}{until ? ` until ${date(until)}` : " until the end of what you paid for"}, then move to Free.{own && own.used > 1 ? " So does everyone with a seat." : ""}</p><p>Nothing is deleted. Over a Free limit you can still read and delete, but not add.</p></div>} />;
  return (
    <div>
      {head}
      {upgraded && !paid ? <div className="mt-4"><Notice>Thank you. Your new plan shows here in a few seconds.</Notice></div> : null}

      {p.notice ? <div className="mt-4"><Notice>{p.notice}</Notice></div> : null}
      <section id="plan" aria-label="Your plan" className="mt-4">
        {p.covered_by ? <><p className="text-[20px] font-semibold">Team, paid by {p.covered_by}</p>
          <p className="mt-1 max-w-[60ch] text-graphite">You pay nothing. If they take your seat away, you keep everything you saved, on the Free plan.</p></>
          : <p className="text-[20px] font-semibold">{p.plan.label}</p>}
        {p.covered_by && paid ? <p className="mt-4 max-w-[60ch]">You also pay for a plan of your own. You don't need both.</p> : null}
        {p.covered_by && !paid ? null : <p className="mt-1 max-w-[60ch] text-graphite">
          {lapsed ? <span className="text-danger">Your last payment didn't go through, so the Free limits apply until it does. Change your card to fix it.</span>
            : !sub ? p.plan.id === "free" ? "Free for good. No card needed." : "Nothing to pay."
            : <>{sub.amount !== null && sub.currency ? `${money(sub.amount * (sub.seats ?? 1), sub.currency)} a month${vat(sub.tax_included, sub.discount)}${sub.seats && sub.seats > 1 ? `, for ${sub.seats} seats` : ""}. ` : ""}
              {sub.ends_at ? <span className="text-ink">It ends on {date(sub.ends_at)}, then you move to Free. Nothing is deleted.</span> : sub.renews_at ? `Next payment on ${date(sub.renews_at)}.` : sub.amount === null ? "We can't read the payment details right now." : ""}</>}</p>}
        {p.billing?.canManage && (paid || lapsed) ? <div className="mt-2 flex flex-wrap items-center gap-x-5 text-sm">
          {sub?.ends_at ? <Button variant="primary" aria-busy={busy === "cancel"} onClick={() => cancel(false)}>Keep {mine}</Button> : null}
          <TextButton aria-busy={busy.startsWith("/plan/portal")} onClick={() => go("/plan/portal")}>Change card</TextButton>
          {sub && !sub.ends_at ? cancelIt : null}
        </div> : null}
      </section>

      {own ? <People t={own} mail={me.email} money={!!sub} changed={changed} /> : null}

      <Usage rows={p.usage} />

      {buy.length ? paid ? <details id="plans" open={hash === "#plans" || undefined} className="mt-8 scroll-mt-6"><More>Other plans</More><Plans plans={buy} busy={busy} go={(x) => setChange(x)} verb="Change to" /></details>
        : <Section id="plans" title="Bigger plans"><Plans plans={buy} busy={busy} go={(x) => (sub ? setChange(x) : go("/plan/checkout", { plan: x.id }))} verb="Get" />
            <p className="mt-3 text-sm text-graphite">You pay on Stripe's page, which shows the exact amount first. You can end the plan here at any time.</p></Section> : null}

      {invoices.length ? <details className="mt-4"><More>Invoices</More>
        <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{invoices.map((i) => (
          <li key={i.id} className="flex flex-wrap items-center justify-between gap-x-3 px-4 py-1.5 text-sm">
            <span>{date(i.date)}, {money(i.total, i.currency)}{i.status === "paid" ? "" : `, ${i.status === "open" ? "not paid" : i.status}`}</span>
            <span className="flex gap-1">{i.url ? <a className="inline-flex min-h-11 min-w-11 items-center justify-center text-iris underline" href={i.url} target="_blank" rel="noreferrer">View<span className="sr-only"> the invoice of {date(i.date)}</span></a> : null}
              {i.pdf ? <a className="inline-flex min-h-11 min-w-11 items-center justify-center text-iris underline" href={i.pdf}>PDF<span className="sr-only"> of {date(i.date)}</span></a> : null}</span>
          </li>))}</ul></details> : null}

      <PaySheet open={!!change} onClose={() => setChange(null)} title={`Change to ${change?.label ?? ""}`} query={change ? `plan=${enc(change.id)}` : null} button={`Change to ${change?.label ?? ""}`}
        pay={async (seen) => { const r = await api.post<{ message: string }>("/plan/switch", { plan: change!.id, seen }); setChange(null); say({ text: r.message, focus: true }); await changed(); }}>
        <p>{change?.id === "team" ? "Team starts with 3 seats: yours and two more. You choose who gets them." : `${change?.label} is for one person.`} It changes as soon as you press the button.</p>
      </PaySheet>
    </div>
  );
}

/** What is used, in numbers: only what has a limit and is in use, with the ones near their end marked. */
function Usage({ rows }: { rows: PlanInfo["usage"] }) {
  const some = rows.filter((u): u is typeof u & { max: number } => u.max !== null && u.used > 0);
  if (!some.length) return null;
  return (
    <Section id="usage" title="What you use">
      <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet text-sm">{some.map((u) => {
        const say = (v: number) => (u.unit === "bytes" ? bytes(v) : v.toLocaleString()), part = u.used / Math.max(1, u.max);
        return <li key={u.label} className="flex flex-wrap justify-between gap-x-4 px-4 py-2.5"><span>{u.label}</span>
          <span className="text-graphite">{part >= 0.8 ? <strong className="mr-2 font-medium text-danger">{part >= 1 ? "Full" : "Nearly full"}</strong> : null}{say(u.used)} of {say(u.max)}</span></li>;
      })}</ul>
    </Section>);
}

function Plans({ plans, busy, go, verb }: { plans: NonNullable<PlanInfo["plans"]>; busy: string; go: (p: { id: string; label: string }) => void; verb: string }) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2">{plans.map((x, i) => (
      <li key={x.id} className="flex flex-col rounded-lg border border-rule bg-sheet p-5">
        <h3 className="text-lg font-semibold">{x.label}</h3><p className="text-sm text-graphite">{x.price}</p>
        <ul className="mt-3 flex-1 space-y-1.5 text-sm">{x.features.filter((f) => !/^No /.test(f)).map((f) => <li key={f} className="flex gap-2"><Check size={16} aria-hidden className="mt-0.5 shrink-0 text-iris" />{f}</li>)}</ul>
        <Button variant={i === 0 && verb === "Get" ? "primary" : "quiet"} className="mt-4 w-full" aria-busy={busy.includes(`"${x.id}"`)} onClick={() => go({ id: x.id, label: x.label })}>{busy.includes(`"${x.id}"`) ? "Opening Stripe…" : `${verb} ${x.label}`}</Button>
      </li>))}</ul>);
}

// ---- what a change costs ------------------------------------------------------------------------------------------

/** Asks the server what a change would cost, again each time it changes. Null: nothing to ask. */
function useQuote(query: string | null) {
  const [got, setGot] = useState<{ query: string; q?: Quote; error?: string } | null>(null);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (query === null) { setGot(null); return; }
    let gone = false; setGot(null);
    const t = setTimeout(() => { api.get<Quote>(`/plan/quote?${query}`).then((q) => { if (!gone) setGot({ query, q }); }, (e: Error) => { if (!gone) setGot({ query, error: e.message }); }); }, turn ? 0 : 250);
    return () => { gone = true; clearTimeout(t); };
  }, [query, turn]);
  const now = got?.query === query ? got : null;
  return { q: now?.q, error: now?.error, again: () => setTurn((t) => t + 1) };
}
type Asked = ReturnType<typeof useQuote>;

/** The amount and the dates, before the button that makes it happen. */
function Cost({ asked: { q, error, again } }: { asked: Asked }) {
  if (error) return <div className="text-sm"><p role="alert" className="text-danger">{error}</p><TextButton onClick={again}>Try again</TextButton></div>;
  if (!q) return <p role="status" className="min-h-10 text-sm text-graphite">Working out what it costs…</p>;
  const m = (c: number) => money(c, q.currency), then = <>{m(q.monthly)} a month{q.seats && q.seats > 1 ? ` for ${q.seats} seats` : ""}{vat(q.tax_included, q.discount)}</>;
  return (
    <div role="status" className="text-sm"><p className="text-[15px] font-medium">{q.now > 0 ? `You pay ${m(q.now)} now.` : "You pay nothing now."}</p>
      <p className="mt-0.5 text-graphite">{q.now < 0 ? `${m(-q.now)} goes towards your next payments. ` : ""}{q.ends ? <>Your plan still ends on {date(q.ends)}.</> : q.next ? <>From {date(q.next)} it is {then}.</> : <>Then it is {then}.</>}</p></div>);
}
const payWord = (q: Quote | undefined, rest: string) => (q && q.now > 0 ? `Pay ${money(q.now, q.currency)} and ${rest[0].toLowerCase()}${rest.slice(1)}` : rest);

/** A change of what is paid: what it is, the amount, and one button that says the amount too. */
function PaySheet({ open, onClose, title, query, button, pay, no, children }: { open: boolean; onClose: () => void; title: string; query: string | null; button: string; pay: (seen: Quote) => Promise<void>; /** Nothing to change yet. */ no?: string; children: ReactNode }) {
  const asked = useQuote(open ? query : null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => { setError(""); }, [open, query]);
  const go = async () => {
    if (busy || !asked.q) return;
    setBusy(true); setError("");
    try { await pay(asked.q); } catch (e) { setError((e as Error).message); if (stale(e)) asked.again(); } finally { setBusy(false); }
  };
  return (
    <Sheet open={open} onOpenChange={(v) => { if (!v && !busy) onClose(); }} title={title} footer={<div className="space-y-3">
      {error ? <Notice tone="error">{error}</Notice> : null}{query === null ? no ? <p className="text-sm text-graphite">{no}</p> : null : <Cost asked={asked} />}
      <Button variant="primary" className="w-full" aria-busy={busy} disabled={!asked.q} onClick={() => void go()}>{busy ? "Changing…" : payWord(asked.q, button)}</Button></div>}>
      <div className="space-y-3 text-[15px]">{children}</div>
    </Sheet>);
}
/** The amount is another one by now: show the new one, and ask again. */
const stale = (e: unknown) => e instanceof ApiError && (e.data as { error?: string } | undefined)?.error === "price_changed";

// ---- people ----------------------------------------------------------------------------------------------------------

const who = (p: TeamPerson) => p.label ?? p.email ?? "";
const inside = (p: TeamPerson, waiting: boolean) => p.spaces.filter((s) => s.waiting === waiting).map((s) => s.name);
const box = "mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]";
type Open = { what: "add"; person?: TeamPerson } | { what: "seats" } | { what: "seat" | "spaces"; person: TeamPerson; from: HTMLElement | null } | null;

/** Everyone with a seat and everyone in the spaces this person owns: two separate things, in one list. */
function People({ t, mail, money: pays, changed }: { t: OwnTeam; mail?: string | null; money: boolean; changed: () => Promise<void> }) {
  const { say, setError } = useMessages();
  const [open, setOpen] = useState<Open>(null);
  const [also, setAlso] = useState(false);
  const takeAway = (p: TeamPerson, what: "seat" | "spaces" | "both") => api.del<{ message: string }>(`/team/people/${enc(p.email!)}?what=${what}`).then(async (r) => {
    say({ text: r.message, focus: true, ...(what !== "spaces" && pays && t.seats > t.least ? { action: { label: "Pay for fewer seats", run: () => setOpen({ what: "seats" }) } } : {}) }); await changed(); }, (e: Error) => setError(e.message));
  const p = open && "person" in open ? open.person : undefined, names = p ? p.spaces.map((s) => s.name) : [];
  const done = async (message: string, email: string) => { setOpen(null); say({ text: message }); await changed();
    // Nothing was sent: the next thing to do is in their row.
    setTimeout(() => document.querySelector<HTMLElement>(`[data-person="${CSS.escape(email)}"] button`)?.focus(), 300); };
  return (
    <section id="people" aria-labelledby="people-h" className="mt-8 scroll-mt-6">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div><h2 id="people-h" className="text-[17px] font-semibold">People</h2><p className="text-sm text-graphite">{t.used > t.seats ? <span className="text-danger">{t.used} people have a seat, and you pay for {t.seats}.</span> : `${t.used} of ${t.seats} seats used`}
          {pays ? <> <TextButton className="ml-1 !min-h-11" onClick={() => setOpen({ what: "seats" })}>Change</TextButton></> : null}</p></div>
        <Button variant="primary" onClick={() => setOpen({ what: "add" })}>Add someone</Button>
      </div>
      <ul className="mt-3 divide-y divide-rule rounded-lg border border-rule bg-sheet">
        <li className="px-4 py-3"><p className="text-[15px] font-medium">You</p><p className="text-[13px] text-graphite">Has a seat, and pays for everyone's</p></li>
        {t.people.map((x) => <li key={x.email ?? x.label} data-person={x.email ?? undefined} className="relative flex flex-wrap items-start justify-between gap-x-3 gap-y-2 px-4 py-3">
          <div className="min-w-0 flex-1 basis-52 [overflow-wrap:anywhere]"><p className="text-[15px] font-medium">{who(x)}</p>{x.label && x.email ? <p className="text-[13px] text-graphite">{x.email}</p> : null}
            <p className="mt-0.5 text-[13px] text-graphite">{[x.seat === "yes" ? "Has a seat." : x.seat ? "" : "No seat.", inside(x, false).length ? `In ${list(inside(x, false))}.` : "", inside(x, true).length ? `Invited to ${list(inside(x, true))}.` : ""].filter(Boolean).join(" ")}
              {x.seat === "unpaid" ? <span className="text-danger"> No paid seat left for them.</span> : null}</p></div>
          <div className="flex items-start gap-2">{x.email && (inside(x, true).length || (x.seat && !x.label)) ? <CopyInvitation names={inside(x, true)} to={x.email} /> : null}
            {x.email ? <ActionMenu label={<>Change<span className="sr-only"> {who(x)}</span></>} items={[
              (!x.seat || t.spaces.some((s) => !x.spaces.some((y) => y.path === s.path))) && { label: x.seat ? "Add to a space" : t.spaces.length ? "Give a seat or a space" : "Give a seat", run: () => setOpen({ what: "add", person: x }) },
              !!x.seat && { label: "Take the seat away…", run: (b) => { setAlso(false); setOpen({ what: "seat", person: x, from: b }); } },
              !!x.spaces.length && { label: "Take out of your spaces…", danger: true, run: (b) => setOpen({ what: "spaces", person: x, from: b }) }]} /> : null}</div>
        </li>)}
      </ul>
      {t.people.length ? null : <p className="mt-2 text-sm text-graphite">Nobody else yet. A seat gives someone {t.seat_gives}. Adding them to a space lets them see what is in it. You can do either, or both.</p>}

      <Add t={t} mail={mail} open={open?.what === "add"} person={p} onClose={() => setOpen(null)} onDone={done} reread={changed} />
      <Seats t={t} open={open?.what === "seats"} onClose={() => setOpen(null)} onDone={async (m) => { setOpen(null); say({ text: m, focus: true }); await changed(); }} />
      {p ? <Confirm open={open?.what === "seat"} onOpenChange={(v) => { if (!v) setOpen(null); }} from={open && "from" in open ? open.from : null} title={`Take away ${who(p)}'s seat?`} action="Take the seat away" onConfirm={() => void takeAway(p, also ? "both" : "seat")}
        body={<div className="space-y-2"><p>They keep everything they saved, on the Free plan.{pays ? ` You keep paying for ${plural(t.seats, "seat")} until you choose fewer.` : ""}</p>
          {names.length ? <><p>It doesn't take them out of {list(names)}.</p><label className="flex min-h-11 cursor-pointer items-center gap-3 text-ink"><input type="checkbox" checked={also} onChange={(e) => setAlso(e.target.checked)} className={`${box} !mt-0`} />Take them out of {names.length === 1 ? "it" : "these"} too</label></> : null}</div>} /> : null}
      {p ? <Confirm open={open?.what === "spaces"} onOpenChange={(v) => { if (!v) setOpen(null); }} from={open && "from" in open ? open.from : null} title={`Take ${who(p)} out of ${list(names)}?`} action="Take them out" onConfirm={() => void takeAway(p, "spaces")}
        body={<p>Their AI tools stop seeing {names.length === 1 ? "it" : "these spaces"}. What they saved there stays.{p.seat ? " They keep their seat." : ""}</p>} /> : null}
    </section>
  );
}

/** One person: a seat, some spaces, or both. Never paid for without saying so, and nothing is ticked that shows them anything. */
function Add({ t, mail, open, person, onClose, onDone, reread }: { t: OwnTeam; mail?: string | null; open: boolean; person?: TeamPerson; reread: () => Promise<void>; onClose: () => void; onDone: (message: string, email: string) => Promise<void> }) {
  const [email, setEmail] = useState(""), [seat, setSeat] = useState(false), [to, setTo] = useState<string[]>([]);
  const [bad, setBad] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const free = t.used < t.seats, seated = !!person?.seat, needs = seat && !seated && !free;
  const asked = useQuote(open && needs ? `seats=${t.used + 1}` : null);
  // A seat that is paid for already is given unless they say no; one that costs more is only ever chosen.
  useEffect(() => { if (open) { setEmail(""); setSeat(!person && free); setTo([]); setBad(""); setError(""); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const there = (path: string) => person?.spaces.some((s) => s.path === path) ?? false;
  const comes = (s: OwnTeam["spaces"][number]): boolean => !!s.comes_with && (to.includes(s.comes_with) || there(s.comes_with) || t.spaces.some((x) => x.path === s.comes_with && comes(x)));
  const add = async () => {
    if (busy) return;
    setError("");
    let e = person?.email ?? "";
    if (!person) {
      const r = readEmails(email, mail), no = r.wrong.length ? checkEmails(r.wrong) : r.to.length > 1 ? "Add one person at a time." : r.to.length ? "" : email.trim() ? "That's you. You have a seat already." : "Write their email address first.";
      setBad(no); if (no) { field.current?.focus(); return; }
      e = r.to[0];
    }
    if (!(seat && !seated) && !to.length) { setError(t.spaces.length ? "Choose a seat, a space, or both." : "Tick the seat first."); return; }
    if (needs && !asked.q) return;
    setBusy(true);
    try { const r = await api.post<{ message: string }>("/team/people", { email: e, seat: seat && !seated, spaces: to, ...(needs ? { seen: asked.q } : {}) }); await onDone(r.message, e); }
    catch (x) { setError((x as Error).message); if (stale(x)) { void reread(); asked.again(); } } finally { setBusy(false); }
  };
  return (
    <Sheet open={open} onOpenChange={(v) => { if (!v && !busy) onClose(); }} title={person ? who(person) : "Add someone"} footer={<div className="space-y-3">
      {error ? <Notice tone="error">{error}</Notice> : null}{needs ? <Cost asked={asked} /> : <p role="status" className="text-sm text-graphite">You pay nothing more.</p>}
      <Button variant="primary" type="submit" form="add-person" className="w-full" aria-busy={busy} disabled={needs && !asked.q}>{busy ? "Adding…" : needs ? payWord(asked.q, person ? "Give the seat" : "Add them") : "Add"}</Button></div>}>
      <form id="add-person" noValidate onSubmit={(e) => { e.preventDefault(); void add(); }} className="space-y-5">
        {person ? null : <div><label htmlFor="add-email" className="text-sm font-medium">Their email address</label>
          <input ref={field} id="add-email" type="text" inputMode="email" autoCapitalize="none" spellCheck={false} autoComplete="off" value={email} onChange={(e) => { setEmail(e.target.value); setBad(""); }} placeholder="name@example.com" aria-invalid={!!bad} aria-describedby={bad ? "add-bad" : undefined} className={`mt-1 ${inputCls} ${bad ? "border-danger" : ""}`} />
          {bad ? <p id="add-bad" className="mt-1 text-[13px] text-danger">{bad}</p> : null}</div>}
        {seated ? null : <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-rule p-4"><input type="checkbox" checked={seat} onChange={(e) => { setSeat(e.target.checked); setError(""); }} className={box} />
          <span><span className="block text-[15px] font-medium">Uses a seat ({t.seat_price})</span><span className="mt-0.5 block text-sm text-graphite">Gives them {t.seat_gives}. {free ? `${plural(t.seats - t.used, "seat is", "seats are")} paid for and free.` : `All ${t.seats} seats are used, so you pay for one more.`}</span></span></label>}
        {t.spaces.length ? <fieldset><legend className="text-sm font-medium">Spaces they can read and add to</legend>
          <ul className="mt-1 divide-y divide-rule rounded-lg border border-rule">{t.spaces.map((s) => { const by = comes(s), in_ = there(s.path); return (
            <li key={s.path}><label className={`flex min-h-11 items-start gap-3 px-4 py-2.5 text-[15px] ${by || in_ ? "" : "cursor-pointer"}`}><input type="checkbox" checked={by || in_ || to.includes(s.path)} disabled={by || in_} className={box}
              onChange={(e) => { setError(""); setTo((cur) => (e.target.checked ? [...cur, s.path] : cur.filter((x) => x !== s.path))); }} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{s.name}{in_ ? <span className="block text-[13px] text-graphite">{person?.spaces.find((x) => x.path === s.path)?.waiting ? "Invited already" : "In it already"}</span> : by ? <span className="block text-[13px] text-graphite">Comes with {t.spaces.find((x) => x.path === s.comes_with)?.name}</span> : null}</span></label></li>); })}</ul>
          <p className="mt-1.5 text-[13px] text-graphite">They see everything in a space you tick, once they join.</p></fieldset> : null}
      </form>
    </Sheet>
  );
}

function Seats({ t, open, onClose, onDone }: { t: OwnTeam; open: boolean; onClose: () => void; onDone: (message: string) => Promise<void> }) {
  const least = Math.max(t.least, t.used), [n, setN] = useState(t.seats);
  useEffect(() => { if (open) setN(t.seats); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const step = "h-11 w-11 !px-0 text-xl", ok = Number.isInteger(n) && n >= least && n <= 500;
  return (
    <PaySheet open={open} onClose={onClose} title="Number of seats" query={ok && n !== t.seats ? `seats=${n}` : null} button={`Change to ${n || 0} seats`}
      no={ok ? `You pay for ${t.seats} seats now.` : n > 500 ? "For more than 500, write to us." : t.used > t.least ? `${t.used} seats are used. Take one away first to pay for fewer.` : `Team starts at ${t.least} seats.`}
      pay={async (seen) => onDone((await api.put<{ message: string }>("/team/seats", { seats: n, seen })).message)}>
      <p>{t.used} of {t.seats} are used, yours included. A seat is {t.seat_price}.</p>
      <div className="flex items-center gap-2"><Button type="button" className={step} aria-label="One seat fewer" disabled={n <= least} onClick={() => setN((x) => Math.max(least, x - 1))}>−</Button>
        <input aria-label="Number of seats" type="text" inputMode="numeric" value={n || ""} onChange={(e) => setN(Number(e.target.value.replace(/\D/g, "").slice(0, 4)))} className={`${inputCls} !w-20 text-center`} />
        <Button type="button" className={step} aria-label="One seat more" disabled={n >= 500} onClick={() => setN((x) => x + 1)}>+</Button></div>
    </PaySheet>);
}
