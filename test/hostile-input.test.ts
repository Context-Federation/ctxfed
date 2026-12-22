// Hostile documents are harmless (Knowledge Library §4.1, §4.3, §4.4): whoever may add a file chooses what the server
// has to read. Text handling takes time in line with its length; PDF, HTML and ZIP files are read by a process of
// their own with limits on time and memory, one at a time, so the server keeps answering.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CF } from "../src/cf.js";
import { addUser } from "../src/hosted/accounts.js";
import { chunkText, headingOf } from "../src/knowledge/chunk.js";
import { convert, CONVERT_LIMITS, inTime, workerArgs } from "../src/knowledge/convert.js";
import { htmlToMarkdown } from "../src/knowledge/html.js";
import { normalise, readOriginal, redact } from "../src/knowledge/normalise.js";
import { findSecret } from "../src/secrets.js";
import { packedPdf } from "./fixtures/pdf.js";

const LIMITS = { maxBytes: 25 * 1024 * 1024, keepChars: 1_000_001 };
const fill = (s: string, chars: number) => s.repeat(Math.ceil(chars / s.length));
/** Milliseconds. The limits below are far above what linear code needs and far below what the old code took. */
const ms = (f: () => unknown) => { const t = performance.now(); f(); return performance.now() - t; };

const saved = structuredClone(CONVERT_LIMITS);
afterEach(() => { Object.assign(CONVERT_LIMITS, structuredClone(saved)); vi.unstubAllEnvs(); });

describe("text handling is linear", { timeout: 60_000 }, () => {
  it.each(["<a ", "<!", '<a "', '<a x="', "<a x='", "<!--", "<a>", "<", "<script>", "<pre>a<", "<blockquote>x", "<ul><li>x"])("HTML of nothing but %s", (piece) => {
    for (const end of ["", ">"]) {
      let out = "";
      expect(ms(() => { out = htmlToMarkdown(fill(piece, 1_000_000) + end, 1_000_001); })).toBeLessThan(3000);
      expect(out.length).toBeLessThan(1_100_000);                    // nesting doesn't multiply the text
    }
  });

  it("a long preformatted line made of many pieces", () => {
    expect(ms(() => htmlToMarkdown("<pre>" + fill("a<i>", 1_000_000), 1_000_001))).toBeLessThan(3000);
  });

  it("chunking: closing #s, headings only, and thousands of code fences", () => {
    for (const s of ["# " + "#".repeat(300_000) + "x", "# " + " #".repeat(150_000) + "x", fill("# a\n", 600_000), fill("```\n", 600_000)])
      expect(ms(() => chunkText(s))).toBeLessThan(3000);
  });

  it("secret detection and combining marks", () => {
    const eyJ = fill("-eyJ", 400_000);
    expect(ms(() => redact(eyJ))).toBeLessThan(3000);
    expect(ms(() => findSecret(eyJ))).toBeLessThan(3000);
    expect(ms(() => normalise("a" + fill("\u0301\u0316", 400_000)))).toBeLessThan(3000);
  });

  it("reads the same as before: tags with > in quotes, scripts with <, JWTs inside a run, short marks", () => {
    expect(htmlToMarkdown("<p title='a>b'>One</p><script>if (a<b) x('</p>')</script><p>Two <!-- <p>no --> three")).toBe("One\n\nTwo three\n");
    expect(headingOf("## Refunds ##")).toEqual({ level: 2, title: "Refunds" });
    expect(headingOf("# C#")).toEqual({ level: 1, title: "C" });
    expect(headingOf("#### Deep")).toBeUndefined();
    expect(headingOf("#tag")).toBeUndefined();
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLWhlcmU";
    expect(redact(`x-${jwt} y`)).toMatchObject({ text: expect.stringMatching(/^x-\[REDACTED:jwt:[0-9a-f]+\] y$/), redactions: 1 });
    expect(redact(`token ${jwt}`).kinds).toEqual(["jwt"]);
    expect(findSecret(`see ${jwt}`)).toBe("JWT");
    expect(findSecret("aeyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLWhlcmU")).toBeNull();
    // Two JWT parts after a long word are a JWT's own first two parts: nothing of it may stay, not even its signature.
    expect(redact(`api-example-host.${jwt}.`).text).toMatch(/^api-example-host\.\[REDACTED:jwt:[0-9a-f]+\]\.$/);
    expect(redact(`${jwt}--- ${jwt}`)).toMatchObject({ text: expect.stringMatching(/^\[REDACTED:jwt:([0-9a-f]+)\]--- \[REDACTED:jwt:\1\]$/), redactions: 2 });
    expect(findSecret("example-domain.eyJaaaaaaaaaa.eyJbbbbbbbbbb")).toBeNull();
    expect(normalise("e\u0301").text).toContain("\u00e9");
  });

  it("a document of one-letter headings is cut at 10,000 chunks, and long headings aren't stored whole with every chunk", async () => {
    const cf = new CF();
    addUser(cf, "ana", "Ana");
    const space = cf.store.spaces()[0].id, src = cf.knowledge.uploadSource(space, "ana");
    await cf.knowledge.sync(src.id, [{ item_id: "a.md", text: fill("# a\nb\n", 200_000) }, { item_id: "b.md", text: "# " + fill("long ", 5000) + "\n\nText.\n" }], { by: "ana" });
    const [a, b] = ["a.md", "b.md"].map((i) => cf.knowledge.documentByItem(src.id, i)!);
    expect(a).toMatchObject({ chunk_count: 10_000, truncated: true });
    expect(b.truncated).toBe(false);
    expect(cf.knowledge.chunks(b.id)[0].heading_path[0].length).toBeLessThanOrEqual(300);
  });
});

describe("files are read by a process with limits", { timeout: 60_000 }, () => {
  const pdf = (b: Buffer) => readOriginal("application/pdf", [b], LIMITS);
  const draw = (n: number) => "BT /F1 12 Tf 72 720 Td\n" + "(a) Tj\n".repeat(n) + "ET";

  it("reads an ordinary compressed PDF", async () => {
    expect((await pdf(packedPdf(draw(3)))).pages).toEqual(["aaa"]);
  });

  it("refuses a PDF page that unpacks to more than 64 MB, while the server keeps answering", async () => {
    const file = packedPdf(Buffer.alloc(80 * 1024 * 1024, 32));
    expect(file.length).toBeLessThan(200_000);
    let longest = 0, last = performance.now();
    const beat = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 10);
    const before = process.memoryUsage().rss;
    await expect(pdf(file)).rejects.toThrow(/too large once unpacked/);
    clearInterval(beat);
    expect(longest).toBeLessThan(2000);
    expect(process.memoryUsage().rss - before).toBeLessThan(50 * 1024 * 1024);
  });

  it("gives up on a file that takes too long, and reads the next one", async () => {
    CONVERT_LIMITS.runMs.pdf = 1500;
    const slow = pdf(packedPdf("q\n".repeat(5_000_000)));
    const next = readOriginal("text/html", ["<p>Hello</p>"], LIMITS);
    await expect(slow).rejects.toMatchObject({ code: "conversion_failed", message: expect.stringMatching(/took too long/) });
    expect((await next).text).toBe("Hello\n");
  });

  it("gives up on a file that needs too much memory", async () => {
    CONVERT_LIMITS.heapMb = 40;
    await expect(pdf(packedPdf("BT /F1 12 Tf [" + "(a)".repeat(4_000_000) + "] TJ ET"))).rejects.toThrow(/more memory/);
  });

  it("reads one at a time; past a short queue it refuses before taking the file in, and waiting ends", async () => {
    CONVERT_LIMITS.waiting = 1;
    CONVERT_LIMITS.waitMs = 1000;
    CONVERT_LIMITS.runMs.pdf = 4000;
    const first = pdf(packedPdf("q\n".repeat(5_000_000)));
    await new Promise((r) => setTimeout(r, 50));
    const second = convert({ kind: "html", text: "<p>x", keepChars: 10 });
    let taken = false;
    const third = readOriginal("application/pdf", (async function* () { taken = true; yield Buffer.from("%PDF-"); })(), LIMITS);
    await expect(third).rejects.toMatchObject({ code: "rate_limited" });
    expect(taken).toBe(false);
    await expect(second).rejects.toMatchObject({ code: "rate_limited" });    // it waited longer than allowed
    await expect(first).rejects.toThrow(/took too long/);
    expect((await convert({ kind: "html", text: "<p>x", keepChars: 10 })).text).toBe("x\n");
  });

  it("nobody holds a place for long: one file each, a place is free when its person left, and an upload has to arrive", async () => {
    expect(CONVERT_LIMITS.waitMs).toBeLessThanOrEqual(15_000);
    CONVERT_LIMITS.runMs.pdf = 4000; CONVERT_LIMITS.waiting = 2;
    const html = (who: string, signal?: AbortSignal) => convert({ kind: "html", text: "<p>x", keepChars: 10 }, { who, signal });
    const big = packedPdf("q\n".repeat(5_000_000)), quit = new AbortController(), left = new AbortController();
    const first = readOriginal("application/pdf", [big], { ...LIMITS, who: "ann", signal: quit.signal }), stopped = expect(first).rejects.toMatchObject({ code: "rate_limited" });
    await new Promise((r) => setTimeout(r, 100));
    await expect(html("ann")).rejects.toThrow(/Your last file is still being read/);
    const bob = html("bob", left.signal), gone = expect(bob).rejects.toMatchObject({ code: "rate_limited" }), eve = html("eve");
    await expect(html("dan")).rejects.toThrow(/reading other files/);      // the queue is full
    left.abort(); await gone;
    const dan = html("dan");                                             // bob's place
    const t = performance.now();
    quit.abort(); await stopped;                                         // ann closed the page: the next ones are read now
    expect((await eve).text).toBe("x\n"); expect((await dan).text).toBe("x\n");
    expect(performance.now() - t).toBeLessThan(3000);
    expect((await html("ann")).text).toBe("x\n");

    CONVERT_LIMITS.bodyMs = 200;
    const drip = async function* () { for (;;) { yield "a"; await new Promise((r) => setTimeout(r, 20)); } };
    await expect(readOriginal("text/markdown", inTime(drip()), LIMITS)).rejects.toMatchObject({ code: "too_slow" });
    const never = async function* () { yield "a"; await new Promise(() => {}); };
    await expect(readOriginal("application/pdf", inTime(never()), LIMITS)).rejects.toMatchObject({ code: "too_slow" });
  });

  it("an upload in millions of tiny pieces takes no memory for the pieces that were read", async () => {
    const used = () => process.memoryUsage().heapUsed / 1048576, before = used();
    let most = 0, n = 0;
    const tiny = async function* () { for (let i = 0; i < 1_000_000; i++) yield "a"; };
    for await (const _ of inTime(tiny())) if (++n % 100_000 === 0) most = Math.max(most, used() - before);
    expect(n).toBe(1_000_000);
    expect(most).toBeLessThan(150);                                      // it was about 1 KB for each piece
  });

  it("asks to try again when the process can't start, instead of blaming the file", async () => {
    const node = process.execPath;
    process.execPath = "/nowhere/node";
    try { await expect(convert({ kind: "html", text: "<p>x", keepChars: 10 })).rejects.toMatchObject({ code: "rate_limited" }); }
    finally { process.execPath = node; }
    expect((await convert({ kind: "html", text: "<p>x", keepChars: 10 })).text).toBe("x\n");
  });

  it("the process can read the upload and its own code, not the database or the server's environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-own-")), upload = join(dir, "upload.pdf"), db = join(dir, "cf.db");
    writeFileSync(upload, "%PDF-"); writeFileSync(db, "rows");
    const worker = fileURLToPath(new URL("../dist/knowledge/convert-worker.js", import.meta.url));
    const probe = `for (const p of ${JSON.stringify([upload, worker, db, `/proc/${process.pid}/environ`, "/etc/passwd"])}) { try { require("fs").readFileSync(p); console.log("read"); } catch (e) { console.log(e.code); } }`;
    const r = spawnSync(process.execPath, [...workerArgs(worker, { kind: "pdf", path: upload, keepChars: 1 }), "-e", probe], { encoding: "utf8", env: {} });
    expect(r.stdout.trim().split("\n")).toEqual(["read", "read", "ERR_ACCESS_DENIED", "ERR_ACCESS_DENIED", "ERR_ACCESS_DENIED"]);
  });

  it("leaves no temporary files, whether it read the file or not", async () => {
    vi.stubEnv("TMPDIR", mkdtempSync(join(tmpdir(), "cf-own-")));     // other test files read PDFs at the same time
    const left = () => readdirSync(tmpdir());
    await pdf(packedPdf(draw(1)));
    await pdf(Buffer.from("nope")).catch(() => undefined);
    await readOriginal("application/pdf", [Buffer.alloc(2000)], { ...LIMITS, maxBytes: 1000 }).catch(() => undefined);
    expect(left()).toEqual([]);
  });
});

describe("skill ZIPs", { timeout: 60_000 }, () => {
  const limits = { files: 100, fileBytes: 1024 * 1024, totalBytes: 5 * 1024 * 1024 };
  const zip = (files: Record<string, Uint8Array>) => convert({ kind: "zip", data: zipSync(files), limits });

  it("unpacks a skill folder without its top folder and macOS extras", async () => {
    const files = await zip({ "s/SKILL.md": Buffer.from("hi"), "s/a/b.md": Buffer.from("x"), "__MACOSX/s/._SKILL.md": Buffer.from("m"), "s/.DS_Store": Buffer.from("d") });
    expect(files.map((f) => [f.path, Buffer.from(f.data).toString()])).toEqual([["SKILL.md", "hi"], ["a/b.md", "x"]]);
  });

  it("refuses a bomb by its declared sizes, before unpacking: one file, many files, too many files", async () => {
    await expect(zip({ "SKILL.md": new Uint8Array(20 * 1024 * 1024) })).rejects.toMatchObject({ code: "limit_exceeded", message: expect.stringMatching(/larger than 1 MB/) });
    await expect(zip(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, new Uint8Array(512 * 1024)])))).rejects.toThrow(/unpacks to more than 5 MB/);
    await expect(zip(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`f${i}`, new Uint8Array(1)])))).rejects.toThrow(/at most 100 files/);
    await expect(convert({ kind: "zip", data: Buffer.from("PK nope"), limits })).rejects.toThrow(/isn't a ZIP/);
  });

  it("unpacks no more than a false size says", async () => {
    const size = 20 * 1024 * 1024, z = Buffer.from(zipSync({ "SKILL.md": new Uint8Array(size) }));
    for (let i = 0; i + 4 <= z.length; i++) if (z.readUInt32LE(i) === size) z.writeUInt32LE(10, i);
    const files = await convert({ kind: "zip", data: z, limits });
    expect(files[0].data.length).toBe(10);
  });
});

it("the conversion process is part of the published package", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { files: string[] };
  expect(pkg.files).toContain("dist");
  expect(readdirSync(new URL("../dist/knowledge", import.meta.url))).toContain("convert-worker.js");
});
