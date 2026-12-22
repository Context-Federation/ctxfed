import { ChevronRight, Lock } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { api, type Me, type SpaceInfo, type SpacesData } from "../api";
import { sharing } from "../components/Layout";
import { useMessages } from "../components/Messages";
import { Back } from "../components/Nav";
import { Button, list, LoadError, plural, Section } from "../components/ui";

export const mainLink = "inline-flex min-h-11 shrink-0 items-center rounded-md bg-iris px-4 text-sm font-medium text-white hover:bg-iris/90 dark:text-paper sm:min-h-9";
const enc = encodeURIComponent;
/** "You, Rob Diaz, 1 invited". */
export const whoIsIn = (names: string[], count: number, invited: number) => ["You", ...(count > 2 ? [names[0], plural(count - 1, "other")] : names), ...(invited ? [`${invited} invited`] : [])].join(", ");
const CAN = { reader: "You can read what is there", editor: "You can read, add and edit", owner: "You'd be an owner: you can also confirm its rules and manage people" };

/** The spaces shared with other people, each one row that opens its page, and the invitations to answer. */
export function Spaces({ me, onChange }: { me: Me; onChange: () => void }) {
  const [data, setData] = useState<SpacesData | null>(null);
  const [failed, setFailed] = useState("");
  const { setNotice, setError } = useMessages();
  const navigate = useNavigate(), { hash } = useLocation();
  const load = () => api.get<SpacesData>("/spaces").then((d) => { setData(d); setFailed(""); }, (e: Error) => setFailed(e.message));
  useEffect(() => { void load(); }, []);
  const answer = async (space: string, accept: boolean) => {
    setError("");
    try {
      const r = await api.post<{ message: string }>(`/invitations/${enc(space)}`, { answer: accept ? "accept" : "decline" });
      setNotice(r.message); onChange();
      if (accept) navigate(`/spaces/${space}`, { state: { joined: true } }); else await load();
    } catch (e) { setError((e as Error).message); }
  };
  if (hash === "#new") return <Navigate to="/share" replace />;
  const shared = data?.spaces.filter((s) => !s.personal) ?? [];
  return (
    <div>
      {sharing(me) ? null : <Back to="/settings">Settings</Back>}
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-[28px] font-semibold tracking-tight">Spaces</h1>
        <Link to="/share" className={mainLink}>New space</Link>
      </div>
      {data && !shared.length ? <p className="mt-1 max-w-[65ch] text-graphite">Share part of your context with a family, a team or a company. Everything else stays only yours.</p> : null}
      {failed ? <div className="mt-6"><LoadError message={failed} retry={() => void load()} /></div> : null}
      {!data && !failed ? <div aria-busy aria-label="Loading your spaces" className="mt-6 h-16 rounded-md bg-sheet" /> : null}

      {data?.invitations.length ? <Section id="invitations" title="Invitations">
        <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{data.invitations.map((i) => (
          <li key={i.space} className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0"><p className="break-words font-medium">{i.invited_by} invites you to {i.name}</p><p className="text-[13px] text-graphite">{CAN[i.role]}. Its rules reach only the AI tools you allow.</p></div>
            <span className="flex shrink-0 gap-2"><Button aria-label={`Join ${i.name}`} onClick={() => void answer(i.space, true)}>Join</Button>
              <Button aria-label={`Decline ${i.name}`} onClick={() => void answer(i.space, false)}>Decline</Button></span>
          </li>))}</ul></Section> : null}

      {shared.length ? <ul id="yours" aria-label="Your shared spaces" className="mt-6 divide-y divide-rule rounded-md border border-rule bg-sheet">{shared.map((s) => <Row key={s.path} s={s} all={shared} />)}</ul> : null}
    </div>
  );
}

function Row({ s, all }: { s: SpaceInfo; all: SpaceInfo[] }) {
  // Under the spaces around it that are in the list. One whose outer space isn't here says where it is.
  const depth = all.filter((x) => s.path.startsWith(`${x.path}/`)).length, outer = s.path.slice(0, Math.max(0, s.path.lastIndexOf("/")));
  return (
    <li><Link to={`/spaces/${s.path}`} className="group flex min-h-14 items-center justify-between gap-3 py-3 pr-4 hover:bg-paper/60" style={{ paddingLeft: `${1 + Math.min(depth, 3) * 1.25}rem` }}>
      <span className="min-w-0"><span className="flex items-center gap-1.5 font-medium group-hover:text-iris"><span className="min-w-0 break-words">{s.name}</span>
        {s.restricted ? <Lock size={14} aria-hidden className="shrink-0 text-graphite" /> : null}{s.restricted ? <span className="sr-only">(only some members)</span> : null}</span>
        <span className="block break-words text-[13px] text-graphite">{outer && !depth ? `Inside ${outer}. ` : ""}{whoIsIn(s.people.names, s.people.count, s.invited)}</span></span>
      <span className="flex shrink-0 items-center gap-2">{s.needs_you ? <span className="rounded-full bg-k-rule/10 px-2.5 py-0.5 text-[13px] font-medium text-k-rule">{s.needs_you} {s.needs_you === 1 ? "needs" : "need"} you</span> : null}
        <ChevronRight size={18} aria-hidden className="text-graphite" /></span>
    </Link></li>
  );
}
