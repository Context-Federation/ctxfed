import { Laptop, Plug, Plus } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { api, type Connection, type ConnectionsData, type HookKey, type LibDevice, type Me } from "../api";
import { AddTool, ChatSpace, type Computer, CopyButton, Finish, isFresh, NOTE_KEEP, renewComputer, type SetUp, setUpComputer, toolFor, TOOLS, Value } from "../components/AddTool";
import { useMessages } from "../components/Messages";
import { covers, isShared, More, placeList, placeName, saveChoices, SavePlace, SpacePicker, toolTimes } from "../components/SpacePicker";
import { Button, Confirm, LoadError, Notice, Section, Sheet } from "../components/ui";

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
/** Keys that were set up together are one computer. The same name alone doesn't make them one: two computers can share it. */
function pair(keys: HookKey[], devices: LibDevice[]): Computer[] {
  const of = (k: HookKey) => devices.find((d) => d.computer === k.id), taken = new Set(keys.map((k) => of(k)?.id));
  return [...keys.map((key) => ({ label: key.label, key, device: of(key) })), ...devices.filter((d) => !taken.has(d.id)).map((device) => ({ label: device.label, device }))];
}

// Which AI tools use this, and does it work? One card for each, and the steps to add another.
export function Connections({ me, onChange }: { me: Me; onChange: () => void }) {
  const hash = useLocation().hash.slice(1);
  const [data, setData] = useState<ConnectionsData | null>(null);
  const [keys, setKeys] = useState<HookKey[]>([]);
  const [devices, setDevices] = useState<LibDevice[]>([]);
  const [failed, setFailed] = useState("");
  const { say, setError } = useMessages();
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState("");
  const [shown, setShown] = useState("");                                                    // the connection whose steps the open row shows
  const [made, setMade] = useState<SetUp | null>(null);
  const library = me.features.includes("library");
  const load = useCallback(() => Promise.all([
    api.get<ConnectionsData>("/connections"), api.get<{ keys: HookKey[] }>("/claude-code/keys"),
    library ? api.get<{ devices: LibDevice[] }>("/devices") : { devices: [] },
  ]).then(([c, k, d]) => { setData(c); setKeys(k.keys); setDevices(d.devices); setFailed(""); }, (e: Error) => setFailed(e.message)), [library]);
  useEffect(() => { void load(); }, [load]);

  // The page notices by itself when a tool connects or reads: often while a set-up is open, once a minute otherwise.
  const none = !!data && !data.connections.length && !keys.length && !devices.length;
  const waiting = adding || none || !!data?.connections.some(isFresh);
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

  const remove = async (paths: string[]) => {
    try { let m = ""; for (const p of paths) m = (await api.del<{ message: string }>(p)).message; if (made && paths.some((p) => p.endsWith(`/${made.id ?? made.device}`))) setMade(null); await load(); say({ text: m, focus: true }); onChange(); } catch (e) { setError((e as Error).message); await load(); }
  };
  const times = toolTimes(data?.connections ?? []), computers = pair(keys, devices);
  const setTimesOf = toolTimes(computers.map((c) => ({ id: computerId(c), name: computerName(c), since: (c.key ?? c.device!).created_at })), "set up");
  const unread = data?.connections.find((c) => !c.last_read && !c.untracked)?.id;             // the newest one: only its steps are open
  /** The commands for a computer show in its row, whichever button made them. */
  const showMade = (m: SetUp) => { setMade(m); setAdding(true); setOpen("claude-code"); };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[28px] font-semibold tracking-tight">AI tools</h1>
        {data && !none && !adding ? <Button variant="primary" onClick={add}><Plus size={16} aria-hidden />Add an AI tool</Button> : null}
      </div>
      {failed ? <div className="mt-4"><LoadError message={failed} retry={() => void load()} /></div> : null}
      {data?.no_more ? <p className="mt-4 text-sm text-graphite">{data.no_more} {me.features.includes("plan") ? <Link to="/billing#plans" className="inline-flex min-h-11 items-center text-iris underline sm:min-h-0">See plans</Link> : null}</p> : null}

      <Section id="tools" title="Connected">
        {!data ? (failed ? null : <div aria-busy className="h-28 rounded-lg bg-sheet" />) : none
          ? <p className="text-sm text-graphite">None yet. Pick one below. This page tells you when it works.</p>
          : <ul className="space-y-3">
            {data.connections.map((c) => <ToolCard key={c.id} c={c} data={data} when={times.get(c.id)} replaced={data.connections.some((x) => x.name === c.name && x.since > c.since)} steps={c.id !== shown} first={c.id === unread} reload={load} remove={remove} />)}
            {computers.map((c) => <ComputerCard key={computerId(c)} c={c} when={setTimesOf.get(computerId(c))} me={me} data={data} open={!!made && computerId(c) === (made.id ?? made.device)}
              elsewhere={devices.some((d) => d.id !== c.device?.id && d.label === c.label)} onMade={showMade} reload={load} remove={remove} />)}</ul>}
      </Section>

      {data && (adding || none) ? (
        <Section id="add" title="Add an AI tool">
          <AddTool data={data} computers={computers} me={me} open={open} setOpen={(id) => { setOpen(id); setAdding(true); }} reload={load} made={made} setMade={setMade} onShow={setShown} />
        </Section>) : null}
    </div>
  );
}

const computerId = (c: Computer) => (c.key ?? c.device!).id;
const computerName = (c: Computer) => (c.key ? `Claude Code on ${c.label}` : `Chats from ${c.label}`);

/** `label`: the name with what tells it from another one, for buttons and screen readers. */
const Card = ({ icon, name, label, small, status, children, actions }: { icon: ReactNode; name: string; label: string; small?: string; status: ReactNode; children?: ReactNode; actions: ReactNode }) => (
  <li className="rounded-lg border border-rule bg-sheet p-4" aria-label={label}>
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 gap-3"><span aria-hidden className="mt-0.5 shrink-0 text-graphite">{icon}</span>
        <div className="min-w-0 space-y-1 text-sm"><h3 className="break-words text-[15px] font-medium">{name}{small ? <span className="ml-2 text-[13px] font-normal text-graphite">{small}</span> : null}</h3>{status}</div></div>
      <div className="flex flex-wrap gap-2 pl-[30px] sm:shrink-0 sm:pl-0">{actions}</div>
    </div>{children}</li>);
/** Green when it has read, quiet otherwise. The words say it too. */
const Seen = ({ ok, children }: { ok: boolean; children: ReactNode }) => (
  <p data-dynamic className="flex items-start gap-2"><span aria-hidden className={`mt-[7px] h-2 w-2 shrink-0 rounded-full ${ok ? "bg-k-status" : "bg-rule"}`} /><span>{children}</span></p>);

/** `when`: only for a name used more than once. `steps`: false while the open row shows them. `first`: its steps are open. */
function ToolCard({ c, data, when, replaced, steps, first, reload, remove }: { c: Connection; data: ConnectionsData; when?: string; replaced: boolean; steps: boolean; first: boolean; reload: () => Promise<void>; remove: (p: string[]) => Promise<void> }) {
  const [change, setChange] = useState(false);
  const [said, setSaid] = useState("");
  const path = `/connections/${encodeURIComponent(c.id)}`;
  const label = when ? `${c.name}, ${when}` : c.name, never = !c.last_read && !c.untracked, stale = never && replaced;
  const small = [c.site && c.site !== c.name ? c.site : "", when ?? ""].filter(Boolean).join(", ");
  return (
    <Card icon={<Plug size={18} />} name={c.name} label={label} small={small} status={<>
      <Seen ok={!!c.last_read}>{c.last_read ? `Read your context ${ago(c.last_read)}` : c.untracked ? "Connected. The next time it reads your context, you see it here." : stale ? "Never read your context. Probably replaced by the newer one." : "Connected, but hasn't read your context yet"}</Seen>
      <p className="text-graphite">{c.granted.length ? `Uses ${placeList(c.granted)}` : "Can't use anything any more. Press Change to choose."}</p>
      {c.granted.length && !c.saves_to ? <p className="text-danger">Has nowhere to save new things. Press Change to choose.</p>
        : c.saves_to && c.saves_to !== "ask" && isShared(c.saves_to) ? <p className="text-graphite">Saves new things in {placeName(c.saves_to)}, where its members see them</p> : null}
      <p role="status" className="font-medium empty:hidden">{said}</p>
    </>} actions={<>
      <Button onClick={() => setChange(true)} aria-label={`Change what ${label} can use`}>Change</Button>
      <Confirm title={`Disconnect ${label}?`} action="Disconnect" onConfirm={() => remove([path])}
        body={<p>{c.name} can't read or save your context any more. What it saved stays. You can connect it again later.</p>}
        trigger={<Button aria-label={`Disconnect ${label}`}>Disconnect</Button>} /></>}>
      {never && !stale && steps ? (
        <details open={(first && isFresh(c)) || undefined} className="mt-3 border-t border-rule pt-1">
          <More className="text-sm font-medium">Two steps to make it work</More>
          <div className="pt-2"><Finish tool={toolFor(c.family)} name={c.name} c={c} useLine={data.useLine} url={data.mcpUrl} /></div>
        </details>) : !never ? (
        <details className="mt-3 border-t border-rule pt-1">
          <More className="text-sm font-medium">Use it in every chat</More>
          <div className="space-y-2 pt-2 text-sm"><p>{toolFor(c.family).line}</p><Value>{data.useLine}</Value><CopyButton value={data.useLine} label="Copy line" /></div>
        </details>) : null}
      {change ? <ChangeSheet name={label} data={data} spaces={c.granted} saves={c.saves_to} onClose={() => setChange(false)}
        save={async (spaces, saves_to) => { await api.patch(path, { spaces, saves_to }); await reload(); setSaid(saved(c.name, c.granted, spaces, data)); }} /> : null}
    </Card>
  );
}

/** True for what was added and for what was taken away. */
function saved(name: string, before: string[], now: string[], data: ConnectionsData) {
  const more = data.spaces.filter((s) => now.includes(s.path) && !covers(before, s)).map((s) => s.path);
  return more.length ? `Saved. ${name} can use ${placeList(more)} now.` : "Saved.";
}

/** `open`: its commands are on the page. `elsewhere`: another card already keeps chats under this name. */
function ComputerCard({ c, when, me, data, open, elsewhere, onMade, reload, remove }: { c: Computer; when?: string; me: Me; data: ConnectionsData; open: boolean; elsewhere: boolean; onMade: (m: SetUp) => void;
  reload: () => Promise<void>; remove: (p: string[]) => Promise<void> }) {
  const [change, setChange] = useState(false), [chats, setChats] = useState(false);
  const [said, setSaid] = useState("");
  const [error, setError] = useState("");
  const { key, device } = c, name = computerName(c), label = when ? `${name}, ${when}` : name;
  const homeless = !!device && !device.spaces.length, unfinished = !open && !homeless && ((key && !key.last_used) || (device && !device.last_seen));
  const renew = async () => { setError(""); try { const m = await renewComputer(c); await reload(); onMade(m); } catch (e) { setError((e as Error).message); } };
  const paths = [...(key ? [`/claude-code/keys/${encodeURIComponent(key.id)}`] : []), ...(device ? [`/devices/${encodeURIComponent(device.id)}`] : [])];
  return (
    <Card icon={<Laptop size={18} />} name={name} label={label} small={when} status={<>
      {key ? <><Seen ok={!!key.last_used}>{key.last_used ? `Read your context ${ago(key.last_used)}` : "Hasn't read your context yet"}</Seen>
        <p className="text-graphite">{key.spaces.length ? `Uses ${placeList(key.spaces)}` : "Can't use anything any more. Press Change to choose."}</p></> : null}
      {homeless ? <p className="text-danger">Can't keep your chats any more: their space is gone. <button type="button" onClick={() => setChats(true)} className="inline-flex min-h-11 items-center underline sm:min-h-0">Choose another</button></p>
        : device ? <p data-dynamic className="text-graphite">Keeps your chats in {placeList(device.spaces)}. {device.last_seen ? `Last sent ${ago(device.last_seen)}.` : "Nothing sent yet."}</p>
        : me.features.includes("library") && !elsewhere ? <p className="text-graphite">Doesn't keep your chats. <button type="button" onClick={() => setChats(true)} className="inline-flex min-h-11 items-center text-iris underline sm:min-h-0">Keep them</button></p> : null}
      {unfinished ? <p>Not finished? <button type="button" onClick={renew} aria-label={`Get a new command for ${label}`} className="inline-flex min-h-11 items-center text-iris underline sm:min-h-0">Get a new command</button></p> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <p role="status" className="font-medium empty:hidden">{said}</p>
    </>} actions={<>
      {key ? <Button onClick={() => setChange(true)} aria-label={`Change what ${label} can use`}>Change</Button> : null}
      <Confirm title={`Remove ${label}?`} action="Remove" onConfirm={() => remove(paths)}
        body={<ul className="list-disc space-y-1 pl-5">{key ? <li>Claude Code there no longer starts with your context.</li> : null}{device ? <li>It stops sending chats. The ones you have stay.</li> : null}
          <li>To use it again, set it up again.</li></ul>}
        trigger={<Button aria-label={`Remove ${label}`}>Remove</Button>} /></>}>
      {change && key ? <ChangeSheet name={label} data={data} spaces={key.spaces} onClose={() => setChange(false)}
        save={async (spaces) => { await api.patch(paths[0], { spaces }); await reload(); setSaid("Saved. It counts from the next session."); }} /> : null}
      {chats ? <ChatsSheet c={c} data={data} onClose={() => setChats(false)} onMade={async (m) => { await reload(); setChats(false); onMade(m); }} /> : null}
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
        <SpacePicker spaces={data.spaces} value={ticked} onChange={(v) => { setTicked(v); setError(""); }} tool={name} legend="Tick what it can use" saves={saves !== undefined} />
        {saves === undefined || !ticked.length ? null : <SavePlace choices={choices} value={value} onChange={(v) => { setPlace(v); setError(""); }} invalid={!!error && !value} />}
        {error ? <Notice tone="error">{error}</Notice> : null}
        <div className="flex gap-2"><Button variant="primary" type="submit" disabled={busy}>Save</Button><Button type="button" onClick={onClose}>Cancel</Button></div>
      </form>
    </Sheet>
  );
}

function ChatsSheet({ c, data, onClose, onMade }: { c: Computer; data: ConnectionsData; onClose: () => void; onMade: (m: SetUp) => Promise<void> }) {
  const [space, setSpace] = useState("~");
  const [error, setError] = useState("");
  const places = data.spaces.filter((s) => s.writable).map((s) => s.path);
  const go = async () => {
    setError("");
    try {
      const m = await setUpComputer(c.label, { chats: space, computer: c.key?.id });
      if (c.device) await api.del(`/devices/${encodeURIComponent(c.device.id)}`);                    // it had lost its space
      await onMade(m);
    } catch (e) { setError((e as Error).message); }
  };
  return (
    <Sheet open onOpenChange={(o) => { if (!o) onClose(); }} title={`Keep the chats from ${c.label}`}>
        <div className="space-y-4 text-sm"><p>{NOTE_KEEP}</p>
          {places.length > 1 ? <ChatSpace value={space} onChange={setSpace} spaces={places} /> : null}
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Button variant="primary" onClick={go}>Keep my chats</Button></div>
    </Sheet>
  );
}
