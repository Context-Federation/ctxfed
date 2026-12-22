// Replaces secrets in session text before it leaves the device (and again on the server), as
// [REDACTED:<kind>:<first 8 hex of sha256>], so the same secret still matches itself (spec §8.2).
import { createHash } from "node:crypto";
import type { Entry, Part } from "./types.js";

const RULES: [string, RegExp][] = [
  ["aws_access_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["github_token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/g],
  ["gitlab_token", /\bglpat-[A-Za-z0-9_-]{20,}\b/g],
  ["slack_token", /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g],
  ["stripe_key", /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g],
  ["api_key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g],
  ["linear_key", /\blin_(?:api|oauth)_[A-Za-z0-9]{32,}\b/g],
  ["google_api_key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["cf_key", /\bcf[kd]_[A-Za-z0-9_-]{24,}\b/g],
  ["connection_string", /\b[a-z][a-z0-9+]{0,20}:\/\/[^\s:/@]{1,256}:[^\s@/]{3,256}@[^\s]+/gi],
];
// KEY=value / "token": "value" assignments with a credential-ish name and a long value. Repeats are bounded so the
// pattern stays linear on hostile input (e.g. "TOKENTOKEN…" without an "=").
const ASSIGNMENT = /\b([A-Z0-9_]{0,40}(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]{0,40})\s*[:=]\s*["']?([^\s"']{12,})["']?/gi;

// Signed tokens (JWT): "eyJ…", "eyJ…" and a signature, with dots between. A regex that tries every "eyJ" takes time
// squared on "-eyJ-eyJ-eyJ…", so each run of token characters and dots is taken once and looked at part by part.
const DOTTED = /(?<![\w.-])[\w.-]{27,}/g;
/** Calls `found` with the start and end of each token in the text, in order. */
function eachJwt(text: string, found: (start: number, end: number) => void) {
  if (!text.includes(".eyJ")) return;
  for (const m of text.matchAll(DOTTED)) {
    const parts = m[0].split(".");
    for (let i = 0, at = m.index; i + 2 < parts.length; at += parts[i].length + 1, i++) {
      if (!/^eyJ[\w-]{8}/.test(parts[i + 1])) continue;
      const head = /\beyJ[\w-]{8}/.exec(parts[i]);
      let sig = parts[i + 2].length;
      while (parts[i + 2][sig - 1] === "-") sig--;                 // it ends at the end of a word
      if (!head || sig < 8) continue;
      found(at + head.index, at + parts[i].length + 1 + parts[i + 1].length + 1 + sig);
      at += parts[i].length + 1 + parts[i + 1].length + 1; i += 2;    // go on after the signature
    }
  }
}
export const hasJwt = (text: string) => { let hit = false; eachJwt(text, () => { hit = true; }); return hit; };

const tag = (kind: string, secret: string) => `[REDACTED:${kind}:${createHash("sha256").update(secret).digest("hex").slice(0, 8)}]`;

/** PEM private keys, found with indexOf: a regex with a lazy body is quadratic on many BEGIN lines without an END. */
function redactPrivateKeys(text: string, counted: () => void): string {
  const BEGIN = /-----BEGIN [A-Z ]{0,20}PRIVATE KEY-----/y, END = /-----END [A-Z ]{0,20}PRIVATE KEY-----/y;
  let out = "", last = 0, i = 0;
  while ((i = text.indexOf("-----BEGIN ", i)) !== -1) {
    BEGIN.lastIndex = i;
    if (!BEGIN.test(text)) { i += 11; continue; }
    const e = text.indexOf("-----END ", BEGIN.lastIndex);
    if (e === -1) break;                                                  // no END anywhere after: nothing more to find
    END.lastIndex = e;
    if (e - i > 16384 || !END.test(text)) { i = BEGIN.lastIndex; continue; }
    out += text.slice(last, i) + tag("private_key", text.slice(i, END.lastIndex));
    counted();
    last = i = END.lastIndex;
  }
  return last ? out + text.slice(last) : text;
}

/** Redacts one string; returns it and how many secrets were replaced. */
export function redactText(text: string): { text: string; count: number } {
  let count = 0;
  let out = redactPrivateKeys(text, () => count++);
  let done = 0, kept = "";
  eachJwt(out, (from, to) => { count++; kept += out.slice(done, from) + tag("jwt", out.slice(from, to)); done = to; });
  if (done) out = kept + out.slice(done);
  for (const [kind, re] of RULES) out = out.replace(re, (m) => { if (m.startsWith("[REDACTED:")) return m; count++; return tag(kind, m); });
  out = out.replace(ASSIGNMENT, (m, name: string, value: string) => {
    if (value.startsWith("[REDACTED:") || /^\$\{?[A-Z_]+\}?$/.test(value) || /^(true|false|null|undefined)$/i.test(value)) return m;
    count++;
    return m.replace(value, tag("secret", value));
  });
  return { text: out, count };
}

/** Redacts any JSON value (strings at any depth). */
export function redactValue<T>(value: T): { value: T; count: number } {
  let count = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") { const r = redactText(v); count += r.count; return r.text; }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: walk(value) as T, count };
}

export function redactEntries(entries: Entry[]): { entries: Entry[]; count: number } {
  let count = 0;
  const out = entries.map((e) => { const r = redactValue(e.parts as Part[]); count += r.count; return { ...e, parts: r.value }; });
  return { entries: out, count };
}
