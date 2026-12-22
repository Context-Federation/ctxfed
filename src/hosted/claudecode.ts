// Claude Code on a hosted server: the endpoints its hooks call. The MCP connection itself uses OAuth like any other
// client; the hooks (session-start brief, prompt context and the save nudge) can't do OAuth, so they authenticate
// with a key the person creates in the web app (Connections, Claude Code).
import { errorFields, log } from "../log.js";
import express, { type Express } from "express";
import { rateLimit } from "express-rate-limit";
import type { CF } from "../cf.js";
import { sessionStart, userPrompt } from "../hooks.js";
import type { Connection } from "../types.js";
import { spacesForUser } from "./accounts.js";
import { hookKeyGrant } from "./hookkeys.js";

export function mountClaudeCodeHooks(app: Express, cf: CF) {
  // The hook endpoints. Bearer key; JSON in (prompt, source, the git remote worked out on the user's machine); text out.
  const hookLimit = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false,
    keyGenerator: (req) => String(req.headers.authorization ?? "anonymous").slice(0, 80) });
  const json = express.json({ limit: "64kb" });
  app.post("/hooks/:event", hookLimit, json, async (req, res) => {
    const key = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1] ?? "";
    const body = (req.body ?? {}) as Record<string, unknown>;
    // `ctxfed connect` tries the key with an empty call; only a session (its source, or a prompt) proves that it works.
    const grant = hookKeyGrant(cf, key, typeof body.source === "string" || typeof body.prompt === "string");
    if (!grant) { res.status(401).type("text").send("Unknown or revoked key"); return; }
    const user = grant.user;
    // Only the spaces chosen for this key, and only while the user can still read them.
    const readable = new Set(spacesForUser(cf, user).map((x) => x.path));
    const conn: Connection = { user, granted: grant.spaces.filter((p) => readable.has(p) || readable.has(p.split("/")[0])), default_write_space: "~",
                               elicitation: false, trusted_for_rules: false, client: "claude-code-hook" };
    // Never pass cwd: it's a path on the user's machine, and the server must not run git on paths it's sent.
    const input = { prompt: typeof body.prompt === "string" ? body.prompt.slice(0, 20_000) : undefined,
                    source: typeof body.source === "string" ? body.source : undefined,
                    remote: typeof body.remote === "string" ? body.remote.slice(0, 500) : undefined, cwd: undefined };
    try {
      const out = req.params.event === "session-start" ? await sessionStart(cf, conn, input)
        : req.params.event === "prompt" ? await userPrompt(cf, conn, input) : null;
      if (out === null) { res.status(404).type("text").send("Unknown hook"); return; }
      res.type("text").send(out);
    } catch (e) {
      log("ERROR", `hook ${req.params.event} failed`, { event: "hook_error", hook: req.params.event, user, ...errorFields(e) });
      res.type("text").send(""); // hooks must never break a session
    }
  });
}
