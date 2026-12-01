// Server-rendered login and consent pages. No scripts; everything escaped.
import type { PendingAuthorization } from "./oauth.js";

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// The same look as the web app (app/src/styles.css): Schibsted Grotesk and Newsreader, cool paper and ink, one violet.
const FONT = (family: string, file: string) => ["latin", "latin-ext"].map((sub) =>
  `@font-face{font-family:"${family}";font-style:normal;font-weight:100 900;font-display:swap;src:url(/assets/fonts/${file}-${sub}.woff2) format("woff2");}`).join("");

function page(title: string, body: string, opts: { wide?: boolean } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Context Federation</title>
<link rel="icon" href="/favicon.ico?v=2" sizes="48x48"><link rel="icon" type="image/svg+xml" href="/icon.svg?v=2"><link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2">
<link rel="preload" href="/assets/fonts/schibsted-grotesk-latin.woff2" as="font" type="font/woff2" crossorigin>
<style>
  ${FONT("Schibsted Grotesk", "schibsted-grotesk")}${FONT("Newsreader", "newsreader")}
  :root { color-scheme: light; --paper:#f6f7f9; --sheet:#fff; --ink:#1e2230; --graphite:#5c6378; --rule:#dadee6; --iris:#4f45c9; --iris-soft:#ecebfb; --danger:#b42318; }
  @media (prefers-color-scheme: dark) { :root { color-scheme: dark; --paper:#14161d; --sheet:#1b1e27; --ink:#e6e8ee; --graphite:#9aa1b4; --rule:#2c3140; --iris:#9d95ff; --iris-soft:#262445; --danger:#ff8a7a; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; background:var(--paper); color:var(--ink); font:15px/1.5 "Schibsted Grotesk", ui-sans-serif, system-ui, sans-serif; -webkit-font-smoothing:antialiased; }
  main { max-width: 420px; margin: 0 auto; padding: 10vh 16px 48px; } main.wide { max-width: 560px; }
  .brand { display:flex; align-items:center; gap:10px; font-weight:600; letter-spacing:-.01em; margin-bottom:28px; color:var(--ink); text-decoration:none; }
  .brand img { width:28px; height:28px; border-radius:7px; }
  .card { background:var(--sheet); border:1px solid var(--rule); border-radius:12px; padding:28px; }
  h1 { font-size:24px; line-height:1.2; letter-spacing:-.015em; margin:0 0 8px; } h2 { font-size:16px; margin:24px 0 8px; }
  p { color:var(--graphite); margin:0 0 16px; } a { color:var(--iris); }
  label { display:block; font-size:14px; font-weight:500; margin:16px 0 6px; }
  input:not([type=hidden]):not([type=checkbox]):not([type=radio]), select { width:100%; min-height:44px; padding:8px 12px; border-radius:6px; border:1px solid var(--rule); background:var(--sheet); color:inherit; font:inherit; font-size:16px; }
  select { appearance:none; -webkit-appearance:none; background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%235c6378' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E"); background-repeat:no-repeat; background-position:right 12px center; background-size:16px; padding-right:40px; }
  @media (prefers-color-scheme: dark) { select { background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%239aa1b4' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E"); } }
  input[type=checkbox] { width:16px; height:16px; accent-color:var(--iris); margin-top:3px; }
  :focus-visible { outline:2px solid var(--iris); outline-offset:2px; }
  .row { display:flex; gap:8px; margin-top:24px; } .stack { display:flex; flex-direction:column; gap:8px; margin-top:8px; }
  button, a.btn { flex:1; display:inline-flex; align-items:center; justify-content:center; min-height:44px; padding:8px 16px; border-radius:6px; border:1px solid var(--rule);
    font:inherit; font-size:14px; font-weight:500; cursor:pointer; background:var(--sheet); color:var(--ink); text-decoration:none; }
  button:hover, a.btn:hover { border-color:var(--graphite); }
  button.primary { background:var(--iris); border-color:var(--iris); color:#fff; } button.primary:hover { background:color-mix(in srgb, var(--iris) 90%, #000); }
  @media (prefers-color-scheme: dark) { button.primary { color:var(--paper); } }
  .err { color:var(--danger); margin:12px 0 0; font-size:14px; }
  .legal { color:var(--graphite); font-size:13px; margin:20px 0 0; } .legal a { color:inherit; }
  .or { display:flex; align-items:center; gap:12px; color:var(--graphite); font-size:13px; margin:20px 0 4px; } .or::before, .or::after { content:""; flex:1; border-top:1px solid var(--rule); }
  .space { display:flex; gap:12px; align-items:flex-start; padding:12px 0; border-top:1px solid var(--rule); } .space:first-of-type { border-top:0; }
  .space small { display:block; color:var(--graphite); font-size:13px; } .spaces { border:1px solid var(--rule); border-radius:8px; padding:0 14px; margin-top:12px; }
  .who { font-size:14px; background:var(--iris-soft); border-radius:6px; padding:10px 12px; margin:0 0 16px; color:var(--ink); }
  code { font-size:13px; } .serif { font-family:"Newsreader", ui-serif, Georgia, serif; }
</style></head><body><main${opts.wide ? ' class="wide"' : ""}><a class="brand" href="/"><img src="/icon.svg?v=2" alt="">Context Federation</a><div class="card">${body}</div></main></body></html>`;
}

export interface LoginOptions {
  /** Show the user + password form. */
  password: boolean;
  /** External identity providers, shown as "Continue with …" buttons. */
  providers: { id: string; label: string }[];
  /** The server's terms and privacy policy, linked under the sign-in buttons. */
  legal?: { terms?: string; privacy?: string };
}

/** "By continuing, you agree to the Terms and the Privacy policy." when the server has them. */
function legalNote(legal: LoginOptions["legal"]): string {
  const links = [legal?.terms ? `the <a href="${escapeHtml(legal.terms)}">Terms</a>` : "", legal?.privacy ? `the <a href="${escapeHtml(legal.privacy)}">Privacy policy</a>` : ""].filter(Boolean);
  return links.length ? `<p class="legal">By continuing, you agree to ${links.join(" and ")}.</p>` : "";
}

export function renderLogin(txn: PendingAuthorization, error?: string, opts: LoginOptions = { password: true, providers: [] }) {
  const buttons = opts.providers.map((p) =>
    `<a class="btn" href="/signin/${encodeURIComponent(p.id)}?txn=${encodeURIComponent(txn.id)}">Continue with ${escapeHtml(p.label)}</a>`).join("");
  const form = opts.password ? `
<form method="post" action="/consent/login">
  <input type="hidden" name="txn" value="${escapeHtml(txn.id)}">
  <label for="user">User</label><input id="user" name="user" type="text" autocomplete="username" required ${buttons ? "" : "autofocus"}>
  <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
  <div class="row"><button class="primary" type="submit">Continue</button></div>
</form>` : "";
  return page("Sign in", `
<h1>Connect ${escapeHtml(txn.client_name)}</h1>
<p>Sign in to Context Federation. Next, you'll choose what ${escapeHtml(txn.client_name)} can see.</p>
${clientIdentity(txn)}
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
${buttons ? `<div class="stack">${buttons}</div>` : ""}
${buttons && form ? `<div class="or">or</div>` : ""}
${form}
${legalNote(opts.legal)}`);
}

/** Sign-in for the web pages (review, account); continues to `returnTo` afterwards. */
export function renderWebLogin(returnTo: string, error?: string, opts: LoginOptions = { password: true, providers: [] }) {
  const buttons = opts.providers.map((p) =>
    `<a class="btn" href="/signin/${encodeURIComponent(p.id)}?return=${encodeURIComponent(returnTo)}">Continue with ${escapeHtml(p.label)}</a>`).join("");
  const form = opts.password ? `
<form method="post" action="/login">
  <input type="hidden" name="return" value="${escapeHtml(returnTo)}">
  <label for="user">User</label><input id="user" name="user" type="text" autocomplete="username" required>
  <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
  <div class="row"><button class="primary" type="submit">Sign in</button></div>
</form>` : "";
  return page("Sign in", `
<h1>Sign in</h1>
<p>Your memory across AI tools.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
${buttons ? `<div class="stack">${buttons}</div>` : ""}
${buttons && form ? `<div class="or">or</div>` : ""}
${form}
${legalNote(opts.legal)}`);
}

/** The shared page shell (exported for products that add their own pages). */
export function renderPage(title: string, bodyHtml: string, opts: { wide?: boolean } = {}) {
  return page(title, bodyHtml, opts);
}

/** Who is really asking: the name is chosen by the client, so show where it came from and where access goes. */
function clientIdentity(txn: PendingAuthorization) {
  const host = (u: string) => { try { return new URL(u).host; } catch { return ""; } };
  const from = /^https:\/\//.test(txn.client_id) ? host(txn.client_id) : "";
  const to = host(txn.params.redirectUri);
  return `<p class="who">${from ? `Request from <strong>${escapeHtml(from)}</strong>` : `<span style="color:var(--danger)">This app registered itself, so its name isn't verified.</span>`};
 access goes to <strong>${escapeHtml(to || txn.params.redirectUri)}</strong>. Continue only if you started connecting it just now.</p>`;
}

export function renderConsent(txn: PendingAuthorization, spaces: { path: string; writable: boolean; restricted: boolean; description: string }[]) {
  const name = (p: string) => (p === "~" ? "Only you" : p.startsWith("~/") ? `Only you, ${p.slice(2)}` : p);
  const rows = spaces.map((s, i) => `
  <label class="space" style="margin:0;font-weight:400"><input type="checkbox" name="grant" value="${escapeHtml(s.path)}" ${s.path === "~" ? "checked" : ""} id="g${i}">
    <span><strong style="font-weight:500">${escapeHtml(name(s.path))}</strong>${s.restricted ? " (restricted)" : ""}${s.writable ? "" : " (read only)"}<small>${escapeHtml(s.description)}</small></span></label>`).join("");
  const options = spaces.filter((s) => s.writable).map((s) => `<option value="${escapeHtml(s.path)}" ${s.path === "~" ? "selected" : ""}>${escapeHtml(name(s.path))}</option>`).join("");
  return page("Allow access", `
<h1>Allow ${escapeHtml(txn.client_name)} to use your context?</h1>
<p>It will read what you choose below, and save new things you tell it.</p>
${clientIdentity(txn)}
<form method="post" action="/consent/approve">
  <input type="hidden" name="txn" value="${escapeHtml(txn.id)}">
  <h2>What it can see</h2>
  <p style="font-size:14px">A space includes its sub-spaces, except restricted ones. You can disconnect it any time in Connections.</p>
  <div class="spaces">${rows}</div>
  <label for="default">Where it saves new things</label>
  <select id="default" name="default">${options}<option value="ask">Ask me each time</option></select>
  <div class="row"><button type="submit" name="decision" value="deny">Deny</button><button class="primary" type="submit" name="decision" value="allow">Allow access</button></div>
</form>`);
}

export function renderMessage(title: string, message: string) {
  return page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}

/** Error pages: what happened in plain words, and a way on. */
export function renderError(status: number, title: string, message: string, link = { href: "/", label: "Go to Context Federation" }) {
  return page(title, `<p style="font-size:13px;margin-bottom:8px">Error ${status}</p><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
<div class="row"><a class="btn" href="${escapeHtml(link.href)}" style="flex:none">${escapeHtml(link.label)}</a></div>`);
}
