import { Laptop, Plug, Plus } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { api, type Connection, type ConnectionsData, type HookKey, type LibDevice, type Me } from "../api";
import { AddTool, ChatSpace, ComputerSteps, Finish, NOTE_KEEP, type SetUp, setUpComputer, toolFor, TOOLS } from "../components/AddTool";
import { isShared, placeList, placeName, saveChoices, SavePlace, SpacePicker } from "../components/SpacePicker";
import { Button, Confirm, Notice, Section, Sheet } from "../components/ui";

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", ...(new Date(iso).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
/** "just now", "5 minutes ago", "yesterday", "on 3 Nov" */
export function ago(iso: string, now = Date.now()): string {
  const min = Math.floor((now - Date.parse(iso)) / 60_000);
  if (min < 2) return "just now";
  if (min < 60) return `${min} minutes ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return h === 1 ? "1 hour ago" : `${h} hours ago`;
  const days = Math.floor(h / 24);
  return days === 1 ? "yesterday" : days < 7 ? `${days} days ago` : `on ${day(iso)}`;
}
const HOUR = 3_600_000;

/** One computer: its Claude Code key and its chats key belong together when they carry the same name. */
interface Computer { label: string; key?: HookKey; device?: LibDevice }
function computers(keys: HookKey[], devices: LibDevice[]): Computer[] {
  const free = [...devices];
  const rows: Computer[] = keys.map((key) => { const i = free.findIndex((d) => d.label === key.label); return { label: key.label, key, device: i < 0 ? undefined : free.splice(i, 1)[0] }; });
  return [...rows, ...free.map((device) => ({ label: device.label, device }))];
}

// Which AI tools use this, and does it work? One card for each, and the steps to add another.
export function Connections({ me, onChange }: { me: Me; onChange: () => void }) {
  const hash = useLocation().hash.slice(1);
  const [data, setData] = useState<ConnectionsData | null>(null);
  const [keys, setKeys] = useState<HookKey[]>([]);
  const [devices, setDevices] = useState<LibDevice[]>([]);
  const [error, setError] = useState("");
  const [gone, setGone] = useState("");
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState("");
  const library = me.features.includes("library");
  const load = useCallback(() => Promise.all([
    api.get<ConnectionsData>("/connections"), api.get<{ keys: HookKey[] }>("/claude-code/keys"),
    library ? api.get<{ devices: LibDevice[] }>("/devices") : { devices: [] },
  ]).then(([c, k, d]) => { setData(c); setKeys(k.keys); setDevices(d.devices); setError(""); }, (e: Error) => setError(e.message)), [library]);
  useEffect(() => { void load(); }, [load]);

  // The page notices by itself when a tool connects or reads: often while a set-up is open, once a minute otherwise.
  const none = !!data && !data.connections.length && !keys.length && !devices.length;
  const waiting = adding || none || !!data?.connections.some((c) => !c.last_read && Date.now() - Date.parse(c.since) < HOUR);
  useEffect(() => {
    const look = () => { if (document.visibilityState === "visible") void load(); };
    const t = setInterval(look, waiting ? 5000 : 60_000);
    document.addEventListener("visibilitychange", look);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", look); };
  }, [waiting, load]);
  // Tools connected or proven while the page is open: the menu's badge and Home follow.
  const seen = data ? data.connections.map((c) => `${c.id}${c.last_read ? 1 : 0}`).join() : null;
  const last = useRef<string | null>(null);
  useEffect(() => { if (seen !== null && last.current !== null && last.current !== seen) onChange(); last.current = seen; }, [seen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Links from outside open the right place: #add, #claude, #claude-code, …
  const ready = !!data;
  useEffect(() => {
    if (!ready || !hash) return;
    const tool = TOOLS.some((t) => t.id === hash);
    if (tool || hash === "add") setAdding(true);
    if (tool) setOpen(hash);
    requestAnimationFrame(() => document.getElementById(hash)?.scrollIntoView());
  }, [ready, hash]);
  const add = () => { setAdding(true); requestAnimationFrame(() => { const h = document.getElementById("add"); h?.scrollIntoView(); h?.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true }); }); };

  const top = useRef<HTMLDivElement>(null);
  const remove = async (paths: string[]) => {
    setError(""); setGone("");
    try { let m = ""; for (const p of paths) m = (await api.del<{ message: string }>(p)).message; await load(); setGone(m); onChange(); top.current?.focus(); } catch (e) { setError((e as Error).message); await load(); }
  };
  const twice = (n: string) => (data?.connections.filter((c) => c.name === n).length ?? 0) > 1;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[28px] font-semibold tracking-tight">Connections</h1>
        {data && !none ? <Button variant="primary" onClick={add}><Plus size={16} aria-hidden />Add an AI tool</Button> : null}
      </div>
      <div ref={top} tabIndex={-1} className="mt-4 outline-none empty:mt-0" aria-live="polite">{gone ? <Notice>{gone}</Notice> : null}</div>
      {error ? <div className="mt-4"><Notice tone="error">{error} <button type="button" onClick={() => load()} className="inline-flex min-h-11 items-center font-medium underline sm:min-h-0">Try again</button></Notice></div> : null}

      <Section id="tools" title="Your AI tools">
        {!data ? (error ? null : <div aria-busy className="h-28 rounded-lg bg-sheet" />) : none
          ? <p className="text-sm text-graphite">None yet. Pick one below. This page tells you when it works.</p>
          : <ul className="space-y-3">
            {data.connections.map((c) => <ToolCard key={c.id} c={c} data={data} since={twice(c.name)} quiet={adding} reload={load} remove={remove} />)}
            {computers(keys, devices).map((c) => <ComputerCard key={c.key?.id ?? c.device!.id} c={c} me={me} data={data} reload={load} remove={remove} />)}</ul>}
      </Section>

      {data && (adding || none) ? (
        <Section id="add" title="Add an AI tool">
          <AddTool data={data} keys={keys} me={me} open={open} setOpen={(id) => { setOpen(id); setAdding(true); }} reload={load} />
        </Section>) : null}
    </div>
  );
}

const Card = ({ icon, name, small, status, children, actions }: { icon: ReactNode; name: string; small?: string; status: ReactNode; children?: ReactNode; actions: ReactNode }) => (
  <li className="rounded-lg border border-rule bg-sheet p-4" aria-label={name}>
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 gap-3"><span aria-hidden className="mt-0.5 shrink-0 text-graphite">{icon}</span>
        <div className="min-w-0 space-y-1 text-sm"><h3 className="break-words text-[15px] font-medium">{name}{small ? <span className="ml-2 text-[13px] font-normal text-graphite">{small}</span> : null}</h3>{status}</div></div>
      <div className="flex shrink-0 gap-2 pl-[30px] sm:pl-0">{actions}</div>
    </div>{children}</li>);
/** Green when it has read, quiet otherwise. The words say it too. */
const Seen = ({ ok, children }: { ok: boolean; children: ReactNode }) => (
  <p data-dynamic className="flex items-start gap-2"><span aria-hidden className={`mt-[7px] h-2 w-2 shrink-0 rounded-full ${ok ? "bg-k-status" : "bg-rule"}`} /><span>{children}</span></p>);

function ToolCard({ c, data, since, quiet, reload, remove }: { c: Connection; data: ConnectionsData; since: boolean; quiet: boolean; reload: () => Promise<void>; remove: (p: string[]) => Promise<void> }) {
  const [change, setChange] = useState(false);
  const [said, setSaid] = useState("");
  const path = `/connections/${encodeURIComponent(c.id)}`;
  const fresh = Date.now() - Date.parse(c.since) < HOUR;
  const small = [c.site && c.site !== c.name ? c.site : "", since ? `since ${day(c.since)}` : ""].filter(Boolean).join(", ");
  return (
    <Card icon={<Plug size={18} />} name={c.name} small={small} status={<>
      <Seen ok={!!c.last_read}>{c.last_read ? `Read your context ${ago(c.last_read)}` : c.untracked ? "Connected. The next time it reads your context, you see it here." : "Connected, but hasn't read your context yet"}</Seen>
      <p className="text-graphite">{c.granted.length ? `Uses ${placeList(c.granted)}` : "Can't use anything any more. Press Change to choose."}</p>
      {c.granted.length && !c.saves_to ? <p className="text-danger">Has nowhere to save new things. Press Change to choose.</p>
        : c.saves_to && c.saves_to !== "ask" && isShared(c.saves_to) ? <p className="text-graphite">Saves new things in {placeName(c.saves_to)}, where its members see them</p> : null}
      <p role="status" className="font-medium empty:hidden">{said}</p>
    </>} actions={<>
      <Button onClick={() => setChange(true)} aria-label={`Change what ${c.name} can use`}>Change</Button>
      <Confirm title={`Disconnect ${c.name}?`} action="Disconnect" onConfirm={() => remove([path])}
        body={<p>{c.name} can't read or save your context any more. What it saved stays. You can connect it again later.</p>}
        trigger={<Button aria-label={`Disconnect ${c.name}`}>Disconnect</Button>} /></>}>
      {/* The steps under "Add an AI tool" already show what's left: not twice on one page. */}
      {c.last_read || c.untracked || quiet ? null : (
        <details open={fresh || undefined} className="mt-3 border-t border-rule pt-1">
          <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium text-iris">Two steps to make it work</summary>
          <div className="pt-2"><Finish tool={toolFor(c.family)} name={c.name} c={c} useLine={data.useLine} /></div>
        </details>)}
      {change ? <ChangeSheet name={c.name} data={data} spaces={c.granted} saves={c.saves_to} onClose={() => setChange(false)}
        save={async (spaces, saves_to) => { await api.patch(path, { spaces, saves_to }); await reload(); setSaid("Saved. It counts right away."); }} /> : null}
    </Card>
  );
}

function ComputerCard({ c, me, data, reload, remove }: { c: Computer; me: Me; data: ConnectionsData; reload: () => Promise<void>; remove: (p: string[]) => Promise<void> }) {
  const [change, setChange] = useState(false), [chats, setChats] = useState(false);
  const [said, setSaid] = useState("");
  const { key, device } = c, name = key ? `Claude Code on ${c.label}` : c.label;
  const paths = [...(key ? [`/claude-code/keys/${encodeURIComponent(key.id)}`] : []), ...(device ? [`/devices/${encodeURIComponent(device.id)}`] : [])];
  return (
    <Card icon={<Laptop size={18} />} name={name} status={<>
      {key ? <><Seen ok={!!key.last_used}>{key.last_used ? `Read your context ${ago(key.last_used)}` : "Hasn't read your context yet"}</Seen>
        <p className="text-graphite">{key.spaces.length ? `Uses ${placeList(key.spaces)}` : "Can't use anything any more. Press Change to choose."}</p></> : null}
      {device ? <p data-dynamic className="text-graphite">Keeps your chats in {placeList(device.spaces)}. {device.last_seen ? `Last sent ${ago(device.last_seen)}.` : "Nothing sent yet."}</p>
        : me.features.includes("library") ? <p className="text-graphite">Doesn't keep your chats. <button type="button" onClick={() => setChats(true)} className="inline-flex min-h-11 items-center text-iris underline sm:min-h-0">Keep them</button></p> : null}
      <p role="status" className="font-medium empty:hidden">{said}</p>
    </>} actions={<>
      {key ? <Button onClick={() => setChange(true)} aria-label={`Change what ${name} can use`}>Change</Button> : null}
      <Confirm title={`Remove ${c.label}?`} action="Remove" onConfirm={() => remove(paths)}
        body={<ul className="list-disc space-y-1 pl-5">{key ? <li>Claude Code there no longer starts with your context.</li> : null}{device ? <li>It stops sending chats. The ones you have stay.</li> : null}
          <li>To use it again, set it up again.</li></ul>}
        trigger={<Button aria-label={`Remove ${c.label}`}>Remove</Button>} /></>}>
      {change && key ? <ChangeSheet name={name} data={data} spaces={key.spaces} onClose={() => setChange(false)}
        save={async (spaces) => { await api.patch(paths[0], { spaces }); await reload(); setSaid("Saved. It counts from the next session."); }} /> : null}
      {chats ? <ChatsSheet label={c.label} data={data} onClose={() => setChats(false)} reload={reload} /> : null}
    </Card>
  );
}

/** What a tool can use, after connecting. Nothing changes until Save, and then at once. `saves` left out: it only reads. */
function ChangeSheet({ name, data, spaces, saves, onClose, save }: { name: string; data: ConnectionsData; spaces: string[]; saves?: string | null; onClose: () => void; save: (spaces: string[], saves_to?: string) => Promise<void> }) {
  const [ticked, setTicked] = useState(spaces);
  const [place, setPlace] = useState(saves ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const choices = saves === undefined ? [] : saveChoices(data.spaces, ticked);
  // A place that is no longer ticked isn't replaced behind the person's back: they choose.
  const value = !choices.length ? "ask" : choices.length === 1 ? choices[0] : place === "ask" || choices.includes(place) ? place : "";
  const go = async () => {
    if (!ticked.length) { setError("Choose at least one space, or disconnect it instead."); return; }
    if (saves !== undefined && !value) { setError("Choose where new things are saved."); return; }
    setBusy(true); setError("");
    try { await save(ticked, saves === undefined ? undefined : value); onClose(); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <Sheet open onOpenChange={(o) => { if (!o) onClose(); }} title={`What ${name} can use`}>
      <form noValidate onSubmit={(e) => { e.preventDefault(); void go(); }} className="space-y-5">
        <SpacePicker spaces={data.spaces} value={ticked} onChange={(v) => { setTicked(v); setError(""); }} tool={name} legend="Tick what it can use" />
        {saves === undefined || !ticked.length ? null : <SavePlace choices={choices} value={value} onChange={(v) => { setPlace(v); setError(""); }} invalid={!!error && !value} />}
        {error ? <Notice tone="error">{error}</Notice> : null}
        <div className="flex gap-2"><Button variant="primary" type="submit" disabled={busy}>Save</Button><Button type="button" onClick={onClose}>Cancel</Button></div>
      </form>
    </Sheet>
  );
}

function ChatsSheet({ label, data, onClose, reload }: { label: string; data: ConnectionsData; onClose: () => void; reload: () => Promise<void> }) {
  const [space, setSpace] = useState("~");
  const [made, setMade] = useState<SetUp | null>(null);
  const [error, setError] = useState("");
  const places = data.spaces.filter((s) => s.writable).map((s) => s.path);
  const go = async () => { setError(""); try { setMade(await setUpComputer(label, { chats: space })); await reload(); } catch (e) { setError((e as Error).message); } };
  return (
    <Sheet open onOpenChange={(o) => { if (!o) onClose(); }} title={`Keep the chats from ${label}`}>
      {made ? <><ComputerSteps made={made} /><Button className="mt-5" onClick={onClose}>Done</Button></> : (
        <div className="space-y-4 text-sm"><p>{NOTE_KEEP}</p>
          {places.length > 1 ? <ChatSpace value={space} onChange={setSpace} spaces={places} /> : null}
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Button variant="primary" onClick={go}>Keep my chats</Button></div>)}
    </Sheet>
  );
}
