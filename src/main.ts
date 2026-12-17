// ctxfed: the Context Federation command line (local mode). Entry point is cli.ts.
import { dirname, join } from "node:path";
import { readStdinJson, sessionStart, userPrompt } from "./hooks.js";
import { defaultDbPath, openLocal } from "./local.js";
import { connectClaudeCode, doctor, remoteHook, setName } from "./setup.js";
import type { Memory, Role } from "./types.js";
import { CF } from "./cf.js";
import { Store } from "./store.js";

const HELP = `ctxfed: curated context in spaces, for every AI tool

Usage:
  ctxfed connect claude-code [--name "Your name"] [--no-hooks] [--dry-run]
                                        Add the MCP server and hooks to Claude Code (local store)
  ctxfed connect claude-code --hosted <https://server>
                                        Same, for a hosted server; asks for the key from its Claude Code page
  ctxfed doctor                         Check the setup and show recent usage
  ctxfed review                         List proposed rules and moves waiting for you
  ctxfed confirm <id>...                Confirm proposed items (you, a human, at the terminal)
  ctxfed reject <id>...                 Delete proposed items
  ctxfed end <id>...                    End items, confirmed rules included (they stay in history)
  ctxfed brief [--focus <ref>]          Print the context brief (a focus can be a space: --focus space:~/travel)
  ctxfed search <query>                 Search your context
  ctxfed dossier <topic> [--budget 4000]
                                        Everything about one person, project, space ("space:~/travel") or text
  ctxfed move <id>... --to <space> [--dry-run]
                                        Move many items at once (moves others would see wait for review)
  ctxfed tag <id>... --with <entity> [--remove] [--dry-run]
                                        File memories under another person or project too (or no longer)
  ctxfed serve [--http]                 Run the MCP server (stdio, or HTTP on 127.0.0.1)
  ctxfed rules-file [--for claude|codex | --file <path>] [--check]
                                        Write confirmed rules into an agent instructions file (experimental, OQ-11)
  ctxfed export [--out file]            Write everything you can read as a .cfcontext.json bundle (spec §11.1)
  ctxfed import <file> [--dry-run]      Import a bundle (idempotent; rules arrive as proposed)
  ctxfed hook session-start|prompt      Claude Code hook handlers (read JSON on stdin)

Knowledge library (long documents per space, read by AI tools with search_knowledge and get_document):
  ctxfed knowledge import <file|folder> --space <path> [--mirror]
                                        Add Markdown, text, HTML and PDF files (Office files: save as PDF first); only
                                        changed files are stored again. --mirror: also delete uploads no longer in the folder
  ctxfed knowledge list [--space <path>]
  ctxfed knowledge delete <doc_id>
  ctxfed sources add github <owner/repo> --space <path> [--ref main] [--include "docs/**/*.md,README*"] [--every 360] [--token]
  ctxfed sources add linear --team ENG [--project <name>] --space <path> [--every 360]
  ctxfed sources add twenty <https://crm.example.com> --space <path> [--objects company,person,opportunity,note,task]
                                        Keep a space's documents in step with a repository, Linear or Twenty CRM (read-only).
                                        --token asks for a read-only token for a private repo; Linear and Twenty
                                        always ask for an API key. Needs CF_SOURCES_KEY (32 bytes, base64: openssl rand -base64 32)
  ctxfed sources list [--space <path>]  Sources, their state, last sync and last error
  ctxfed sources sync <src_id>          Sync now and print the run report
  ctxfed sources remove <src_id>        Remove a source with its documents and saved credential

Session library (your AI sessions from Claude Code, Codex and Gemini CLI, kept and resumable):
  ctxfed sessions login --url <server>               Connect this computer; asks for the key from the app (Settings, Chat library)
  ctxfed sessions sources                            What's on this computer, and what's sent
  ctxfed sessions enable <tool> [--archives]         Start sending a tool's sessions (--archives: keep the original
                                                     files too, to resume them on another computer)
  ctxfed sessions disable <tool>
  ctxfed sessions exclude <folder>                   Never send sessions started under this folder
  ctxfed sessions sync [--dry-run] [--tool <tool>]   Send new and changed sessions now (secrets are replaced first)
  ctxfed sessions watch [--every 10]                 Keep sending, every N minutes
  ctxfed sessions resume <ses_id> [--run]            Resume in its own tool (restores it here if needed)
  ctxfed sessions handoff <ses_id>                   Print a handoff to paste into any other AI tool

Shared skills (SKILL.md folders confirmed in your spaces, synced into your AI tools' skill folders):
  ctxfed skills sync [--target <dir>,…] [--project <repo>] [--prefer <space>] [--dry-run] [--quiet]
                                        Install and update confirmed skills in ~/.agents/skills and ~/.claude/skills.
                                        Never touches a folder it didn't write or one you changed; never runs anything
        --propose-local <name>          Share your local changes to a synced skill as a proposed new version
        --discard-local <name>          Replace your local changes with the confirmed version
        --keep-exec <name|space>        Keep executable bits for that skill's scripts (off by default)
  ctxfed skills push <folder> --space <space> [--note "…"] [--confirm]
                                        Propose a skill folder (--confirm: confirm it too, as an owner, local store only)
  ctxfed skills list                    Confirmed skills shared with you
  ctxfed skills login --url <server>    Use a hosted server (asks for a device key; ctxfed sessions login works too)
  ctxfed skills review | confirm <name> <version> | reject <name> <version>
                                        Review proposed versions with their diff (local store)

Hosted / self-hosted mode (OAuth, multiple users, shared spaces):
  ctxfed hosted serve --base-url <https://host> [--port 8787]
  ctxfed user add <id> --name "Full name" [--email a@b.com]
                                         --email: they can sign in with Google/Microsoft/… using that verified email
  ctxfed user invite <id> --email a@b.com Let an existing user sign in with a provider
  ctxfed user delete <id>                Delete a user (refused while they solely own a space others use)
  ctxfed user password <id>              Reads the password from the terminal or stdin
  ctxfed space create <path> --owner <id> [--restricted] [--description "…"]
  ctxfed space add-member <path> <id> <reader|editor|owner>
  ctxfed connections <id>                List a user's connected clients
  ctxfed revoke <connection-id>

Options:
  --key -       Read a key from stdin (piped), as when no terminal is attached; CF_KEY works too.
                A key typed after --key would stay in your shell history.
  --as <user>   With export/import on a hosted store: whose data (default: the local user)
  --db <path>   Store location (default: $CF_DB or ~/.context-federation/cf.db)

Hosted sign-in (environment):
  CF_OIDC_GOOGLE_CLIENT_ID / _CLIENT_SECRET          "Continue with Google"
  CF_OIDC_MICROSOFT_CLIENT_ID / _CLIENT_SECRET       "Continue with Microsoft"
  CF_OIDC_<ID>_ISSUER / _CLIENT_ID / _CLIENT_SECRET / _LABEL   any other OpenID Connect provider
  CF_SIGNUP=off|open|domains:example.com,…           who may create an account by signing in (default off)
  CF_PASSWORD_LOGIN=0                                hide user + password sign-in`;

function parse(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (["db", "focus", "name", "email", "out", "as", "for", "file", "hosted", "key", "base-url", "port", "owner", "description", "url", "label", "every", "tool", "session", "cwd", "budget", "to", "with",
                   "target", "project", "prefer", "ref", "include", "exclude", "team", "propose-local", "discard-local", "space", "note", "keep-exec"].includes(k) && argv[i + 1] !== undefined) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

function hostedCf(db: string) {
  return new CF(new Store(db));
}

async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
  let muted = false;
  out._writeToOutput = (s: string) => { if (!muted) out.output.write(s); };
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => { rl.close(); process.stdout.write("\n"); resolve(answer); });
    muted = true;
  });
}

/**
 * A key for a hosted server, kept off the command line (and so out of shell history): from CF_KEY, from stdin when
 * piped (or with `--key -`), else asked for without echo. `--key <value>` still works, with a warning.
 */
async function keyFrom(flags: Record<string, string | true>, prefix: string, what: string, where: string): Promise<string> {
  let key: string;
  if (typeof flags.key === "string" && flags.key !== "-") {
    console.error("ctxfed: a key typed on the command line stays in your shell history. Next time leave out --key and paste it when asked (or set CF_KEY).");
    key = flags.key;
  } else if (process.env.CF_KEY && flags.key !== "-") key = process.env.CF_KEY;
  else key = await readSecret(`Paste the ${what} (it won't be shown): `);
  key = key.trim();
  if (!key.startsWith(prefix)) throw new Error(`That's not a ${what} (they start with ${prefix}). ${where}`);
  return key;
}

async function main() {
  const { pos, flags } = parse(process.argv.slice(2));
  const db = typeof flags.db === "string" ? flags.db : defaultDbPath();
  process.env.CF_DB = db;
  const [cmd, ...rest] = pos;

  switch (cmd) {
    case "connect": {
      if (rest[0] !== "claude-code") throw new Error("Only `ctxfed connect claude-code` is supported so far.");
      if (typeof flags.hosted === "string") {
        const key = await keyFrom(flags, "cfk_", "Claude Code key", "Create one on the server's Claude Code page.");
        const probe = await remoteHook("session-start", {}, { url: flags.hosted, key }, 10_000);
        const check = await fetch(new URL("/hooks/session-start", flags.hosted), { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: "{}" })
          .then((r) => r.status).catch(() => 0);
        if (check === 401) throw new Error("The server doesn't accept that key. Create a new one on its Claude Code page.");
        if (check === 0) throw new Error(`Can't reach ${flags.hosted}.`);
        console.log(`✓ Key works${probe ? " (your brief came back)" : ""}`);
        connectClaudeCode({ db, hooks: !flags["no-hooks"], dryRun: !!flags["dry-run"], hosted: { url: flags.hosted, key } });
        return;
      }
      if (typeof flags.name === "string") setName(db, flags.name);
      connectClaudeCode({ db, hooks: !flags["no-hooks"], dryRun: !!flags["dry-run"] });
      return;
    }
    case "doctor":
      process.exitCode = (await doctor(db)) ? 0 : 1;
      return;
    case "hook": {
      // Hooks must never break the session: on any error, print nothing and exit 0.
      try {
        const input = await readStdinJson();
        if (flags.remote) {
          // Hosted: send the prompt and the repo's git remote (worked out here), never the local path or files.
          const { gitRemote } = await import("./hooks.js");
          const out = await remoteHook(rest[0], { prompt: input.prompt, source: input.source, remote: gitRemote(input.cwd) });
          if (out) process.stdout.write(out + "\n");
          return;
        }
        const { cf, connection } = openLocal(db);
        const conn = { ...connection, client: "claude-code-hook", elicitation: false };
        const out = rest[0] === "session-start" ? await sessionStart(cf, conn, input) : rest[0] === "prompt" ? await userPrompt(cf, conn, input) : "";
        if (out) process.stdout.write(out + "\n");
      } catch (e) {
        if (process.env.CF_DEBUG) console.error(e);
      }
      return;
    }
    case "review": {
      const { cf, connection } = openLocal(db);
      const ctx = cf.ctx(connection);
      const proposed = cf.store.memories(ctx.access.readable).filter((m: Memory) => m.state === "proposed" && !m.valid_to);
      const moves = cf.store.pendingMoves();
      if (!proposed.length && !moves.length) { console.log("Nothing waiting for review."); return; }
      for (const m of proposed) console.log(`${m.id}  ${m.kind.padEnd(10)} ${ctx.access.path(m.space).padEnd(14)} ${m.text}`);
      for (const m of moves.filter((m) => !m.review_group)) console.log(`${m.record}  move       → ${ctx.access.path(m.to_space)}`);
      const groups = new Map<string, typeof moves>();
      for (const m of moves.filter((m) => m.review_group)) groups.set(m.review_group!, [...(groups.get(m.review_group!) ?? []), m]);
      for (const [g, ms] of groups) console.log(`${g}  move ${ms.length} items → ${ctx.access.path(ms[0].to_space)} (confirm or reject them together)`);
      console.log("\nConfirm with: ctxfed confirm <id>   Reject with: ctxfed reject <id>");
      return;
    }
    case "confirm": {
      const { cf } = openLocal(db);
      for (const id of rest) console.log(`${cf.confirm("local", id) ? "✓ confirmed" : "✗ not confirmed (unknown id, not proposed, or not yours)"}  ${id}`);
      return;
    }
    case "reject": {
      const { cf, connection } = openLocal(db);
      for (const id of rest) {
        if (id.startsWith("rvg_") || id.startsWith("mov_") || cf.store.pendingMoves().some((m) => m.record === id)) {
          console.log(`${cf.rejectMove("local", id) ? "✓ kept where it was" : "✗ not waiting"}  ${id}`);
          continue;
        }
        const r = await cf.callTool({ ...connection, client: "cli" }, "forget", { ref: id, mode: "delete" });
        console.log(`${r.isError ? "✗" : "✓ deleted"}  ${id}`);
      }
      return;
    }
    case "end": {
      const { cf, connection } = openLocal(db);
      for (const id of rest) {
        const r = await cf.callTool({ ...connection, client: "cli" }, "forget", { ref: id, mode: "end", reason: "ended in the terminal" });
        console.log(`${r.isError ? `✗ ${(r.content as { text?: string }[])[0]?.text ?? ""}` : "✓ ended"}  ${id}`);
      }
      return;
    }
    case "brief": {
      const { cf, connection } = openLocal(db);
      const r = await cf.callTool({ ...connection, client: "cli" }, "get_context_brief", typeof flags.focus === "string" ? { focus: flags.focus } : {});
      console.log(r.content[0].text);
      return;
    }
    case "search": {
      const { cf, connection } = openLocal(db);
      const r = await cf.callTool({ ...connection, client: "cli" }, "search", { query: rest.join(" ") });
      console.log(r.content[0].text);
      return;
    }
    case "dossier": {
      const { cf, connection } = openLocal(db);
      const r = await cf.callTool({ ...connection, client: "cli" }, "get_dossier",
        { topic: rest.join(" "), ...(typeof flags.budget === "string" ? { budget_tokens: Number(flags.budget) } : {}) });
      console.log(r.content[0].text);
      if (r.isError) process.exitCode = 1;
      return;
    }
    case "move":
    case "tag": {
      if (!rest.length) throw new Error(`Usage: ctxfed ${cmd} <id>... ${cmd === "move" ? "--to <space>" : "--with <entity> [--remove]"}`);
      const item: Record<string, unknown> = { select: { ids: rest }, max: Math.min(Math.max(rest.length, 1), 500) };
      if (cmd === "move") {
        if (typeof flags.to !== "string") throw new Error("Say where: --to <space>, e.g. --to ~/travel");
        item.move_to = flags.to;
      } else {
        if (typeof flags.with !== "string") throw new Error("Say what to file them under: --with <entity>");
        item[flags.remove ? "remove_about" : "add_about"] = [flags.with];
      }
      const { cf, connection } = openLocal(db);
      const r = await cf.callTool({ ...connection, client: "cli" }, "remember", { bulk: [item], ...(flags["dry-run"] ? { dry_run: true } : {}) });
      console.log(r.content[0].text);
      for (const w of (r.structuredContent as { warnings?: { message: string }[] }).warnings ?? []) console.log(w.message);
      if (r.isError || (r.structuredContent as { ok?: boolean }).ok === false) process.exitCode = 1;
      return;
    }
    case "rules-file": {
      const { TARGETS, writeRulesFile } = await import("./rulesfile.js");
      const target = typeof flags.file === "string" ? flags.file : TARGETS[typeof flags.for === "string" ? flags.for : "claude"]?.();
      if (!target) throw new Error(`--for must be one of ${Object.keys(TARGETS).join(", ")} (or use --file <path>)`);
      const { cf, connection } = openLocal(db);
      const r = writeRulesFile(cf, { ...connection, client: "cli" }, target, { check: !!flags.check });
      console.log(`${{ unchanged: "✓ up to date", updated: "✓ updated", created: "✓ created", stale: "✗ out of date (run without --check)" }[r]}: ${target}`);
      if (r === "stale") process.exitCode = 1;
      return;
    }
    case "export": {
      const { exportBundle } = await import("./bundle.js");
      const user = typeof flags.as === "string" ? flags.as : (openLocal(db), "local");
      const bundle = exportBundle(new CF(new Store(db)), user);
      const json = JSON.stringify(bundle, null, 2);
      if (typeof flags.out === "string") {
        (await import("node:fs")).writeFileSync(flags.out, json + "\n");
        console.error(`✓ Exported ${bundle.entities.length} entities, ${bundle.memories.length} memories, ${bundle.links.length} links from ${bundle.spaces.length} spaces to ${flags.out}`);
      } else process.stdout.write(json + "\n");
      return;
    }
    case "import": {
      if (!rest[0]) throw new Error("Usage: ctxfed import <file.cfcontext.json> [--dry-run]");
      const { importBundle } = await import("./bundle.js");
      const user = typeof flags.as === "string" ? flags.as : (openLocal(db), "local");
      const bundle = JSON.parse((await import("node:fs")).readFileSync(rest[0], "utf8"));
      const r = importBundle(new CF(new Store(db)), user, bundle, { dryRun: !!flags["dry-run"], client: "cli-import" });
      console.log(`${r.dry_run ? "Would import" : "Imported"}: ${r.created.entities} entities, ${r.created.memories} memories, ${r.created.links} links` +
                  `; ${r.merged.entities + r.merged.memories + r.merged.links} already here` +
                  (r.proposed_rules ? `; ${r.proposed_rules} rules waiting for review` : "") +
                  (r.spaces_created.length ? `; new spaces ${r.spaces_created.join(", ")}` : ""));
      for (const sk of r.skipped.slice(0, 20)) console.log(`  skipped ${sk.id}: ${sk.reason}`);
      if (r.skipped.length > 20) console.log(`  … and ${r.skipped.length - 20} more skipped`);
      return;
    }
    case "serve":
      await import(flags.http ? "./http.js" : "./stdio.js");
      return;
    case "hosted": {
      if (rest[0] !== "serve") throw new Error("Usage: ctxfed hosted serve --base-url <url> [--port 8787]");
      const baseUrl = String(flags["base-url"] ?? process.env.CF_BASE_URL ?? "");
      if (!baseUrl) throw new Error("--base-url (or CF_BASE_URL) is required: the public URL clients reach, e.g. https://cf.example.com");
      const { createHostedApp } = await import("./hosted/server.js");
      const { providersFromEnv, signupPolicyFromEnv } = await import("./hosted/signin.js");
      const port = Number(flags.port ?? process.env.PORT ?? 8787);
      const oidc = providersFromEnv();
      const signup = signupPolicyFromEnv();
      // CF_ADMIN_EMAILS: these verified emails may always sign in (even with sign-up off) and see the Admin page.
      const adminEmails = new Set((process.env.CF_ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));
      const hcf = hostedCf(db);
      const { embeddingsFromEnv } = await import("./embeddings/env.js");
      await embeddingsFromEnv(hcf, { db });
      const { sourcesFromEnv } = await import("./knowledge/sources.js");
      const sources = sourcesFromEnv(hcf);
      const { primaryEmail } = await import("./hosted/signin.js");
      const { app, resource, finish } = createHostedApp(hcf, { baseUrl: new URL(baseUrl), allowInsecureCimd: !!process.env.CF_DEV_INSECURE_CIMD,
                                                                allowSignup: (id) => !!id.email && adminEmails.has(id.email.toLowerCase()),
                                                                appIsAdmin: (user) => adminEmails.has((primaryEmail(hcf, user) ?? "").toLowerCase()),
                                                                passwordLogin: process.env.CF_PASSWORD_LOGIN !== "0", oidc, signup,
                                                                trustProxy: trustProxyFromEnv(process.env.CF_TRUST_PROXY),
                                                                library: { archiveDir: process.env.CF_ARCHIVE_DIR ?? join(dirname(db), "archives") } });
      finish();
      app.listen(port, process.env.HOST ?? "0.0.0.0", () => {
        console.error(`Context Federation (hosted): MCP endpoint ${resource.href}, listening on :${port}, store ${db}`);
        console.error(`Sign-in: ${[process.env.CF_PASSWORD_LOGIN !== "0" ? "password" : "", ...oidc.map((p) => p.label)].filter(Boolean).join(", ")}; ` +
                      `sign-up: ${typeof signup === "string" ? signup : `domains ${signup.domains.join(", ")}`}`);
        console.error(sources ? `Knowledge sources: on (${sources.kinds.join(", ")})` : "Knowledge sources: off (set CF_SOURCES_KEY to turn them on)");
        if (oidc.length) console.error(`Register these redirect URIs with your providers: ${oidc.map((p) => new URL(`/signin/${p.id}/callback`, baseUrl).href).join("  ")}`);
      });
      return;
    }
    case "user": {
      const acc = await import("./hosted/accounts.js");
      const cf = hostedCf(db);
      if (rest[0] === "add" && rest[1]) {
        acc.addUser(cf, rest[1], typeof flags.name === "string" ? flags.name : rest[1]);
        if (typeof flags.email === "string") acc.inviteEmail(cf, rest[1], flags.email);
        console.log(`✓ Added user ${rest[1]}.` + (typeof flags.email === "string" ? ` They can sign in with a provider as ${flags.email}.` : "") +
                    ` Set a password: ctxfed user password ${rest[1]}`);
        return;
      }
      if (rest[0] === "delete" && rest[1]) { const r = acc.deleteUser(cf, rest[1]); console.log(`✓ Deleted ${rest[1]} (spaces: ${r.deletedSpaces.join(", ") || "none"})`); return; }
      if (rest[0] === "invite" && rest[1] && typeof flags.email === "string") { acc.inviteEmail(cf, rest[1], flags.email); console.log(`✓ ${flags.email} can now sign in as ${rest[1]}`); return; }
      if (rest[0] === "password" && rest[1]) {
        const { endedSessions } = acc.setPassword(cf, rest[1], await readSecret("Password (12+ characters): "));
        console.log(`✓ Password set${endedSessions ? `; signed out of ${endedSessions} browser session${endedSessions === 1 ? "" : "s"}` : ""}.` +
                    ` Connected AI tools stay connected: see ctxfed connections ${rest[1]}`);
        return;
      }
      throw new Error("Usage: ctxfed user add <id> --name \"Name\" [--email a@b.com] | ctxfed user invite <id> --email a@b.com | ctxfed user password <id>");
    }
    case "space": {
      const acc = await import("./hosted/accounts.js");
      const cf = hostedCf(db);
      if (rest[0] === "create" && rest[1] && typeof flags.owner === "string") {
        acc.createSharedSpace(cf, { path: rest[1], owner: flags.owner, restricted: !!flags.restricted, description: typeof flags.description === "string" ? flags.description : undefined });
        console.log(`✓ Created ${rest[1]}`); return;
      }
      if (rest[0] === "add-member" && rest[1] && rest[2] && rest[3]) { acc.addMember(cf, rest[1], rest[2], rest[3] as Role); console.log(`✓ ${rest[2]} is ${rest[3]} of ${rest[1]}`); return; }
      throw new Error("Usage: ctxfed space create <path> --owner <id> [--restricted] | ctxfed space add-member <path> <id> <role>");
    }
    case "knowledge": {
      const kc = await import("./knowledge/cli.js");
      const user = typeof flags.as === "string" ? flags.as : (openLocal(db), "local");
      const cf = new CF(new Store(db));
      const sub = rest[0];
      if (sub === "import" || sub === "add") {
        if (!rest[1] || typeof flags.space !== "string") throw new Error("Usage: ctxfed knowledge import <file|folder> --space <path> [--mirror]");
        const r = await kc.importPath(cf, user, rest[1], flags.space, { mirror: !!flags.mirror });
        const c = r.counts;
        console.log(`${r.outcome === "ok" ? "✓" : "!"} ${c.added} added, ${c.updated} updated, ${c.unchanged} unchanged, ${c.removed} removed` +
                    `${c.skipped ? `, ${c.skipped} skipped` : ""}${c.failed ? `, ${c.failed} failed` : ""} in ${flags.space}`);
        for (const d of r.documents.filter((x) => x.change === "skipped" || x.change === "failed")) console.log(`  ${d.change} ${d.item_id}: ${d.message ?? d.code}`);
        const red = r.documents.filter((x) => x.redactions);
        for (const d of red) console.log(`  ${d.item_id}: ${d.redactions} secret${d.redactions === 1 ? "" : "s"} replaced with [REDACTED]; rotate ${d.redactions === 1 ? "it" : "them"}`);
        if (r.outcome === "failed") process.exitCode = 1;
        return;
      }
      if (sub === "list" || !sub) {
        const docs = kc.listDocuments(cf, user, typeof flags.space === "string" ? flags.space : undefined);
        if (!docs.length) { console.log("No documents yet. Add some with: ctxfed knowledge import <folder> --space <path>"); return; }
        for (const d of docs) console.log(`${d.id}  ${d.space}  ${d.source.item_id}  (${d.chunk_count} chunks, ${d.updated_at.slice(0, 10)})`);
        return;
      }
      if (sub === "delete") {
        if (!rest[1]) throw new Error("Usage: ctxfed knowledge delete <doc_id>");
        for (const id of rest.slice(1)) { kc.deleteDocument(cf, user, id); console.log(`✓ Deleted ${id}`); }
        return;
      }
      throw new Error("Unknown knowledge command. See ctxfed help.");
    }
    case "sources": {
      const sc = await import("./knowledge/sources-cli.js");
      const user = typeof flags.as === "string" ? flags.as : (openLocal(db), "local");
      await sc.sourcesCommand(new CF(new Store(db)), user, rest, flags, async (what) => (process.env.CF_SOURCE_TOKEN ?? await readSecret(`Paste the ${what} (it won't be shown): `)).trim());
      return;
    }
    case "sessions": {
      const lib = await import("./library/collector.js");
      const sub = rest[0];
      if (sub === "login") {
        if (typeof flags.url !== "string") throw new Error("Usage: ctxfed sessions login --url <server> (then paste the key from the app)");
        const key = await keyFrom(flags, "cfd_", "device key", "Create one in the app: Settings, Chat library.");
        await lib.login(flags.url, key, typeof flags.label === "string" ? flags.label : undefined); return;
      }
      if (sub === "sources" || !sub) { console.log(lib.sourcesReport()); return; }
      if (sub === "enable" || sub === "disable") { if (!rest[1]) throw new Error(`Usage: ctxfed sessions ${sub} <${lib.SOURCES.join("|")}>`); lib.setSource(rest[1], sub === "enable", flags.archives ? true : undefined); return; }
      if (sub === "exclude") { if (!rest[1]) throw new Error("Usage: ctxfed sessions exclude <folder>"); lib.exclude(rest[1]); return; }
      if (sub === "sync") { await lib.sync({ dryRun: !!flags["dry-run"], only: typeof flags.tool === "string" ? flags.tool as never : undefined, session: typeof flags.session === "string" ? flags.session : undefined, quiet: !!flags.quiet }); return; }
      if (sub === "watch") { await lib.watch(Math.max(1, Number(flags.every ?? 10))); return; }
      if (sub === "resume") { if (!rest[1]) throw new Error("Usage: ctxfed sessions resume <ses_id> [--run]"); await lib.resume(rest[1], { run: !!flags.run, cwd: typeof flags.cwd === "string" ? flags.cwd : undefined }); return; }
      if (sub === "handoff") { if (!rest[1]) throw new Error("Usage: ctxfed sessions handoff <ses_id>"); await lib.printHandoff(rest[1]); return; }
      throw new Error("Unknown sessions command. See ctxfed help.");
    }
    case "skills": {
      const { skillsCommand } = await import("./skills/cli.js");
      if (rest[0] === "login") flags.key = await keyFrom(flags, "cfd_", "device key", "Create one in the app: Settings, Chat library.");
      await skillsCommand(rest, flags, () => openLocal(db));
      return;
    }
    case "connections":
    case "revoke": {
      const { CFOAuthProvider } = await import("./hosted/oauth.js");
      const p = new CFOAuthProvider(hostedCf(db), new URL("http://localhost/mcp"));
      if (cmd === "revoke") { p.revokeConnection(rest[0]); console.log(`✓ Revoked ${rest[0]}`); return; }
      for (const c of p.listConnections(rest[0])) console.log(`${c.id}  ${c.client_name}  granted: ${c.granted.join(", ")}  saves to: ${c.default_write_space}  since ${c.created_at.slice(0, 10)}`);
      return;
    }
    default:
      console.log(HELP);
      process.exitCode = cmd && cmd !== "help" ? 1 : 0;
  }
}

main().catch((e) => {
  console.error(`ctxfed: ${(e as Error).message}`);
  process.exit(1);
});

/** CF_TRUST_PROXY: the number of reverse proxies in front (default: none, so a client can't fake its address with X-Forwarded-For), or "0"/"false" when clients connect directly. */
function trustProxyFromEnv(v: string | undefined): number | boolean | undefined {
  if (v === undefined || v === "") return undefined;
  if (v === "false" || v === "0") return false;
  if (v === "true") return true;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error("CF_TRUST_PROXY is a number of proxies (e.g. 1), or false");
  return n;
}
