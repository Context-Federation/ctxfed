// Turning hybrid search on from the environment. Off unless CF_EMBEDDINGS=local; off, the server is lexical only and
// behaves exactly as before.
//
//   CF_EMBEDDINGS=local              the local ONNX model (needs the optional package onnxruntime-node)
//   CF_EMBEDDINGS_CACHE=<dir>        model files (default: "models" next to the database)
//   CF_EMBEDDINGS_MAX_MB=400         stop the worker above this resident memory
//   CF_EMBEDDINGS_MIN_FREE_MB=150    pause background embedding below this much available memory
//   CF_EMBEDDINGS_THREADS=1          CPU threads for the model
//   CF_EMBEDDINGS_IDLE_MINUTES=15    stop the worker when idle (0: keep it)
//   CF_EMBEDDINGS_MIRROR=<url>       where model files are downloaded from (default https://huggingface.co)
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { CF } from "../cf.js";
import type { SemanticIndex } from "./index.js";

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

/** Whether the optional onnxruntime-node package is installed (resolved, not loaded: loading it costs memory). */
export function localRuntimeInstalled(): boolean {
  try { createRequire(import.meta.url).resolve("onnxruntime-node"); return true; } catch { return false; }
}

/** Enables embeddings on `cf` when the environment asks for them. Returns the index, or undefined when off. */
export async function embeddingsFromEnv(cf: CF, opts: { db: string; env?: NodeJS.ProcessEnv; log?: (s: string) => void }): Promise<SemanticIndex | undefined> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((s: string) => console.error(s));
  const mode = (env.CF_EMBEDDINGS ?? "").trim().toLowerCase();
  if (!mode || mode === "off" || mode === "0") return undefined;
  if (mode !== "local") { log(`embeddings: unknown CF_EMBEDDINGS=${mode} (use "local" or leave it unset); search stays lexical`); return undefined; }
  if (!localRuntimeInstalled()) { log("embeddings: CF_EMBEDDINGS=local needs the onnxruntime-node package (npm install onnxruntime-node); search stays lexical"); return undefined; }
  const dataDir = opts.db === ":memory:" ? join(homedir(), ".cache", "ctxfed") : dirname(opts.db);
  const cacheDir = env.CF_EMBEDDINGS_CACHE || join(dataDir, "models");
  const { LocalEmbedder } = await import("./local.js");
  const embedder = new LocalEmbedder({
    cacheDir, maxMb: num(env.CF_EMBEDDINGS_MAX_MB, 400), minFreeMb: num(env.CF_EMBEDDINGS_MIN_FREE_MB, 150),
    threads: num(env.CF_EMBEDDINGS_THREADS, 1), idleMinutes: num(env.CF_EMBEDDINGS_IDLE_MINUTES, 15),
    baseUrl: env.CF_EMBEDDINGS_MIRROR || undefined, log,
  });
  const index = cf.enableEmbeddings(embedder, { dataDir, log });
  log(`embeddings: on (${embedder.model}), model files in ${cacheDir}; ${JSON.stringify(index.pending())} items to embed`);
  return index;
}
