// Originals other than Markdown and text (knowledge-library.md §4.1, §4.3.7): PDF text page by page with page numbers
// on chunks, scans refused with a clear message, HTML converted without running anything, Office files refused.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser, createSharedSpace } from "../src/hosted/accounts.js";
import { importPath } from "../src/knowledge/cli.js";
import { htmlToMarkdown } from "../src/knowledge/html.js";
import { mediaType, readOriginal, ReadError, unsupportedMessage } from "../src/knowledge/normalise.js";
import { readPdf } from "../src/knowledge/pdf.js";
import { getDocument, searchKnowledge } from "../src/knowledge/tools.js";
import type { Connection } from "../src/types.js";
import { makePdf } from "./fixtures/pdf.js";

const LIMITS = { maxBytes: 10 * 1024 * 1024, keepChars: 1_000_001 };
const POLICY = makePdf([["# Expense policy", "This policy covers travel and equipment."], null, ["## Refunds", "Approved expenses are refunded within 14 days.", "Key AKIAIOSFODNN7EXAMPLE"]]);

function world() {
  const cf = new CF();
  addUser(cf, "sarah", "Sarah Chen");
  createSharedSpace(cf, { path: "acme", owner: "sarah" });
  const conn: Connection = { user: "sarah", granted: ["acme"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "test" };
  return { cf, ctx: cf.ctx(conn) };
}

describe("PDF (§4.1, §4.3.7)", { timeout: 60_000 }, () => {     // each PDF starts a process
  it("reads the text layer page by page, keeping empty pages as empty so numbers stay true", async () => {
    const r = await readPdf([POLICY], LIMITS);
    expect(r.pages).toEqual(["# Expense policy\nThis policy covers travel and equipment.", "", "## Refunds\nApproved expenses are refunded within 14 days.\nKey AKIAIOSFODNN7EXAMPLE"]);
    expect(r).toMatchObject({ total_pages: 3, without_text: 1, cut: false, bytes: POLICY.length });
    expect(r.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("refuses scans, password-protected and damaged files, and files over the size limit, with messages people can act on", async () => {
    const scan = readPdf([makePdf([null, null])], LIMITS);
    await expect(scan).rejects.toBeInstanceOf(ReadError);
    await expect(scan).rejects.toThrow(/no text layer.*OCR/);
    await expect(readPdf([makePdf([["x"]], { password: true })], LIMITS)).rejects.toThrow(/password/);
    await expect(readPdf([Buffer.from("%PDF-1.4 nothing else")], LIMITS)).rejects.toThrow(/damaged/);
    await expect(readPdf([Buffer.from("hello")], LIMITS)).rejects.toThrow(/doesn't look like a PDF/);
    await expect(readPdf([POLICY], { ...LIMITS, maxBytes: 100 })).rejects.toMatchObject({ code: "limit_exceeded" });
  });

  it("stops collecting text at the document limit", async () => {
    const big = makePdf(Array.from({ length: 6 }, (_, i) => [`Page ${i + 1} ${"words ".repeat(30)}`]));
    const r = await readPdf([big], { ...LIMITS, keepChars: 300 });
    expect(r.cut).toBe(true);
    expect(r.pages.length).toBeLessThan(6);
  });

  it("gives each chunk the page it starts on, in search_knowledge and get_document; secrets are redacted per page", async () => {
    const { cf, ctx } = world();
    const dir = mkdtempSync(join(tmpdir(), "cf-pdf-"));
    writeFileSync(join(dir, "expense-policy.pdf"), POLICY);
    const report = await importPath(cf, "sarah", dir, "acme");
    expect(report.counts).toMatchObject({ added: 1, failed: 0 });
    const s = await searchKnowledge(ctx, cf.knowledge, { query: "expenses refunded within 14 days" });
    const hit = s.out.results[0] as { citation: string; document: { mime: string; title: string }; chunk: { page: number; heading_path: string[]; text: string } };
    expect(hit.document).toMatchObject({ mime: "application/pdf", title: "expense-policy" });
    expect(hit.chunk.page).toBe(3);
    expect(hit.chunk.heading_path).toContain("Refunds");
    expect(hit.chunk.text).toContain("[REDACTED:aws_access_key:");
    expect(s.text).toContain(", p. 3]");
    const d = getDocument(ctx, cf.knowledge, { id: hit.citation.split("#")[0] });
    expect(d.out.chunks.map((c) => (c as { page?: number }).page)).toEqual([1, 3]);
    expect(d.out.document.extensions).toMatchObject({ "dev.contextfederation/pdf_pages_without_text": 1 });
    expect(d.out.document.extensions).not.toHaveProperty("dev.contextfederation/page_starts");
    expect(d.out.document.privacy.redactions).toBe(1);
    // The same bytes again are unchanged.
    expect((await importPath(cf, "sarah", dir, "acme")).counts).toMatchObject({ unchanged: 1 });
  });

  it("reports a scanned PDF in a folder import as skipped with the reason, and carries on", async () => {
    const { cf } = world();
    const dir = mkdtempSync(join(tmpdir(), "cf-pdf-"));
    writeFileSync(join(dir, "scan.pdf"), makePdf([null]));
    writeFileSync(join(dir, "notes.md"), "# Notes\n\nHello.\n");
    writeFileSync(join(dir, "plan.docx"), "PK");
    const r = await importPath(cf, "sarah", dir, "acme");
    expect(r.counts).toMatchObject({ added: 1, failed: 1 });
    expect(r.documents.find((d) => d.item_id === "scan.pdf")).toMatchObject({ change: "failed", code: "conversion_failed", message: expect.stringMatching(/OCR/) });
    await expect(importPath(cf, "sarah", join(dir, "plan.docx"), "acme")).resolves.toMatchObject({ counts: { failed: 1 } });
  });
});

describe("HTML (§4.1)", () => {
  it("keeps headings, paragraphs, lists, links, code and tables, and drops scripts, styles, navigation and forms", () => {
    const md = htmlToMarkdown(`<!doctype html><html><head><title>T</title><style>p{color:red}</style><script>alert("x")</script></head><body>
      <nav><a href="/">Home</a></nav>
      <h1>Deploy &amp; rollback</h1><p>Deploys go out <b>Tuesday</b>.<br>Ask <a href="https://wiki.example/oncall">on-call</a>
      or <a href="javascript:alert(1)">this</a>.</p>
      <ul><li>One</li><li>Two<ol><li>Nested</li></ol></li></ul>
      <pre><code>kubectl rollout undo deploy/api</code></pre>
      <table><tr><th>Env</th><th>Region</th></tr><tr><td>prod</td><td>eu-west</td></tr></table>
      <form><input name="q"><button>Go</button></form><!-- hidden --><img src="x.png" alt="Diagram" onerror="steal()">
      <p>&#169; 2026 &mdash; &#x263A; &bogus;</p></body></html>`);
    expect(md).toContain("# Deploy & rollback");
    expect(md).toContain("Deploys go out **Tuesday**.");
    expect(md).toContain("[on-call](https://wiki.example/oncall)");
    expect(md).toContain("- One\n- Two\n  1. Nested");
    expect(md).toContain("```\nkubectl rollout undo deploy/api\n```");
    expect(md).toContain("| Env | Region |\n| --- | --- |\n| prod | eu-west |");
    expect(md).toContain("Diagram");
    expect(md).toContain("© 2026 \u2014 ☺ &bogus;");
    for (const bad of ["alert", "color:red", "javascript", "Home", "hidden", "steal", "Go"]) expect(md).not.toContain(bad);
  });

  it("is read as an upload and searchable", async () => {
    const r = await readOriginal("text/html", ["<h2>Refunds</h2><p>Refunds take <i>14</i> days.</p>"], LIMITS);
    expect(r.text).toBe("## Refunds\n\nRefunds take _14_ days.\n");
    expect(r.sha256).toMatch(/^sha256:/);
  });
});

describe("media types", () => {
  it("knows Markdown, text, HTML and PDF by name or declared type, and explains Office files", () => {
    expect(mediaType("a.pdf")).toBe("application/pdf");
    expect(mediaType("a.HTM")).toBe("text/html");
    expect(mediaType("upload", "application/pdf")).toBe("application/pdf");
    expect(mediaType("notes", "text/plain; charset=utf-8")).toBe("text/plain");
    expect(mediaType("a.docx")).toBeUndefined();
    expect(mediaType("a.png", "image/png")).toBeUndefined();
    expect(unsupportedMessage("plan.docx")).toMatch(/Save it as PDF/);
    expect(unsupportedMessage("photo.png")).toMatch(/Markdown.*PDF/);
  });
});
