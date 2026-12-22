// Conversion of files people upload (PDF, HTML, skill ZIPs), apart from the server: whoever uploads a file chooses
// what the reader has to do, and a few hundred KB can ask for minutes of work or gigabytes of memory.
//
// Each file gets a fresh child process with a small heap, no environment (so no keys), no right to write files, start
// programs or read anything but its own code and the one upload (not the database, nor the server's environment in /proc), a cap on its memory and a time limit after which it is killed. One runs at a time, with a short
// queue. A process, not a worker thread: a worker thread that runs out of memory can abort the whole server (V8 ends
// the process when one large allocation fails), --max-old-space-size overrides a worker's own limit, and memory
// outside the JavaScript heap isn't limited at all.
import { type ChildProcess, fork } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../log.js";
import type { ZipLimits } from "../skills/zip.js";
import { CFError } from "../types.js";
import { ReadError } from "./normalise.js";
import type { PdfPages } from "./pdf-text.js";

export type ConvertJob =
  | { kind: "pdf"; path: string; keepChars: number }
  | { kind: "html"; text: string; keepChars: number }
  | { kind: "zip"; data: Uint8Array; limits: ZipLimits };
export interface ConvertResults {
  pdf: PdfPages;
  html: { text: string; cut: boolean; invisible_removed: number };
  zip: { path: string; data: Uint8Array }[];
}
export type ConvertReply = { ok: true; value: unknown } | { ok: false; code: string; message: string };

/** Limits, for a server's process as a whole. Changed in tests. */
export const CONVERT_LIMITS = {
  /** Files that may wait for their turn, besides the one being read. */
  waiting: 4,
  /** How long one waits before the person is asked to try again. Short: a request held open is a place nobody else has. */
  waitMs: 15_000,
  /** A file is given up after this long. */
  runMs: { pdf: 60_000, html: 15_000, zip: 15_000 },
  /** How long an upload may take to arrive. A slow line sends 25 MB in it; one that trickles in is let go. */
  bodyMs: 120_000,
  /** JavaScript heap, and all memory, of the process that reads it (about 50 MB is Node.js itself). */
  heapMb: 160,
  maxMb: 300,
};

const WHAT = { pdf: "PDF", html: "page", zip: "ZIP" };
const queue: { start: () => void }[] = [];
let running = false;
/** Who has a file being read or waiting: one each, so that nobody fills the queue. */
const has = new Set<string>();
/** Whose file it is, and `signal` for when they stopped waiting for the answer. */
export interface Asker { who?: string; signal?: AbortSignal }

const busy = () => new CFError("rate_limited", "The server is reading other files right now. Try again in a minute.");

/** Refuses when a new file would have to wait too long, before its bytes are taken in. */
export function refuseWhenBusy(who?: string) {
  if (who && has.has(who)) throw new CFError("rate_limited", "Your last file is still being read. Try again in a moment.");
  if (running && queue.length >= CONVERT_LIMITS.waiting) throw busy();
}

/** Converts one file, after the ones before it. Throws a ReadError with a message for people, or a CFError when busy. */
export async function convert<J extends ConvertJob>(job: J, { who, signal }: Asker = {}): Promise<ConvertResults[J["kind"]]> {
  refuseWhenBusy(who);
  if (signal?.aborted) throw gone();
  if (who) has.add(who);
  try {
    if (running) await new Promise<void>((resolve, reject) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", left); };
      const leave = (e: CFError) => { done(); queue.splice(queue.indexOf(place), 1); reject(e); };
      const place = { start: () => { done(); resolve(); } }, left = () => leave(gone());
      const timer = setTimeout(() => leave(busy()), CONVERT_LIMITS.waitMs);
      signal?.addEventListener("abort", left);
      queue.push(place);
    });
    running = true;                                             // a place handed over keeps it true: nobody gets in between
    try { return await run(job, signal) as ConvertResults[J["kind"]]; }
    finally { const next = queue.shift(); if (next) next.start(); else running = false; }
  } finally { if (who) has.delete(who); }
}
const gone = () => new CFError("rate_limited", "The upload stopped before the file was read. Try again.");

/** An upload's bytes, as long as they arrive in time: at most `CONVERT_LIMITS.bodyMs` for all of it. */
export async function* inTime(body: AsyncIterable<Uint8Array | string>): AsyncGenerator<Uint8Array | string> {
  // Only the piece being waited for is told, so nothing is kept for the ones before it: an upload can have millions.
  let late: ReadError | undefined, tell: (e: Error) => void = () => undefined;
  const timer = setTimeout(() => { late = new ReadError("too_slow", "The file took too long to arrive. Try again on a faster connection."); tell(late); }, CONVERT_LIMITS.bodyMs);
  const it = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      if (late) throw late;
      const n = await new Promise<IteratorResult<Uint8Array | string>>((resolve, reject) => { tell = reject; it.next().then(resolve, reject); });
      if (n.done) return;
      yield n.value;
    }
  } finally { clearTimeout(timer); }
}

/** The compiled worker beside this file, or in dist/ when this runs from the sources (a child can't run TypeScript). */
function workerPath() {
  const fromSrc = import.meta.url.endsWith(".ts");
  const path = fileURLToPath(new URL(fromSrc ? "../../dist/knowledge/convert-worker.js" : "./convert-worker.js", import.meta.url));
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run build`);
  return path;
}

/** Node.js options of the process. It may read this package's code, the packages it imports (they can be hoisted) and the upload. */
export function workerArgs(worker: string, job: ConvertJob): string[] {
  const code = dirname(dirname(worker));
  const allow = [join(code, "*")];
  for (let dir = code, up; ; dir = up) {
    allow.push(join(dir, "package.json"), join(dir, "node_modules", "*"));
    up = dirname(dir);
    if (up === dir) break;
  }
  if (job.kind === "pdf") allow.push(job.path);
  return ["--permission", ...allow.map((p) => `--allow-fs-read=${p}`), `--max-old-space-size=${CONVERT_LIMITS.heapMb}`, "--max-semi-space-size=8"];
}

/** Memory a process uses, in MB, where the system says so (Linux). Elsewhere the heap and time limits hold. */
function memoryMb(pid: number | undefined): number {
  try { return Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024; } catch { return 0; }
}

function run(job: ConvertJob, signal?: AbortSignal): Promise<unknown> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const path = workerPath();
    let child: ChildProcess | undefined;
    let peak = 0, done = false, watch: ReturnType<typeof setInterval> | undefined, limit: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: string, settle: () => void) => {
      if (done) return;
      done = true;
      clearInterval(watch); clearTimeout(limit); signal?.removeEventListener("abort", left);
      child?.kill("SIGKILL");
      // Counts and sizes only: never a file name or its text.
      if (outcome !== "ok") log("WARNING", "file not converted", { event: "convert", kind: job.kind, outcome, ms: Date.now() - started, peak_mb: Math.round(peak) });
      settle();
    };
    // Nobody waits for the answer any more: the next one's turn.
    const left = () => finish("left", () => reject(gone()));
    signal?.addEventListener("abort", left);
    const refuse = (outcome: string, why: string) => finish(outcome, () => reject(new ReadError("conversion_failed", why)));
    const split = job.kind === "zip" ? "" : " Try splitting it into smaller files.";
    const tooMuch = () => refuse("memory", `This ${WHAT[job.kind]} needs more memory to read than the server allows.${split}`);
    child = fork(path, [], { serialization: "advanced", env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: workerArgs(path, job) });
    try { if (child.pid) setPriority(child.pid, 10); } catch { /* not allowed: fine */ }
    // Linux short of memory ends this process first, not the server.
    try { if (child.pid) writeFileSync(`/proc/${child.pid}/oom_score_adj`, "1000"); } catch { /* not Linux: fine */ }
    watch = setInterval(() => { const mb = memoryMb(child?.pid); peak = Math.max(peak, mb); if (mb > CONVERT_LIMITS.maxMb) tooMuch(); }, 50);
    limit = setTimeout(() => refuse("time", `This ${WHAT[job.kind]} took too long to read.${split}`), CONVERT_LIMITS.runMs[job.kind]);
    child.on("message", (r: ConvertReply) => {
      if (r.ok) finish("ok", () => resolve(r.value));
      else finish(r.code, () => reject(new ReadError(r.code === "limit_exceeded" ? "limit_exceeded" : "conversion_failed", r.message)));
    });
    // It couldn't start: the system is out of processes or memory for now. That isn't the file's fault.
    child.on("error", () => finish("start", () => reject(busy())));
    // SIGABRT: Node.js ran out of heap. SIGKILL: the system ran out of memory and chose this process.
    child.on("exit", (_code, signal) => (signal ? tooMuch() : refuse("crash", `This ${WHAT[job.kind]} couldn't be read.`)));
    if (child.connected) child.send(job, () => undefined);                          // a send that fails ends in "exit" or "error"
  });
}
