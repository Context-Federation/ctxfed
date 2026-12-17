import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, type SpaceInfo } from "../api";
import { Button, Confirm, inputCls, Notice, Section, spaceName, TypedConfirm } from "../components/ui";

const ROLE_HINT: Record<string, string> = { reader: "can read", editor: "can read and save", owner: "can also confirm rules and manage members" };

export function Spaces({ onChange }: { onChange: () => void }) {
  const [data, setData] = useState<{ spaces: SpaceInfo[]; invitations: { space: string; role: string; invited_by: string }[] } | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const load = () => api.get<typeof data>("/spaces").then(setData, (e: Error) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const act = async (f: () => Promise<{ message?: string }>) => {
    setError(""); setNotice("");
    try { const r = await f(); if (r.message) setNotice(r.message); await load(); onChange(); } catch (e) { setError((e as Error).message); }
  };
  const enc = encodeURIComponent;

  return (
    <div>
      <h1 className="text-[28px] font-semibold tracking-tight">Spaces</h1>
      <p className="mt-1 max-w-[65ch] text-graphite">Your personal space is only yours. Shared spaces, like a family or a team, have members: readers see, editors also save, owners also confirm rules and manage members.</p>
      <div className="mt-4" aria-live="polite">{notice ? <Notice>{notice}</Notice> : null}{error ? <Notice tone="error">{error}</Notice> : null}</div>

      {data?.invitations.length ? (
        <Section id="invitations" title="Invitations" description="Joining lets that space's context, and its rules, reach the AI tools you grant it to. Only join spaces from people you know.">
          <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{data.invitations.map((i) => (
            <li key={i.space} className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
              <div><p className="font-medium">{i.space}</p><p className="text-[13px] text-graphite">From {i.invited_by}, as {i.role} ({ROLE_HINT[i.role]})</p></div>
              <span className="flex gap-2"><Button variant="primary" onClick={() => act(() => api.post(`/invitations/${enc(i.space)}`, { answer: "accept" }))}>Join {i.space}</Button>
                <Button onClick={() => act(() => api.post(`/invitations/${enc(i.space)}`, { answer: "decline" }))}>Decline</Button></span>
            </li>))}</ul>
        </Section>) : null}

      <Section id="yours" title="Your spaces">
        {data === null ? <div aria-busy className="h-16 rounded-md bg-sheet" /> : (
          <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{data.spaces.map((s) => (
            <li key={s.path} className="px-4 py-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="font-medium"><Link to={`/spaces/${s.path}`} className="hover:text-iris hover:underline">{spaceName(s.path)}</Link>{s.restricted ? <span className="text-sm font-normal text-graphite"> (restricted)</span> : null}</p>
                <p className="text-[13px] text-graphite">{s.personal ? "Only you" : `You're ${s.inherited ? "an inherited " : "an "}${s.role}`}</p>
              </div>
              {s.description ? <p className="text-sm text-graphite">{s.description}</p> : null}
              <p className="mt-1 flex flex-wrap gap-x-4 text-sm"><Link to={`/spaces/${s.path}`} className="text-iris underline">Open overview</Link>
                <Link to={`/?focus=${enc(`space:${s.path}`)}`} className="text-iris underline">See its brief</Link></p>
              {s.members ? <Members s={s} act={act} /> : null}
              {s.members && s.role === "owner" && !s.inherited ? (
                <TypedConfirm word={s.path} title={`Delete ${s.path}?`} action={`Delete ${s.path}`}
                  onConfirm={() => act(() => api.del(`/spaces/${enc(s.path)}?confirm=${enc(s.path)}`))}
                  body={<ul className="list-disc space-y-1 pl-5">
                    <li>Deletes {s.path}{" "}and its sub-spaces, with everything in them{s.items ? ` (${s.items} item${s.items === 1 ? "" : "s"})` : ""}, for every member.</li>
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
              {!m.you ? <Confirm title={`Remove ${m.label} from ${s.path}?`} action="Remove" onConfirm={() => act(() => api.del(`/spaces/${enc(s.path)}/members/${enc(m.user)}`))}
                body={<p>Their AI tools stop seeing {s.path}. What they saved there stays.</p>} trigger={<Button variant="plain" className="text-graphite">Remove…</Button>} /> : null}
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

function NewSpace({ act }: { act: (f: () => Promise<{ message?: string }>) => Promise<void> }) {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [touched, setTouched] = useState(false);
  const bad = !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name);
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); setTouched(true); if (!bad) { let made = false; void act(async () => { const r = await api.post<{ message?: string }>("/spaces", { name, description }); made = true; return r; })
        .then(() => { if (made) navigate(`/spaces/${name}`); setName(""); setDescription(""); setTouched(false); }); } }}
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
