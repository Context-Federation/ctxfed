import { Back } from "../components/Nav";
import { useEffect, useState } from "react";
import { api, type AdminData, type HealthData } from "../api";
import { Button, inputCls, LoadError, Section } from "../components/ui";
import { useMessages } from "../components/Messages";

const date = (iso: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "");

export function Admin() {
  const [data, setData] = useState<AdminData | null>(null);
  const { setNotice, setError } = useMessages();
  const [failed, setFailed] = useState("");
  const [noData, setNoData] = useState(false);
  // Self-hosted servers have no product admin data (people, plans): the page then shows only Health.
  const load = () => api.get<AdminData>("/admin").then((d) => { setData(d); setFailed(""); }, (e: Error & { status?: number }) => (e.status === 404 ? setNoData(true) : setFailed(e.message)));
  useEffect(() => { void load(); }, []);
  const setPlan = async (id: string, plan: string) => {
    setError(""); setNotice("");
    try { const r = await api.put<{ message: string }>(`/admin/users/${encodeURIComponent(id)}/plan`, { plan }); setNotice(r.message); await load(); }
    catch (e) { setError((e as Error).message); }
  };
  const [email, setEmail] = useState("");
  const invite = async () => {
    setError(""); setNotice("");
    try { const r = await api.post<{ message: string }>("/admin/invites", { email }); setNotice(r.message); setEmail(""); await load(); }
    catch (e) { setError((e as Error).message); }
  };
  const uninvite = async (e: string) => {
    try { const r = await api.del<{ message: string }>(`/admin/invites/${encodeURIComponent(e)}`); setNotice(r.message); await load(); } catch (x) { setError((x as Error).message); }
  };
  const s = data?.summary;
  return (
    <div>
      <Back to="/settings">Settings</Back>
      <h1 className="text-[28px] font-semibold tracking-tight">Admin</h1>
      {s ? <p className="mt-1 text-graphite">{s.users} {s.users === 1 ? "person" : "people"}, {s.newThisWeek} new this week; {s.items.toLocaleString()} items; {s.tools} connected tools.</p> : null}
      {failed ? <div className="mt-4"><LoadError message={failed} retry={() => void load()} /></div> : null}

      <Health />

      {data?.invites ? (
        <Section id="invites" title="Invites" description={`Add the email they'll sign in with (e.g. their Google account). No email is sent: send them the link ${window.location.host} yourself; they can join right away.`}>
          <form noValidate onSubmit={(e) => { e.preventDefault(); void invite(); }} className="flex flex-col gap-2 rounded-md border border-rule bg-sheet p-4 sm:flex-row sm:items-end">
            <div className="flex-1"><label htmlFor="inv-email" className="text-sm font-medium">Email</label>
              <input id="inv-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" className={`mt-1 ${inputCls}`} /></div>
            <Button variant="primary" type="submit">Allow to join</Button>
          </form>
          {data.invites.length ? <ul className="mt-3 divide-y divide-rule rounded-md border border-rule bg-sheet">{data.invites.map((i) => (
            <li key={i.email} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
              <span>{i.email} <span className="text-graphite">{i.accepted_at ? `joined ${new Date(i.accepted_at).toLocaleDateString()}` : `invited ${new Date(i.created_at).toLocaleDateString()}, not joined yet`}</span></span>
              {!i.accepted_at ? <Button variant="plain" className="text-graphite" onClick={() => uninvite(i.email)}>Remove invite</Button> : null}
            </li>))}</ul> : null}
        </Section>) : null}

      {noData ? null : <Section id="people" title="People">
        {data === null ? <div aria-busy className="h-24 rounded-md bg-sheet" /> : (
          <div tabIndex={0} role="region" aria-label="People" className="overflow-x-auto rounded-md border border-rule bg-sheet">
            <table className="w-full min-w-[620px] text-left text-sm">
              <thead className="border-b border-rule text-[13px] text-graphite"><tr>
                <th className="px-4 py-3 font-medium">Person</th><th className="px-4 py-3 font-medium">Joined</th>
                <th className="px-4 py-3 text-right font-medium">Items</th><th className="px-4 py-3 text-right font-medium">Tools</th>
                {data.plans ? <th className="px-4 py-3 font-medium">Plan</th> : null}</tr></thead>
              <tbody className="divide-y divide-rule">{data.users.map((u) => (
                <tr key={u.id}>
                  <td className="px-4 py-3"><div className="font-medium">{u.label}</div><div className="text-[13px] text-graphite">{u.email ?? u.id}</div></td>
                  <td className="px-4 py-3 text-graphite">{date(u.since)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{u.items.toLocaleString()}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{u.tools}</td>
                  {data.plans ? <td className="px-4 py-3">
                    <label className="sr-only" htmlFor={`plan-${u.id}`}>Plan for {u.label}</label>
                    <select id={`plan-${u.id}`} value={u.plan} onChange={(e) => setPlan(u.id, e.target.value)} className="min-h-11 rounded-md border border-rule bg-sheet px-2 sm:min-h-8">
                      {data.plans.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select>
                    {u.status && u.status !== "active" ? <span className="ml-2 text-[13px] text-danger">{u.status.replace("_", " ")}</span> : null}
                    {u.billing ? <span className="ml-2 text-[13px] text-graphite">Stripe</span> : null}
                  </td> : null}
                </tr>))}</tbody>
            </table>
          </div>)}
      </Section>}

      {noData ? null : <Section id="problems" title="Recent connection problems" description="AI tools that failed to connect, since the server last restarted. The reason usually says what the tool sent that we don't support.">
        {data && !data.problems.length ? <p className="rounded-md border border-rule bg-sheet px-4 py-6 text-sm text-graphite">None since the last restart.</p> : null}
        {data?.problems.length ? <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{data.problems.map((p, i) => (
          <li key={i} className="px-4 py-3 text-sm"><div className="break-all font-mono text-[13px]">{p.client_id}</div>
            <div className="text-graphite">{p.reason}; {new Date(p.at).toLocaleString()}</div></li>))}</ul> : null}
      </Section>}
    </div>
  );
}

const n = (x: number) => x.toLocaleString();

/** Last 48 hours: requests per hour (errors marked), busiest routes and tools. Counts only, no content. */
function Health() {
  const [h, setH] = useState<HealthData | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => { api.get<HealthData>("/admin/health").then(setH, () => setH(null)); }, []);
  if (!h) return null;
  // A full 48-hour axis, so quiet hours show as gaps rather than disappearing.
  const now = new Date(); now.setUTCMinutes(0, 0, 0);
  const by = new Map(h.hours.map((x) => [x.hour, x]));
  const hours = Array.from({ length: 48 }, (_, i) => {
    const t = new Date(now.getTime() - (47 - i) * 3600e3).toISOString().slice(0, 13) + ":00";
    return by.get(t) ?? { hour: t, requests: 0, errors: 0, tools: 0, toolErrors: 0 };
  });
  const total = hours.reduce((a, x) => ({ req: a.req + x.requests, err: a.err + x.errors, tools: a.tools + x.tools }), { req: 0, err: 0, tools: 0 });
  const max = Math.max(1, ...hours.map((x) => x.requests));
  const W = 640, H = 120, bw = W / 48, gap = 2;
  const shown = hover !== null ? hours[hover] : null;
  const label = (iso: string) => new Date(iso + ":00Z").toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const table = (title: string, rows: HealthData["routes"]) => (
    <div tabIndex={0} role="region" aria-label={title} className="overflow-x-auto rounded-md border border-rule bg-sheet">
      <table className="w-full min-w-[480px] text-left text-sm">
        <caption className="sr-only">{title}</caption>
        <thead className="border-b border-rule text-[13px] text-graphite"><tr><th className="px-4 py-2 font-medium">{title}</th>
          <th className="px-4 py-2 text-right font-medium">Calls</th><th className="px-4 py-2 text-right font-medium">Errors</th>
          <th className="px-4 py-2 text-right font-medium">Avg ms</th><th className="px-4 py-2 text-right font-medium">Max ms</th></tr></thead>
        <tbody className="divide-y divide-rule">{rows.map((r) => (
          <tr key={r.name}><td className="px-4 py-2 font-mono text-[13px]">{r.name}</td><td className="px-4 py-2 text-right tabular-nums">{n(r.count)}</td>
            <td className={`px-4 py-2 text-right tabular-nums ${r.errors ? "text-danger" : "text-graphite"}`}>{n(r.errors)}</td>
            <td className="px-4 py-2 text-right tabular-nums">{n(r.avg_ms)}</td><td className="px-4 py-2 text-right tabular-nums text-graphite">{n(r.max_ms)}</td></tr>))}</tbody>
      </table>
    </div>);
  return (
    <Section id="health" title="Health, last 48 hours" description={<>Counts only: no content is logged. Server up {Math.round(h.uptime_s / 3600)} h, Node {h.node}, schema {Object.entries(h.schema).map(([k, v]) => `${k} v${v}`).join(", ")}.</>}>
      <div className="rounded-md border border-rule bg-sheet p-4">
        <div className="flex flex-wrap gap-x-8 gap-y-2">
          {[["Requests", total.req], ["Server errors", total.err], ["Tool calls", total.tools], ["Sign-ins", h.signins], ["Sign-ups", h.signups]].map(([k, v]) => (
            <div key={k as string}><div className="text-[13px] text-graphite">{k}</div><div className={`text-2xl font-semibold tabular-nums ${k === "Server errors" && (v as number) > 0 ? "text-danger" : ""}`}>{n(v as number)}</div></div>))}
        </div>
        <p className="mt-4 h-5 text-[13px] text-graphite" aria-live="polite">{shown ? `${label(shown.hour)}: ${n(shown.requests)} requests, ${n(shown.errors)} server errors, ${n(shown.tools)} tool calls` : "Requests per hour. Point at a bar for details."}</p>
        <svg viewBox={`0 0 ${W} ${H + 18}`} className="mt-1 w-full" role="img" aria-label={`Requests per hour over the last 48 hours; ${n(total.req)} in total, ${n(total.err)} server errors.`} onMouseLeave={() => setHover(null)}>
          <line x1={0} x2={W} y1={H} y2={H} stroke="var(--color-rule)" strokeWidth={1} />
          {hours.map((x, i) => {
            const hReq = (x.requests / max) * (H - 4), hErr = x.errors ? Math.max(3, (x.errors / max) * (H - 4)) : 0;
            const ok = Math.max(0, hReq - hErr - (hErr ? gap : 0));
            const xPos = i * bw + gap / 2, w = bw - gap;
            return (
              <g key={x.hour} onMouseEnter={() => setHover(i)}>
                <rect x={i * bw} y={0} width={bw} height={H} fill="transparent" />
                {ok > 0 ? <rect x={xPos} y={H - hErr - (hErr ? gap : 0) - ok} width={w} height={ok} rx={2} fill="var(--color-chart-a)" opacity={hover === null || hover === i ? 1 : 0.45} /> : null}
                {hErr ? <rect x={xPos} y={H - hErr} width={w} height={hErr} rx={2} fill="var(--color-chart-err)" /> : null}
              </g>);
          })}
          {[0, 24, 47].map((i) => <text key={i} x={i * bw + bw / 2} y={H + 14} textAnchor={i === 0 ? "start" : i === 47 ? "end" : "middle"} fontSize="11" fill="var(--color-graphite)">{label(hours[i].hour)}</text>)}
        </svg>
        <div className="mt-2 flex gap-4 text-[13px] text-graphite">
          <span className="flex items-center gap-2"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: "var(--color-chart-a)" }} />Requests</span>
          <span className="flex items-center gap-2"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: "var(--color-chart-err)" }} />Server errors</span>
        </div>
      </div>
      <div className="mt-4 space-y-4">{h.tools.length ? table("Tool", h.tools) : null}{h.routes.length ? table("Route", h.routes) : null}</div>
    </Section>
  );
}
