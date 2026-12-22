// HTML to Markdown for the knowledge library (Knowledge Library §4.1): headings, paragraphs, lists, links, code blocks
// and tables kept; scripts, styles, forms, navigation and embedded media dropped. It is a small tokenizer, not a
// browser: nothing runs, nothing is fetched, and only http(s) and mailto links are kept. Deterministic.
//
// Anyone who can add a document chooses this input, so the walk is linear: every character is read a fixed number of
// times, nesting is indented to a limit, and it stops once the output is long enough.

const DROP = new Set(["script", "style", "noscript", "template", "head", "nav", "svg", "math", "iframe", "object", "embed",
  "canvas", "video", "audio", "form", "select", "button", "textarea", "title"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "footer", "aside", "figure", "figcaption", "blockquote",
  "address", "details", "summary", "dl", "dt", "dd", "fieldset", "table", "thead", "tbody", "tfoot", "ul", "ol", "hr", "body", "html"]);
const VOID = new Set(["br", "hr", "img", "input", "meta", "link", "area", "base", "col", "embed", "param", "source", "track", "wbr"]);

// Elements whose content is text up to their own end tag, whatever it looks like ("a<b" in a script isn't a tag).
const RAW = new Set(["script", "style", "textarea", "title", "iframe"]);
const MAX_QUOTES = 10, MAX_LISTS = 20;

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

type Token = { text: string } | { name: string; closing: boolean; tag: string };

/**
 * Text and tags, one after the other, each character looked at once. Attributes are read as browsers do: a quote only
 * matters right after "=", so an unclosed one can't make every later tag search to the end of the page again.
 */
function* tokens(src: string): Generator<Token> {
  const lastGt = src.lastIndexOf(">");
  const isSpace = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\f" || c === "\r";
  /** The index after the tag starting its attributes at i, or -1 when the page ends first. */
  const tagEnd = (i: number): number => {
    while (i < src.length) {
      const c = src[i];
      if (c === ">") return i + 1;
      i++;
      if (c !== "=") continue;
      while (i < src.length && isSpace(src[i])) i++;
      if (src[i] !== "\"" && src[i] !== "'") continue;
      const q = src.indexOf(src[i], i + 1);
      if (q === -1) return -1;
      i = q + 1;
    }
    return -1;
  };
  const NAME = /[a-zA-Z][a-zA-Z0-9-]*/y;
  let i = 0, plain = 0;                                       // plain: where text not yet handed out starts
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt === -1 || lt > lastGt) {                           // no tag can end after this
      if (lt !== -1 && /<!(--|\[CDATA\[)/.test(src.slice(lt, lt + 9))) { if (lt > plain) yield { text: src.slice(plain, lt) }; return; }
      break;
    }
    const closing = src[lt + 1] === "/";
    NAME.lastIndex = lt + (closing ? 2 : 1);
    const name = NAME.exec(src)?.[0].toLowerCase();
    let end: number;
    if (name) {
      end = tagEnd(NAME.lastIndex);
      if (end === -1) break;                                  // the page ends inside this tag: the rest is text
    } else if (src[lt + 1] === "!") {                         // comment, CDATA, doctype: dropped
      const close = src.startsWith("<!--", lt) ? "-->" : src.startsWith("<![CDATA[", lt) ? "]]>" : ">";
      const at = src.indexOf(close, lt + 2);
      end = at === -1 ? src.length : at + close.length;
    } else { i = lt + 1; continue; }                          // a lone "<" is text
    if (lt > plain) yield { text: src.slice(plain, lt) };
    if (name) yield { name, closing, tag: src.slice(lt, end) };
    if (name && !closing && RAW.has(name) && !/\/\s*>$/.test(src.slice(Math.max(lt, end - 100), end))) {
      const stop = new RegExp(`</${name}(?=[\\s/>])`, "gi");
      stop.lastIndex = end;
      const m = stop.exec(src);
      if (!m) return;                                         // never closed: the rest of the page is inside it
      end = m.index;
    }
    i = plain = end;
  }
  if (plain < src.length) yield { text: src.slice(plain) };
}

/** Converts an HTML page to Markdown, at most about `maxChars` of it. */
export function htmlToMarkdown(src: string, maxChars = Infinity): string {
  const out: string[] = [];
  let size = 0;
  const push = (l: string) => { out.push(l); size += l.length + 1; };
  let line = "";
  let drop: string | null = null, dropDepth = 0;
  let pre = 0, code = 0;
  const lists: { ordered: boolean; n: number }[] = [];
  let link: { href?: string; text: string } | null = null;
  let row: string[] | null = null, cell: string | null = null, rows = 0;
  let quoteDepth = 0;

  const prefix = () => "> ".repeat(Math.min(quoteDepth, MAX_QUOTES));
  let lead = "";
  const flush = () => { const t = line.replace(/[ \t]+/g, " ").trim(); if (t) push(prefix() + lead + t); line = ""; lead = ""; };
  const blank = () => { flush(); if (out.length && out[out.length - 1] !== "") push(""); };
  const emit = (text: string) => {
    if (cell !== null) { cell += text; return; }
    if (link) { link.text += text; return; }
    line += text;
  };

  for (const t of tokens(src)) {
    if (size > maxChars) break;
    if ("text" in t) {
      if (drop) continue;
      let text = decodeEntities(t.text);
      if (pre) {
        // Only the new text is split: a long line of small pieces would otherwise be read again for each of them.
        let from = 0;
        for (let nl; (nl = text.indexOf("\n", from)) !== -1; from = nl + 1) { push(line + text.slice(from, nl)); line = ""; }
        line += text.slice(from);
        continue;
      }
      text = text.replace(/\s+/g, " ");
      if (code) text = text.replace(/`/g, "'");
      emit(text);
      continue;
    }
    const { name, closing, tag } = t;
    if (drop) {
      if (name === drop) dropDepth += closing ? -1 : VOID.has(name) ? 0 : 1;
      if (dropDepth <= 0) drop = null;
      continue;
    }
    if (DROP.has(name)) { if (!closing && !VOID.has(name) && !/\/\s*>$/.test(tag.slice(-100))) { drop = name; dropDepth = 1; } continue; }
    if (/^h[1-6]$/.test(name)) {
      if (!closing) { blank(); line = "#".repeat(Number(name[1])) + " "; }
      else blank();
      continue;
    }
    switch (name) {
      case "br": if (cell !== null) cell += " "; else if (pre) { push(line); line = ""; } else flush(); continue;
      case "hr": if (!closing) { blank(); push("---"); push(""); } continue;
      case "pre":
        if (!closing) { blank(); push("```"); pre++; } else { if (line) push(line); line = ""; push("```"); push(""); pre = Math.max(0, pre - 1); }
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
          const depth = Math.min(Math.max(0, lists.length - 1), MAX_LISTS);
          lead = "  ".repeat(depth);
          line = l?.ordered ? `${++l.n}. ` : "- ";
        } else flush();
        continue;
      case "a":
        if (!closing) { const href = attr(tag, "href"); link = { href: href && /^(https?:|mailto:)/i.test(href) ? href : undefined, text: "" }; }
        else if (link) {
          const t = link.text.replace(/\s+/g, " ").trim(), h = link.href;
          link = null;
          emit(h && t && t !== h ? `[${t.replace(/[[\]]/g, "")}](${h.replace(/[()\s]/g, encodeURIComponent)})` : t || h || "");
        }
        continue;
      case "img": { const alt = attr(tag, "alt"); if (alt) emit(alt); continue; }
      case "tr":
        if (!closing) { flush(); row = []; }
        else if (row) {
          push(prefix() + `| ${row.join(" | ")} |`);
          if (++rows === 1) push(prefix() + `|${row.map(() => " --- ").join("|")}|`);
          row = null;
        }
        continue;
      case "td": case "th":
        if (!closing) cell = "";
        else if (cell !== null) { row?.push(cell.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|")); cell = null; }
        continue;
      case "table": if (!closing) { blank(); rows = 0; } else { rows = 0; push(""); } continue;
    }
    if (BLOCK.has(name)) blank();
  }
  flush();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}
