import { useEffect, useRef, useState } from "react";
import { whenReady } from "./focus";
import { Link } from "react-router-dom";
import { api, type SpaceMember, type SpaceOverview, type SpaceRole } from "../api";
import { checkEmails, readEmails } from "./emails";
import { CopyInvitation } from "./Invitation";
import { Button, Confirm, inputCls, Notice, Sheet } from "./ui";

export const CAN: Record<SpaceRole, string> = { reader: "Can read", editor: "Can add and edit", owner: "Owner" };
const ROLES: SpaceRole[] = ["reader", "editor", "owner"];
const enc = encodeURIComponent;

/** What happened, and whose row says it: a person's id, an invited address, or "" for the top of the sheet. */
interface Said { at: string; text: string; error?: boolean; link?: { to: string; label: string } }
type Act = (at: string, f: () => Promise<{ message?: string; link?: Said["link"] }>, then?: string) => Promise<boolean>;

/** Who is in a space and what they can do; its owners invite, change and remove here, and see the answer where they did it. */
export function PeopleSheet({ d, open, onClose, onChange }: { d: SpaceOverview; open: boolean; onClose: () => void; onChange: () => void | Promise<void> }) {
  const path = d.space.path, own = d.you.can_edit;
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<SpaceRole>("editor");
  const [bad, setBad] = useState("");
  const [said, setSaid] = useState<Said | null>(null);
  const top = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setSaid(null); setBad(""); } }, [open]);

  const act: Act = async (at, f, then = at) => {
    setBusy(true); setSaid(null);
    try { const r = await f(); await onChange(); setSaid({ at: then, text: r.message ?? "Saved.", link: r.link }); return true; }
    catch (e) { setSaid({ at, text: (e as Error).message, error: true }); return false; } finally { setBusy(false); }
  };
  const answer = (at: string) => (said?.at === at ? said : null);
  const toTop = () => setTimeout(() => top.current?.focus());
  const invite = async () => {
    const { to, wrong } = readEmails(email), no = wrong.length ? checkEmails(wrong) : !to.length ? "Write their email address first." : to.length > 1 ? "Invite one person at a time here." : "";
    if (no) { setBad(no); document.getElementById("invite-email")?.focus(); return; }
    if (!await act("", () => api.post(`/spaces/${enc(path)}/invites`, { email: to[0], role }), to[0])) { document.getElementById("invite-email")?.focus(); return; }
    setEmail("");
    // The next thing to do is in their row, as soon as that is there: nothing was sent.
    whenReady(() => { const copy = document.querySelector<HTMLElement>(`[data-invited="${CSS.escape(to[0])}"] button`); copy?.focus(); return !!copy; });
  };
  const around = d.space.outer ? d.space.restricted ? `Only the people here see it, not everyone in ${d.space.outer}.` : `Everyone in ${d.space.outer} is in it too.` : undefined;
  return (
    <Sheet open={open} onOpenChange={(v) => { if (!v) onClose(); }} title={`People in ${d.space.name}`} description={around}>
      {own ? <form noValidate onSubmit={(e) => { e.preventDefault(); void invite(); }}>
        <label htmlFor="invite-email" className="text-sm font-medium">Invite someone by email</label>
        <input id="invite-email" type="text" inputMode="email" autoCapitalize="none" spellCheck={false} value={email} onChange={(e) => { setEmail(e.target.value); setBad(""); }} placeholder="name@example.com" autoComplete="off" aria-invalid={!!bad} aria-describedby={bad ? "invite-bad" : undefined}
          className={`mt-1 ${inputCls} ${bad ? "border-danger" : ""}`} />
        {bad ? <p id="invite-bad" className="mt-1 text-[13px] text-danger">{bad}</p> : null}
        <div className="mt-2 flex flex-wrap gap-2">
          <select aria-label="What they can do" value={role} onChange={(e) => setRole(e.target.value as SpaceRole)} className={`min-w-0 flex-1 ${inputCls}`}>{ROLES.map((r) => <option key={r} value={r}>{CAN[r]}</option>)}</select>
          <Button variant="primary" type="submit" aria-busy={busy} className="shrink-0">Invite</Button></div>
      </form> : null}
      <div ref={top} tabIndex={-1} aria-live="polite" className="outline-none">{answer("") ? <div className="mt-3"><Notice tone={said!.error ? "error" : "info"}>{said!.text}{said!.link ? <> <Link to={said!.link.to} className="inline-flex min-h-11 items-center font-medium underline sm:min-h-0">{said!.link.label}</Link></> : null}</Notice></div> : null}</div>

      {d.invites.length ? <section aria-labelledby="invited-h" className="mt-6"><h3 id="invited-h" className="text-sm font-semibold">Invited, not joined yet</h3>
        <ul className="mt-1 divide-y divide-rule">{d.invites.map((i) => (
          <li key={i.email} data-invited={i.email} className="py-3"><p className="break-words text-[15px]">{i.email}</p><p className="break-words text-[13px] text-graphite">{CAN[i.role]}{i.invited_by ? `, invited by ${i.invited_by}` : ""}</p>
            <Answer id={`said-${i.email}`} said={answer(i.email)} />
            <div className="mt-2 flex flex-wrap gap-2"><CopyInvitation names={[d.space.name]} to={i.email} about={answer(i.email) ? `said-${i.email}` : undefined} />
              <Button type="button" aria-label={`Cancel the invitation for ${i.email}`} onClick={() => void act(i.email, () => api.del(`/spaces/${enc(path)}/invites/${enc(i.email)}`), "").then((ok) => { if (ok) toTop(); })}>Cancel</Button></div></li>))}</ul></section> : null}

      <section aria-label="Members" className={own ? "mt-6" : ""}>{own ? <h3 className="text-sm font-semibold">In it</h3> : null}
        <ul className="mt-1 divide-y divide-rule">{d.members.map((m) => <Person key={m.user} m={m} d={d} own={own} act={act} said={answer(m.user)} toTop={toTop} />)}</ul></section>
    </Sheet>
  );
}

/** The answer to what was pressed in this row, read out when it comes. */
function Answer({ id, said }: { id?: string; said: Said | null }) {
  const p = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (said) p.current?.scrollIntoView({ block: "nearest" }); }, [said]);
  return <p ref={p} id={id} role="status" className={`scroll-mb-4 break-words text-sm ${said ? "mt-2" : ""} ${said?.error ? "text-danger" : "font-medium"}`}>{said?.text}</p>;
}

function Person({ m, d, own, act, said, toTop }: { m: SpaceMember; d: SpaceOverview; own: boolean; act: Act; said: Said | null; toTop: () => void }) {
  const at = `/spaces/${enc(d.space.path)}/members/${enc(m.user)}`, pick = useRef<HTMLSelectElement>(null), row = useRef<HTMLLIElement>(null);
  // Picked, and saved with its own button: the arrow keys go through a select, and each stop would count.
  const is = m.direct ?? m.role, [picked, setPicked] = useState<SpaceRole>(is), [asking, setAsking] = useState(false);
  useEffect(() => { setPicked(is); }, [is]);
  const set = (role: SpaceRole) => act(m.user, () => api.put(at, { role }));
  // More than was set here, because the space around it gives them more.
  const more = m.inherited || m.role !== m.direct, from = m.through ? `, through ${m.through.name}` : own ? ", through the space around it" : "";
  // Only an owner can undo this one, and they won't be one: asked first.
  const less = (role: SpaceRole) => (m.you && m.role === "owner" && role !== "owner" && m.through?.role !== "owner");
  const save = () => { setAsking(false); void set(picked).then((ok) => { if (!ok) setPicked(is); setTimeout(() => (pick.current ?? row.current)?.focus()); }); };
  const closed = (v: boolean) => { if (!v) { setAsking(false); setPicked(is); setTimeout(() => pick.current?.focus()); } };
  return (
    <li ref={row} tabIndex={-1} className="py-3 outline-none" data-person={m.user}>
      <p className="break-words text-[15px] font-medium">{m.label}{m.you ? " (you)" : ""}</p>
      {m.email ? <p className="break-words text-[13px] text-graphite">{m.email}</p> : null}
      {own && !m.inherited ? <div className="mt-2 flex flex-wrap items-center gap-2">
        <select ref={pick} aria-label={`What ${m.label} can do`} value={picked} onChange={(e) => setPicked(e.target.value as SpaceRole)} className="min-h-11 min-w-0 max-w-full rounded-md border border-rule bg-sheet px-2 text-sm sm:min-h-9">
          {ROLES.map((r) => <option key={r} value={r}>{CAN[r]}</option>)}</select>
        {picked !== is ? <Button type="button" variant="primary" aria-label={`Save what ${m.label} can do`} onClick={() => { if (less(picked) || picked === "owner") setAsking(true); else save(); }}>Save</Button> : null}
        {m.you ? null : <Remove m={m} d={d} act={act} toTop={toTop} />}</div> : null}
      {more || !own ? <p className="mt-1 text-[13px] text-graphite">{CAN[m.role]}{more ? from : ""}</p> : null}
      <Answer said={said} />
      {picked === "owner" ? <Confirm calm open={asking} onOpenChange={closed} title={`Make ${m.label} an owner of ${d.space.name}?`} action={`Make ${m.label} an owner`}
        body={<p>They can invite and remove people, you included, accept rules, and delete the space.</p>} onConfirm={save} />
        : <Confirm open={asking} onOpenChange={closed} title={`Stop being an owner of ${d.space.name}?`} action="Stop being an owner"
          body={<p>You won't be able to invite people, accept rules or change this back. Another owner can.</p>} onConfirm={save} />}
    </li>
  );
}

/** Removing someone from a space doesn't take away a place of their own in a space inside it, so those are named here. */
function Remove({ m, d, act, toTop }: { m: SpaceMember; d: SpaceOverview; act: Act; toTop: () => void }) {
  const [inside, setInside] = useState(true);
  const also = m.also_in ?? [], path = d.space.path, name = d.space.name;
  return (
    <Confirm title={`Remove ${m.label} from ${d.space.name}?`} action="Remove"
      onConfirm={() => void act(m.user, () => api.del(`/spaces/${enc(path)}/members/${enc(m.user)}${also.length && inside ? "?inside=1" : ""}`), "").then((ok) => { if (ok) toTop(); })}
      body={<div className="space-y-3">
        {m.through ? <p>They still see {name}{" "}because they're also in {m.through.name}. To stop that, remove them from {m.through.name}{" "}instead.</p>
          : <p>Their AI tools stop seeing {name}. What they saved there stays.</p>}
        {also.length ? <div>
          <p>They were also added to {also.length === 1 ? "a space" : "spaces"} inside it, and keep seeing {also.length === 1 ? "it" : "them"} unless you remove them there:</p>
          <ul className="mt-1 list-disc pl-5 text-ink">{also.map((p) => <li key={p}>{p}</li>)}</ul>
          <label className="mt-2 flex min-h-11 cursor-pointer items-center gap-3 text-ink"><input type="checkbox" checked={inside} onChange={(e) => setInside(e.target.checked)}
            className="h-5 w-5 shrink-0 accent-[var(--color-iris)]" />Remove from {also.length === 1 ? "this" : "these"} too</label></div> : null}
        <p>If there are spaces inside it that you can't see, their owners decide who stays there.</p>
      </div>} trigger={<Button type="button" aria-label={`Remove ${m.label}…`}>Remove…</Button>} />
  );
}
