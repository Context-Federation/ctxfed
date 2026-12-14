// The default local model and its files: downloaded on first use into a cache directory, checked against pinned
// hashes, never committed or bundled. The tokenizer's vocabulary is rewritten once into two plain files, so the worker
// loads it without parsing a 17 MB JSON document (that alone would cost about 100 MB of memory).
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface ModelSpec {
  /** Stored with every vector; a different id means everything is embedded again. */
  id: string;
  dims: number;
  /** Prefixes the model was trained with. */
  queryPrefix: string;
  passagePrefix: string;
  /** Longest input in tokens. */
  maxTokens: number;
  /** Where the files come from: `${base}/${repo}/resolve/${revision}/${path}`. */
  repo: string;
  revision: string;
  files: { path: string; sha256: string; bytes: number; as: string }[];
  licence: string;
}

/** multilingual-e5-small (MIT, intfloat), int8-quantised ONNX export. 384 dimensions, about 100 languages. */
export const E5_SMALL: ModelSpec = {
  id: "multilingual-e5-small-q8@761b726",
  dims: 384,
  queryPrefix: "query: ",
  passagePrefix: "passage: ",
  maxTokens: 512,
  repo: "Xenova/multilingual-e5-small",
  revision: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
  files: [
    { path: "onnx/model_quantized.onnx", sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193", bytes: 118_308_185, as: "model.onnx" },
    { path: "tokenizer.json", sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39", bytes: 17_082_730, as: "tokenizer.json" },
  ],
  licence: "MIT",
};

export const modelDir = (cacheDir: string, m: ModelSpec) => join(cacheDir, m.id.replace(/[^a-zA-Z0-9._-]+/g, "_"));

/** The prepared files the worker loads. */
export function preparedFiles(cacheDir: string, m: ModelSpec) {
  const dir = modelDir(cacheDir, m);
  return { dir, model: join(dir, "model.onnx"), vocab: join(dir, "vocab.txt"), scores: join(dir, "scores.f32"), ready: join(dir, "READY") };
}

export const isPrepared = (cacheDir: string, m: ModelSpec) => existsSync(preparedFiles(cacheDir, m).ready);

/** Free space in MB on the file system holding `dir` (its nearest existing parent). */
export function diskFreeMb(dir: string): number {
  let d = dir;
  while (!existsSync(d) && dirname(d) !== d) d = dirname(d);
  try { const s = statfsSync(d); return Math.floor((s.bavail * s.bsize) / 1048576); } catch { return Infinity; }
}

async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  await pipeline(createReadStream(file), h);
  return h.digest("hex");
}

/**
 * Downloads (if needed), checks and prepares the model in `cacheDir`. Idempotent; safe to call again after a failure.
 * Refuses when the disk would be left with less than `minFreeDiskMb`.
 */
export async function prepareModel(cacheDir: string, m: ModelSpec = E5_SMALL, opts: { baseUrl?: string; minFreeDiskMb?: number; log?: (s: string) => void } = {}) {
  const f = preparedFiles(cacheDir, m);
  if (existsSync(f.ready)) return f;
  mkdirSync(f.dir, { recursive: true, mode: 0o755 });
  const need = Math.ceil(m.files.reduce((s, x) => s + x.bytes, 0) / 1048576) + (opts.minFreeDiskMb ?? 500);
  const free = diskFreeMb(f.dir);
  if (free < need) throw new Error(`not enough disk space for the embedding model: ${free} MB free, ${need} MB needed`);
  const base = (opts.baseUrl ?? "https://huggingface.co").replace(/\/$/, "");
  for (const file of m.files) {
    const target = join(f.dir, file.as);
    if (existsSync(target) && (await sha256File(target)) === file.sha256) continue;
    const url = `${base}/${m.repo}/resolve/${m.revision}/${file.path}`;
    opts.log?.(`downloading ${url}`);
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`download failed (${res.status}) for ${file.path}`);
    const part = `${target}.part`;
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(part));
    const got = await sha256File(part);
    if (got !== file.sha256) { rmSync(part, { force: true }); throw new Error(`checksum mismatch for ${file.path}`); }
    renameSync(part, target);
  }
  // The vocabulary: one piece per line, and the scores as little-endian float32, in id order.
  const tj = JSON.parse(readFileSync(join(f.dir, "tokenizer.json"), "utf8")) as { model: { type: string; vocab: [string, number][] } };
  if (tj.model.type !== "Unigram") throw new Error(`unsupported tokenizer ${tj.model.type}`);
  const pieces = tj.model.vocab.map(([p]) => p);
  if (pieces.some((p) => p.includes("\n"))) throw new Error("a vocabulary piece contains a line break");
  const scores = new Float32Array(tj.model.vocab.map(([, s]) => s));
  writeFileSync(f.vocab, pieces.join("\n"));
  writeFileSync(f.scores, Buffer.from(scores.buffer));
  rmSync(join(f.dir, "tokenizer.json"), { force: true });
  writeFileSync(f.ready, `${m.id}\n`);
  return f;
}
