import { join } from "node:path";
import { fileURLToPath } from "node:url";
// Hosted / self-hosted mode: Streamable HTTP + OAuth 2.1 (spec §5.1, §9).
import { randomBytes } from "node:crypto";
import { enableLogs, errorFields, log } from "../log.js";
import { count } from "../metrics.js";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { type PurgeOptions, schedulePurge } from "./purge.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { CF } from "../cf.js";
import { buildServer } from "../mcp.js";
import { addUser, checkPassword, countInvitedSignup, invitedSignup, takeInvite } from "./accounts.js";
import { grantsFor } from "./grants.js";
import { lockMessage, PasswordGuard, type PasswordGuardOptions } from "./password-guard.js";
import { CFOAuthProvider, type PendingAuthorization, txnFromBrowser } from "./oauth.js";
import { ClientAssertionVerifier, ClientAuthError, JWT_BEARER, type KeyedClient, peekJwt, SUPPORTED_ALGS } from "./clientauth.js";
import { renderConsent, renderError, renderLogin, renderMessage, renderPage, renderWebLogin, type LoginOptions } from "./pages.js";
import { safeReturn, Sessions } from "./sessions.js";
import { mountClaudeCodeHooks } from "./claudecode.js";
import { type AppNotice, mountApi } from "./api.js";
import { asRefusal, type BeforeConnect, type SettingsApiOptions } from "./api-settings.js";
import { mountLibraryDeviceApi } from "./api-library.js";
import { mountSkillsDeviceApi } from "./api-skills.js";
import { Library, type LibraryLimits } from "../library/store.js";
import type { ImportReport } from "../bundle.js";
import { type Identity, linkIdentity, primaryEmail, type OidcProviderConfig, OidcSignIn, SignInError, type SignupPolicy, signupAllowed, newUserId,
         type SignInTarget, userForIdentity } from "./signin.js";

export interface HostedOptions {
  /** Public base URL, e.g. https://cf.example.com. The MCP endpoint is <base>/mcp. */
  baseUrl: URL;
  /** Dev only: accept http://localhost client metadata URLs. */
  allowInsecureCimd?: boolean;
  fetchImpl?: typeof fetch;
  /** Allow user + password sign-in (default true). */
  passwordLogin?: boolean;
  /** Per-account limit on failed password attempts (on top of the per-IP rate limit). */
  passwordGuard?: PasswordGuardOptions;
  /** OpenID Connect identity providers for "Continue with …" sign-in. */
  oidc?: OidcProviderConfig[];
  /** Who may create an account by signing in with a provider (default "off": invited or linked users only). */
  signup?: SignupPolicy;
  /** Lets someone sign up when the policy alone wouldn't, e.g. a product's invite list. Only asked for verified emails. */
  allowSignup?: (identity: Identity) => boolean | Promise<boolean>;
  /** A brake on open sign-up: at most this many new accounts per day (UTC) through the sign-up policy or an invitation to a space (default 100). Accounts an admin made don't count. */
  maxSignupsPerDay?: number;
  /** Whether an invitation to a shared space also opens an account, for the invited address once its provider verified it,
   *  while the invitation waits and its sender owns the space. `perOwner`: accounts one owner's invitations open in 30 days
   *  (default 20). On unless said otherwise when `signup` is "off", where people come by invitation only. */
  invitesOpenAccounts?: boolean | { perOwner: number };
  /** What a person without an account sees after signing in with a provider (default: a short refusal). */
  noAccountMessage?: string;
  /** The server's terms and privacy policy (absolute URLs), linked on the sign-in pages. */
  legal?: { terms?: string; privacy?: string };
  /** Called after an account is created by sign-up, e.g. to set up a plan. */
  onSignup?: (user: string, identity: Identity) => void | Promise<void>;
  /** Called before a new connection is approved. Return a message to refuse it (e.g. a plan's connection limit), with links
   *  to where the person can do something about it. The app asks too, without a client id, to say it above the AI tools. */
  beforeConnect?: BeforeConnect;
  /** Return a message to refuse creating a shared space from the web page (e.g. a plan limit). */
  beforeCreateSpace?: (user: string) => string | undefined | Promise<string | undefined>;
  /** Return a message to refuse a bundle import after its preview (e.g. a plan's item limit). */
  beforeImport?: (user: string, preview: ImportReport) => string | undefined | Promise<string | undefined>;
  /** Return a message to refuse deleting an account. */
  beforeDeleteUser?: (user: string) => string | undefined | Promise<string | undefined>;
  /** Called after an account is deleted (remove the product's own data, cancel billing). */
  onDeleteUser?: (user: string) => void | Promise<void>;
  /** A product's old pages that now live in the web app: path → app path (GET redirects). */
  movedPages?: Record<string, string>;
  /** The built-in admin data (people, invites) for self-hosted servers; products with their own /admin set false. */
  coreAdmin?: boolean;
  /** Whether this person sees the web app's Admin page; the product serves its data at /api/v1/admin. */
  appIsAdmin?: (user: string) => boolean;
  /** Extra menu links in the web app for one person. */
  appLinksFor?: (user: string) => { href: string; label: string }[];
  /** A person's plan in a few words ("Team, 3 of 5 seats used"), for the row in Settings that leads to it. */
  appPlanFor?: (user: string) => string | undefined;
  /** What a product has to say to this person on Home, the most important first ("Your last payment didn't go through"). */
  appNoticesFor?: (user: string) => AppNotice[];
  /** Somebody left a space or was taken out of it; what a product answers is added to what the owner reads ("They still have a seat"). */
  onMemberGone?: SettingsApiOptions["onMemberGone"];
  /** Who can read a shared space's documents, where a product has a limit on that: said where documents are added. */
  appDocumentsNote?: string;
  /** Features the web app shows when the product provides their API, e.g. ["plan"]. */
  appFeatures?: string[];
  /** A product's own JSON endpoints for the web app, under /api/v1 with the same session and CSRF checks. */
  appApi?: (router: import("express").Router, user: (res: import("express").Response) => string) => void;
  /** Where "/" sends a signed-in browser (default /app/, the web app). */
  homePath?: string;
  /** Express "trust proxy": how many proxies sit in front (default 1, e.g. Caddy). Use false when clients connect directly. */
  trustProxy?: number | boolean;
  /** Housekeeping of expired rows, at start and daily (default on). false turns it off. */
  purge?: false | PurgeOptions;
  /** The session library (default on). archiveDir keeps original session files for resume on another device; limits per plan. */
  library?: false | { archiveDir?: string; limits?: LibraryLimits };
  /** Run knowledge sources on their schedules in this process when cf.sources is set (default true). */
  sourcesScheduler?: boolean;
  /** MCP requests per connection per minute (default 300). */
  mcpRateLimit?: number;
  /** Requests per minute from one signed-in person to the web app's own API (default 300). */
  apiRateLimit?: number;
  /** Dev and tests only: allow http:// identity provider issuers. */
  allowInsecureIssuer?: boolean;
}

/** No account now, and why, in words for the person. */
class SignupRefused extends Error {
  constructor(message = "We're letting a limited number of people in each day, and today's places are taken. Please try again tomorrow.", readonly status = 429) { super(message); }
}

/** A path with ids and other variable parts masked, so logs and counters group by route. */
export function routeName(path: string): string {
  return path.split("/").map((seg) => (/^(mem|ent|lnk|con|hk|usr|spc|ses|dev|skl|p)_[A-Za-z0-9_-]+$/.test(seg) || /^[0-9a-f-]{16,}$/i.test(seg) || seg.includes("@") || /%40/.test(seg) ? ":id" : seg))
    .join("/").replace(/^\/app\/assets\/.*/, "/app/assets/*").replace(/^\/assets\/fonts\/.*/, "/assets/fonts/*").slice(0, 120) || "/";
}

const notFound = () => renderError(404, "Page not found", "There's nothing at this address.");

export function createHostedApp(cf: CF, opts: HostedOptions) {
  enableLogs();
  const issuer = new URL(opts.baseUrl.origin);
  const resource = new URL("/mcp", opts.baseUrl);
  const passwordLogin = opts.passwordLogin ?? true;
  const signin = opts.oidc?.length ? new OidcSignIn(cf, opts.oidc, opts.baseUrl, { fetchImpl: opts.fetchImpl, allowInsecureIssuer: opts.allowInsecureIssuer }) : undefined;
  if (!passwordLogin && !signin) throw new Error("Enable password sign-in or configure at least one identity provider");
  const loginOpts: LoginOptions = { password: passwordLogin, providers: (opts.oidc ?? []).map((p) => ({ id: p.id, label: p.label })), legal: opts.legal };
  const login = (txn: PendingAuthorization, error?: string) => renderLogin(txn, error, loginOpts);
  const provider = new CFOAuthProvider(cf, resource, { allowInsecureCimd: opts.allowInsecureCimd, fetchImpl: opts.fetchImpl, startPage: (t, req) => start(t, req) });
  const app = express();
  app.set("trust proxy", opts.trustProxy ?? false);     // behind a reverse proxy, set the number of proxies (CF_TRUST_PROXY)
  app.disable("x-powered-by");
  // Observability: a request id on every response, and one structured log line plus an hourly counter per request.
  // Paths are logged with ids masked and without query strings; static files are counted but not logged.
  app.use((req, res, next) => {
    const started = performance.now();
    const id = randomBytes(8).toString("hex");
    res.set("X-Request-Id", id);
    res.on("finish", () => {
      const ms = Math.round(performance.now() - started);
      const path = req.originalUrl.split("?")[0];
      const route = routeName(path);
      const status = res.statusCode;
      // Monitoring traffic (health checks, deploy checks, dashboards polling metrics) isn't counted as use.
      if (/^\/(healthz|version|metrics\/)/.test(path)) return;
      count(cf.store.db, "http", `${req.method} ${route}`, ms, status >= 500);
      const quiet = status < 400 && /^\/(app\/assets|assets|favicon|icon|apple-touch)/.test(path);
      if (quiet || route === "/version" || route === "/healthz") return;
      const user = (res.locals.session as { user?: string } | undefined)?.user;
      log(status >= 500 ? "ERROR" : status >= 400 ? "WARNING" : "INFO", `${req.method} ${route} ${status}`, {
        event: "http", requestId: id, route, ...(user ? { user } : {}),
        httpRequest: { requestMethod: req.method, requestUrl: route, status, latency: `${(ms / 1000).toFixed(3)}s`, userAgent: String(req.headers["user-agent"] ?? "").slice(0, 120) },
      });
    });
    next();
  });
  // Every page: no framing (clickjacking on Confirm / Delete), no MIME sniffing, no referrers to other sites.
  // Referrer-Policy must NOT be "no-referrer": browsers then send "Origin: null" on our own form posts, and the
  // same-origin check below refuses them (sign-in, sign-out and consent would all fail). "same-origin" keeps the
  // real Origin for our forms and sends nothing to other sites.
  app.use((_req, res, next) => {
    res.set("X-Frame-Options", "DENY").set("X-Content-Type-Options", "nosniff").set("Referrer-Policy", "same-origin");
    if (opts.baseUrl.protocol === "https:") res.set("Strict-Transport-Security", "max-age=31536000");
    if (!res.get("Content-Security-Policy")) res.set("Content-Security-Policy", "frame-ancestors 'none'; default-src 'self'; base-uri 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
    next();
  });

  // Authorization server metadata, advertising CIMD support (the SDK's router doesn't yet).
  const baseMeta = createOAuthMetadata({ provider, issuerUrl: issuer, scopesSupported: ["context"] });
  const asMetadata = { ...baseMeta, client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
                       token_endpoint_auth_methods_supported: [...new Set([...(baseMeta.token_endpoint_auth_methods_supported ?? []), "none", "private_key_jwt"])],
                       token_endpoint_auth_signing_alg_values_supported: SUPPORTED_ALGS };

  // private_key_jwt (e.g. ChatGPT): check the signed client assertion before the SDK's token and revoke handlers,
  // and refuse those requests from such a client without one.
  const assertions = new ClientAssertionVerifier({
    audiences: [new URL("/token", issuer).href, issuer.href.replace(/\/$/, ""), new URL("/revoke", issuer).href],
    fetchImpl: opts.fetchImpl, allowInsecure: opts.allowInsecureCimd });
  const clientAuth: express.RequestHandler = async (req, res, next) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const assertion = typeof b.client_assertion === "string" ? b.client_assertion : undefined;
    const claimed = typeof b.client_id === "string" ? b.client_id : (assertion ? peekJwt(assertion)?.iss : undefined);
    if (typeof claimed !== "string") { next(); return; }
    const client = await provider.getClientInfo(claimed);
    if (!client || client.token_endpoint_auth_method !== "private_key_jwt") { next(); return; }
    try {
      if (b.client_assertion_type !== JWT_BEARER || !assertion) throw new ClientAuthError("this client must authenticate with a client_assertion (private_key_jwt)");
      await assertions.verify(assertion, client as unknown as KeyedClient);
    } catch (e) {
      const msg = e instanceof ClientAuthError ? e.message : "client authentication failed";
      if (!(e instanceof ClientAuthError)) log("ERROR", "client authentication failed", { event: "client_auth", ...errorFields(e) });
      res.status(401).json({ error: "invalid_client", error_description: msg });
      return;
    }
    b.client_id = claimed;
    delete b.client_assertion; delete b.client_assertion_type;
    next();
  };
  const tokenForm = express.urlencoded({ extended: false, limit: "16kb" });
  // Limit before clientAuth: it can fetch a client's metadata and keys from the web.
  const tokenLimit = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: "draft-7", legacyHeaders: false });
  app.post("/token", tokenLimit, tokenForm, clientAuth);
  app.post("/revoke", tokenLimit, tokenForm, clientAuth);
  app.get("/.well-known/oauth-authorization-server", (_req, res) => { res.json(asMetadata); });

  // /authorize, /token, /register (DCR fallback), /revoke, and RFC 9728 protected resource metadata.
  app.use(mcpAuthRouter({ provider, issuerUrl: issuer, resourceServerUrl: resource, scopesSupported: ["context"], resourceName: "Context Federation" }));

  // Login and consent (the pages /authorize renders post here).
  const form = express.urlencoded({ extended: false, limit: "16kb" });
  const loginLimit = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false });
  const frameGuard: express.RequestHandler = (_req, res, next) => { res.set("X-Frame-Options", "DENY").set("Content-Security-Policy", "frame-ancestors 'none'; default-src 'self'; base-uri 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:"); next(); };

  const sessions = new Sessions(cf, opts.baseUrl.protocol === "https:");
  /** What someone sees when an AI tool asks for access: the Allow page if they are signed in here already, else sign-in. */
  const start = (txn: PendingAuthorization, req: express.Request) => {
    const user = sessions.get(req)?.user;
    if (!user) return login(txn);
    txn.user = user;
    provider.saveTxn(txn);
    return consent(txn);
  };
  const consent = (txn: PendingAuthorization, again?: Parameters<typeof renderConsent>[3]) =>
    renderConsent(txn, { name: cf.store.user(txn.user!)?.label ?? txn.user!, email: primaryEmail(cf, txn.user!) }, grantsFor(cf, txn.user!).options, again);
  /** A pending authorization, only for the browser that started it (stops one person approving another's sign-in). */
  const browserTxn = (req: express.Request, id: unknown) => {
    const txn = provider.getTxn(String(id ?? ""));
    return txn && txnFromBrowser(txn, req.headers.cookie) ? txn : undefined;
  };
  /** Back to the sign-in page for the same authorization. */
  const signInAgain = (txn: PendingAuthorization, why?: string) => { delete txn.user; delete txn.signed_in; provider.saveTxn(txn); return login(txn, why); };
  const expired = renderMessage("Link expired", "Start connecting again from your AI tool, in this browser.");
  /** Refuses cross-site form posts (login CSRF): a browser's Origin must be this server when present. */
  const sameOrigin: express.RequestHandler = (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && origin !== "null" && origin !== opts.baseUrl.origin) { res.status(403).type("text").send("Cross-site request refused."); return; }
    if (origin === "null") { res.status(403).type("text").send("Cross-site request refused."); return; }
    next();
  };
  const webLogin = (returnTo: string, error?: string) => renderWebLogin(returnTo, error, loginOpts);
  const guard = new PasswordGuard(opts.passwordGuard);
  /** Checks a password under the per-account limit: undefined when it is right, otherwise the message to show. */
  const tryPassword = (res: express.Response, user: string, password: string): string | undefined => {
    const wait = guard.retryAfter(user);
    if (wait > 0) { res.status(429).set("Retry-After", String(Math.ceil(wait / 1000))); return lockMessage(wait); }
    if (checkPassword(cf, user, password)) { guard.success(user); return undefined; }
    const locked = guard.failure(user);
    if (locked > 0) { res.status(429).set("Retry-After", String(Math.ceil(locked / 1000))); return lockMessage(locked); }
    res.status(401);
    return "Wrong user or password.";
  };

  // Password sign-in: from the AI-tool consent flow (txn) …
  app.post("/consent/login", frameGuard, loginLimit, sameOrigin, form, (req, res) => {
    if (!passwordLogin) { res.status(404).type("html").send(renderMessage("Not available", "Password sign-in is turned off on this server.")); return; }
    const txn = browserTxn(req, req.body.txn);
    if (!txn) { res.status(400).type("html").send(expired); return; }
    const user = String(req.body.user ?? "").trim().toLowerCase();
    const refused = tryPassword(res, user, String(req.body.password ?? ""));
    if (refused) { res.type("html").send(login(txn, refused)); return; }
    txn.user = user; txn.signed_in = true;
    provider.saveTxn(txn);
    sessions.start(res, user);
    res.type("html").send(consent(txn));
  });
  // "Not you? Switch account": sign in again for the same authorization.
  app.get("/consent/switch", frameGuard, (req, res) => {
    const txn = browserTxn(req, req.query.txn);
    if (!txn) { res.status(400).type("html").send(expired); return; }
    res.type("html").send(signInAgain(txn));
  });

  // … and for the web pages (review, account).
  app.get("/login", frameGuard, (req, res) => {
    const returnTo = safeReturn(req.query.return);
    if (sessions.get(req)) { res.redirect(302, returnTo); return; }
    res.type("html").send(webLogin(returnTo));
  });
  app.post("/login", frameGuard, loginLimit, sameOrigin, form, (req, res) => {
    const returnTo = safeReturn(req.body.return);
    if (!passwordLogin) { res.status(404).type("html").send(renderMessage("Not available", "Password sign-in is turned off on this server.")); return; }
    const user = String(req.body.user ?? "").trim().toLowerCase();
    const refused = tryPassword(res, user, String(req.body.password ?? ""));
    if (refused) { res.type("html").send(webLogin(returnTo, refused)); return; }
    sessions.start(res, user);
    res.redirect(303, returnTo);
  });
  app.post("/logout", sameOrigin, form, (req, res) => {
    const s = sessions.get(req);
    if (s && String(req.body.csrf ?? "") !== s.csrf) { res.status(403).type("text").send("Invalid form token. Reload the page and try again."); return; }
    sessions.end(req, res);
    res.redirect(303, "/login");
  });

  // Sign-in with an identity provider (OpenID Connect).
  if (signin) {
    const secure = opts.baseUrl.protocol === "https:";
    const cookie = (v: string, maxAge: number) => `cf_signin=${v}; Path=/signin; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
    const readCookie = (h: string | undefined) => h?.split(/;\s*/).find((c) => c.startsWith("cf_signin="))?.slice("cf_signin=".length);

    app.get("/signin/:provider", frameGuard, loginLimit, async (req, res) => {
      if (!signin.providers.has(String(req.params.provider))) { res.status(404).type("html").send(renderError(404, "Page not found", "There's nothing at this address. Go to the sign-in page to choose how to sign in.", { href: "/login", label: "Sign in" })); return; }
      let target: SignInTarget;
      let onError: (msg: string) => string;
      if (req.query.txn !== undefined) {
        const txn = browserTxn(req, req.query.txn);
        if (!txn) { res.status(400).type("html").send(expired); return; }
        target = { txn: txn.id };
        onError = (m) => login(txn, m);
      } else {
        const returnTo = safeReturn(req.query.return);
        target = { returnTo };
        onError = (m) => webLogin(returnTo, m);
      }
      try {
        const { url, browser } = await signin.start(String(req.params.provider), target);
        res.set("Set-Cookie", cookie(browser, 600)).redirect(302, url);
      } catch (e) {
        res.status(502).type("html").send(onError(`Couldn't reach the sign-in provider: ${(e as Error).message}`));
      }
    });

    app.get("/signin/:provider/callback", frameGuard, loginLimit, async (req, res) => {
      res.set("Set-Cookie", cookie("", 0));
      let result: { target: SignInTarget; identity: Identity };
      try {
        result = await signin.finish(String(req.params.provider), { code: str(req.query.code), state: str(req.query.state), error: str(req.query.error) }, readCookie(req.headers.cookie));
      } catch (e) {
        const msg = e instanceof SignInError ? e.message : "Sign-in failed";
        if (!(e instanceof SignInError)) log("ERROR", "sign-in failed", { event: "signin_error", ...errorFields(e) });
        res.status(400).type("html").send(renderMessage("Sign-in failed", `${msg}. Please start again.`));
        return;
      }
      const noAccount = opts.noAccountMessage ?? (`There is no account for ${result.identity.email ?? "this account"} on this server. Ask its admin for an invite.`);
      if ("returnTo" in result.target) {
        let user: string | undefined;
        try { user = await resolveUser(result.identity); } catch (e) { if (!(e instanceof SignupRefused)) throw e; res.status(e.status).type("html").send(webLogin(result.target.returnTo, e.message)); return; }
        if (!user) { res.status(403).type("html").send(webLogin(result.target.returnTo, noAccount)); return; }
        sessions.start(res, user);
        res.redirect(302, result.target.returnTo);
        return;
      }
      const txn = browserTxn(req, result.target.txn);
      if (!txn) { res.status(400).type("html").send(expired); return; }
      let user: string | undefined;
      try { user = await resolveUser(result.identity); } catch (e) { if (!(e instanceof SignupRefused)) throw e; res.status(e.status).type("html").send(login(txn, e.message)); return; }
      if (!user) { res.status(403).type("html").send(login(txn, noAccount)); return; }
      txn.user = user; txn.signed_in = true;
      provider.saveTxn(txn);
      sessions.start(res, user);
      res.type("html").send(consent(txn));
    });
  }

  /** Existing link, then a matching invite (verified email only), then sign-up if the policy, the product or an invitation to a space allows it. Joining that space stays their choice. */
  async function resolveUser(id: Identity): Promise<string | undefined> {
    const user = await findOrCreateUser(id);
    if (user) {
      linkIdentity(cf, user, id); // refresh email and verification
    }
    return user;
  }
  const invites = (opts.invitesOpenAccounts ?? (opts.signup ?? "off") === "off") && { perOwner: 20, ...(typeof opts.invitesOpenAccounts === "object" ? opts.invitesOpenAccounts : {}) };
  const signupsToday = () => (cf.store.db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM metrics_hourly WHERE kind = 'signup' AND hour >= ?")
    .get(`${new Date().toISOString().slice(0, 10)}T00:00`) as { n: number }).n;
  async function findOrCreateUser(id: Identity): Promise<string | undefined> {
    const linked = userForIdentity(cf, id.issuer, id.subject);
    if (linked) { count(cf.store.db, "signin", id.issuer); return linked; }
    const invited = id.email && id.emailVerified ? takeInvite(cf, id.email) : undefined;
    if (invited && cf.store.user(invited)) return invited;
    const byPolicy = signupAllowed(opts.signup ?? "off", id);
    const allowed = byPolicy || (!!id.email && id.emailVerified && !!(await opts.allowSignup?.(id)));
    // Someone invited to a space may come in to join it.
    const byInvite = allowed || !invites || !id.email || !id.emailVerified ? undefined : invitedSignup(cf, id.email, invites.perOwner);
    if (byInvite === "full") {
      log("WARNING", "sign-up refused: this owner's invitations opened their share of accounts", { event: "signup_invites_full", issuer: id.issuer });
      throw new SignupRefused("You're invited, but the person who invited you has brought in as many new people as this server allows for now. Ask them to talk to its admin, or try again in a few weeks.");
    }
    if (byInvite === "known") throw new SignupRefused("You already have an account here with this address. Sign in the way you did before, and the invitation is waiting there.", 403);
    if (byInvite === "old") throw new SignupRefused("Your invitation is more than 30 days old, so it no longer opens an account. Ask the person who invited you to invite you again.", 403);
    if (!allowed && !byInvite) { log("INFO", "sign-in refused: no account", { event: "signin_refused", issuer: id.issuer }); return undefined; }
    if ((byPolicy || byInvite) && signupsToday() >= (opts.maxSignupsPerDay ?? 100)) {
      log("WARNING", "sign-up refused: daily cap reached", { event: "signup_capped", issuer: id.issuer });
      throw new SignupRefused();
    }
    const user = newUserId();
    addUser(cf, user, id.name ?? id.email ?? user);
    if (byInvite) countInvitedSignup(cf, user, byInvite.by);
    linkIdentity(cf, user, id);
    count(cf.store.db, "signup", id.issuer);            // before anything that takes time: the next one must see it
    await opts.onSignup?.(user, id);
    log("INFO", "sign-up", { event: "signup", user, issuer: id.issuer });
    return user;
  }

  app.post("/consent/approve", frameGuard, sameOrigin, form, async (req, res) => {
    const txn = browserTxn(req, req.body.txn);
    // Same browser, and signed in there as the person the transaction belongs to.
    if (!txn?.user || sessions.get(req)?.user !== txn.user) { res.status(400).type("html").send(expired); return; }
    if (req.body.decision !== "allow") { res.redirect(302, provider.deny(txn, issuer.href)); return; }
    // The page marks an Allow that was given while it had this person's attention (assets/allow.js). Without the mark, a
    // session alone isn't enough: they sign in for this authorization, as they would without one.
    if (!txn.signed_in && req.body.seen !== "1") { res.status(403).type("html").send(signInAgain(txn, "Sign in to go on. Then press Allow.")); return; }
    // An error comes back at the top of the page, with what they had ticked still ticked.
    const spaces = [req.body.grant ?? []].flat().map(String), saves_to = String(req.body.default ?? "~");
    const picked = grantsFor(cf, txn.user).check(spaces, saves_to);
    if ("error" in picked) { res.status(400).type("html").send(consent(txn, { error: picked.error, spaces, saves_to })); return; }
    const refusal = await opts.beforeConnect?.(txn.user, txn.client_id);
    if (refusal) { const { message, links } = asRefusal(refusal)!; res.status(403).type("html").send(consent(txn, { error: message, spaces, saves_to, refused: links })); return; }
    if (!provider.getTxn(txn.id)) { res.status(400).type("html").send(expired); return; }       // answered meanwhile, by another click
    res.redirect(302, provider.approve(txn, picked.granted, picked.saves_to, issuer.href));
  });

  // The MCP endpoint. Stateless: a fresh server per request, bound to the token's connection.
  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource), expectedResource: resource } as never);
  // Per connection, after the token check: one runaway client can't starve the server (L1).
  const mcpLimit = rateLimit({ windowMs: 60_000, limit: opts.mcpRateLimit ?? 300, standardHeaders: "draft-7", legacyHeaders: false,
    keyGenerator: (req) => `con:${String(req.auth?.extra?.connection ?? "none")}`, validate: { keyGeneratorIpFallback: false },
    message: { jsonrpc: "2.0", error: { code: -32000, message: "Too many requests from this connection; slow down and retry in a minute." }, id: null } });
  app.post("/mcp", bearer, mcpLimit, express.json({ limit: "1mb" }), async (req, res) => {
    const conn = provider.connectionFor(req.auth!);
    const id = String(req.auth!.extra!.connection);
    const server = buildServer(cf, () => conn, { sharedSpaces: true, library, onUse: (kind) => provider.noteUse(id, kind) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", bearer, (_req, res) => { res.status(405).set("Allow", "POST").json({ error: "Use POST (stateless Streamable HTTP)" }); });

  cf.reviewUrl = new URL("/app/review", opts.baseUrl).href;
  if (opts.purge !== false) schedulePurge(cf.store.db, opts.purge || {});
  // Knowledge sources sync on their schedules in this process, when the product or the CLI turned them on.
  if (opts.sourcesScheduler !== false) cf.sources?.start();
  // The web app replaced these pages: send old links and bookmarks there.
  const moved: Record<string, string> = { "/review": "/app/review", "/graph": "/app/map", "/spaces": "/app/spaces", "/claude-code": "/app/connections#claude-code",
    "/claude-code/keys/revoke": "/app/connections#claude-code", "/data": "/app/settings",
    "/data/export": "/api/v1/data/export", ...(opts.movedPages ?? {}) };
  for (const [from, to] of Object.entries(moved)) app.get(from, (_req, res) => { res.redirect(302, to); });
  mountClaudeCodeHooks(app, cf);
  const library = opts.library === false ? undefined : new Library(cf, opts.library || {});
  if (library) { mountLibraryDeviceApi(app, cf, library, opts.baseUrl); mountSkillsDeviceApi(app, cf, library, opts.baseUrl); }
  mountApi(app, cf, sessions, { library, provider, apiRateLimit: opts.apiRateLimit, baseUrl: opts.baseUrl, beforeConnect: opts.beforeConnect, beforeCreateSpace: opts.beforeCreateSpace, beforeImport: opts.beforeImport,
    beforeDeleteUser: opts.beforeDeleteUser, onDeleteUser: opts.onDeleteUser, features: opts.appFeatures, extend: opts.appApi, linksFor: opts.appLinksFor, planFor: opts.appPlanFor, noticesFor: opts.appNoticesFor, onMemberGone: opts.onMemberGone, documentsNote: opts.appDocumentsNote, isAdmin: opts.appIsAdmin, coreAdmin: opts.coreAdmin });
  // The web app: a built single-page app in assets/app (from app/ in the source). Hashed files cache for a year.
  const appDir = fileURLToPath(new URL("../../assets/app/", import.meta.url));
  app.use("/app/assets", express.static(join(appDir, "assets"), { immutable: true, maxAge: "365d", index: false, fallthrough: false }));
  app.get(["/app", "/app/{*rest}"], sessions.require(), (_req, res) => {
    res.set("Cache-Control", "no-store").sendFile("index.html", { root: appDir }, (e) => { if (e && !res.headersSent) res.status(404).type("text").send("The web app isn't built. Run npm run build:app."); });
  });
  // Signed out, the home page is the sign-in page (the website explains the product).
  app.get("/", (req, res) => {
    if (sessions.get(req)) { res.redirect(302, opts.homePath ?? "/app/"); return; }
    res.type("html").send(renderWebLogin(opts.homePath ?? "/app/", undefined, loginOpts));
  });

  // Brand icons (shared with contextfederation.dev). Products and white-labels can serve their own before these.
  const assetsDir = fileURLToPath(new URL("../../assets/", import.meta.url));
  const icon = (file: string, type: string) => (_req: express.Request, res: express.Response) =>
    res.type(type).set("Cache-Control", "public, max-age=86400").sendFile(file, { root: assetsDir }, (e) => { if (e && !res.headersSent) res.status(404).end(); });
  app.get("/favicon.ico", icon("favicon.ico", "image/x-icon"));
  app.get("/icon.png", icon("icon-192.png", "image/png"));
  app.get("/apple-touch-icon.png", icon("apple-touch-icon.png", "image/png"));
  app.get("/icon.svg", icon("icon.svg", "image/svg+xml"));
  app.use("/assets/fonts", express.static(join(assetsDir, "fonts"), { immutable: true, maxAge: "365d", index: false, fallthrough: false }));
  app.get("/icon-512.png", icon("icon-512.png", "image/png"));
  app.get("/assets/allow.js", icon("allow.js", "text/javascript"));

  app.get("/healthz", (_req, res) => { res.json({ ok: true }); });

  /**
   * Not-found and error handling. Call last, after any routes a product adds: API paths answer in JSON, browsers get
   * a page in the app's style, and nothing internal (stack traces, file paths) is shown.
   */
  const finish = () => {
    const wantsJson = (req: express.Request) => req.path.startsWith("/api/") || req.path === "/mcp" || req.path.startsWith("/hooks/") ||
      !(req.headers.accept ?? "").includes("text/html");
    app.use((req, res) => {
      if (wantsJson(req)) { res.status(404).json({ error: "not_found", message: "Nothing here." }); return; }
      res.status(404).type("html").send(notFound());
    });
    app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 500;
      if (status >= 500) log("ERROR", `${req.method} ${routeName(req.path)} failed`, { event: "http_error", route: routeName(req.path), requestId: res.get("X-Request-Id"), ...errorFields(err) });
      if (res.headersSent) return;
      const [title, message] = status === 413 ? ["Too large", "That was more than the server accepts. Try something smaller."]
        : status === 429 ? ["Too many requests", "Wait a minute, then try again."]
        : status >= 400 && status < 500 ? ["That didn't work", "The request couldn't be read. Go back and try again."]
        : ["Something went wrong", "It's on our side, not yours. Try again in a moment; if it keeps happening, tell us what you were doing."];
      if (wantsJson(req)) { res.status(status).json({ error: status >= 500 ? "server_error" : "bad_request", message }); return; }
      res.status(status).type("html").send(renderError(status, title, message));
    });
  };
  return { app, provider, resource, issuer, signin, sessions, finish, library };
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
