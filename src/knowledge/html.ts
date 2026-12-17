// HTML to Markdown for the knowledge library (Knowledge Library §4.1): headings, paragraphs, lists, links, code blocks
// and tables kept; scripts, styles, forms, navigation and embedded media dropped. It is a small tokenizer, not a
// browser: nothing runs, nothing is fetched, and only http(s) and mailto links are kept. Deterministic.

const DROP = new Set(["script", "style", "noscript", "template", "head", "nav", "svg", "math", "iframe", "object", "embed",
  "canvas", "video", "audio", "form", "select", "button", "textarea", "title"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "footer", "aside", "figure", "figcaption", "blockquote",
  "address", "details", "summary", "dl", "dt", "dd", "fieldset", "table", "thead", "tbody", "tfoot", "ul", "ol", "hr", "body", "html"]);
const VOID = new Set(["br", "hr", "img", "input", "meta", "link", "area", "base", "col", "embed", "param", "source", "track", "wbr"]);

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "–", mdash: "\u2014", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", middot: "·", bull: "•", times: "×" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});?/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

const attr = (tag: string, name: string) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? "").trim() : undefined;
};

/** Converts an HTML page to Markdown. */
export function htmlToMarkdown(html: string): string {
  // Comments, CDATA and doctype first; then a tag-by-tag walk.
  const src = html.replace(/<!--[\s\S]*?(-->|$)/g, "").replace(/<!\[CDATA\[[\s\S]*?(\]\]>|$)/g, "").replace(/<![^>]*>/g, "");
  const out: string[] = [];
  let line = "";
  let drop: string | null = null, dropDepth = 0;
  let pre = 0, code = 0;
  const lists: { ordered: boolean; n: number }[] = [];
  let link: { href?: string; text: string } | null = null;
  let row: string[] | null = null, cell: string | null = null, rows = 0;
  let quoteDepth = 0;

  const prefix = () => "> ".repeat(quoteDepth);
  let lead = "";
  const flush = () => { const t = line.replace(/[ \t]+/g, " ").trim(); if (t) out.push(prefix() + lead + t); line = ""; lead = ""; };
  const blank = () => { flush(); if (out.length && out[out.length - 1] !== "") out.push(""); };
  const emit = (text: string) => {
    if (cell !== null) { cell += text; return; }
    if (link) { link.text += text; return; }
    line += text;
  };

  const re = /<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)|</g;
  for (let m: RegExpExecArray | null; (m = re.exec(src));) {
    if (m[3] !== undefined || (!m[1] && m[0] === "<")) {
      if (drop) continue;
      const raw = m[3] ?? "<";
      let text = decodeEntities(raw);
      if (pre) { out.push(...(line + text).split("\n").slice(0, -1)); line = (line + text).split("\n").pop()!; continue; }
      text = text.replace(/\s+/g, " ");
      if (code) text = text.replace(/`/g, "'");
      emit(text);
      continue;
    }
    const name = m[1].toLowerCase();
    const closing = m[0][1] === "/";
    if (drop) {
      if (name === drop) dropDepth += closing ? -1 : VOID.has(name) ? 0 : 1;
      if (dropDepth <= 0) drop = null;
      continue;
    }
    if (DROP.has(name)) { if (!closing && !VOID.has(name) && !/\/\s*$/.test(m[2])) { drop = name; dropDepth = 1; } continue; }
    if (/^h[1-6]$/.test(name)) {
      if (!closing) { blank(); line = "#".repeat(Number(name[1])) + " "; }
      else blank();
      continue;
    }
    switch (name) {
      case "br": if (cell !== null) cell += " "; else if (pre) { out.push(line); line = ""; } else flush(); continue;
      case "hr": if (!closing) { blank(); out.push("---"); out.push(""); } continue;
      case "pre":
        if (!closing) { blank(); out.push("```"); pre++; } else { if (line) out.push(line); line = ""; out.push("```"); out.push(""); pre = Math.max(0, pre - 1); }
        continue;
      case "code": if (!pre) { code += closing ? -1 : 1; emit("`"); } continue;
      case "strong": case "b": if (!pre) emit("**"); continue;
      case "em": case "i": if (!pre) emit("_"); continue;
      case "blockquote": blank(); quoteDepth = Math.max(0, quoteDepth + (closing ? -1 : 1)); continue;
      case "ul": case "ol":
        if (!closing) { flush(); lists.push({ ordered: name === "ol", n: 0 }); } else { lists.pop(); if (!lists.length) blank(); }
        continue;
      case "li":
        if (!closing) {
          flush();
          const l = lists[lists.length - 1];
          const depth = Math.max(0, lists.length - 1);
          lead = "  ".repeat(depth);
          line = l?.ordered ? `${++l.n}. ` : "- ";
        } else flush();
        continue;
      case "a":
        if (!closing) { const href = attr(m[0], "href"); link = { href: href && /^(https?:|mailto:)/i.test(href) ? href : undefined, text: "" }; }
        else if (link) {
          const t = link.text.replace(/\s+/g, " ").trim(), h = link.href;
          link = null;
          emit(h && t && t !== h ? `[${t.replace(/[[\]]/g, "")}](${h.replace(/[()\s]/g, encodeURIComponent)})` : t || h || "");
        }
        continue;
      case "img": { const alt = attr(m[0], "alt"); if (alt) emit(alt); continue; }
      case "tr":
        if (!closing) { flush(); row = []; }
        else if (row) {
          out.push(prefix() + `| ${row.join(" | ")} |`);
          if (++rows === 1) out.push(prefix() + `|${row.map(() => " --- ").join("|")}|`);
          row = null;
        }
        continue;
      case "td": case "th":
        if (!closing) cell = "";
        else if (cell !== null) { row?.push(cell.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|")); cell = null; }
        continue;
      case "table": if (!closing) { blank(); rows = 0; } else { rows = 0; out.push(""); } continue;
    }
    if (BLOCK.has(name)) blank();
  }
  flush();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}
