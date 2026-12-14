// The local embedding worker: a child process, so the model's memory (about 250 MB) is separate from the server's,
// can be capped, and goes away entirely when the worker stops. Started by LocalEmbedder (local.ts), never imported.
//
//   node worker.js prepare <cacheDir> [baseUrl]   download and prepare the model files, then exit
//   node worker.js serve <cacheDir> <threads>     load the model and answer embed requests over IPC
import { E5_SMALL, prepareModel, preparedFiles } from "./model.js";
import { UnigramTokenizer } from "./tokenizer.js";

type OrtTensor = { data: Float32Array; dims: number[] };
interface Ort {
  Tensor: new (type: "int64", data: BigInt64Array, dims: number[]) => unknown;
  InferenceSession: { create(path: string, opts: Record<string, unknown>): Promise<{ inputNames: string[]; outputNames: string[]; run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensor>> }> };
}

const [mode, cacheDir, arg] = process.argv.slice(2);
const send = (m: Record<string, unknown>) => process.send?.(m);
const rss = () => Math.round(process.memoryUsage().rss / 1048576);

/** Token slots (batch size × padded length) per model run: bounds the attention buffers whatever the input. */
const SLOTS = 2048;

async function serve() {
  const m = E5_SMALL;
  const f = preparedFiles(cacheDir, m);
  // A variable specifier: onnxruntime-node is an optional peer dependency, installed only where embeddings are used.
  const name = "onnxruntime-node";
  const ort = ((await import(name)) as { default?: Ort } & Ort);
  const rt: Ort = ort.default ?? ort;
  const tok = UnigramTokenizer.load({ vocab: f.vocab, scores: f.scores });
  const session = await rt.InferenceSession.create(f.model, {
    intraOpNumThreads: Math.max(1, Number(arg) || 1), interOpNumThreads: 1, executionMode: "sequential",
    graphOptimizationLevel: "all", enableCpuMemArena: false,
  });
  const typeIds = session.inputNames.includes("token_type_ids");

  const run = async (enc: number[][]): Promise<Float32Array[]> => {
    const n = enc.length, len = Math.max(...enc.map((e) => e.length));
    const ids = new BigInt64Array(n * len).fill(1n), mask = new BigInt64Array(n * len);
    enc.forEach((e, i) => e.forEach((v, j) => { ids[i * len + j] = BigInt(v); mask[i * len + j] = 1n; }));
    const feeds: Record<string, unknown> = { input_ids: new rt.Tensor("int64", ids, [n, len]), attention_mask: new rt.Tensor("int64", mask, [n, len]) };
    if (typeIds) feeds.token_type_ids = new rt.Tensor("int64", new BigInt64Array(n * len), [n, len]);
    const out = (await session.run(feeds))[session.outputNames[0]];
    const d = out.dims[2], h = out.data;
    // Mean pooling over real tokens, then unit length.
    return enc.map((e, i) => {
      const v = new Float32Array(d);
      for (let j = 0; j < e.length; j++) for (let k = 0; k < d; k++) v[k] += h[(i * len + j) * d + k];
      let s = 0;
      for (let k = 0; k < d; k++) s += v[k] * v[k];
      s = Math.sqrt(s) || 1;
      for (let k = 0; k < d; k++) v[k] /= s;
      return v;
    });
  };

  const embed = async (texts: string[], kind: "query" | "passage") => {
    const prefix = kind === "query" ? m.queryPrefix : m.passagePrefix;
    const enc = texts.map((t) => tok.encode(prefix + t, m.maxTokens));
    // Sorted by length so padding stays small; split so no run exceeds SLOTS token slots.
    const order = enc.map((_, i) => i).sort((a, b) => enc[a].length - enc[b].length);
    const out: Float32Array[] = new Array(texts.length);
    for (let i = 0; i < order.length;) {
      let j = i + 1;
      while (j < order.length && (j - i + 1) * enc[order[j]].length <= SLOTS) j++;
      const part = order.slice(i, j);
      const vecs = await run(part.map((p) => enc[p]));
      part.forEach((p, k) => { out[p] = vecs[k]; });
      i = j;
    }
    return out;
  };

  process.on("message", (msg: { t: string; id: number; texts: string[]; kind: "query" | "passage" }) => {
    if (msg.t !== "embed") return;
    embed(msg.texts, msg.kind)
      .then((vectors) => send({ t: "result", id: msg.id, vectors, rss: rss() }))
      .catch((e: Error) => send({ t: "error", id: msg.id, message: e.message, rss: rss() }));
  });
  setInterval(() => send({ t: "rss", rss: rss() }), 2000).unref();
  process.on("disconnect", () => process.exit(0));
  send({ t: "ready", model: m.id, rss: rss() });
}

if (mode === "prepare") {
  prepareModel(cacheDir, E5_SMALL, { baseUrl: arg || undefined, log: (s) => console.error(`embeddings: ${s}`) })
    .then(() => process.exit(0))
    .catch((e: Error) => { console.error(`embeddings: ${e.message}`); process.exit(1); });
} else if (mode === "serve") {
  serve().catch((e: Error) => { send({ t: "failed", message: e.message }); process.exit(1); });
}
