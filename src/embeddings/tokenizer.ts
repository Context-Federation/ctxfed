// A small Unigram (SentencePiece-style) tokenizer for the local embedding model, written for low memory: the vocabulary
// is a Map from piece to id plus a Float32Array of scores, loaded from two plain files made once from the model's
// tokenizer.json (see model.ts). Segmentation is the usual Viterbi search for the most probable split of each word.
import { readFileSync } from "node:fs";

export interface UnigramFiles { vocab: string; scores: string }

export class UnigramTokenizer {
  private readonly ids = new Map<string, number>();
  private readonly scores: Float32Array;
  private readonly maxPiece: number;
  private readonly unkScore: number;

  constructor(pieces: string[], scores: Float32Array, private readonly special: { bos: number; eos: number; unk: number; reserved: number }) {
    this.scores = scores;
    let max = 1, min = 0;
    pieces.forEach((p, i) => {
      if (i < special.reserved) return;      // <s>, <pad>, </s>, <unk> are never matched in text
      this.ids.set(p, i);
      if (p.length > max) max = p.length;
      if (scores[i] < min) min = scores[i];
    });
    this.maxPiece = max;
    this.unkScore = min - 10;
  }

  static load(files: UnigramFiles, special = { bos: 0, eos: 2, unk: 3, reserved: 4 }): UnigramTokenizer {
    const pieces = readFileSync(files.vocab, "utf8").split("\n");
    const buf = readFileSync(files.scores);
    const scores = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    if (scores.length !== pieces.length) throw new Error("vocabulary and scores differ in length");
    return new UnigramTokenizer(pieces, scores, special);
  }

  /** Token ids with the start and end markers, at most `max` long. */
  encode(text: string, max = 512): number[] {
    const out = [this.special.bos];
    const words = text.normalize("NFKC").replace(/\s+/g, " ").trim().split(" ");
    for (const w of words) {
      if (!w) continue;
      for (const id of this.word([..."▁" + w])) {
        if (id === this.special.unk && out[out.length - 1] === this.special.unk) continue;   // runs of unknowns fuse
        out.push(id);
        if (out.length >= max - 1) break;
      }
      if (out.length >= max - 1) break;
    }
    out.push(this.special.eos);
    return out;
  }

  private word(chars: string[]): number[] {
    const n = chars.length;
    const best = new Float64Array(n + 1).fill(-Infinity);
    const from = new Int32Array(n + 1), tok = new Int32Array(n + 1);
    best[0] = 0;
    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      let piece = "", single = false;
      for (let len = 1; len <= this.maxPiece && i + len <= n; len++) {
        piece += chars[i + len - 1];
        const id = this.ids.get(piece);
        if (id === undefined) continue;
        if (len === 1) single = true;
        const s = best[i] + this.scores[id];
        if (s > best[i + len]) { best[i + len] = s; from[i + len] = i; tok[i + len] = id; }
      }
      if (!single) {
        const s = best[i] + this.unkScore;
        if (s > best[i + 1]) { best[i + 1] = s; from[i + 1] = i; tok[i + 1] = this.special.unk; }
      }
    }
    const ids: number[] = [];
    for (let k = n; k > 0; k = from[k]) ids.push(tok[k]);
    return ids.reverse();
  }
}
