import { Check, ChevronRight, Copy, ExternalLink, Share2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type Connection, type ConnectionsData, type HookKey, type Me } from "../api";
import { placeList, placeName, SpacePicker } from "./SpacePicker";
import { Button, inputCls, Notice } from "./ui";

// How to connect each AI tool: one list, one action per step.
//
// The menus belong to other apps and move. Checked on 22 December 2026 in their public help, not inside the apps:
// - Claude: support.claude.com/en/articles/11175166 (custom connectors), claude.com/docs/connectors/building/directory-vs-custom
//   (the link that opens the dialog filled in), support.claude.com/en/articles/10185728 (instructions for every chat).
// - ChatGPT: help.openai.com/en/articles/12584461 (custom MCP servers), help.openai.com/en/articles/8096356 (custom instructions).
// - Codex: `codex mcp add` and `codex mcp login`, learn.chatgpt.com/docs/extend/mcp.
// - Cursor: cursor.com/docs/mcp/install-links. Where its settings show the sign-in wasn't confirmed, so the step says what to look for.

const NAME = "context-federation";
const QUESTION = "What does Context Federation know about me?";
const WAIT_MS = 2 * 60_000;

// ---- small parts -----------------------------------------------------------------------------------------------------

/** Copies `value`. The text itself is on the page too, for when a browser refuses. */
export function CopyButton({ value, label, primary = false }: { value: string; label: string; primary?: boolean }) {
  const [state, setState] = useState<"" | "copied" | "failed">("");
  const copy = () => navigator.clipboard.writeText(value).then(() => { setState("copied"); setTimeout(() => setState(""), 2500); }, () => setState("failed"));
  return <>
    <Button type="button" variant={primary ? "primary" : "quiet"} onClick={copy}>{state === "copied" ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}{state === "copied" ? "Copied" : label}</Button>
    <span className={state === "failed" ? "block text-[13px] text-graphite" : "sr-only"} role="status">{state === "copied" ? "Copied" : state === "failed" ? "Your browser didn't allow it. Select the text above and copy it." : ""}</span>
  </>;
}
const Value = ({ children, code = false }: { children: string; code?: boolean }) => (
  <p className={`select-all whitespace-pre-wrap rounded-md bg-paper px-3 py-2 text-[13px] leading-relaxed [overflow-wrap:anywhere] ${code ? "font-mono" : ""}`}>{children}</p>);
const OpenLink = ({ href, children, primary = false }: { href: string; children: ReactNode; primary?: boolean }) => (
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
      { title: <>Open Claude. The address is filled in for you: press <b>Continue</b>, then <b>Add</b>.</>,
        action: <OpenLink primary href={`https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${enc("Context Federation")}&connectorUrl=${enc(url)}`}>Open Claude</OpenLink> },
      { title: <>Press <b>Connect</b> next to Context Federation, then <b>Allow</b> on the page that opens.</> },
    ],
    line: <>Paste this line in Claude so it uses your context in every chat: your initials, <b>Settings</b>, <b>Your Claude</b>, <b>Instructions</b>.</>,
    ask: { title: <>Check it: open a new chat in Claude and ask this. If Claude asks to use Context Federation, allow it.</>, href: "https://claude.ai/new", label: "Open Claude" },
    notes: (url) => [
      <>Nothing filled in? In Claude: <b>Customize</b>, <b>Connectors</b>, <b>Add</b>, <b>Add custom connector</b>, and paste <span className="select-all [overflow-wrap:anywhere]">{url}</span></>,
      <>Claude's free plan allows one custom connector.</>,
      <>On Claude Team or Enterprise an owner adds it first, under Organization settings, Connectors. Then you press Connect.</>] },
  { id: "chatgpt", name: "ChatGPT", about: "In a browser, not in the phone app.",
    connect: (url) => [
      { title: "Copy this address.", action: <><Value>{url}</Value><CopyButton value={url} label="Copy address" primary /></> },
      { title: <>Open ChatGPT's plugins. Press <b>+</b>, then <b>Add custom MCP server</b>.</>, action: <OpenLink href="https://chatgpt.com/plugins">Open ChatGPT</OpenLink> },
      { title: <>Name it Context Federation, paste the address under <b>Server URL</b>, choose <b>OAuth</b>, tick <b>I understand and want to continue</b>, and press <b>Create as a plugin</b>.</> },
      { title: <>Install it, and press <b>Allow</b> when Context Federation asks.</> },
    ],
    line: <>Paste this line in ChatGPT so it uses your context in every chat: <b>Settings</b>, <b>Personalization</b>, <b>Custom instructions</b>.</>,
    ask: { title: <>Check it: in a new chat, type <b>@</b>, choose Context Federation and ask this.</>, href: "https://chatgpt.com/", label: "Open ChatGPT" },
    notes: () => [<>OpenAI offers this on Business, Enterprise and Edu, where an admin may have to add it. If you don't see it, use copy and paste.</>] },
  { id: "claude-code", name: "Claude Code", about: "On your computer. Can also keep your chats.", connect: () => [],
    line: <>Add this line to <code>~/.claude/CLAUDE.md</code>, or set up this computer below: then it isn't needed.</>,
    ask: undefined },
  { id: "codex", name: "Codex", about: "On your computer.",
    connect: (url) => [
      { title: "Run this in a terminal.", action: <><Value code>{`codex mcp add ${NAME} --url ${url}`}</Value><CopyButton value={`codex mcp add ${NAME} --url ${url}`} label="Copy command" primary /></> },
      { title: <>Then this one. It opens your browser: press <b>Allow</b>.</>, action: <><Value code>{`codex mcp login ${NAME}`}</Value><CopyButton value={`codex mcp login ${NAME}`} label="Copy command" /></> },
    ],
    line: <>Add this line to <code>~/.codex/AGENTS.md</code> so it uses your context in every session.</> },
  { id: "cursor", name: "Cursor", about: "On your computer.",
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

/** What is left once a tool is connected. It ends by itself when the tool has read the context: nothing to tick off. */
export function Finish({ tool, name, c, useLine, from = 1, before, again }: { tool: Tool; name: string; c?: Connection; useLine: string; from?: number; before?: ReactNode; again?: ReactNode }) {
  const [late, setLate] = useState(false);
  const waiting = !!c && !c.last_read;
  useEffect(() => { if (!waiting) return; const t = setTimeout(() => setLate(true), WAIT_MS); return () => clearTimeout(t); }, [waiting]);
  if (c?.last_read) return <Works name={name} />;
  return <>
    <ol className="space-y-5 text-sm">{before}
      <Step n={from} title={tool.line}><Value>{useLine}</Value><CopyButton value={useLine} label="Copy line" primary={!before} /></Step>
      <Step n={from + 1} title={tool.ask?.title ?? <>Check it: ask {name} this.</>}><Value>{QUESTION}</Value>
        <span className="flex flex-wrap gap-2"><CopyButton value={QUESTION} label="Copy question" />{tool.ask ? <OpenLink href={tool.ask.href}>{tool.ask.label}</OpenLink> : null}</span></Step>
    </ol>
    <div role="status" className="mt-5 text-sm">{waiting ? <p className="flex items-center gap-3 text-graphite"><Dot />Waiting for {name} to read your context…</p>
      : <p className="flex items-center gap-3 text-graphite"><Dot />This page notices when {name} is connected.</p>}
      {waiting && late ? <p className="mt-2">Nothing yet? {again ?? "Ask it the question in a new chat."}</p> : null}</div>
  </>;
}
const Dot = () => <span aria-hidden className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-iris motion-reduce:animate-none" />;
export const Works = ({ name }: { name: string }) => (
  <p role="status" className="flex items-start gap-3 rounded-md bg-k-status/10 px-3 py-3 text-sm font-medium"><Check size={18} aria-hidden className="mt-px shrink-0 text-k-status" />It works. {name} read your context just now.</p>);

// ---- the list ----------------------------------------------------------------------------------------------------------

export function AddTool({ data, keys, me, open, setOpen, reload }: { data: ConnectionsData; keys: HookKey[]; me: Me; open: string; setOpen: (id: string) => void; reload: () => Promise<void> }) {
  return (
    <div className="divide-y divide-rule rounded-lg border border-rule bg-sheet">{TOOLS.map((t) => (
      <details key={t.id} id={t.id} open={open === t.id} className="group scroll-mt-6 px-4"
        onToggle={(e) => { const is = (e.target as HTMLDetailsElement).open; if (e.target !== e.currentTarget) return; if (is) setOpen(t.id); else if (open === t.id) setOpen(""); }}>
        <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-3 py-2 [&::-webkit-details-marker]:hidden">
          <span><span className="block font-medium">{t.name}</span><span className="block text-[13px] text-graphite">{t.about}</span></span>
          <ChevronRight size={18} aria-hidden className="shrink-0 text-graphite transition-transform group-open:rotate-90" /></summary>
        {open === t.id ? <div className="pb-5 pt-2">{t.id === "claude-code" ? <SetUpComputer data={data} keys={keys} me={me} reload={reload} /> : <Steps tool={t} data={data} />}</div> : null}
      </details>))}
    </div>
  );
}

function Steps({ tool, data }: { tool: Tool; data: ConnectionsData }) {
  // Connected before this list was opened doesn't count: we wait for the one these steps make.
  const known = useRef(new Set(data.connections.map((c) => c.id)));
  const [again, setAgain] = useState(false);
  const c = data.connections.find((x) => !known.current.has(x.id) && (tool.id === "other" || x.family === tool.id || x.family === "other"));
  const name = c?.name ?? (tool.id === "other" ? "it" : tool.name);
  const steps = tool.connect(data.mcpUrl);
  const folded = !!c && !again;
  const before = folded ? <Step n={1} done title={<b>{name} is connected.</b>} /> : steps.map((s, i) => <Step key={i} n={i + 1} title={s.title}>{s.action}</Step>);
  return <>
    <Finish tool={tool} name={name} c={c} useLine={data.useLine} before={before} from={folded ? 2 : steps.length + 1}
      again={<button type="button" onClick={() => setAgain(true)} className="inline-flex min-h-11 items-center text-iris underline sm:min-h-0">See all the steps again</button>} />
    {c?.last_read ? null : <Help notes={folded ? [] : tool.notes?.(data.mcpUrl) ?? []} anchor={tool.id} />}
  </>;
}

/** Under every list: what differs by plan or place, the way from a phone to a computer, and the route without any menu. */
function Help({ notes, anchor, menus = true, send: sendable = true }: { notes: ReactNode[]; anchor: string; menus?: boolean; send?: boolean }) {
  const [sent, setSent] = useState("");
  const url = `${location.origin}/app/connections#${anchor}`;
  const send = async () => {
    try {
      if (navigator.share) await navigator.share({ title: "Connect an AI tool to Context Federation", url });
      else { await navigator.clipboard.writeText(url); setSent("Link copied. Send it to yourself and open it on your computer."); }
    } catch (e) { if ((e as Error).name !== "AbortError") setSent(`Open this address on your computer: ${url}`); }
  };
  return (
    <div className="mt-5 space-y-2 border-t border-rule pt-4 text-[13px] text-graphite [&_b]:font-medium">
      {notes.map((n, i) => <p key={i}>{n}</p>)}
      {menus ? <p>Can't find a menu? <Link to="/settings#import" className="inline-flex min-h-11 items-center text-iris underline sm:min-h-0">Use copy and paste instead</Link></p> : null}
      {sendable ? <p className="lg:hidden">On a phone? <button type="button" onClick={send} className="inline-flex min-h-11 items-center gap-1.5 text-iris underline sm:min-h-0"><Share2 size={14} aria-hidden />Send these steps to my computer</button></p> : null}
      <p role="status" className="[overflow-wrap:anywhere]">{sent}</p>
    </div>);
}

// ---- Claude Code, and keeping the chats on that computer ------------------------------------------------------------------

/** What `ctxfed` runs to keep the chats of a computer. The server's own answers bring the commands with the address. */
const KEEP = ["ctxfed sessions enable claude-code --archives", "ctxfed sessions watch"];
const NOTE_KEEP = "Claude Code deletes its chats after about 30 days. This keeps them for you, with passwords and keys taken out before anything is sent.";

export interface SetUp { label: string; id?: string; steps: { command: string; keys: { ask: string; key: string }[] } }

/** One command for one computer: the context, the chats, or both. It asks for one key for each. */
export async function setUpComputer(label: string, want: { spaces?: string[]; chats?: string }): Promise<SetUp> {
  const line: string[] = [], keys: { ask: string; key: string }[] = [];
  let id: string | undefined;
  if (want.spaces) {
    const r = await api.post<{ id: string; key: string; command: string }>("/claude-code/keys", { label, spaces: want.spaces });
    id = r.id; line.push(...r.command.split("\n")); keys.push({ ask: "Claude Code key", key: r.key });
  }
  if (want.chats) {
    const r = await api.post<{ key: string; command: string }>("/devices", { label, spaces: [want.chats] });
    line.push(...(want.spaces ? [r.command.replace(/^npx -y /, ""), ...KEEP] : ["npm install -g ctxfed", r.command.replace(/^npx -y /, ""), ...KEEP])); keys.push({ ask: "device key", key: r.key });
  }
  // One line, so that a pasted second command can't end up as the answer to the first one's question.
  return { label, id, steps: { command: line.join(" && "), keys } };
}

export function ComputerSteps({ made, more }: { made: SetUp; more?: ReactNode }) {
  const { command, keys } = made.steps, chats = command.includes("sessions watch");
  return (
    <ol className="space-y-5 text-sm">
      <Step n={1} title={<>On {made.label}, open a terminal and run this. It needs Node.js 22.13 or later.</>}><Value code>{command}</Value><CopyButton value={command} label="Copy command" primary /></Step>
      {keys.map((k, i) => <Step key={k.ask} n={i + 2} title={<>When it asks for the {k.ask}, paste this. It is only shown now.</>}><Value code>{k.key}</Value><CopyButton value={k.key} label={keys.length > 1 ? `Copy the ${k.ask}` : "Copy key"} /></Step>)}
      {chats ? <Step n={keys.length + 2} title={<>Leave that window open: it sends new chats every 10 minutes. To start it again later, run <code>{KEEP[1]}</code>.</>} /> : null}
      {more}
    </ol>);
}

function SetUpComputer({ data, keys, me, reload }: { data: ConnectionsData; keys: HookKey[]; me: Me; reload: () => Promise<void> }) {
  const library = me.features.includes("library");
  const [label, setLabel] = useState("");
  const [spaces, setSpaces] = useState(["~"]);
  const [context, setContext] = useState(true);
  const [chats, setChats] = useState(false);
  const [chatSpace, setChatSpace] = useState("~");
  const [made, setMade] = useState<SetUp | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const known = useRef(new Set(data.connections.map((c) => c.id)));
  const go = async () => {
    if (!context && !chats) { setError("Tick what to set up on this computer."); return; }
    if (context && !spaces.length) { setError("Choose at least one space."); return; }
    setBusy(true); setError("");
    try { setMade(await setUpComputer(label.trim() || "My computer", { spaces: context ? spaces : undefined, chats: chats ? chatSpace : undefined })); await reload(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  if (made && !made.id) return <><ComputerSteps made={made} /><Help notes={[CHATS_TOO]} anchor="claude-code" menus={false} send={false} /></>;
  if (made) {
    const k = keys.find((x) => x.id === made.id), signedIn = data.connections.some((c) => c.family === "claude-code" && !known.current.has(c.id));
    const keep = made.steps.command.includes("sessions watch"), n = made.steps.keys.length + (keep ? 3 : 2);
    return <>
      <ComputerSteps made={made} more={<>
        <Step n={n} done={signedIn} title={<>In Claude Code, type this, choose {NAME} and sign in. Press <b>Allow</b> on the page that opens.</>}><Value code>/mcp</Value></Step>
        <Step n={n + 1} done={!!k?.last_used} title="Start a new session. It begins with your context." /></>} />
      <div role="status" className="mt-5 text-sm">{k?.last_used ? <Works name={`Claude Code on ${made.label}`} /> : <p className="flex items-center gap-3 text-graphite"><Dot />Waiting for Claude Code to read your context…</p>}</div>
      <Help notes={[...(keep ? [CHATS_TOO] : []), <>In Windows PowerShell, run the commands between the <code>&amp;&amp;</code> one at a time.</>, <>Only want Claude Code to look things up when you ask? This is enough: <span className="select-all font-mono [overflow-wrap:anywhere]">claude mcp add --transport http --scope user {NAME} {data.mcpUrl}</span></>]} anchor="claude-code" menus={false} send={false} />
    </>;
  }
  const others = data.spaces.length > 1, writable = data.spaces.filter((s) => s.writable);
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); void go(); }} className="space-y-5 text-sm">
      <div><label htmlFor="cc-label" className="font-medium">Name this computer</label>
        <input id="cc-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="e.g. Work laptop" autoComplete="off" className={`mt-2 ${inputCls}`} /></div>
      {library ? <Tick checked={context} onChange={setContext} title="Start Claude Code with my context">Every session starts with it, and what fits comes along with each message.</Tick>
        : <p className="text-graphite">Every session starts with your context, and what fits comes along with each message.</p>}
      {context && others ? <details className={library ? "!mt-0 pl-8" : ""}><summary className="flex min-h-11 cursor-pointer items-center text-iris sm:min-h-9">It can use {placeList(spaces) || "nothing yet"}. Change</summary>
        <div className="mt-2"><SpacePicker spaces={data.spaces} value={spaces} onChange={setSpaces} tool="Claude Code" /></div></details> : null}
      {library ? <div className="!mt-2"><Tick checked={chats} onChange={setChats} title="Keep my chats from this computer">{NOTE_KEEP}</Tick>
        {chats && writable.length > 1 ? <ChatSpace value={chatSpace} onChange={setChatSpace} spaces={writable.map((s) => s.path)} /> : null}</div> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button variant="primary" type="submit" disabled={busy}>Set up this computer</Button>
      <div className="lg:hidden"><Help notes={[]} anchor="claude-code" menus={false} /></div>
    </form>
  );
}

const CHATS_TOO = <>Also use Codex or Gemini CLI there? Run <code>ctxfed sessions enable codex</code> or <code>ctxfed sessions enable gemini-cli</code> in a second window to keep those chats too.</>;
const Tick = ({ checked, onChange, title, children }: { checked: boolean; onChange: (v: boolean) => void; title: string; children: ReactNode }) => (
  <label className="flex min-h-11 cursor-pointer items-start gap-3 py-2"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]" />
    <span><span className="font-medium">{title}</span><span className="block text-[13px] text-graphite">{children}</span></span></label>);

export function ChatSpace({ value, onChange, spaces }: { value: string; onChange: (v: string) => void; spaces: string[] }) {
  return (
    <div className="pl-8"><label htmlFor="chat-space" className="font-medium">Keep them in</label>
      <select id="chat-space" value={value} onChange={(e) => onChange(e.target.value)} className={`mt-1 ${inputCls}`}>{spaces.map((p) => <option key={p} value={p}>{placeName(p)}</option>)}</select>
      {value.startsWith("~") ? null : <p className="mt-1 text-[13px] text-danger">Members of {value} can read your chats there.</p>}</div>);
}
export { NOTE_KEEP };
