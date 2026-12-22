// Server-rendered login and consent pages. Everything escaped; the only script is the Allow page's guard (assets/allow.js).
import { type GrantOption, placeList, placeName } from "./grants.js";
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
  main { max-width: 420px; margin: 0 auto; padding: min(10vh, 88px) 16px 48px; } @media (max-width:480px) { main { padding-top:24px; } .brand { margin-bottom:16px !important; } .card { padding:20px !important; } } main.wide { max-width: 560px; }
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
  [hidden] { display:none !important; }
  button, a.btn { flex:1; display:inline-flex; align-items:center; justify-content:center; min-height:44px; padding:8px 16px; border-radius:6px; border:1px solid var(--rule);
    font:inherit; font-size:14px; font-weight:500; cursor:pointer; background:var(--sheet); color:var(--ink); text-decoration:none; }
  button:hover, a.btn:hover { border-color:var(--graphite); }
  button.primary { background:var(--iris); border-color:var(--iris); color:#fff; } button.primary:hover { background:color-mix(in srgb, var(--iris) 90%, #000); }
  @media (prefers-color-scheme: dark) { button.primary { color:var(--paper); } }
  .err { color:var(--danger); margin:12px 0 0; font-size:14px; }
  .legal { color:var(--graphite); font-size:13px; margin:20px 0 0; } .legal a { color:inherit; }
  .or { display:flex; align-items:center; gap:12px; color:var(--graphite); font-size:13px; margin:20px 0 4px; } .or::before, .or::after { content:""; flex:1; border-top:1px solid var(--rule); }
  .err.top { outline:none; margin:12px 0 16px; padding:10px 12px; border-radius:6px; background:color-mix(in srgb, var(--danger) 10%, transparent); }
  b { font-weight:600; color:var(--ink); } .hint { font-size:13px; margin:8px 0 0; } .hint.end { margin-top:20px; } .what { margin:0 0 4px; }
  .tap { display:inline-flex; min-height:44px; align-items:center; margin:-12px 0; }
  fieldset { border:0; margin:20px 0 0; padding:0; min-width:0; } legend { padding:0; font-size:14px; font-weight:500; }
  .spaces { border:1px solid var(--rule); border-radius:8px; margin-top:8px; } .spaces > * + * { border-top:1px solid var(--rule); }
  .space { display:flex; gap:12px; align-items:flex-start; min-height:44px; margin:0; padding:11px 14px; font-weight:400; cursor:pointer; overflow-wrap:anywhere; }
  .space input { width:20px; height:20px; flex:none; margin:1px 0 0; } .space small { display:block; color:var(--graphite); font-size:13px; }
  details .space { padding-left:46px; } summary { display:flex; align-items:center; min-height:44px; padding:0 14px 0 46px; font-size:13px; color:var(--iris); cursor:pointer; }
  summary { list-style:none; } summary::-webkit-details-marker { display:none; } summary::before { content:""; width:6px; height:6px; margin:0 10px 0 2px; border:solid; border-width:1.5px 1.5px 0 0; transform:rotate(45deg); } details[open] > summary::before { transform:rotate(135deg); }
  .group:has(> .space input:checked) details { display:none; }
  button.wait { opacity:.55; cursor:default; }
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
  const url = (u: string) => { try { return new URL(u); } catch { return undefined; } };
  const from = /^https:\/\//.test(txn.client_id) ? url(txn.client_id)?.host ?? "" : "";
  const to = url(txn.params.redirectUri), web = !!to && /^https?:$/.test(to.protocol);
  const local = web && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(to!.hostname);
  // Any other scheme opens whichever app on this computer took it: what looks like a host in there was checked by nobody.
  const goes = `Access goes to ${local ? "an app on this computer" : web ? `<strong>${escapeHtml(to!.host)}</strong>` : `an app on this computer (<strong>${escapeHtml((to?.protocol ?? "").replace(":", "").slice(0, 40) || "unknown")}</strong>)`}.`;
  return `<p class="who">${from ? (from === to?.host ? "" : `Asked for by <strong>${escapeHtml(from)}</strong>. `) : "<strong>We can't check this app's name.</strong> "}${goes} Only continue if you just started connecting it.</p>`;
}

/**
 * The Allow page: what the tool will see and may do, in plain words. With only a Personal space there is nothing to
 * choose. `again` is a refused answer: the message goes on top and the choices stay as they were.
 */
export function renderConsent(txn: PendingAuthorization, me: { name: string; email?: string }, spaces: GrantOption[], again?: { error: string; spaces: string[]; saves_to: string; refused?: { href: string; label: string }[] }) {
  const e = escapeHtml, tool = e(txn.client_name);
  const picked = new Set(again?.spaces ?? ["~"]), savesTo = again?.saves_to ?? "~";
  const row = (s: GrantOption, more = "") => `<label class="space"><input type="checkbox" name="grant" value="${e(s.path)}" ${picked.has(s.path) ? "checked" : ""}>
    <span><b>${e(placeName(s.path))}</b>${s.path === "~" ? "<small>Only you can see it</small>" : s.description ? `<small>${e(s.description)}</small>` : ""}${more}${s.writable ? "" : "<small>You can read here, not save</small>"}</span></label>`;
  // A space brings the ones inside it. They can be ticked one by one instead, folded away until someone wants that.
  const group = (s: GrantOption) => {
    const inside = spaces.filter((x) => x.comes_with.includes(s.path));
    if (!inside.length) return `<div class="group">${row(s)}</div>`;
    return `<div class="group">${row(s, `<small>Includes ${e(placeList(inside.map((x) => x.path)))}</small>`)}
    <details${inside.some((x) => picked.has(x.path)) && !picked.has(s.path) ? " open" : ""}><summary>Only some of the spaces inside</summary>${inside.map((x) => row(x)).join("")}</details></div>`;
  };
  // Refused by the product (a plan's limit): allowing isn't on offer, the ways on are.
  if (again?.refused) return page("Allow access", `
<h1>${tool} can't be connected yet</h1>
<p class="err top" role="alert" tabindex="-1" autofocus>${e(again.error)}</p>
<p>Then add Context Federation in ${tool} again.</p>
<form method="post" action="/consent/approve"><input type="hidden" name="txn" value="${e(txn.id)}">
  <div class="row">${again.refused.map((l) => `<a class="btn" href="${e(l.href)}">${e(l.label)}</a>`).join("")}<button type="submit" name="decision" value="deny">Cancel</button></div>
</form>`);
  const top = spaces.filter((s) => !s.restricted && !s.comes_with.length), apart = spaces.filter((s) => s.restricted);
  // After an error the places to save are the ticked ones, and the one they chose: ticking its box makes it right.
  const places = spaces.filter((s) => s.writable && (!again || !picked.size || s.path === savesTo || [s.path, ...s.comes_with].some((p) => picked.has(p))));
  const outer = [...new Set(apart.map((s) => s.path.slice(0, s.path.lastIndexOf("/"))))].filter((p) => spaces.some((s) => s.path === p));
  const only = spaces.length === 1 && spaces[0].path === "~";
  const options = (savesTo === "ask" || places.some((s) => s.path === savesTo) ? "" : `<option value="" selected>Choose…</option>`)
    + places.map((s) => `<option value="${e(s.path)}" ${s.path === savesTo ? "selected" : ""}>${e(placeName(s.path))}</option>`).join("");
  const choices = only ? `<input type="hidden" name="grant" value="~"><input type="hidden" name="default" value="~">
  <p class="what">It will read and save in your <b>Personal</b> space. Only you can see that space.</p>` : `
  <fieldset><legend>What it can use</legend>
    <div class="spaces">${top.map(group).join("")}</div>
    ${spaces.some((s) => s.others) ? `<p class="hint">Shared spaces can hold rules other people wrote. They will reach ${tool} too.</p>` : ""}</fieldset>
  ${apart.length ? `<fieldset><legend>Only some members see these</legend>
    <div class="spaces">${apart.map(group).join("")}</div>
    ${outer.length ? `<p class="hint">Ticking ${e(placeList(outer, "or"))} doesn't include ${apart.length === 1 ? "it" : "these"}.</p>` : ""}</fieldset>` : ""}
  <label for="default">New things are saved to</label>
  <select id="default" name="default">${options}<option value="ask" ${savesTo === "ask" ? "selected" : ""}>Ask me each time</option></select>
  ${places.some((s) => !s.path.startsWith("~")) ? `<p class="hint">In a shared space, its members see them.</p>` : ""}`;
  return page("Allow access", `
<h1>Let ${tool} use your context?</h1>
${again ? `<p class="err top" role="alert" tabindex="-1" autofocus>${e(again.error)}</p>` : ""}
<p>Signed in as <b>${e(me.name)}</b>${me.email && me.email !== me.name ? ` (${e(me.email)})` : ""}. <a class="tap" href="/consent/switch?txn=${encodeURIComponent(txn.id)}">Not you? Switch account</a></p>
${clientIdentity(txn)}
<form method="post" action="/consent/approve" data-allow>
  <button type="submit" disabled hidden></button><!-- the form's first button: Enter on a tickbox answers nothing -->
  <input type="hidden" name="txn" value="${e(txn.id)}"><input type="hidden" name="seen" value="" autocomplete="off">
  ${only ? "" : `<p class="what">It will read what you tick, and save new things you tell it.</p>`}${choices}
  <p class="hint end">You can change this or disconnect it any time in the app, under AI tools.</p>
  <div class="row"><button class="primary" type="submit" name="decision" value="allow">Allow</button><button type="submit" name="decision" value="deny">Cancel</button></div>
</form><script src="/assets/allow.js?v=1"></script>`);
}

export function renderMessage(title: string, message: string) {
  return page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}

/** Error pages: what happened in plain words, and a way on. */
export function renderError(status: number, title: string, message: string, link = { href: "/", label: "Go to Context Federation" }) {
  return page(title, `<p style="font-size:13px;margin-bottom:8px">Error ${status}</p><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
<div class="row"><a class="btn" href="${escapeHtml(link.href)}" style="flex:none">${escapeHtml(link.label)}</a></div>`);
}
