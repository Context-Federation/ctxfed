import { Check, ChevronRight, Copy, ExternalLink, Share2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, type Connection, type ConnectionsData, type HookKey, type LibDevice, type Me } from "../api";
import { isShared, More, placeList, placeName, SpacePicker } from "./SpacePicker";
import { Button, inputCls, Notice } from "./ui";

// How to connect each AI tool: one list, one action per step.
//
// The menus belong to other apps and move. Checked on 22 December 2026 in their public help, not inside the apps:
// - Claude: support.claude.com/en/articles/11175166 (custom connectors), claude.com/docs/connectors/building/directory-vs-custom
//   (the link that opens the dialog filled in), support.claude.com/en/articles/10185728 (instructions for every chat).
// - ChatGPT: help.openai.com/en/articles/12584461 (custom MCP servers: it lists Business, Enterprise and Edu, in a browser), help.openai.com/en/articles/8096356 (custom instructions).
// - Codex: `codex mcp add` and `codex mcp login`, learn.chatgpt.com/docs/extend/mcp.
// - Cursor: cursor.com/docs/mcp/install-links. Where its settings show the sign-in wasn't confirmed, so the step says what to look for.

const NAME = "context-federation";
export const QUESTION = "What does Context Federation know about me?";
export const WAIT_MS = 2 * 60_000;
const HOUR = 3_600_000;
/** Connected in the last hour, and nothing has come of it yet: its steps go on where the person left. */
export const isFresh = (c: Connection) => !c.last_read && !c.untracked && Date.now() - Date.parse(c.since) < HOUR;

// ---- small parts -----------------------------------------------------------------------------------------------------

/** Copies `value`. When a browser refuses, the text to select is above it; or, when it is `unseen`, it is shown now. */
export function CopyButton({ value, label, primary = false, unseen = false }: { value: string; label: string; primary?: boolean; unseen?: boolean }) {
  const [state, setState] = useState<"" | "copied" | "failed">("");
  const copy = () => navigator.clipboard.writeText(value).then(() => { setState("copied"); setTimeout(() => setState(""), 2500); }, () => setState("failed"));
  return <>
    <Button type="button" variant={primary ? "primary" : "quiet"} onClick={copy}>{state === "copied" ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}{state === "copied" ? "Copied" : label}</Button>
    <span className={state === "failed" ? "block text-[13px] text-graphite" : "sr-only"} role="status">{state === "copied" ? "Copied" : state === "failed" ? `Your browser didn't allow it. Select the text ${unseen ? "below" : "above"} and copy it.` : ""}</span>
    {unseen && state === "failed" ? <Value>{value}</Value> : null}
  </>;
}
export const Value = ({ children, code = false }: { children: string; code?: boolean }) => (
  <p className={`select-all whitespace-pre-wrap rounded-md bg-paper px-3 py-2 text-[13px] leading-relaxed [overflow-wrap:anywhere] ${code ? "font-mono" : ""}`}>{children}</p>);
export const OpenLink = ({ href, children, primary = false }: { href: string; children: ReactNode; primary?: boolean }) => (
  <a href={href} {...(href.startsWith("http") ? { target: "_blank", rel: "noreferrer" } : {})} className={`inline-flex min-h-11 items-center gap-2 rounded-md px-4 text-sm font-medium sm:min-h-9 ${primary ? "bg-iris text-white dark:text-paper" : "border border-rule bg-sheet hover:border-graphite"}`}>
    {children}<ExternalLink size={15} aria-hidden /><span className="sr-only"> (opens in another window)</span></a>);

function Step({ n, title, done = false, children }: { n: number; title: ReactNode; done?: boolean; children?: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span aria-hidden className={`mt-px inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[13px] font-medium ${done ? "bg-k-status text-white dark:text-paper" : "bg-iris-soft text-iris"}`}>{done ? <Check size={14} /> : n}</span>
      <div className="min-w-0 flex-1 space-y-2"><p className="pt-0.5">{title}</p>{children}</div>
    </li>);
}

// ---- the tools -------------------------------------------------------------------------------------------------------

export type ToolId = "claude" | "chatgpt" | "claude-code" | "codex" | "cursor" | "other";
interface Tool {
  id: ToolId; name: string; about: string;
  /** It runs on a computer: from a phone the first step is to go there. */
  computer?: boolean;
  /** Who can't do this at all, said before the first step. */
  first?: ReactNode;
  /** What to do until this app has pressed Allow. */
  connect: (url: string) => { title: ReactNode; action?: ReactNode }[];
  /** Where the line goes that makes it use the context in every chat. */
  line: ReactNode;
  /** Where to ask the question. */
  ask?: { title: ReactNode; href: string; label: string };
  notes?: (url: string) => ReactNode[];
}
const enc = encodeURIComponent;
const allow = <>Press <b>Allow</b> when Context Federation asks. You choose there what it can use.</>;

export const TOOLS: Tool[] = [
  { id: "claude", name: "Claude", about: "In a browser. Then it works in the phone and desktop apps too.",
    connect: (url) => [
      { title: <>Open Claude. The address is filled in for you: press <b>Continue</b>, choose <b>OAuth</b> if it asks how to sign in, then press <b>Add</b>.</>,
        action: <OpenLink primary href={`https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${enc("Context Federation")}&connectorUrl=${enc(url)}`}>Open Claude</OpenLink> },
      { title: <>Press <b>Connect</b> next to Context Federation, then <b>Allow</b> on the page that opens.</> },
    ],
    line: <>Paste this line in Claude so it uses your context in every chat: <b>Settings</b>, <b>Your Claude</b> (or <b>Account</b>), <b>Instructions</b>.</>,
    ask: { title: <>Check it: open a new chat in Claude and ask this. If Claude asks to use Context Federation, allow it.</>, href: "https://claude.ai/new", label: "Open Claude" },
    notes: (url) => [
      <>Nothing filled in? In Claude: <b>Customize</b>, <b>Connectors</b>, <b>Add</b>, <b>Add custom connector</b>, and paste this address: <span className="mt-1 block select-all [overflow-wrap:anywhere]">{url}</span><span className="mt-2 block"><CopyButton value={url} label="Copy address" /></span></>,
      <>Claude's free plan allows one custom connector.</>,
      <>On Claude Team or Enterprise an owner adds it first, under Organization settings, Connectors. Then you press Connect.</>] },
  { id: "chatgpt", name: "ChatGPT", about: "Needs ChatGPT Business, Enterprise or Edu, in a browser.",
    first: <>On ChatGPT Free, Plus or Pro? OpenAI doesn't list this for them.</>,
    connect: (url) => [
      { title: "Copy this address.", action: <><Value>{url}</Value><CopyButton value={url} label="Copy address" primary /></> },
      { title: <>Open ChatGPT's plugins. Press <b>+</b>, then <b>Add custom MCP server</b>.</>, action: <OpenLink href="https://chatgpt.com/plugins">Open ChatGPT</OpenLink> },
      { title: <>Name it Context Federation, paste the address under <b>Server URL</b>, choose <b>OAuth</b>, tick <b>I understand and want to continue</b>, and press <b>Create as a plugin</b>.</> },
      { title: <>Install it, and press <b>Allow</b> when Context Federation asks.</> },
    ],
    line: <>Paste this line in ChatGPT so it uses your context in every chat: <b>Settings</b>, <b>Personalization</b>, <b>Custom instructions</b>.</>,
    ask: { title: <>Check it: in a new chat, type <b>@</b>, choose Context Federation and ask this.</>, href: "https://chatgpt.com/", label: "Open ChatGPT" },
    notes: () => [<>On Business, Enterprise and Edu an admin may have to add it first.</>] },
  { id: "claude-code", name: "Claude Code", about: "On your computer. Can also keep your chats.", computer: true, connect: () => [],
    line: <>Add this line to <code>~/.claude/CLAUDE.md</code>. A computer set up under Add an AI tool doesn't need it.</>,
    ask: undefined },
  { id: "codex", name: "Codex", about: "On your computer.", computer: true,
    connect: (url) => [
      { title: "Run this in a terminal.", action: <><Value code>{`codex mcp add ${NAME} --url ${url}`}</Value><CopyButton value={`codex mcp add ${NAME} --url ${url}`} label="Copy command" primary /></> },
      { title: <>Then this one. It opens your browser: press <b>Allow</b>.</>, action: <><Value code>{`codex mcp login ${NAME}`}</Value><CopyButton value={`codex mcp login ${NAME}`} label="Copy command" /></> },
    ],
    line: <>Add this line to <code>~/.codex/AGENTS.md</code> so it uses your context in every session.</> },
  { id: "cursor", name: "Cursor", about: "On your computer.", computer: true,
    connect: (url) => [
      { title: <>Open Cursor from here and press <b>Install</b>.</>, action: <OpenLink primary href={`cursor://anysphere.cursor-deeplink/mcp/install?name=${NAME}&config=${enc(btoa(JSON.stringify({ url })))}`}>Open Cursor</OpenLink> },
      { title: <>In Cursor's settings, find {NAME} in the list of MCP servers and sign in. Press <b>Allow</b> on the page that opens.</> },
    ],
    line: <>Paste this line in Cursor's settings, under <b>Rules</b>, so it uses your context in every chat.</>,
    notes: (url) => [<>Nothing opens? Put this in <code>~/.cursor/mcp.json</code>: <span className="select-all font-mono [overflow-wrap:anywhere]">{JSON.stringify({ mcpServers: { [NAME]: { url } } })}</span></>] },
  { id: "other", name: "Another tool", about: "Any app that can add an MCP server or a custom connector.",
    connect: (url) => [
      { title: "Copy this address.", action: <><Value>{url}</Value><CopyButton value={url} label="Copy address" primary /></> },
      { title: <>In the tool's settings, look for <b>MCP</b>, <b>connectors</b> or <b>add server</b>, and paste it.</> },
      { title: allow },
    ],
    line: <>Paste this line in the tool's own instructions, if it has them, so it uses your context every time.</> },
];
export const toolFor = (family: Connection["family"]) => TOOLS.find((t) => t.id === family)!;

// ---- after Allow: the line, a question, and proof ----------------------------------------------------------------------

/** The line that makes a tool use the context in every chat, and the question that shows it can. Here and on Home. */
export const TwoSteps = ({ tool, useLine, from = 1, before, primary = true }: { tool: Tool; useLine: string; from?: number; before?: ReactNode; primary?: boolean }) => (
  <ol className="space-y-5 text-sm">{before}
    <Step n={from} title={tool.line}><Value>{useLine}</Value><CopyButton value={useLine} label="Copy line" primary={primary} /></Step>
    <Step n={from + 1} title={tool.ask?.title ?? "Check it: ask this in a new chat."}><Value>{QUESTION}</Value>
      <span className="flex flex-wrap gap-2"><CopyButton value={QUESTION} label="Copy question" />{tool.ask ? <OpenLink href={tool.ask.href}>{tool.ask.label}</OpenLink> : null}</span></Step>
  </ol>);

/** What is left once a tool is connected. It ends by itself when the tool has read the context: nothing to tick off. */
export function Finish({ tool, name, c, useLine, from = 1, before, url }: { tool: Tool; name: string; c?: Connection; useLine: string; from?: number; before?: ReactNode; url: string }) {
  const [late, setLate] = useState(false);
  const waiting = !!c && !c.last_read;
  useEffect(() => { if (!waiting) return; const t = setTimeout(() => setLate(true), WAIT_MS); return () => clearTimeout(t); }, [waiting]);
  if (c?.last_read) return <Works name={name} />;
  return <>
    <TwoSteps tool={tool} useLine={useLine} from={from} before={before} primary={!!c} />
    <div role="status" className="mt-5 text-sm">{waiting ? <p className="flex items-center gap-3 text-graphite"><Dot />Waiting for {name} to read your context…</p>
      : <p className="flex items-center gap-3 text-graphite"><Dot />Waiting for {name} to connect…</p>}
      {waiting && late ? <p className="mt-2">Still nothing? Start a new chat and ask for Context Federation by name.</p> : null}</div>
    {waiting && late && tool.connect(url).length ? <details className="mt-1 text-sm"><More>If you removed it in {tool.id === "other" ? "the tool" : tool.name}, add it again</More>
      <ol className="space-y-5 pt-2">{tool.connect(url).map((s, i) => <Step key={i} n={i + 1} title={s.title}>{s.action}</Step>)}</ol></details> : null}
  </>;
}
export const Dot = () => <span aria-hidden className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-iris motion-reduce:animate-none" />;
export const Works = ({ name }: { name: string }) => (
  <p role="status" className="flex items-start gap-3 rounded-md bg-k-status/10 px-3 py-3 text-sm font-medium"><Check size={18} aria-hidden className="mt-px shrink-0 text-k-status" />It works. {name} read your context just now.</p>);

// ---- without connecting, and from a phone --------------------------------------------------------------------------------

/** What a connected tool would read, to paste by hand. Only from Personal, and only when there is something to copy. */
function CopyBrief({ why, shared, always = false }: { why: ReactNode; shared: boolean; always?: boolean }) {
  // Fetched before the button is pressed: Safari only lets a page copy right after the tap.
  const [text, setText] = useState("");
  useEffect(() => { let live = true; api.get<{ markdown: string }>("/brief?paste=1").then((r) => { if (live) setText(r.markdown); }, () => { /* an extra: the steps work without it */ }); return () => { live = false; }; }, []);
  if (!text) return always ? <p className="text-sm">{why}</p> : null;
  return (
    <div className="space-y-2 text-sm"><p>{why} Paste what your AI tools read at the start of a chat. It won't update by itself.{shared ? " It has only what's in Personal." : ""}</p>
      <CopyButton value={text} label="Copy what your AI tools read" unseen /></div>);
}

const wide = typeof matchMedia === "undefined" ? null : matchMedia("(min-width:1024px), (hover:hover) and (pointer:fine)");
const useComputer = () => useSyncExternalStore((f) => { wide?.addEventListener("change", f); return () => wide?.removeEventListener("change", f); }, () => wide?.matches ?? true);

function SendSteps({ anchor, primary = false }: { anchor: string; primary?: boolean }) {
  const [sent, setSent] = useState("");
  const url = `${location.origin}/app/connections#${anchor}`;
  const send = async () => {
    try {
      if (navigator.share) await navigator.share({ title: "Connect an AI tool to Context Federation", url });
      else { await navigator.clipboard.writeText(url); setSent("Link copied. Send it to yourself and open it on your computer."); }
    } catch (e) { if ((e as Error).name !== "AbortError") setSent(`Open this address on your computer: ${url}`); }
  };
  return <><Button type="button" variant={primary ? "primary" : "quiet"} onClick={send}><Share2 size={16} aria-hidden />Send these steps to my computer</Button>
    <p role="status" className="text-[13px] text-graphite [overflow-wrap:anywhere] empty:hidden">{sent}</p></>;
}

/** On a phone, the steps for a tool that runs on a computer start with the way there. */
function OnComputer({ tool, children }: { tool: Tool; children: ReactNode }) {
  const [anyway, setAnyway] = useState(false), here = useComputer();
  if (!tool.computer || here || anyway) return <>{children}</>;
  return (
    <div className="space-y-3 text-sm"><p>You do this on your computer.</p><SendSteps anchor={tool.id} primary />
      <button type="button" onClick={() => setAnyway(true)} className="flex min-h-11 items-center text-iris underline">Show the steps here anyway</button></div>);
}

// ---- the list ----------------------------------------------------------------------------------------------------------

interface AddProps { data: ConnectionsData; computers: Computer[]; me: Me; open: string; setOpen: (id: string) => void; reload: () => Promise<void>;
  /** A computer's set-up, kept by the page: its keys are only shown once, so closing the row must not lose them. */
  made: SetUp | null; setMade: (m: SetUp | null) => void;
  /** Says which connection the open steps are about, so that its card doesn't show them too. */
  onShow: (id: string) => void }

export function AddTool(p: AddProps) {
  const { data, open, setOpen, made } = p;
  return (
    <div className="divide-y divide-rule rounded-lg border border-rule bg-sheet">{TOOLS.map((t) => (
      <details key={t.id} id={t.id} open={open === t.id} className="group scroll-mt-6 px-4"
        onToggle={(e) => { const is = (e.target as HTMLDetailsElement).open; if (e.target !== e.currentTarget) return; if (is) setOpen(t.id); else if (open === t.id) setOpen(""); }}>
        <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-3 py-2 [&::-webkit-details-marker]:hidden">
          <span><span className="block font-medium">{t.name}</span><span className="block text-[13px] text-graphite">{t.about}</span></span>
          <ChevronRight size={18} aria-hidden className="shrink-0 text-graphite transition-transform group-open:rotate-90" /></summary>
        {open === t.id ? <div className="pb-5 pt-2">{t.id !== "claude-code" ? <Steps tool={t} data={data} onShow={p.onShow} />
          : made ? <MadeComputer {...p} made={made} /> : <OnComputer tool={t}><SetUpComputer {...p} /></OnComputer>}</div> : null}
      </details>))}
    </div>
  );
}

function Steps({ tool, data, onShow }: { tool: Tool; data: ConnectionsData; onShow: (id: string) => void }) {
  // The connection these steps make, or made: after a reload they go on with the one from just now, not from the start.
  const known = useRef(new Set(data.connections.filter((c) => !(isFresh(c) && c.family === tool.id)).map((c) => c.id)));
  const [, another] = useState(0);
  const c = data.connections.find((x) => !known.current.has(x.id) && (tool.id === "other" || x.family === tool.id || x.family === "other"));
  useEffect(() => { onShow(c?.id ?? ""); return () => onShow(""); }, [c?.id, onShow]);
  const name = c?.name ?? (tool.id === "other" ? "it" : tool.name);
  const have = !c && tool.id !== "other" && data.connections.some((x) => x.family === tool.id);
  const steps = tool.connect(data.mcpUrl), shared = data.spaces.some((s) => isShared(s.path));
  const before = c ? <Step n={1} done title={<b>{name} is connected.</b>} /> : steps.map((s, i) => <Step key={i} n={i + 1} title={s.title}>{s.action}</Step>);
  const all = <>
    {have ? <p className="mb-5 text-sm text-graphite">{tool.name} is connected already. These steps add another account.</p> : null}
    {tool.first && !c ? <div className="mb-6 rounded-md bg-paper p-3 text-sm"><CopyBrief why={tool.first} shared={shared} always /></div> : null}
    <Finish tool={tool} name={name} c={c} useLine={data.useLine} url={data.mcpUrl} before={before} from={c ? 2 : steps.length + 1} />
    {c && tool.id !== "other" ? <button type="button" onClick={() => { data.connections.forEach((x) => known.current.add(x.id)); another((n) => n + 1); }} className="mt-3 flex min-h-11 items-center text-sm text-iris underline">Connect another {tool.name} account</button> : null}
    {c ? null : <Help notes={tool.notes?.(data.mcpUrl) ?? []}>
      {tool.first || tool.id === "codex" ? null : <CopyBrief why="Can't connect it?" shared={shared} />}
      <div className="space-y-2 lg:hidden"><SendSteps anchor={tool.id} /></div></Help>}
  </>;
  return c ? all : <OnComputer tool={tool}>{all}</OnComputer>;
}

/** Under a list: what differs by plan or place. */
const Help = ({ notes, children }: { notes: ReactNode[]; children?: ReactNode }) => (
  <div className="mt-5 space-y-3 border-t border-rule pt-4 text-[13px] text-graphite [&_b]:font-medium">{notes.map((n, i) => <p key={i}>{n}</p>)}{children}</div>);

// ---- Claude Code, and keeping the chats on that computer ------------------------------------------------------------------

/** What `ctxfed` runs to keep the chats of a computer. The server's own answers bring the commands with the address. */
const KEEP = ["ctxfed sessions enable claude-code --archives", "ctxfed sessions watch"];
const NOTE_KEEP = "Claude Code deletes its chats after about 30 days. This keeps them for you, with passwords and keys taken out before anything is sent.";

/** One computer: its Claude Code key, and its chats key when they were set up together. */
export interface Computer { label: string; key?: HookKey; device?: LibDevice }
const neverUsed = (c: Computer) => !c.key?.last_used && !c.device?.last_seen;
const MINE = "My computer";

export interface SetUp { label: string; id?: string; device?: string; steps: { command: string; keys: { ask: string; key: string }[] }; note?: string }

/** One command for one computer: the context, the chats, or both. It asks for one key for each. */
export async function setUpComputer(label: string, want: { spaces?: string[]; chats?: string; computer?: string; renew?: string }): Promise<SetUp> {
  const line: string[] = [], keys: { ask: string; key: string }[] = [];
  let id = want.computer, device: string | undefined;
  if (want.spaces || want.renew) {
    const r = await (want.renew ? api.post<{ id: string; key: string; command: string }>(`/claude-code/keys/${encodeURIComponent(want.renew)}/renew`)
      : api.post<{ id: string; key: string; command: string }>("/claude-code/keys", { label, spaces: want.spaces }));
    id = r.id; line.push(...r.command.split("\n")); keys.push({ ask: "Claude Code key", key: r.key });
  }
  if (want.chats) {
    const r = await api.post<{ id: string; key: string; command: string }>("/devices", { label, spaces: [want.chats], computer: id });
    device = r.id; if (!line.length) line.push("npm install -g ctxfed");
    line.push(r.command.replace(/^npx -y /, ""), ...KEEP); keys.push({ ask: "device key", key: r.key });
  }
  // One line, so that a pasted second command can't end up as the answer to the first one's question.
  return { label, id: line.some((l) => l.includes("connect claude-code")) ? id : undefined, device, steps: { command: line.join(" && "), keys } };
}
const drop = (what: "claude-code/keys" | "devices", id: string) => api.del(`/${what}/${encodeURIComponent(id)}`);
/** A set-up that wasn't finished: new keys for what never worked, in place of the old ones. */
export async function renewComputer(c: Computer): Promise<SetUp> {
  const old = c.device && !c.device.last_seen ? c.device : undefined;
  const made = await setUpComputer(c.label, { renew: c.key && !c.key.last_used ? c.key.id : undefined, computer: c.key?.id, chats: old ? old.spaces[0] ?? "~" : undefined });
  if (old) await drop("devices", old.id);
  return made;
}

function ComputerSteps({ made, more }: { made: SetUp; more?: ReactNode }) {
  const { command, keys } = made.steps, chats = command.includes("sessions watch");
  return (
    <ol className="space-y-5 text-sm">
      <Step n={1} title="On that computer, open a terminal and run this. It needs Node.js 22.13 or later."><Value code>{command}</Value><CopyButton value={command} label="Copy command" primary /></Step>
      {keys.map((k, i) => <Step key={k.ask} n={i + 2} title={<>When it asks for the {k.ask}, paste this. It is only shown now.</>}><Value code>{k.key}</Value><CopyButton value={k.key} label={keys.length > 1 ? `Copy the ${k.ask}` : "Copy key"} /></Step>)}
      {chats ? <Step n={keys.length + 2} title={<>Leave that window open: it sends new chats every 10 minutes. To start it again later, run <code>{KEEP[1]}</code>.</>} /> : null}
      {more}
    </ol>);
}

/** What to run on the computer that was just named, until it works. */
function MadeComputer({ data, computers, made, setMade }: AddProps & { made: SetUp }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus({ preventScroll: true }); document.getElementById("claude-code")?.scrollIntoView(); }, [made]);
  const k = computers.find((x) => x.key?.id === made.id)?.key;
  const signedIn = !!k && data.connections.some((c) => c.family === "claude-code" && c.since >= k.created_at);
  const keep = made.steps.command.includes("sessions watch"), n = made.steps.keys.length + (keep ? 3 : 2);
  return <>
    <h3 ref={title} tabIndex={-1} className="mb-4 font-medium outline-none">{/^My computer( \d+)?$/.test(made.label) ? "Now on that computer" : `Now on ${made.label}`}</h3>
    {made.note ? <p className="mb-4 text-sm text-graphite">{made.note}</p> : null}
    <ComputerSteps made={made} more={made.id ? <>
      <Step n={n} done={signedIn} title={<>In Claude Code, type this, choose {NAME} and sign in. Press <b>Allow</b> on the page that opens.</>}><Value code>/mcp</Value></Step>
      <Step n={n + 1} done={!!k?.last_used} title="Start a new session. It begins with your context." /></> : null} />
    {made.id ? <div role="status" className="mt-5 text-sm">{k?.last_used ? <Works name={`Claude Code on ${made.label}`} /> : <p className="flex items-center gap-3 text-graphite"><Dot />Waiting for Claude Code to read your context…</p>}</div> : null}
    <button type="button" onClick={() => setMade(null)} className="mt-3 flex min-h-11 items-center text-sm text-iris underline">Set up another computer</button>
    <Help notes={[...(keep ? [CHATS_TOO] : []), <>In Windows PowerShell, run the commands between the <code>&amp;&amp;</code> one at a time.</>,
      ...(made.id ? [<>Only want Claude Code to look things up when you ask? This is enough: <span className="select-all font-mono [overflow-wrap:anywhere]">claude mcp add --transport http --scope user {NAME} {data.mcpUrl}</span></>] : [])]} />
  </>;
}

function SetUpComputer({ data, computers, me, reload, setMade }: AddProps) {
  const library = me.features.includes("library");
  const [label, setLabel] = useState("");
  const [spaces, setSpaces] = useState(["~"]);
  const [context, setContext] = useState(true);
  const [chats, setChats] = useState(false);
  const [chatSpace, setChatSpace] = useState("~");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (!context && !chats) { setError("Tick what to set up on this computer."); return; }
    if (context && !spaces.length) { setError("Choose at least one space."); return; }
    setBusy(true); setError("");
    try {
      // Without a name: "My computer", then "My computer 2". A set-up with this name that was never finished is replaced.
      let name = label.trim();
      const using = (n: string) => computers.some((c) => c.label === n && !neverUsed(c));
      if (!name) { name = MINE; for (let n = 2; using(name); n++) name = `${MINE} ${n}`; }
      const old = computers.filter((c) => c.label === name && neverUsed(c));
      const made = await setUpComputer(name, { spaces: context ? spaces : undefined, chats: chats ? chatSpace : undefined });
      for (const c of old) { if (c.key) await drop("claude-code/keys", c.key.id); if (c.device) await drop("devices", c.device.id); }
      await reload();
      setMade({ ...made, note: old.length ? `This replaces the set-up of ${name} that wasn't finished. Its old command no longer works.` : undefined });
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  const others = data.spaces.length > 1, writable = data.spaces.filter((s) => s.writable);
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); void go(); }} className="space-y-5 text-sm">
      <div><label htmlFor="cc-label" className="font-medium">Name this computer</label>
        <input id="cc-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="e.g. Work laptop" autoComplete="off" className={`mt-2 ${inputCls}`} /></div>
      {library ? <Tick checked={context} onChange={setContext} title="Start Claude Code with my context">Every session starts with it, and what fits comes along with each message.</Tick>
        : <p className="text-graphite">Every session starts with your context, and what fits comes along with each message.</p>}
      {context && others ? <details className={library ? "!mt-0 pl-7" : ""}><More>It can use {placeList(spaces) || "nothing yet"}. Change</More>
        <div className="mt-2"><SpacePicker spaces={data.spaces} value={spaces} onChange={setSpaces} tool="Claude Code" /></div></details> : null}
      {library ? <div className="!mt-2"><Tick checked={chats} onChange={setChats} title="Keep my chats from this computer">{NOTE_KEEP}</Tick>
        {chats && writable.length > 1 ? <div className="pl-8"><ChatSpace value={chatSpace} onChange={setChatSpace} spaces={writable.map((s) => s.path)} /></div> : null}</div> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button variant="primary" type="submit" disabled={busy}>Set up this computer</Button>
    </form>
  );
}

const CHATS_TOO = <>Also use Codex or Gemini CLI there? Run <code>ctxfed sessions enable codex</code> or <code>ctxfed sessions enable gemini-cli</code> in a second window to keep those chats too.</>;
const Tick = ({ checked, onChange, title, children }: { checked: boolean; onChange: (v: boolean) => void; title: string; children: ReactNode }) => (
  <label className="flex min-h-11 cursor-pointer items-start gap-3 py-2"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]" />
    <span><span className="font-medium">{title}</span><span className="block text-[13px] text-graphite">{children}</span></span></label>);

export function ChatSpace({ value, onChange, spaces }: { value: string; onChange: (v: string) => void; spaces: string[] }) {
  return (
    <div><label htmlFor="chat-space" className="font-medium">Keep them in</label>
      <select id="chat-space" value={value} onChange={(e) => onChange(e.target.value)} className={`mt-1 ${inputCls}`}>{spaces.map((p) => <option key={p} value={p}>{placeName(p)}</option>)}</select>
      {value.startsWith("~") ? null : <p className="mt-1 text-[13px] text-danger">Members of {value} can read your chats there.</p>}</div>);
}
export { NOTE_KEEP };
