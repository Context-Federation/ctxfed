import type { ReactNode } from "react";

// Renders the brief's small markdown subset (headings, bullets, **bold**, _italic_, `code`) as React elements.
// No HTML is ever injected: everything is text.
function inline(s: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*(.+?)\*\*|_(.+?)_|`(.+?)`/g;
  let last = 0, m: RegExpExecArray | null, i = 0;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    if (m[1]) out.push(<strong key={`${key}b${i++}`} className="font-semibold">{m[1]}</strong>);
    else if (m[2]) out.push(<em key={`${key}i${i++}`}>{m[2]}</em>);
    else out.push(<code key={`${key}c${i++}`} className="font-sans text-[0.85em] bg-paper rounded px-1">{m[3]}</code>);
    last = re.lastIndex;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  const flush = (k: number) => { if (list.length) { blocks.push(<ul key={`u${k}`} className="my-2 space-y-2 pl-5 list-disc marker:text-rule">{list.map((l, i) => <li key={i}>{inline(l, `${k}.${i}`)}</li>)}</ul>); list = []; } };
  text.split("\n").forEach((line, k) => {
    const t = line.trim();
    if (/^[-*] /.test(t)) { list.push(t.slice(2)); return; }
    flush(k);
    if (!t) return;
    const h = /^(#{1,3}) (.*)$/.exec(t);
    if (h) blocks.push(<h3 key={k} className="font-sans text-[13px] font-semibold text-graphite mt-6 mb-1 first:mt-0">{inline(h[2], `h${k}`)}</h3>);
    else blocks.push(<p key={k} className="my-2">{inline(t, `p${k}`)}</p>);
  });
  flush(-1);
  return <>{blocks}</>;
}
