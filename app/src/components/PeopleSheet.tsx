import { useEffect, useState } from "react";
import { api, type SpaceMember, type SpaceOverview, type SpaceRole } from "../api";
import { CopyInvitation } from "./Invitation";
import { Button, Confirm, inputCls, Notice, Sheet } from "./ui";

export const CAN: Record<SpaceRole, string> = { reader: "Can read", editor: "Can add and edit", owner: "Owner" };
export const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ROLES: SpaceRole[] = ["reader", "editor", "owner"];
const enc = encodeURIComponent;

/** Who is in a space and what they can do; its owners invite, change and remove here, and see the answer here. */
export function PeopleSheet({ d, open, onClose, onChange }: { d: SpaceOverview; open: boolean; onClose: () => void; onChange: () => void | Promise<void> }) {
  const path = d.space.path, own = d.you.can_edit;
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<SpaceRole>("editor");
  const [bad, setBad] = useState("");
  const [said, setSaid] = useState<{ text: string; error?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setSaid(null); setBad(""); } }, [open]);

  const act = async (f: () => Promise<{ message?: string }>) => {
    setBusy(true); setSaid(null);
    try { const r = await f(); await onChange(); setSaid({ text: r.message ?? "Saved." }); return true; }
    catch (e) { setSaid({ text: (e as Error).message, error: true }); return false; } finally { setBusy(false); }
  };
  const invite = async () => {
    const to = email.trim();
    if (!EMAIL.test(to)) { setBad(to ? "An email address looks like name@example.com." : "Write their email address first."); document.getElementById("invite-email")?.focus(); return; }
    if (await act(() => api.post(`/spaces/${enc(path)}/invites`, { email: to, role }))) setEmail("");
    document.getElementById("invite-email")?.focus();
  };
  const around = d.space.parent ? d.space.restricted ? `Only the people here see it, not everyone in ${d.space.parent}.` : `Everyone in ${d.space.parent} is in it too.` : undefined;
  return (
    <Sheet open={open} onOpenChange={(v) => { if (!v) onClose(); }} title={`People in ${d.space.name}`} description={around}>
      {own ? <form noValidate onSubmit={(e) => { e.preventDefault(); void invite(); }}>
        <label htmlFor="invite-email" className="text-sm font-medium">Invite someone by email</label>
        <input id="invite-email" type="email" value={email} onChange={(e) => { setEmail(e.target.value); setBad(""); }} placeholder="name@example.com" autoComplete="off" aria-invalid={!!bad} aria-describedby={bad ? "invite-bad" : undefined}
          className={`mt-1 ${inputCls} ${bad ? "border-danger" : ""}`} />
        {bad ? <p id="invite-bad" className="mt-1 text-[13px] text-danger">{bad}</p> : null}
        <div className="mt-2 flex gap-2">
          <select aria-label="What they can do" value={role} onChange={(e) => setRole(e.target.value as SpaceRole)} className={inputCls}>{ROLES.map((r) => <option key={r} value={r}>{CAN[r]}</option>)}</select>
          <Button variant="primary" type="submit" aria-busy={busy} className="shrink-0">Invite</Button></div>
      </form> : null}
      <div aria-live="polite">{said ? <div className="mt-3"><Notice tone={said.error ? "error" : "info"}>{said.text}</Notice></div> : null}</div>

      {d.invites.length ? <section aria-labelledby="invited-h" className="mt-6"><h3 id="invited-h" className="text-sm font-semibold">Invited, not joined yet</h3>
        <ul className="mt-1 divide-y divide-rule">{d.invites.map((i) => (
          <li key={i.email} className="py-3"><p className="break-words text-[15px]">{i.email}</p><p className="text-[13px] text-graphite">{CAN[i.role]}</p>
            <div className="mt-2 flex flex-wrap gap-2"><CopyInvitation name={d.space.name} to={i.email} />
              <Button type="button" aria-label={`Cancel the invitation for ${i.email}`} onClick={() => void act(() => api.del(`/spaces/${enc(path)}/invites/${enc(i.email)}`)).then(() => document.getElementById("invite-email")?.focus())}>Cancel</Button></div></li>))}</ul></section> : null}

      <section aria-label="Members" className={own ? "mt-6" : ""}>{own ? <h3 className="text-sm font-semibold">In it</h3> : null}
        <ul className="mt-1 divide-y divide-rule">{d.members.map((m) => <Person key={m.user} m={m} d={d} own={own} act={act} />)}</ul></section>
    </Sheet>
  );
}

function Person({ m, d, own, act }: { m: SpaceMember; d: SpaceOverview; own: boolean; act: (f: () => Promise<{ message?: string }>) => Promise<boolean> }) {
  const at = `/spaces/${enc(d.space.path)}/members/${enc(m.user)}`;
  return (
    <li className="py-3" data-person={m.user}>
      <p className="break-words text-[15px] font-medium">{m.label}{m.you ? " (you)" : ""}</p>
      {m.email ? <p className="break-words text-[13px] text-graphite">{m.email}</p> : null}
      {own && !m.inherited ? <div className="mt-2 flex flex-wrap items-center gap-2">
        <select aria-label={`What ${m.label} can do`} value={m.role} onChange={(e) => void act(() => api.put(at, { role: e.target.value }))} className="min-h-11 rounded-md border border-rule bg-sheet px-2 text-sm sm:min-h-9">
          {ROLES.map((r) => <option key={r} value={r}>{CAN[r]}</option>)}</select>
        {m.you ? null : <Remove m={m} d={d} act={act} />}</div>
        : <p className="text-[13px] text-graphite">{CAN[m.role]}{m.inherited && m.through ? `, through ${m.through}` : ""}</p>}
    </li>
  );
}

/** Removing someone from a space doesn't take away a place of their own in a space inside it, so those are named here. */
function Remove({ m, d, act }: { m: SpaceMember; d: SpaceOverview; act: (f: () => Promise<{ message?: string }>) => Promise<boolean> }) {
  const [inside, setInside] = useState(true);
  const also = m.also_in ?? [], path = d.space.path;
  return (
    <Confirm title={`Remove ${m.label} from ${d.space.name}?`} action="Remove"
      onConfirm={() => void act(() => api.del(`/spaces/${enc(path)}/members/${enc(m.user)}${also.length && inside ? "?inside=1" : ""}`)).then((ok) => { if (ok) document.getElementById("invite-email")?.focus(); })}
      body={<div className="space-y-3">
        {m.through ? <p>They still see {path}{" "}because they're also in {m.through}. To stop that, remove them from {m.through}{" "}instead.</p>
          : <p>Their AI tools stop seeing {path}. What they saved there stays.</p>}
        {also.length ? <div>
          <p>They were also added to {also.length === 1 ? "a space" : "spaces"} inside it, and keep seeing {also.length === 1 ? "it" : "them"} unless you remove them there:</p>
          <ul className="mt-1 list-disc pl-5 text-ink">{also.map((p) => <li key={p}>{p}</li>)}</ul>
          <label className="mt-2 flex min-h-11 cursor-pointer items-center gap-3 text-ink"><input type="checkbox" checked={inside} onChange={(e) => setInside(e.target.checked)}
            className="h-5 w-5 shrink-0 accent-[var(--color-iris)]" />Remove from {also.length === 1 ? "this" : "these"} too</label></div> : null}
        <p>If there are spaces inside it that you can't see, their owners decide who stays there.</p>
      </div>} trigger={<Button type="button">Remove…</Button>} />
  );
}
