// Browser sessions for the web pages (review, account): an opaque cookie, stored hashed, with a CSRF token.
// Sign-in reuses the same methods as connecting an AI tool (password and/or identity providers).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import type { CF } from "../cf.js";

const COOKIE = "cf_session";
const TTL_S = 14 * 24 * 3600;
const sha = (s: string) => createHash("sha256").update(s).digest("base64url");
const nowS = () => Math.floor(Date.now() / 1000);

export interface WebSession { user: string; csrf: string }

export class Sessions {
  constructor(private cf: CF, private secure: boolean) {
  }

  private cookie(value: string, maxAge: number) {
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${this.secure ? "; Secure" : ""}`;
  }

  /** Starts a session for `user` and sets the cookie on the response. */
  start(res: Response, user: string) {
    const id = randomBytes(32).toString("base64url");
    this.cf.store.db.prepare("DELETE FROM web_sessions WHERE expires < ?").run(nowS());
    this.cf.store.db.prepare("INSERT INTO web_sessions (hash, user, csrf, expires) VALUES (?, ?, ?, ?)")
      .run(sha(id), user, randomBytes(18).toString("base64url"), nowS() + TTL_S);
    res.append("Set-Cookie", this.cookie(id, TTL_S));
  }

  get(req: Request): WebSession | undefined {
    const id = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (!id) return undefined;
    const row = this.cf.store.db.prepare("SELECT user, csrf, expires FROM web_sessions WHERE hash = ?").get(sha(id)) as
      { user: string; csrf: string; expires: number } | undefined;
    if (!row || row.expires < nowS() || !this.cf.store.user(row.user)) return undefined;
    return { user: row.user, csrf: row.csrf };
  }

  end(req: Request, res: Response) {
    const id = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (id) this.cf.store.db.prepare("DELETE FROM web_sessions WHERE hash = ?").run(sha(id));
    res.append("Set-Cookie", this.cookie("", 0));
  }

  /** Middleware: requires a signed-in user (res.locals.session), else redirects to /login?return=<path>. */
  require(): RequestHandler {
    return (req, res, next) => {
      const s = this.get(req);
      if (!s) { res.redirect(302, `/login?return=${encodeURIComponent(req.originalUrl)}`); return; }
      res.locals.session = s;
      next();
    };
  }

  /** Middleware for form posts: the body's `csrf` must match the session's token. */
  checkCsrf(): RequestHandler {
    return (req, res, next) => {
      const s = res.locals.session as WebSession | undefined;
      const sent = Buffer.from(String((req.body as Record<string, unknown> | undefined)?.csrf ?? ""));
      const want = Buffer.from(s?.csrf ?? "");
      if (!s || sent.length !== want.length || !timingSafeEqual(sent, want)) { res.status(403).type("text").send("Invalid form token. Reload the page and try again."); return; }
      next();
    };
  }
}

/** Only same-site relative paths, to avoid open redirects. */
export function safeReturn(v: unknown, fallback = "/"): string {
  const s = typeof v === "string" ? v : "";
  return s.startsWith("/") && !s.startsWith("//") && !s.startsWith("/\\") ? s : fallback;
}
