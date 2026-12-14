// The default embedding provider: a small ONNX model run in a child process (worker.ts).
//
// - Lazy: nothing is downloaded or started until the first embedding is asked for.
// - Capped: the worker reports its resident memory; above `maxMb` it is stopped and stays off for a while.
// - Guarded: it doesn't start, and background work pauses, when the machine has little memory available; when memory
//   gets very low it stops, so the server itself keeps room.
// - One request at a time, queries first: background batches never hold a query up for more than one batch.
// - Idle: after `idleMinutes` without work it stops and its memory is returned; the next query starts it again.
import { type ChildProcess, fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { freemem, setPriority } from "node:os";
import { fileURLToPath } from "node:url";
import { E5_SMALL, isPrepared } from "./model.js";
import { type Embedder, EmbedderUnavailable } from "./types.js";

export interface LocalEmbedderOptions {
  /** Where model files are kept (downloaded on first use). */
  cacheDir: string;
  /** CPU threads for the model (default 1, so the server keeps a core). */
  threads?: number;
  /** The worker is stopped above this resident memory, in MB (default 400). */
  maxMb?: number;
  /** Background embedding pauses below this much available memory, in MB (default 150). */
  minFreeMb?: number;
  /** Stop the worker after this many idle minutes (default 15; 0 keeps it running). */
  idleMinutes?: number;
  /** Mirror for the model files (default https://huggingface.co). */
  baseUrl?: string;
  /** Tests: a stand-in worker script. */
  workerPath?: string;
  /** Tests: available memory in MB. */
  memAvailableMb?: () => number;
  log?: (msg: string) => void;
}

/** What the worker itself needs, roughly, before it may start (measured: about 260 MB for multilingual-e5-small q8). */
const WORKER_MB = 300;

/** MemAvailable from /proc/meminfo (Linux), else free memory. In MB. */
export function memAvailableMb(): number {
  try {
    const m = /MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"));
    if (m) return Math.floor(Number(m[1]) / 1024);
  } catch { /* not Linux */ }
  return Math.floor(freemem() / 1048576);
}

type Job = { texts: string[]; kind: "query" | "passage"; query: boolean; resolve: (v: Float32Array[]) => void; reject: (e: Error) => void; done?: boolean };

export class LocalEmbedder implements Embedder {
  readonly model = E5_SMALL.id;
  /** The running worker, if any (status, measurements). */
  child?: ChildProcess;
  private state: "off" | "preparing" | "starting" | "ready" | "cooldown" = "off";
  private starting?: Promise<void>;
  private cooldownUntil = 0;
  private reason = "";
  private queue: Job[] = [];
  private inFlight?: { id: number; job: Job };
  private nextId = 1;
  private lastUsed = Date.now();
  private idleTimer?: NodeJS.Timeout;
  private rss = 0;
  private peakRss = 0;
  private readonly o: Required<Omit<LocalEmbedderOptions, "workerPath" | "baseUrl" | "memAvailableMb" | "log">> & LocalEmbedderOptions;

  constructor(opts: LocalEmbedderOptions) {
    this.o = { threads: 1, maxMb: 400, minFreeMb: 150, idleMinutes: 15, ...opts };
  }

  private log(msg: string) { (this.o.log ?? ((s: string) => console.error(s)))(`embeddings: ${msg}`); }
  private available() { return (this.o.memAvailableMb ?? memAvailableMb)(); }

  backgroundAllowed(): boolean {
    if (this.state === "cooldown" && Date.now() < this.cooldownUntil) return false;
    const avail = this.available();
    // Starting needs room for the worker too; a running worker only needs the floor.
    return this.state === "ready" ? avail >= this.o.minFreeMb : avail >= this.o.minFreeMb + WORKER_MB;
  }

  status() {
    return { model: this.model, state: this.state, ...(this.reason ? { reason: this.reason } : {}), rss_mb: this.rss, peak_rss_mb: this.peakRss,
             queued: this.queue.length, cache_dir: this.o.cacheDir };
  }

  embed(texts: string[], kind: "query" | "passage", opts: { priority?: "query" | "background"; timeoutMs?: number } = {}): Promise<Float32Array[]> {
    if (!texts.length) return Promise.resolve([]);
    const query = opts.priority !== "background";
    if (!query && !this.backgroundAllowed()) return Promise.reject(new EmbedderUnavailable("paused: little memory available"));
    return new Promise<Float32Array[]>((resolve, reject) => {
      const job: Job = { texts, kind, query, resolve, reject };
      if (query) { const i = this.queue.findIndex((j) => !j.query); this.queue.splice(i === -1 ? this.queue.length : i, 0, job); }
      else this.queue.push(job);
      if (opts.timeoutMs) {
        setTimeout(() => {
          if (job.done) return;
          job.done = true;
          this.queue = this.queue.filter((j) => j !== job);
          reject(new EmbedderUnavailable(this.state === "ready" ? "timed out" : `not ready (${this.state})`));
        }, opts.timeoutMs).unref();
      }
      this.lastUsed = Date.now();
      this.pump();
    });
  }

  private pump() {
    if (this.inFlight) return;
    this.queue = this.queue.filter((j) => !j.done);
    if (!this.queue.length) return;
    if (this.state !== "ready") {
      this.start().then(() => this.pump(), (e: Error) => this.failAll(e));
      return;
    }
    const job = this.queue.shift()!;
    const id = this.nextId++;
    this.inFlight = { id, job };
    this.child!.send({ t: "embed", id, texts: job.texts, kind: job.kind });
  }

  private failAll(e: Error) {
    const err = e instanceof EmbedderUnavailable ? e : new EmbedderUnavailable(e.message);
    for (const j of this.queue) if (!j.done) { j.done = true; j.reject(err); }
    this.queue = [];
  }

  private workerPath() {
    if (this.o.workerPath) return this.o.workerPath;
    // From the sources (tests, tsx), the compiled worker in dist/: a child process can't run TypeScript.
    const fromSrc = import.meta.url.endsWith(".ts");
    return fileURLToPath(new URL(fromSrc ? "../../dist/embeddings/worker.js" : "./worker.js", import.meta.url));
  }

  private start(): Promise<void> {
    if (this.starting) return this.starting;
    if (this.state === "cooldown" && Date.now() < this.cooldownUntil) return Promise.reject(new EmbedderUnavailable(`off for now: ${this.reason}`));
    const avail = this.available();
    if (avail < this.o.minFreeMb + WORKER_MB) return Promise.reject(new EmbedderUnavailable(`not started: ${avail} MB available`));
    this.starting = (async () => {
      if (!this.o.workerPath && !isPrepared(this.o.cacheDir, E5_SMALL)) {
        this.state = "preparing";
        await this.runPrepare();
      }
      this.state = "starting";
      await this.spawn();
      this.state = "ready";
      this.reason = "";
    })().catch((e: Error) => { this.stop("cooldown", e.message, 10 * 60_000); throw e; })
      .finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private runPrepare(): Promise<void> {
    return new Promise((resolve, reject) => {
      const p = fork(this.workerPath(), ["prepare", this.o.cacheDir, this.o.baseUrl ?? ""], { execArgv: ["--max-old-space-size=512"], stdio: ["ignore", "inherit", "inherit", "ipc"] });
      try { if (p.pid) setPriority(p.pid, 10); } catch { /* not allowed: fine */ }
      p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("could not download or prepare the model"))));
      p.on("error", reject);
    });
  }

  private spawn(): Promise<void> {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const child = fork(this.workerPath(), ["serve", this.o.cacheDir, String(this.o.threads)],
        { serialization: "advanced", execArgv: ["--max-old-space-size=128"], stdio: ["ignore", "inherit", "inherit", "ipc"] });
      this.child = child;
      // A lower priority than the server: embedding is background work.
      try { if (child.pid) setPriority(child.pid, 10); } catch { /* not allowed: fine */ }
      let ready = false;
      child.on("message", (m: { t: string; id?: number; vectors?: Float32Array[]; message?: string; rss?: number }) => {
        if (typeof m.rss === "number") this.noteRss(m.rss);
        if (m.t === "ready") { ready = true; this.log(`model loaded in ${Date.now() - t0} ms, ${m.rss} MB`); this.armIdle(); resolve(); return; }
        if (m.t === "failed") { reject(new Error(m.message ?? "worker failed")); return; }
        const cur = this.inFlight;
        if ((m.t === "result" || m.t === "error") && cur && cur.id === m.id) {
          const { job } = cur;
          this.inFlight = undefined;
          if (!job.done) {
            job.done = true;
            if (m.t === "result") job.resolve(m.vectors!);
            else job.reject(new EmbedderUnavailable(m.message ?? "embedding failed"));
          }
          this.lastUsed = Date.now();
          this.pump();
        }
      });
      child.on("exit", (code, signal) => {
        if (this.child !== child) return;
        this.child = undefined;
        if (!ready) { reject(new Error(`worker exited (${signal ?? code})`)); return; }
        if (this.state === "ready") this.stop("cooldown", `worker exited (${signal ?? code})`, 60_000);
      });
      child.on("error", (e) => { if (!ready) reject(e); });
    });
  }

  private noteRss(mb: number) {
    this.rss = mb;
    this.peakRss = Math.max(this.peakRss, mb);
    if (mb > this.o.maxMb) { this.stop("cooldown", `worker used ${mb} MB, over the ${this.o.maxMb} MB cap`, 30 * 60_000); return; }
    const avail = this.available();
    if (avail < this.o.minFreeMb / 2) this.stop("cooldown", `only ${avail} MB of memory available`, 5 * 60_000);
  }

  private armIdle() {
    clearInterval(this.idleTimer);
    if (!this.o.idleMinutes) return;
    this.idleTimer = setInterval(() => {
      if (this.state === "ready" && !this.inFlight && !this.queue.length && Date.now() - this.lastUsed > this.o.idleMinutes * 60_000) this.stop("off", "", 0);
    }, Math.min(60_000, this.o.idleMinutes * 30_000));
    this.idleTimer.unref();
  }

  /** Stops the worker. With a cooldown, it isn't started again before then. */
  private stop(state: "off" | "cooldown", reason: string, ms: number) {
    if (reason) this.log(`stopped: ${reason}`);
    clearInterval(this.idleTimer);
    const child = this.child;
    this.child = undefined;
    child?.kill("SIGKILL");
    this.state = state;
    this.reason = reason;
    this.cooldownUntil = Date.now() + ms;
    this.rss = 0;
    if (this.inFlight) { const { job } = this.inFlight; this.inFlight = undefined; if (!job.done) { job.done = true; job.reject(new EmbedderUnavailable(reason || "stopped")); } }
    if (state === "cooldown") this.failAll(new EmbedderUnavailable(reason));
  }

  async close() { this.stop("off", "", 0); this.failAll(new EmbedderUnavailable("closed")); }
}
