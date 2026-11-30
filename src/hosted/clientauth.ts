// private_key_jwt client authentication (RFC 7523 §2.2, OpenID Connect Core §9): the client proves who it is at
// the token endpoint with a short-lived JWT signed by a key it publishes (jwks_uri or jwks in its metadata).
// ChatGPT's Client ID Metadata Document uses this.
import { createPublicKey, verify as cryptoVerify } from "node:crypto";

type JsonWebKey = { kty?: string; kid?: string; use?: string; alg?: string; [k: string]: unknown };
import { guardedGetText } from "./netguard.js";

export const JWT_BEARER = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

const ALGS: Record<string, { hash: string; kty: string; pss?: boolean; dsa?: boolean }> = {
  RS256: { hash: "sha256", kty: "RSA" }, RS384: { hash: "sha384", kty: "RSA" }, RS512: { hash: "sha512", kty: "RSA" },
  PS256: { hash: "sha256", kty: "RSA", pss: true }, PS384: { hash: "sha384", kty: "RSA", pss: true }, PS512: { hash: "sha512", kty: "RSA", pss: true },
  ES256: { hash: "sha256", kty: "EC", dsa: true }, ES384: { hash: "sha384", kty: "EC", dsa: true }, ES512: { hash: "sha512", kty: "EC", dsa: true },
};
export const SUPPORTED_ALGS = Object.keys(ALGS);

export class ClientAuthError extends Error {}

export interface KeyedClient { client_id: string; jwks?: { keys: JsonWebKey[] }; jwks_uri?: string }

const b64json = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

/** The claims of a JWT without verifying it (only to find out which client it claims to be). */
export function peekJwt(jwt: string): Record<string, unknown> | undefined {
  try { return b64json(jwt.split(".")[1]); } catch { return undefined; }
}

export class ClientAssertionVerifier {
  private jwksCache = new Map<string, { keys: JsonWebKey[]; until: number }>();
  private seen = new Map<string, number>(); // jti -> exp, against replays

  constructor(private opts: { audiences: string[]; fetchImpl?: typeof fetch; allowInsecure?: boolean }) {}

  private async keysFor(client: KeyedClient, refresh = false): Promise<JsonWebKey[]> {
    if (client.jwks?.keys) return client.jwks.keys;
    const uri = client.jwks_uri;
    if (!uri) throw new ClientAuthError("the client publishes no keys (jwks or jwks_uri)");
    const hit = this.jwksCache.get(uri);
    if (hit && hit.until > Date.now() && !refresh) return hit.keys;
    let text: string | undefined;
    if (this.opts.fetchImpl || this.opts.allowInsecure) {
      const r = await (this.opts.fetchImpl ?? fetch)(uri, { redirect: "error", signal: AbortSignal.timeout(5000) });
      text = r.ok ? await r.text() : undefined;
    } else {
      const r = await guardedGetText(uri, { timeoutMs: 5000, maxBytes: 64_000 });
      text = r?.status === 200 ? r.text : undefined;
    }
    if (!text) throw new ClientAuthError("couldn't fetch the client's keys");
    const keys = (JSON.parse(text) as { keys?: JsonWebKey[] }).keys;
    if (!Array.isArray(keys) || !keys.length) throw new ClientAuthError("the client's key set is empty");
    this.jwksCache.set(uri, { keys, until: Date.now() + 10 * 60_000 });
    return keys;
  }

  /** Throws ClientAuthError unless `assertion` is a valid, fresh, unused JWT from `client` for this server. */
  async verify(assertion: string, client: KeyedClient): Promise<void> {
    const parts = assertion.split(".");
    if (parts.length !== 3) throw new ClientAuthError("client_assertion isn't a JWT");
    let header: { alg?: string; kid?: string }, claims: Record<string, unknown>;
    try { header = b64json(parts[0]); claims = b64json(parts[1]); } catch { throw new ClientAuthError("client_assertion isn't a JWT"); }
    const alg = ALGS[header.alg ?? ""];
    if (!alg) throw new ClientAuthError(`unsupported signing algorithm ${String(header.alg)}`);

    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== client.client_id || claims.sub !== client.client_id) throw new ClientAuthError("iss and sub must be the client_id");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.some((a) => typeof a === "string" && this.opts.audiences.includes(a.replace(/\/$/, "")))) throw new ClientAuthError("aud isn't this server");
    if (typeof claims.exp !== "number" || claims.exp < now - 30) throw new ClientAuthError("client_assertion expired");
    if (claims.exp > now + 3600) throw new ClientAuthError("client_assertion lives too long");
    if (typeof claims.nbf === "number" && claims.nbf > now + 30) throw new ClientAuthError("client_assertion not valid yet");
    if (typeof claims.jti !== "string" || !claims.jti) throw new ClientAuthError("client_assertion has no jti");

    const signed = Buffer.from(`${parts[0]}.${parts[1]}`), signature = Buffer.from(parts[2], "base64url");
    const check = (keys: JsonWebKey[]) => keys
      .filter((k) => k.kty === alg.kty && (!header.kid || k.kid === header.kid) && (!k.use || k.use === "sig"))
      .some((k) => {
        try {
          const key = createPublicKey({ key: k, format: "jwk" });
          return cryptoVerify(alg.hash, signed, alg.pss ? { key, padding: 6 /* RSA_PKCS1_PSS_PADDING */, saltLength: -1 } : alg.dsa ? { key, dsaEncoding: "ieee-p1363" } : key, signature);
        } catch { return false; }
      });
    let ok = check(await this.keysFor(client));
    if (!ok && client.jwks_uri) ok = check(await this.keysFor(client, true)); // keys may have rotated
    if (!ok) throw new ClientAuthError("client_assertion signature doesn't verify");

    for (const [j, exp] of this.seen) if (exp < now) this.seen.delete(j);
    const replayKey = `${client.client_id} ${claims.jti}`;
    if (this.seen.has(replayKey)) throw new ClientAuthError("client_assertion was already used");
    this.seen.set(replayKey, claims.exp as number);
  }
}
