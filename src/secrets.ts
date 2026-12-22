// Secrets guard (spec §8.3). Source locators are never scanned.
import { hasJwt } from "./library/redact.js";

const PATTERNS: [string, RegExp][] = [
  ["PEM private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["AWS access key id", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
  ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ["Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
  ["API key", /\bsk-(?:[a-z]+-)?[A-Za-z0-9_-]{20,}\b/],
  ["Stripe key", /\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}\b/],
  ["Linear key", /\blin_(api|oauth)_[A-Za-z0-9]{32,}\b/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["Context Federation key", /\bcfk_[A-Za-z0-9_-]{24,}\b/],
];

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

/** Returns a description of what looks like a credential, or null. */
export function findSecret(text: string): string | null {
  for (const [name, re] of PATTERNS) if (re.test(text)) return name;
  if (hasJwt(text)) return "JWT";
  // A long high-entropy token near a credential word. Path segments and snake_case identifiers are exempt.
  if (/\b(password|passwd|token|secret|api[_ -]?key|key)\b/i.test(text)) {
    for (const tok of text.split(/[\s"'`=:,;()]+/)) {
      if (tok.length < 24 || tok.includes("/") || /^[a-z0-9]+(_[a-z0-9]+)+$/.test(tok)) continue;
      const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(tok)).length;
      if (classes >= 2 && entropy(tok) >= 3.5) return "high-entropy string next to a credential word";
    }
  }
  return null;
}
