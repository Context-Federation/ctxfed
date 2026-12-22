import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Back } from "../components/Nav";
import { api } from "../api";
import { Button, Confirm, inputCls, LoadError, Section } from "../components/ui";
import { useMessages } from "../components/Messages";

// Team (shown when the server sells a plan for several people): whoever pays adds people by email, up to the seats
// they pay for. People who join are covered for as long as they have a seat. The server serves /api/v1/team.
type TeamInfo =
  | { role: "owner"; seats: number; used: number; members: { email: string; joined: boolean }[] }
  | { role: "member"; owner: string }
  | { role: null; canBuy: boolean };

export function Team() {
  const [t, setT] = useState<TeamInfo | null>(null);
  const [email, setEmail] = useState("");
  const [seats, setSeats] = useState(0);
  const { setNotice, setError } = useMessages();
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api.get<TeamInfo>("/team").then((x) => { setT(x); setFailed(""); if (x.role === "owner") setSeats(x.seats); }, (e: Error) => setFailed(e.message));
  useEffect(() => { void load(); }, []);
  const act = async (f: () => Promise<{ message: string }>) => {
    setError(""); setNotice(""); setBusy(true);
    try { setNotice((await f()).message); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const head = (
    <>
      <Back to="/settings">Settings</Back>
      <h1 className="text-[28px] font-semibold tracking-tight">Team</h1>
      {failed ? <div className="mt-4"><LoadError message={failed} retry={() => void load()} /></div> : null}
    </>
  );
  if (!t) return <div>{head}{failed ? null : <div aria-busy className="mt-6 h-40 rounded-md bg-sheet" />}</div>;

  if (t.role === "member") return (
    <div>{head}
      <section className="mt-6 rounded-lg border border-rule bg-sheet p-5">
        <p className="text-[24px] font-semibold">You're on {t.owner}'s team</p>
        <p className="mt-2 text-sm text-graphite">Their Team plan covers you: Team limits, the assistant, and work use. If they remove you, you keep everything you saved, on the Free plan.</p>
      </section>
      <p className="mt-6 text-sm text-graphite">A seat does not add you to a space. To share context, create one in <Link className="text-iris underline" to="/spaces">Spaces</Link> and invite people there.</p>
    </div>
  );

  if (t.role === null) return (
    <div>{head}
      <section className="mt-6 rounded-lg border border-rule bg-sheet p-5">
        <p className="text-lg font-semibold">One plan for a few people</p>
        <p className="mt-2 max-w-[65ch] text-sm text-graphite">With Team you pay for seats (from 3) and add the people by email. Everyone gets Team limits and the assistant, and can use it for work. A seat does not add someone to a space: you invite people there yourself.</p>
        {t.canBuy ? <Link to="/billing#plans" className="mt-4 inline-flex min-h-11 items-center rounded-md bg-iris px-4 text-sm font-medium text-white sm:min-h-9">See Team on Billing</Link> : <p className="mt-4 text-sm text-graphite">Team isn't available yet.</p>}
      </section>
    </div>
  );

  const free = t.seats - t.used;
  return (
    <div>{head}
      <p className="mt-1 text-graphite">{t.used} of {t.seats} seats in use, including yours.{free > 0 ? ` ${free} free.` : ""}</p>
      <p className="mt-1 text-graphite">A seat does not add someone to a space. Invite them in <Link className="text-iris underline" to="/spaces">Spaces</Link> too.</p>

      <Section id="add" title="Add someone" description="They sign in with this email (Google or Microsoft) and Team is theirs. No email is sent: share the link yourself.">
        <form noValidate onSubmit={(e) => { e.preventDefault(); void act(() => api.post<{ message: string }>("/team/members", { email })).then(() => setEmail("")); }}
          className="flex flex-col gap-2 rounded-md border border-rule bg-sheet p-4 sm:flex-row sm:items-end">
          <div className="flex-1"><label htmlFor="team-email" className="text-sm font-medium">Email</label>
            <input id="team-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" className={`mt-1 ${inputCls}`} /></div>
          <Button variant="primary" type="submit" disabled={busy || !email.trim() || free <= 0}>Add to team</Button>
        </form>
        {free <= 0 ? <p className="mt-2 text-sm text-graphite">All seats are taken. Add seats below first.</p> : null}
      </Section>

      <Section id="people" title="People">
        <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">
          <li className="px-4 py-3 text-sm"><span className="font-medium">You</span> <span className="text-graphite">· pays for the team</span></li>
          {t.members.map((m) => (
            <li key={m.email} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
              <span>{m.email} <span className="text-graphite">· {m.joined ? "joined" : "hasn't signed in yet"}</span></span>
              <Confirm title={`Remove ${m.email}?`} action="Remove" onConfirm={() => void act(() => api.del<{ message: string }>(`/team/members/${encodeURIComponent(m.email)}`))}
                body="They keep their account and everything they saved, on the Free plan. The seat stays paid for until you lower the number of seats."
                trigger={<Button variant="plain" className="text-graphite">Remove</Button>} />
            </li>))}
        </ul>
      </Section>

      <Section id="seats" title="Seats" description="From 3 people. Changes are prorated: you pay the difference for the rest of the month.">
        <form noValidate onSubmit={(e) => { e.preventDefault(); void act(() => api.put<{ message: string }>("/team/seats", { seats })); }}
          className="flex flex-col gap-2 rounded-md border border-rule bg-sheet p-4 sm:flex-row sm:items-end">
          <div><label htmlFor="team-seats" className="block text-sm font-medium">Number of seats</label>
            <input id="team-seats" type="number" inputMode="numeric" min={Math.max(3, t.used)} max={500} value={seats || ""} onChange={(e) => setSeats(Number(e.target.value))} className={`mt-1 sm:w-32 ${inputCls}`} /></div>
          <Button type="submit" disabled={busy || seats === t.seats || seats < Math.max(3, t.used)}>Change seats</Button>
        </form>
      </Section>
    </div>
  );
}
