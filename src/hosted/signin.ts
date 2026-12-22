// Sign-in with an external identity provider over OpenID Connect (Google, Microsoft, Okta, Keycloak, …).
// Authorization code flow with PKCE, state bound to a browser cookie, and a nonce.
// The ID token comes straight from the provider's token endpoint over TLS, so per OIDC Core §3.1.3.7 (6)
// we validate iss / aud / exp / nonce and rely on TLS instead of checking the signature.
import { createHash, randomBytes } from "node:crypto";
import type { CF } from "../cf.js";
import { ulid } from "ulid";
import { nowIso } from "../util.js";

export interface OidcProviderConfig {
  /** Short id used in URLs, e.g. "google". */
  id: string;
  /** Button text: "Continue with <label>". */
  label: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes?: string[];
}

/** Who may create an account by signing in: nobody, anyone, or people with a verified email at these domains. */
export type SignupPolicy = "off" | "open" | { domains: string[] };

export interface Identity {
  issuer: string;
  subject: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
}

interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string }
/** Where sign-in continues: an AI-tool authorization (txn) or a web page (returnTo). */
export type SignInTarget = { txn: string } | { returnTo: string };
interface PendingSignIn { provider: string; target: SignInTarget; verifier: string; nonce: string; browser: string }

const STATE_TTL_S = 600;
const b64url = (b: Buffer) => b.toString("base64url");
const nowS = () => Math.floor(Date.now() / 1000);

export const PRESETS: Record<string, { label: string; issuer: string }> = {
  google: { label: "Google", issuer: "https://accounts.google.com" },
  microsoft: { label: "Microsoft", issuer: "https://login.microsoftonline.com/common/v2.0" },
};

/** Reads providers from the environment: CF_OIDC_<ID>_CLIENT_ID / _CLIENT_SECRET [/ _ISSUER / _LABEL]. */
export function providersFromEnv(env: NodeJS.ProcessEnv = process.env): OidcProviderConfig[] {
  const ids = new Set<string>();
  for (const k of Object.keys(env)) {
    const m = /^CF_OIDC_([A-Z0-9]+)_CLIENT_ID$/.exec(k);
    if (m) ids.add(m[1]);
  }
  return [...ids].sort().map((ID) => {
    const id = ID.toLowerCase();
    const get = (s: string) => env[`CF_OIDC_${ID}_${s}`];
    const issuer = get("ISSUER") ?? PRESETS[id]?.issuer;
    const clientSecret = get("CLIENT_SECRET");
    if (!issuer) throw new Error(`CF_OIDC_${ID}_ISSUER is required (no preset for "${id}")`);
    if (!clientSecret) throw new Error(`CF_OIDC_${ID}_CLIENT_SECRET is required`);
    return { id, label: get("LABEL") ?? PRESETS[id]?.label ?? id, issuer, clientId: get("CLIENT_ID")!, clientSecret };
  });
}

export function signupPolicyFromEnv(v = process.env.CF_SIGNUP): SignupPolicy {
  if (!v || v === "off") return "off";
  if (v === "open") return "open";
  if (v.startsWith("domains:")) return { domains: v.slice(8).split(",").map((d) => d.trim().toLowerCase()).filter(Boolean) };
  throw new Error(`CF_SIGNUP must be off, open or domains:example.com,example.org (got "${v}")`);
}

/** CF_SPACE_INVITES: whether an invitation to a shared space also opens an account: on, off, or how many accounts one owner's
 *  invitations may open in 30 days. Unset: on while CF_SIGNUP is off. */
export function invitesOpenAccountsFromEnv(v = process.env.CF_SPACE_INVITES): boolean | { perOwner: number } | undefined {
  if (!v) return undefined;
  if (v === "on" || v === "off") return v === "on";
  if (/^[1-9]\d{0,4}$/.test(v)) return { perOwner: Number(v) };
  throw new Error(`CF_SPACE_INVITES must be on, off or a number of accounts (got "${v}")`);
}

export class OidcSignIn {
  private discovery = new Map<string, { doc: Discovery; until: number }>();
  readonly providers: Map<string, OidcProviderConfig>;

  constructor(
    private cf: CF,
    providers: OidcProviderConfig[],
    private baseUrl: URL,
    private opts: { fetchImpl?: typeof fetch; allowInsecureIssuer?: boolean } = {},
  ) {
    this.providers = new Map(providers.map((p) => [p.id, p]));
    for (const p of providers) {
      if (!/^[a-z0-9-]+$/.test(p.id)) throw new Error(`Provider id "${p.id}" must be lowercase letters, digits or dashes`);
      if (!p.issuer.startsWith("https://") && !opts.allowInsecureIssuer) throw new Error(`Issuer for "${p.id}" must use https`);
    }
  }

  redirectUri(id: string) {
    return new URL(`/signin/${id}/callback`, this.baseUrl).href;
  }

  private get fetch() {
    return this.opts.fetchImpl ?? fetch;
  }

  private async discover(p: OidcProviderConfig): Promise<Discovery> {
    const hit = this.discovery.get(p.id);
    if (hit && hit.until > Date.now()) return hit.doc;
    const res = await this.fetch(`${p.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`Discovery failed for ${p.id}: HTTP ${res.status}`);
    const doc = (await res.json()) as Discovery;
    if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.issuer) throw new Error(`Discovery document for ${p.id} is incomplete`);
    this.discovery.set(p.id, { doc, until: Date.now() + 3600_000 });
    return doc;
  }

  /** Starts sign-in for an authorization transaction. Returns the provider URL and a value to keep in a browser cookie. */
  async start(providerId: string, target: SignInTarget): Promise<{ url: string; browser: string }> {
    const p = this.providers.get(providerId);
    if (!p) throw new Error("Unknown sign-in provider");
    const d = await this.discover(p);
    const state = b64url(randomBytes(24)), verifier = b64url(randomBytes(32)), nonce = b64url(randomBytes(16)), browser = b64url(randomBytes(24));
    const pending: PendingSignIn = { provider: p.id, target, verifier, nonce, browser };
    this.cf.store.db.prepare("INSERT INTO signin_states (state, json, expires) VALUES (?, ?, ?)").run(state, JSON.stringify(pending), nowS() + STATE_TTL_S);
    const url = new URL(d.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code", client_id: p.clientId, redirect_uri: this.redirectUri(p.id), scope: (p.scopes ?? ["openid", "email", "profile"]).join(" "),
      state, nonce, code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", prompt: "select_account",
    }).toString();
    return { url: url.href, browser };
  }

  /** Finishes sign-in: exchanges the code and validates the ID token. Returns the transaction id and who signed in. */
  async finish(providerId: string, params: { code?: string; state?: string; error?: string }, browserCookie: string | undefined): Promise<{ target: SignInTarget; identity: Identity }> {
    if (params.error) throw new SignInError(`The provider said: ${params.error}`);
    if (!params.state || !params.code) throw new SignInError("Missing code or state");
    const row = this.cf.store.db.prepare("SELECT json, expires FROM signin_states WHERE state = ?").get(params.state) as { json: string; expires: number } | undefined;
    this.cf.store.db.prepare("DELETE FROM signin_states WHERE state = ? OR expires < ?").run(params.state, nowS()); // single use
    if (!row || row.expires < nowS()) throw new SignInError("This sign-in link has expired");
    const pending = JSON.parse(row.json) as PendingSignIn;
    if (pending.provider !== providerId) throw new SignInError("Provider mismatch");
    if (!browserCookie || browserCookie !== pending.browser) throw new SignInError("Sign-in was started in a different browser");

    const p = this.providers.get(providerId)!;
    const d = await this.discover(p);
    const res = await this.fetch(d.token_endpoint, {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: params.code, redirect_uri: this.redirectUri(p.id),
                                  client_id: p.clientId, client_secret: p.clientSecret, code_verifier: pending.verifier }).toString(),
    });
    if (!res.ok) throw new SignInError(`Token exchange failed (HTTP ${res.status})`);
    const { id_token } = (await res.json()) as { id_token?: string };
    if (!id_token) throw new SignInError("The provider returned no ID token");
    const claims = decodeJwtPayload(id_token);

    // Multi-tenant issuers (Microsoft "common") use a {tenantid} template.
    const expectedIss = d.issuer.includes("{tenantid}") && typeof claims.tid === "string" ? d.issuer.replace("{tenantid}", claims.tid) : d.issuer;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== expectedIss) throw new SignInError("ID token issuer mismatch");
    if (!aud.includes(p.clientId)) throw new SignInError("ID token audience mismatch");
    if (aud.length > 1 && claims.azp !== p.clientId) throw new SignInError("ID token azp mismatch");
    if (typeof claims.exp !== "number" || claims.exp < nowS() - 60) throw new SignInError("ID token expired");
    if (claims.nonce !== pending.nonce) throw new SignInError("ID token nonce mismatch");
    if (typeof claims.sub !== "string" || !claims.sub) throw new SignInError("ID token has no subject");

    const email = typeof claims.email === "string" ? claims.email.toLowerCase() : undefined;
    return {
      target: pending.target,
      identity: { issuer: String(claims.iss), subject: claims.sub, email, emailVerified: claims.email_verified === true || claims.email_verified === "true",
                  name: typeof claims.name === "string" ? claims.name : undefined },
    };
  }
}

export class SignInError extends Error {}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new SignInError("Malformed ID token");
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new SignInError("Malformed ID token");
  }
}

// ---- identities: linking provider accounts to users ----------------------------


export function userForIdentity(cf: CF, issuer: string, subject: string): string | undefined {
  const row = cf.store.db.prepare("SELECT user FROM identities WHERE issuer = ? AND subject = ?").get(issuer, subject) as { user: string } | undefined;
  return row?.user;
}

/** Links (or refreshes) a provider account. The email and whether the provider verified it are updated on every sign-in. */
export function linkIdentity(cf: CF, user: string, id: Pick<Identity, "issuer" | "subject" | "email"> & { emailVerified?: boolean }) {
  if (!cf.store.user(user)) throw new Error(`No user "${user}"`);
  cf.store.db.prepare(`INSERT INTO identities (issuer, subject, user, email, verified, created_at) VALUES (?, ?, ?, ?, ?, ?)
                       ON CONFLICT (issuer, subject) DO UPDATE SET email = excluded.email, verified = excluded.verified`)
    .run(id.issuer, id.subject, user, id.email ?? null, id.emailVerified ? 1 : 0, nowIso());
}

export function identitiesForUser(cf: CF, user: string): { issuer: string; subject: string; email: string | null }[] {
  return cf.store.db.prepare("SELECT issuer, subject, email FROM identities WHERE user = ?").all(user) as { issuer: string; subject: string; email: string | null }[];
}

/** The user who has signed in with this email, as verified by their provider. */
export function userByVerifiedEmail(cf: CF, email: string): string | undefined {
  const row = cf.store.db.prepare("SELECT user FROM identities WHERE email = ? AND verified = 1 ORDER BY created_at LIMIT 1").get(email.toLowerCase()) as { user: string } | undefined;
  return row?.user;
}

/** May this identity create a new account under the policy? */
export function signupAllowed(policy: SignupPolicy, id: Identity): boolean {
  if (policy === "off") return false;
  if (policy === "open") return true;
  if (!id.email || !id.emailVerified) return false; // domain policies trust only verified emails
  const domain = id.email.split("@")[1];
  return policy.domains.includes(domain);
}

/** A new account's id: opaque, so it reveals nothing about the person and never needs to change. */
export function newUserId(): string {
  return `usr_${ulid().toLowerCase()}`;
}

/** A user's email: the most recently linked identity whose provider verified it. Unverified emails are never used,
 *  for display or for decisions (admin, invites): some providers let people put any address there. */
export function primaryEmail(cf: CF, user: string): string | undefined {
  const row = cf.store.db.prepare("SELECT email FROM identities WHERE user = ? AND email IS NOT NULL AND verified = 1 ORDER BY created_at DESC LIMIT 1").get(user) as { email: string } | undefined;
  return row?.email;
}

/** Every email of this person that a provider verified, lower case. */
export function verifiedEmails(cf: CF, user: string): string[] {
  return (cf.store.db.prepare("SELECT DISTINCT lower(email) AS email FROM identities WHERE user = ? AND email IS NOT NULL AND verified = 1").all(user) as { email: string }[]).map((r) => r.email);
}

/** How to show a user to themselves and others: "Name <email>", or just the name or id. */
export function displayName(cf: CF, user: string): { name: string; email?: string } {
  return { name: cf.store.user(user)?.label ?? user, email: primaryEmail(cf, user) };
}
