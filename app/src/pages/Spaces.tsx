import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Building2 } from "lucide-react";
import { api, type SpaceHealth, type SpaceInfo } from "../api";
import { LetTools } from "../components/LetTools";
import { Button, Confirm, inputCls, LoadError, Section, spaceName, TypedConfirm } from "../components/ui";
import { useMessages } from "../components/Messages";

const ROLE_HINT: Record<string, string> = { reader: "can read", editor: "can read and save", owner: "can also confirm rules and manage members" };

export function Spaces({ onChange }: { onChange: () => void }) {
  const [data, setData] = useState<{ spaces: SpaceInfo[]; invitations: { space: string; role: string; invited_by: string }[] } | null>(null);
  const { setNotice, setError } = useMessages();
  const [failed, setFailed] = useState("");
  const [joined, setJoined] = useState("");
  // Health lines load beside the list: the list never waits for them, and without them it still works.
  const [health, setHealth] = useState<Map<string, SpaceHealth> | "error" | null>(null);
  const load = () => Promise.all([
    api.get<typeof data>("/spaces").then((d) => { setData(d); setFailed(""); }, (e: Error) => setFailed(e.message)),
    api.get<{ spaces: SpaceHealth[]; stale_days: number }>("/spaces/health").then((h) => setHealth(new Map(h.spaces.map((x) => [x.path, x]))), () => setHealth("error")),
  ]);
  useEffect(() => { void load(); }, []);
  // A link to a part of the page lands on it once the list above it is there; one to the form is for filling it in.
  const { hash } = useLocation(), loaded = !!data;
  useEffect(() => {
    if (!loaded || !hash) return;
    document.getElementById(hash.slice(1))?.scrollIntoView();
    if (hash === "#new") document.getElementById("sp-name")?.focus({ preventScroll: true });
  }, [loaded, hash]);
  const shared = data?.spaces.filter((s) => !s.personal) ?? [];
  const act = async (f: () => Promise<{ message?: string }>) => {
    setError(""); setNotice("");
    try { const r = await f(); if (r.message) setNotice(r.message); await load(); onChange(); } catch (e) { setError((e as Error).message); }
  };
  const enc = encodeURIComponent;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[28px] font-semibold tracking-tight">Spaces</h1>
        {shared.length ? <Link to="/setup/company" className="inline-flex min-h-11 items-center gap-2 rounded-md border border-rule bg-sheet px-4 text-sm font-medium hover:border-graphite sm:min-h-9">
          <Building2 size={16} aria-hidden />Set up your company</Link> : null}
      </div>
      <p className="mt-1 max-w-[65ch] text-graphite">Your personal space is only yours. Shared spaces, like a family or a team, have members: readers see, editors also save, owners also confirm rules and manage members.</p>
      {failed ? <div className="mt-4"><LoadError message={failed} retry={() => void load()} /></div> : null}
      {joined && data?.spaces.some((s) => s.path === joined) ? <LetTools space={joined} focus /> : null}

      {data?.invitations.length ? (
        <Section id="invitations" title="Invitations" description="Joining lets that space's context, and its rules, reach the AI tools you grant it to. Only join spaces from people you know.">
          <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{data.invitations.map((i) => (
            <li key={i.space} className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
              <div><p className="font-medium">{i.space}</p><p className="text-[13px] text-graphite">From {i.invited_by}, as {i.role} ({ROLE_HINT[i.role]})</p></div>
              <span className="flex gap-2"><Button variant="primary" onClick={() => act(async () => { const r = await api.post<{ message?: string }>(`/invitations/${enc(i.space)}`, { answer: "accept" }); setJoined(i.space); return r; })}>Join {i.space}</Button>
                <Button onClick={() => act(() => api.post(`/invitations/${enc(i.space)}`, { answer: "decline" }))}>Decline</Button></span>
            </li>))}</ul>
        </Section>) : null}

      {data && !shared.length ? (
        <section aria-labelledby="company-h" className="mt-6 rounded-lg border border-rule bg-sheet p-5">
          <h2 id="company-h" className="text-[17px] font-semibold">Bring your company in</h2>
          <p className="mt-1 max-w-[65ch] text-sm text-graphite">So far everything here is only yours. Set up a shared space for your company, with a space for engineering, go-to-market and anything else, and invite the people who work there. About two minutes.</p>
          <Link to="/setup/company" className="mt-3 inline-flex min-h-11 items-center gap-2 rounded-md bg-iris px-4 text-sm font-medium text-white dark:text-paper sm:min-h-9"><Building2 size={16} aria-hidden />Set up your company</Link>
        </section>) : null}

      <Section id="yours" title="Your spaces">
        {data === null ? <div aria-busy className="h-16 rounded-md bg-sheet" /> : (
          <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{data.spaces.map((s) => (
            <li key={s.path} className="px-4 py-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="font-medium"><Link to={`/spaces/${s.path}`} className="hover:text-iris hover:underline">{spaceName(s.path)}</Link>{s.restricted ? <span className="text-sm font-normal text-graphite"> (restricted)</span> : null}</p>
                <p className="text-[13px] text-graphite">{s.personal ? "Only you" : `You're ${s.inherited ? "an inherited " : "an "}${s.role}`}</p>
              </div>
              {s.description ? <p className="text-sm text-graphite">{s.description}</p> : null}
              <HealthLine path={s.path} health={health} />
              <p className="mt-1 flex flex-wrap gap-x-4 text-sm"><Link to={`/spaces/${s.path}`} className="text-iris underline">Open overview</Link>
                <Link to={`/?focus=${enc(`space:${s.path}`)}`} className="text-iris underline">See its brief</Link></p>
              {s.members ? <Members s={s} act={act} /> : null}
              {s.members && s.path.includes("/") && !s.restricted ? <p className="mt-1 text-[12px] text-graphite">Everyone in {s.path.split("/").slice(0, -1).join("/")} can also see it.</p> : null}
              {s.members && s.role === "owner" && !s.inherited ? (
                <TypedConfirm word={s.path} title={`Delete ${s.path}?`} action={`Delete ${s.path}`}
                  onConfirm={() => act(() => api.del(`/spaces/${enc(s.path)}?confirm=${enc(s.path)}`))}
                  body={<ul className="list-disc space-y-1 pl-5">
                    <li>Deletes {s.path}{" "}and its sub-spaces, with everything in them{s.items ? ` (${s.items} item${s.items === 1 ? "" : "s"}, plus anything in restricted spaces inside it that you aren't in)` : ""}, for every member.</li>
                    {s.members.length > 1 ? <li>{s.members.length - 1} other {s.members.length === 2 ? "member loses" : "members lose"} access right away.</li> : null}
                    <li>Things saved elsewhere stay; they just stop pointing here.</li>
                    <li>This can't be undone. To keep a copy, download everything in Settings first.</li></ul>}
                  trigger={<Button variant="plain" className="mt-3 text-danger">Delete space…</Button>} />) : null}
              {!s.personal && !s.members && !s.inherited ? (
                <Confirm title={`Leave ${s.path}?`} action={`Leave ${s.path}`} onConfirm={() => act(() => api.del(`/spaces/${enc(s.path)}/members/me`))}
                  body={<p>Your AI tools stop seeing {s.path}. What you saved there stays for its other members. An owner can invite you again.</p>}
                  trigger={<Button variant="plain" className="mt-2 text-graphite">Leave…</Button>} />) : null}
            </li>))}</ul>)}
      </Section>

      <Section id="new" title="New shared space" description="For a family, a team or a club. You'll be its owner.">
        <NewSpace act={act} />
      </Section>
    </div>
  );
}

const n = (x: number, one: string, many = `${one}s`) => `${x} ${x === 1 ? one : many}`;

/** The space's health in one line, linking to the overview's sections: the same figures as its top strip. */
function HealthLine({ path, health }: { path: string; health: Map<string, SpaceHealth> | "error" | null }) {
  if (health === null) return <div aria-hidden className="mt-1 h-4 w-64 max-w-full rounded bg-paper" />;
  if (health === "error") return null;
  const h = health.get(path);
  if (!h) return null;
  const to = (anchor: string) => `/spaces/${path}#${anchor}`;
  const f = h.freshness;
  const parts = [
    { key: "fresh", text: f.active_projects ? `${f.fresh} of ${n(f.active_projects, "active project")} current` : "No active projects", warn: f.stale_statuses > 0, anchor: f.stale_statuses ? "gaps" : "standing" },
    { key: "gaps", text: h.gaps ? n(h.gaps, "gap") : "No gaps", warn: false, anchor: "gaps" },
    { key: "review", text: h.review ? `${h.review} to review` : "Nothing to review", warn: h.review > 0, anchor: "review" },
    ...(h.documents === null ? [] : [{ key: "docs", text: n(h.documents, "document"), warn: false, anchor: "knowledge" }]),
  ];
  return (
    <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[13px] text-graphite" data-health={path} aria-label={`Health of ${path}`}>
      {parts.map((p, i) => <span key={p.key}>{i ? <span aria-hidden className="mr-3 text-rule">·</span> : null}
        <Link to={to(p.anchor)} className={`underline-offset-2 hover:underline ${p.warn ? "font-medium text-k-decision" : ""}`} data-dynamic>{p.text}</Link></span>)}
    </p>);
}

function Members({ s, act }: { s: SpaceInfo; act: (f: () => Promise<{ message?: string }>) => Promise<void> }) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("editor");
  const [touched, setTouched] = useState(false);
  const enc = encodeURIComponent;
  const bad = !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim());
  return (
    <div className="mt-3 rounded-md border border-rule">
      <ul className="divide-y divide-rule">
        {s.members!.map((m) => (
          <li key={m.user} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <span className="text-sm">{m.label}{m.you ? " (you)" : ""} <span className="text-graphite">{m.email ?? ""}</span></span>
            <span className="flex items-center gap-2">
              <label className="sr-only" htmlFor={`r-${s.path}-${m.user}`}>Role of {m.label}</label>
              <select id={`r-${s.path}-${m.user}`} value={m.role} onChange={(e) => act(() => api.put(`/spaces/${enc(s.path)}/members/${enc(m.user)}`, { role: e.target.value }))}
                className="min-h-11 rounded-md border border-rule bg-sheet px-2 text-sm sm:min-h-8">{["reader", "editor", "owner"].map((r) => <option key={r} value={r}>{r}</option>)}</select>
              {!m.you ? <RemoveMember s={s} m={m} act={act} /> : null}
            </span>
          </li>))}
        {s.invites!.map((i) => (
          <li key={i.email} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <span className="text-sm">{i.email} <span className="text-graphite">invited as {i.role}</span></span>
            <Button variant="plain" className="text-graphite" onClick={() => act(() => api.del(`/spaces/${enc(s.path)}/invites/${enc(i.email)}`))}>Cancel invite</Button>
          </li>))}
      </ul>
      <form noValidate onSubmit={(e) => { e.preventDefault(); setTouched(true); if (!bad) void act(() => api.post(`/spaces/${enc(s.path)}/invites`, { email, role })).then(() => { setEmail(""); setTouched(false); }); }}
        className="flex flex-col gap-2 border-t border-rule p-3 sm:flex-row sm:items-end">
        <div className="flex-1">
          <label htmlFor={`inv-${s.path}`} className="text-sm font-medium">Invite by email</label>
          <input id={`inv-${s.path}`} type="email" value={email} onChange={(e) => setEmail(e.target.value)} onBlur={() => setTouched(!!email)} placeholder="name@example.com"
            aria-invalid={touched && bad} className={`mt-1 ${inputCls} ${touched && bad ? "border-danger" : ""}`} />
          {touched && bad ? <p className="mt-1 text-[13px] text-danger">Enter an email address like name@example.com.</p> : null}
        </div>
        <div><label htmlFor={`invr-${s.path}`} className="text-sm font-medium">As</label>
          <select id={`invr-${s.path}`} value={role} onChange={(e) => setRole(e.target.value)} className={`mt-1 ${inputCls}`}>{["reader", "editor", "owner"].map((r) => <option key={r} value={r}>{r}</option>)}</select></div>
        <Button type="submit">Send invite</Button>
      </form>
    </div>
  );
}

/** Removing someone from a space doesn't take away a place of their own in a space inside it, so those are named here. */
function RemoveMember({ s, m, act }: { s: SpaceInfo; m: NonNullable<SpaceInfo["members"]>[number]; act: (f: () => Promise<{ message?: string }>) => Promise<void> }) {
  const [inside, setInside] = useState(true);
  const also = m.also_in;
  return (
    <Confirm title={`Remove ${m.label} from ${s.path}?`} action="Remove"
      onConfirm={() => act(() => api.del(`/spaces/${encodeURIComponent(s.path)}/members/${encodeURIComponent(m.user)}${also.length && inside ? "?inside=1" : ""}`))}
      body={<div className="space-y-3">
        {m.through ? <p>They still see {s.path}{" "}because they're also in {m.through}. To stop that, remove them from {m.through}{" "}instead.</p>
          : <p>Their AI tools stop seeing {s.path}. What they saved there stays.</p>}
        {also.length ? <div>
          <p>They were also added to {also.length === 1 ? "a space" : "spaces"} inside it, and keep seeing {also.length === 1 ? "it" : "them"} unless you remove them there:</p>
          <ul className="mt-1 list-disc pl-5 text-ink">{also.map((p) => <li key={p}>{p}</li>)}</ul>
          <label className="mt-2 flex min-h-11 cursor-pointer items-center gap-3 text-ink"><input type="checkbox" checked={inside} onChange={(e) => setInside(e.target.checked)}
            className="h-5 w-5 shrink-0 accent-[var(--color-iris)]" />Remove from {also.length === 1 ? "this" : "these"} too</label></div> : null}
        <p>If there are restricted spaces inside it that you aren't in, their owners decide who stays there.</p>
      </div>} trigger={<Button variant="plain" className="text-graphite">Remove…</Button>} />
  );
}

function NewSpace({ act }: { act: (f: () => Promise<{ message?: string }>) => Promise<void> }) {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [touched, setTouched] = useState(false);
  const bad = !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name);
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); setTouched(true); if (!bad) { let made = false; void act(async () => { const r = await api.post<{ message?: string }>("/spaces", { name, description }); made = true; return r; })
        .then(() => { if (made) navigate(`/spaces/${name}`, { state: { created: true } }); setName(""); setDescription(""); setTouched(false); }); } }}
      className="grid gap-4 rounded-md border border-rule bg-sheet p-4 sm:grid-cols-2">
      <div><label htmlFor="sp-name" className="text-sm font-medium">Name</label>
        <input id="sp-name" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} onBlur={() => setTouched(!!name)} placeholder="e.g. family" aria-invalid={touched && bad}
          className={`mt-1 ${inputCls} ${touched && bad ? "border-danger" : ""}`} />
        <p className={`mt-1 text-[13px] ${touched && bad ? "text-danger" : "text-graphite"}`}>Lowercase letters, digits and dashes.</p></div>
      <div><label htmlFor="sp-desc" className="text-sm font-medium">What it's for <span className="font-normal text-graphite">(optional)</span></label>
        <input id="sp-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} placeholder="e.g. Home, kids, holidays" className={`mt-1 ${inputCls}`} /></div>
      <div className="sm:col-span-2"><Button variant="primary" type="submit">Create space</Button></div>
    </form>
  );
}
