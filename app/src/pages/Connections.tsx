import type React from "react";
import { useEffect, useState } from "react";
import { api, type Connection, type HookKey, type Me } from "../api";
import { Button, Confirm, CopyField, inputCls, Notice, Section, spaceName } from "../components/ui";

const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export function Connections({ me, onChange }: { me: Me; onChange: () => void }) {
  const [data, setData] = useState<{ mcpUrl: string; useLine: string; connections: Connection[] } | null>(null);
  const [keys, setKeys] = useState<HookKey[] | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string>(() => location.hash.slice(1) || "");
  const load = () => Promise.all([api.get<typeof data>("/connections").then(setData), api.get<{ keys: HookKey[] }>("/claude-code/keys").then((k) => setKeys(k.keys))])
    .catch((e: Error) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const act = async (f: () => Promise<{ message?: string }>) => {
    setError(""); setNotice("");
    try { const r = await f(); if (r.message) setNotice(r.message); await load(); onChange(); } catch (e) { setError((e as Error).message); }
  };

  return (
    <div>
      <h1 className="text-[28px] font-semibold tracking-tight">Connections</h1>
      <p className="mt-1 max-w-[65ch] text-graphite">The AI tools that read and save your context, and how to add more.</p>
      <div className="mt-4" aria-live="polite">{notice ? <Notice>{notice}</Notice> : null}{error ? <Notice tone="error">{error}</Notice> : null}</div>

      <Section id="tools" title="Your AI tools">
        {data === null ? <div aria-busy className="h-16 rounded-md bg-sheet" /> : data.connections.length === 0
          ? <p className="rounded-md border border-rule bg-sheet px-4 py-6 text-sm text-graphite">None yet. Pick an app below: it takes a minute.</p>
          : <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{data.connections.map((c) => (
            <li key={c.id} className="px-4 py-4"><div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="font-medium">{c.name}{c.setup_done ? null : <span className="ml-2 rounded-full bg-iris-soft px-2 py-0.5 text-[12px] font-normal text-iris">One step left</span>}</p>
                <p className="text-[13px] text-graphite">Sees {c.granted.map(spaceName).join(", ")}; saves to {spaceName(c.saves_to)}; since {date(c.since)}{c.site && c.site !== c.name ? `; from ${c.site}` : ""}</p>
              </div>
              <Confirm title={`Disconnect ${c.name}?`} action={`Disconnect ${c.name}`} onConfirm={() => act(() => api.del(`/connections/${encodeURIComponent(c.id)}`))}
                body={<ul className="list-disc space-y-1 pl-5"><li>{c.name} stops reading and saving your context right away.</li><li>What it already saved stays in your context.</li>
                  <li>To use it again, connect it again; you'll choose its spaces once more.</li><li>If you added the "use Context Federation" line to its settings, remove it there too.</li></ul>}
                trigger={<Button>Disconnect…</Button>} />
              </div>
              {c.setup_done ? null : <SetupStep c={c} useLine={data.useLine} act={act} />}
            </li>))}</ul>}
      </Section>

      <Section id="add" title="Add a tool" description="Every app connects to the same address. You sign in here once, and choose which spaces it can see.">
        {data ? <div className="divide-y divide-rule rounded-md border border-rule bg-sheet">
          {[
            { id: "claude", name: "claude.ai", steps: <>
              <li>In claude.ai: Settings, Connectors, <em>Add custom connector</em>. Paste this address:<CopyField id="u1" value={data.mcpUrl} label="Connector address" /></li>
              <li>Sign in here when asked and choose its spaces.</li>
              <li>So Claude saves here instead of its own memory: Settings, Profile, personal preferences. Paste:<CopyField id="l1" value={data.useLine} label="Line for your settings" multiline /></li></> },
            { id: "chatgpt", name: "ChatGPT", steps: <>
              <li>In ChatGPT: Settings, Connectors (developer mode), <em>Create</em>. Paste this address:<CopyField id="u2" value={data.mcpUrl} label="Connector address" /></li>
              <li>Sign in here when asked and choose its spaces.</li>
              <li>Settings, Personalization, Custom instructions. Paste:<CopyField id="l2" value={data.useLine} label="Line for your settings" multiline /></li></> },
            { id: "other", name: "Another app or agent", steps: <>
              <li>Any app that supports MCP connectors (remote, with sign-in) can use this address:<CopyField id="u3" value={data.mcpUrl} label="Connector address" /></li></> },
          ].map((a) => (
            <details key={a.id} open={open === a.id} onToggle={(e) => { if ((e.target as HTMLDetailsElement).open) setOpen(a.id); }} className="group px-4">
              <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between font-medium">{a.name}<span aria-hidden className="text-graphite group-open:rotate-90">›</span></summary>
              <ol className="list-decimal space-y-4 pb-5 pl-5 text-sm">{a.steps}</ol>
            </details>))}
        </div> : null}
      </Section>

      <Section id="claude-code" title="Claude Code" description="Claude Code can also get your brief at the start of every session, relevant memories with each message, and a reminder to save here. That needs a key and one command on your computer.">
        <ClaudeCode me={me} keys={keys} act={act} />
      </Section>
    </div>
  );
}

function ClaudeCode({ me, keys, act }: { me: Me; keys: HookKey[] | null; act: (f: () => Promise<{ message?: string }>) => Promise<void> }) {
  const [label, setLabel] = useState("");
  const [spaces, setSpaces] = useState<string[]>(me.spaces.filter((s) => s.personal).map((s) => s.path));
  const [created, setCreated] = useState<{ key: string; command: string } | null>(null);
  const [error, setError] = useState("");
  const create = async () => {
    setError("");
    try { const r = await api.post<{ key: string; command: string }>("/claude-code/keys", { label, spaces }); setCreated(r); setLabel(""); await act(async () => ({})); }
    catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="space-y-4">
      {created ? (
        <div className="rounded-md border border-iris bg-sheet p-4">
          <p className="font-medium">Your new key. Copy it now: it won't be shown again.</p>
          <p className="mt-1 text-sm text-graphite">Run the command on the computer where you use Claude Code (Node 22.13 or later) and paste the key when it asks. Then, in Claude Code, run <code>/mcp</code> to sign in, and start a new session.</p>
          <CopyField id="cc-cmd" value={created.command} label="Setup command" multiline />
          <CopyField id="cc-key" value={created.key} label="Key" />
          <Button className="mt-3" onClick={() => setCreated(null)}>Done</Button>
        </div>
      ) : (
        <form noValidate onSubmit={(e) => { e.preventDefault(); void create(); }} className="rounded-md border border-rule bg-sheet p-4">
          <label htmlFor="cc-label" className="text-sm font-medium">Name the key after the computer</label>
          <input id="cc-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="e.g. Work laptop" className={`mt-2 ${inputCls}`} />
          <fieldset className="mt-4">
            <legend className="text-sm font-medium">Spaces it can read</legend>
            {me.spaces.map((s) => (
              <label key={s.path} className="flex min-h-10 items-center gap-3 text-sm">
                <input type="checkbox" checked={spaces.includes(s.path)} onChange={(e) => setSpaces(e.target.checked ? [...spaces, s.path] : spaces.filter((x) => x !== s.path))} className="h-4 w-4 accent-[var(--color-iris)]" />
                {spaceName(s.path)}{s.personal ? "" : <span className="text-graphite"> (shared)</span>}
              </label>))}
            <p className="mt-1 text-[13px] text-graphite">Shared spaces can hold rules other members wrote. Tick one only if you want those rules in your Claude Code sessions.</p>
          </fieldset>
          {error ? <div className="mt-3"><Notice tone="error">{error}</Notice></div> : null}
          <Button variant="primary" type="submit" className="mt-4">Create key</Button>
        </form>
      )}
      {keys?.length ? <ul className="divide-y divide-rule rounded-md border border-rule bg-sheet">{keys.map((k) => (
        <li key={k.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
          <div><p className="font-medium">{k.label}</p>
            <p className="text-[13px] text-graphite">Reads {k.spaces.map(spaceName).join(", ")}; created {date(k.created_at)}; {k.last_used ? `last used ${date(k.last_used)}` : "not used yet"}</p></div>
          <Confirm title={`Revoke "${k.label}"?`} action="Revoke key" onConfirm={() => act(() => api.del(`/claude-code/keys/${encodeURIComponent(k.id)}`))}
            body={<ul className="list-disc space-y-1 pl-5"><li>Claude Code on that computer stops getting your brief and context, right away.</li>
              <li>Its MCP connection (signed in with <code>/mcp</code>) is separate: disconnect it above if you want that gone too.</li><li>To set it up again, create a new key.</li></ul>}
            trigger={<Button>Revoke…</Button>} />
        </li>))}</ul> : null}
    </div>
  );
}

const WHERE: Record<Connection["family"], { where: React.ReactNode; why: string }> = {
  claude: { where: <>In claude.ai: <em>Settings, Profile</em>, the box for personal preferences.</>, why: "Without it, Claude often uses its own memory instead of yours here." },
  chatgpt: { where: <>In ChatGPT: <em>Settings, Personalization, Custom instructions</em>.</>, why: "Without it, ChatGPT often uses its own memory instead of yours here." },
  "claude-code": { where: <>In <code>~/.claude/CLAUDE.md</code> on your computer (create it if it isn't there), or set up the hooks under Claude Code below.</>, why: "So every session starts with your brief." },
  other: { where: <>In the app's custom instructions or system prompt, wherever it has one.</>, why: "So it reads your context first and saves here." },
};

function SetupStep({ c, useLine, act }: { c: Connection; useLine: string; act: (f: () => Promise<{ message?: string }>) => Promise<void> }) {
  const w = WHERE[c.family];
  return (
    <div className="mt-3 rounded-md border border-iris/30 bg-iris-soft/60 px-4 py-4 text-sm">
      <p className="font-medium">One more step: tell {c.name} to use your context</p>
      <p className="mt-1 text-graphite">{w.why} Paste this line:</p>
      <CopyField id={`setup-${c.id}`} value={useLine} label={`Line for ${c.name}'s settings`} multiline />
      <p className="mt-2 text-graphite">{w.where}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" onClick={() => act(() => api.post(`/connections/${encodeURIComponent(c.id)}/setup`, { done: true }))}>I've added it</Button>
        <Button variant="plain" className="text-graphite" onClick={() => act(() => api.post(`/connections/${encodeURIComponent(c.id)}/setup`, { done: true }))}>Skip, it's not needed</Button>
      </div>
    </div>
  );
}
