// Shared skills (the Shared Skills spec): what's shared in your spaces, each skill's versions and files, and the
// review of a proposed version with its diff, permission changes and warnings first.
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, type SkillDetail, type SkillListItem, type SkillReview } from "../api";
import { Button, Confirm, LoadError, Notice, spaceName } from "../components/ui";
import { Back } from "../components/Nav";
import { useMessages } from "../components/Messages";

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export const WARNING_TEXT: Record<string, string> = {
  contains_scripts: "Contains scripts",
  permission_change: "Changes permissions",
  invisible_characters: "Hidden characters",
  binary_files: "Binary files",
  network_fetch: "Downloads and runs code",
  encoded_payload: "Long encoded text",
};
const warningName = (c: string) => WARNING_TEXT[c] ?? c;

export function Skills() {
  const [skills, setSkills] = useState<SkillListItem[] | null>(null);
  const [failed, setFailed] = useState("");
  const load = () => { setFailed(""); api.skills().then((r) => setSkills(r.skills), (e: Error) => setFailed(e.message)); };
  useEffect(load, []);
  return (
    <div>
      <Back to="/context">Context</Back>
      <h1 className="text-[28px] font-semibold tracking-tight">Skills</h1>
      <p className="mt-1 max-w-[60ch] text-graphite">Instructions your AI tools load when a task calls for them (SKILL.md folders). Nobody gets a version before an owner of its space accepted it.</p>
      {failed ? <div className="mt-4"><LoadError message={failed} retry={load} /></div> : null}
      {skills && !skills.length ? <div className="mt-8 border-y border-rule py-10 text-center">
        <p className="font-medium">No skills yet.</p>
        <p className="mx-auto mt-1 max-w-[52ch] text-sm text-graphite">Ask an AI tool to share a skill with save_skill, or run <code className="font-mono text-[13px]">ctxfed skills push &lt;folder&gt; --space &lt;space&gt;</code>. Then <code className="font-mono text-[13px]">ctxfed skills sync</code> puts accepted skills in every tool's skills folder.</p>
      </div> : null}
      {skills?.length ? <ul className="mt-6 divide-y divide-rule rounded-md border border-rule bg-sheet">{skills.map((s) => (
        <li key={s.id} className="px-5 py-4">
          <Link to={`/skills/${s.id}`} className="font-mono text-[15px] font-semibold text-ink hover:underline">{s.name}</Link>
          <p className="mt-1 text-[15px] leading-snug">{s.description}</p>
          <p className="mt-1 text-[13px] text-graphite">
            {spaceName(s.space)} · {s.confirmed ? `v${s.confirmed.version}, accepted by ${s.confirmed.by}` : "not accepted yet"}
            {s.pending.length ? <> · <Link className="font-medium text-iris hover:underline" to={`/skills/${s.id}/versions/${s.pending[s.pending.length - 1].version}`}>{s.pending.length} waiting for an answer</Link></> : null}
          </p>
        </li>))}</ul> : null}
    </div>
  );
}

export function SkillPage() {
  const { id = "" } = useParams();
  const nav = useNavigate();
  const [d, setD] = useState<SkillDetail | null>(null);
  const [open, setOpen] = useState("SKILL.md");
  const { setNotice, setError } = useMessages();
  const [failed, setFailed] = useState("");
  const load = () => { setFailed(""); api.skill(id).then(setD, (e: Error) => setFailed(e.message)); };
  useEffect(load, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  const act = async (f: () => Promise<unknown>, done: string) => { setError(""); try { await f(); setNotice(done); nav("/skills"); } catch (e) { setError((e as Error).message); } };
  if (failed && !d) return <LoadError message={failed} retry={load} />;
  if (!d) return <p aria-busy className="text-graphite">Loading…</p>;
  const file = d.files.find((f) => f.path === open) ?? d.files[0];
  const pending = d.versions.filter((v) => v.state === "proposed");
  return (
    <div>
      <p className="text-[13px] text-graphite"><Link to="/skills" className="hover:underline">Skills</Link> · {spaceName(d.skill.space)}</p>
      <h1 className="mt-1 font-mono text-[26px] font-semibold tracking-tight">{d.skill.name}</h1>
      <p className="mt-1 max-w-[65ch] text-graphite">{d.skill.description}</p>
      {pending.length ? <div className="mt-5 rounded-md border border-rule bg-sheet px-5 py-4">
        <p className="font-medium">{pending.length === 1 ? "A new version is waiting for an answer" : `${pending.length} versions are waiting for an answer`}</p>
        <ul className="mt-2 flex flex-col gap-2">{pending.map((v) => (
          <li key={v.version} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <Link to={`/skills/${d.skill.id}/versions/${v.version}`} className="inline-flex min-h-11 items-center rounded-md bg-iris px-4 font-medium text-white dark:text-paper sm:min-h-9">See changes in v{v.version}</Link>
            <span className="text-graphite">from {v.by}, {day(v.at)}{v.warnings.length ? ` · ${[...new Set(v.warnings)].map(warningName).join(", ")}` : ""}</span>
          </li>))}</ul>
      </div> : null}
      <h2 className="mt-8 text-[17px] font-semibold">{d.shown.state === "confirmed" ? `Version ${d.shown.version}, as shared` : `Version ${d.shown.version}, not accepted yet`}</h2>
      <div className="mt-3 flex flex-wrap gap-2" role="tablist" aria-label="Files">
        {d.files.map((f) => <button key={f.path} role="tab" aria-selected={f.path === file.path} onClick={() => setOpen(f.path)}
          className={`min-h-11 rounded-md border px-3 font-mono text-[13px] sm:min-h-8 ${f.path === file.path ? "border-iris bg-iris-soft text-ink" : "border-rule bg-sheet text-graphite hover:text-ink"}`}>{f.path}{f.executable ? " (script)" : ""}</button>)}
      </div>
      <div role="tabpanel" tabIndex={0} aria-label={file.path} className="mt-3 overflow-x-auto rounded-md border border-rule bg-sheet">
        {file.text !== null ? <pre className="whitespace-pre-wrap break-words p-4 font-mono text-[13px] leading-relaxed">{file.text}</pre>
          : <p className="p-4 text-sm text-graphite">{file.media_type}, {file.bytes.toLocaleString()} bytes. Not shown here.</p>}
      </div>
      <h2 className="mt-8 text-[17px] font-semibold">History</h2>
      <ul className="mt-2 divide-y divide-rule border-y border-rule text-sm">{d.versions.map((v) => (
        <li key={v.version} className="flex flex-wrap items-baseline justify-between gap-2 py-3">
          <span><span className="font-medium">v{v.version}</span> <span className="text-graphite">{v.state === "confirmed" ? "shared now" : v.state === "proposed" ? "waiting for an answer" : v.state === "superseded" ? "replaced" : "dismissed"} · from {v.by}, {day(v.at)}{v.confirmed_by ? ` · accepted by ${v.confirmed_by.by}` : ""}</span>
            {v.note ? <span className="block text-graphite">{v.note}</span> : null}</span>
          {v.state === "proposed" ? <Link to={`/skills/${d.skill.id}/versions/${v.version}`} className="inline-flex min-h-11 items-center text-iris hover:underline sm:min-h-0">See changes</Link> : null}
        </li>))}</ul>
      {d.skill.writable ? <div className="mt-8 flex flex-wrap gap-2">
        <Confirm title={`Stop sharing ${d.skill.name}?`} action="Stop sharing" onConfirm={() => act(() => api.post(`/skills/${encodeURIComponent(d.skill.id)}/end`), `Stopped sharing ${d.skill.name}.`)}
          body={<p>AI tools stop getting it, and the next sync removes untouched copies from everyone's skill folders. Its history is kept.</p>} trigger={<Button>Stop sharing…</Button>} />
        <Confirm title={`Delete ${d.skill.name}?`} action="Delete skill" onConfirm={() => act(() => api.del(`/skills/${encodeURIComponent(d.skill.id)}`), `Deleted ${d.skill.name}.`)}
          body={<p>The skill and every version of it are deleted. This can't be undone.</p>} trigger={<Button variant="plain" className="text-danger">Delete…</Button>} />
      </div> : null}
    </div>
  );
}

export function SkillReviewPage({ onChange }: { onChange: () => void }) {
  const { id = "", version = "" } = useParams();
  const nav = useNavigate();
  const [r, setR] = useState<SkillReview | null>(null);
  const { setNotice, setError } = useMessages();
  const [failed, setFailed] = useState("");
  const load = () => { setFailed(""); api.skillVersion(id, Number(version)).then(setR, (e: Error) => setFailed(e.message)); };
  useEffect(load, [id, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const decide = async (action: "confirm" | "reject") => {
    setError("");
    try { await api.post(`/skills/${encodeURIComponent(id)}/versions/${Number(version)}`, { action }); setNotice(action === "confirm" ? r!.skill.space.startsWith("~") ? "Accepted. Your AI tools can use it." : `Accepted. Everyone in ${spaceName(r!.skill.space)} can use this version.` : "Dismissed."); onChange(); nav(action === "confirm" ? `/skills/${id}` : "/"); }
    catch (e) { setError((e as Error).message); }
  };
  if (failed && !r) return <LoadError message={failed} retry={load} />;
  if (!r) return <p aria-busy className="text-graphite">Loading…</p>;
  const perms = r.frontmatter.filter((f) => f.permission), other = r.frontmatter.filter((f) => !f.permission);
  const changed = r.files.filter((f) => f.status !== "unchanged"), same = r.files.filter((f) => f.status === "unchanged");
  const waiting = r.version.state === "proposed";
  return (
    <div>
      <p className="text-[13px] text-graphite"><Link to="/skills" className="hover:underline">Skills</Link> · <Link to={`/skills/${r.skill.id}`} className="hover:underline">{r.skill.name}</Link></p>
      <h1 className="mt-1 text-[26px] font-semibold tracking-tight">Changes in <span className="font-mono">{r.skill.name}</span> v{r.version.version}</h1>
      <p className="mt-1 text-graphite">From {r.version.by}, {day(r.version.created_at)}, in {spaceName(r.skill.space)}. {r.against ? `Compared with v${r.against.version}, the version shared now.` : "A new skill: everything is new."}</p>
      {r.version.note ? <p className="mt-2 max-w-[65ch] font-serif text-[17px]">"{r.version.note}"</p> : null}
      <div className="mt-4 flex flex-col gap-2" aria-live="polite">
        {r.stale_base ? <Notice>This was written against v{r.version.base_version}, but v{r.against!.version} was accepted since. This compares with v{r.against!.version}, so check nothing from it is lost.</Notice> : null}
        {!waiting ? <Notice>This version isn't waiting any more: it was {r.version.state === "confirmed" ? "accepted" : r.version.state === "superseded" ? "replaced" : "dismissed"}.</Notice> : null}
      </div>

      {perms.length ? <section className="mt-6 rounded-md border border-danger/40 bg-danger/5 px-5 py-4" aria-labelledby="perm-h">
        <h2 id="perm-h" className="font-semibold text-danger">Permission changes</h2>
        <p className="mt-1 text-sm text-graphite">These let the agent use tools or run commands without asking each time.</p>
        <dl className="mt-2 text-sm">{perms.map((f) => <div key={f.key} className="mt-1"><dt className="font-mono font-medium">{f.key}</dt>
          <dd className="font-mono text-[13px]">{f.old !== null ? <span className="line-through text-graphite">{f.old}</span> : null}{f.old !== null && f.new !== null ? " → " : ""}{f.new ?? "(removed)"}</dd></div>)}</dl>
      </section> : null}

      {r.warnings.length ? <section className="mt-6" aria-labelledby="warn-h">
        <h2 id="warn-h" className="text-[17px] font-semibold">Check these</h2>
        <ul className="mt-2 flex flex-col gap-1 text-sm">{r.warnings.map((w, i) => (
          <li key={i}><span className="font-medium">{warningName(w.code)}</span>{w.path ? <span className="font-mono text-[13px] text-graphite"> {w.path}{w.line ? `:${w.line}` : ""}</span> : null}: {w.message}</li>))}</ul>
      </section> : null}

      {other.length ? <section className="mt-6" aria-labelledby="fm-h">
        <h2 id="fm-h" className="text-[17px] font-semibold">Name, description and settings</h2>
        <dl className="mt-2 text-sm">{other.map((f) => <div key={f.key} className="mt-1"><dt className="font-mono font-medium">{f.key}</dt>
          <dd>{f.old !== null ? <span className="text-graphite line-through">{f.old}</span> : null}{f.old !== null ? <br /> : null}{f.new ?? <span className="text-graphite">(removed)</span>}</dd></div>)}</dl>
      </section> : null}

      <section className="mt-6" aria-labelledby="files-h">
        <h2 id="files-h" className="text-[17px] font-semibold">Files</h2>
        <ul className="mt-2 flex flex-col gap-4">{changed.map((f) => (
          <li key={f.path} className="overflow-hidden rounded-md border border-rule bg-sheet">
            <p className="flex flex-wrap items-baseline gap-x-2 border-b border-rule px-4 py-2 text-sm"><span className="font-mono font-medium">{f.path}</span>
              <span className="text-graphite">{f.status}{f.executable ? ", a script" : ""}</span></p>
            {f.binary ? <p className="px-4 py-3 text-sm text-graphite">Binary: {f.old ? `${f.old.bytes.toLocaleString()} bytes (${f.old.sha256.slice(0, 12)})` : "none"} → {f.new ? `${f.new.bytes.toLocaleString()} bytes (${f.new.sha256.slice(0, 12)})` : "removed"}</p>
              : f.too_large ? <p className="px-4 py-3 text-sm text-graphite">Too many changes to show line by line.</p>
              : <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={`Changes in ${f.path}`}><pre className="py-2 font-mono text-[12.5px] leading-[1.55]">{(f.hunks ?? []).map((h, i) => (
                  <div key={i}>{i > 0 ? <div className="px-4 text-graphite">⋯</div> : null}{h.lines.map((l, j) => (
                    <div key={j} className={`px-4 ${l.op === "+" ? "bg-k-status/10" : l.op === "-" ? "bg-danger/10" : ""}`}><span aria-hidden className="select-none text-graphite">{l.op === " " ? " " : l.op} </span>
                      <span className="sr-only">{l.op === "+" ? "added: " : l.op === "-" ? "removed: " : ""}</span>{l.text || " "}</div>))}</div>))}</pre></div>}
          </li>))}</ul>
        {same.length ? <p className="mt-3 text-sm text-graphite">Unchanged: <span className="font-mono text-[13px]">{same.map((f) => f.path).join(", ")}</span></p> : null}
      </section>

      {waiting ? (r.can_confirm ? <div className="mt-8 flex flex-wrap gap-2 border-t border-rule pt-6">
        <Button variant="primary" onClick={() => decide("confirm")}>Accept</Button>
        <Confirm title={`Dismiss v${r.version.version}?`} action="Dismiss" onConfirm={() => decide("reject")}
          body={<p>{r.against ? `v${r.against.version} stays the shared version.` : "The skill is deleted, since nothing else of it is shared or waiting."}</p>} trigger={<Button>Dismiss</Button>} />
      </div> : <p className="mt-8 border-t border-rule pt-6 text-sm text-graphite">Only an owner of {spaceName(r.skill.space)} can answer.</p>) : null}
    </div>
  );
}
