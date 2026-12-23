import { useEffect, useState } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { api, type Me } from "../api";
import { Button, inputCls, list, Notice } from "../components/ui";
import { DownloadFirst, DownloadRow } from "../components/DownloadAll";
import { goes } from "../components/plan";
import { sharing } from "../components/Layout";
import { Back, Row, Rows } from "../components/Nav";

const h1 = "text-[28px] font-semibold tracking-tight";
/** Where the parts of the old one-page Settings went: links to them keep working. */
const OLD: Record<string, string> = { "#import": "/settings/import", "#files": "/settings/import#files", "#delete": "/settings/delete", "#plan": "/billing" };

/** Everything that isn't your context itself: one row each, one page each. */
export function Settings({ me }: { me: Me }) {
  const { hash } = useLocation();
  if (OLD[hash] && (hash !== "#plan" || me.features.includes("plan"))) return <Navigate replace to={OLD[hash]} />;
  return (
    <div>
      <h1 className={h1}>Settings</h1>
      <div className="mt-4 flex items-center justify-between gap-3">
        <p className="min-w-0 text-[15px]"><span className="block truncate font-medium">{me.label}</span>{me.email ? <span className="block truncate text-sm text-graphite">{me.email}</span> : null}</p>
        <form method="post" action="/logout" className="shrink-0"><input type="hidden" name="csrf" value={me.csrf} /><Button type="submit">Sign out</Button></form>
      </div>
      <div className="mt-6 space-y-6">
        <Rows>
          {(me.invitations ?? []).map((i) => <Row key={i.space} to="/spaces" title={`Invitation to ${i.name}`}>From {i.invited_by}</Row>)}
          {sharing(me) ? null : <Row to="/share" title="Share with other people">Create a space for a family, a team or a company</Row>}
          {me.features.includes("plan") ? <Row to="/billing" title="Plan and people">{me.plan}</Row> : null}
          <Row to="/settings/import" title="Bring things in">From ChatGPT, Claude, Gemini or a file</Row>
          <DownloadRow>{downloads(me)}</DownloadRow>
          {me.admin ? <Row to="/admin" title="Admin">The people on this server, and how it is doing</Row> : null}
        </Rows>
        {me.links.length ? <Rows>{me.links.map((l) => <Row key={l.href} href={l.href} title={l.label} />)}</Rows> : null}
        <Rows><Row to="/settings/delete" title="Delete account" danger /></Rows>
      </div>
    </div>
  );
}

/** What the ZIP has, by what this person uses. */
const downloads = (me: Me) => `Your ${list(["memories", ...(me.counts.documents ? ["documents"] : []), ...(me.counts.skills ? ["skills"] : []), ...(me.counts.chats ? ["chats"] : [])])}, in one ZIP file`;

interface Deletion { confirmWord: string; blockers: string[]; lost: { memories: number; documents: number; skills: number } }
/** Its own page: what goes, what stays, and the word to type. */
export function DeleteAccount({ me }: { me: Me }) {
  const [info, setInfo] = useState<Deletion | null>(null);
  const [word, setWord] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  useEffect(() => { api.get<Deletion>("/account/deletion").then(setInfo, (e: Error) => setError(e.message)); }, []);
  const del = async () => {
    setError("");
    try { const r = await api.post<{ message: string }>("/account/delete", { confirm: word }); setDone(r.message); setTimeout(() => { location.href = "/"; }, 2500); }
    catch (e) { setError((e as Error).message); }
  };
  if (done) return <div><h1 className={h1}>Account deleted</h1><div className="mt-4"><Notice>{done}</Notice></div></div>;
  return (
    <div>
      <Back to="/settings">Settings</Back>
      <h1 className={h1}>Delete account</h1>
      <div className="mt-4 max-w-[60ch] space-y-4 text-[15px]">
        <p>{sharing(me) ? "This deletes Personal and everything in it, and every space where you are the only person. It disconnects your AI tools. What you saved in a space with other people stays there." : "This deletes everything you saved here and disconnects your AI tools."}</p>
        <p>It can't be undone. {info ? `${goes(info.lost, me.counts.chats ? ["your chats"] : [])}` : ""}</p>
        <DownloadFirst />
        {info?.blockers.map((b) => <Notice key={b} tone="error">You are the only owner of {b}, and others use it. <Link to={`/spaces/${b}`} className="font-medium underline">Make someone else an owner</Link> first.</Notice>)}
        {info ? <form noValidate onSubmit={(e) => { e.preventDefault(); void del(); }} className="space-y-3 pt-2">
          <label htmlFor="del-word" className="block font-medium">Type <span className="font-mono">{info.confirmWord}</span> to confirm</label>
          <input id="del-word" value={word} onChange={(e) => setWord(e.target.value)} autoComplete="off" className={inputCls} />
          <Button variant="danger" type="submit">Delete my account</Button></form> : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
      </div>
    </div>
  );
}
