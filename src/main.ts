// ctxfed: the Context Federation command line (local mode). Entry point is cli.ts.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { helpFor, parseArgs, shortHelp, usageError } from "./help.js";
import { readStdinJson, sessionStart, userPrompt } from "./hooks.js";
import { defaultDbPath, openLocal } from "./local.js";
import { checkConnect, connectClaudeCode, doctor, remoteHook, setName } from "./setup.js";
import type { Memory, Role } from "./types.js";
import { CF } from "./cf.js";
import { Store } from "./store.js";
import { serverUrl } from "./util.js";

/** The version in package.json: what npm installed. */
const version = () => (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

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
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = pos;
  if (!cmd && !flags.help) { const wrong = usageError(pos, flags); if (wrong) throw new Error(wrong); }
  // Help and version come before anything else, so asking never runs a command or opens the store.
  if (flags.help || cmd === "help" || (!cmd && !flags.version)) {
    const about = cmd === "help" ? rest : pos;
    const text = helpFor(about);
    if (!text) throw new Error(usageError(about, {}) ?? "No help on that. See ctxfed help.");
    console.log(text);
    return;
  }
  if (cmd === "version" || (!cmd && flags.version)) { console.log(version()); return; }
  // Hooks run in every session: an option this version doesn't know must not put an error there.
  if (cmd !== "hook") { const wrong = usageError(pos, flags); if (wrong) throw new Error(wrong); }
  const db = typeof flags.db === "string" ? flags.db : defaultDbPath();
  process.env.CF_DB = db;

  switch (cmd) {
    case "connect": {
      if (rest[0] !== "claude-code") throw new Error("Only `ctxfed connect claude-code` sets a tool up for you so far. In other AI tools, add an MCP server: the command `ctxfed serve`, or your server's /mcp address.");
      checkConnect({ hooks: !flags["no-hooks"], hosted: typeof flags.hosted === "string" });   // before asking for a key or changing anything
      if (typeof flags.hosted === "string") {
        serverUrl(flags.hosted);                         // before asking for a key
        const key = await keyFrom(flags, "cfk_", "Claude Code key", "The app makes one: AI tools, Claude Code, Set up this computer.");
        const probe = await remoteHook("session-start", {}, { url: flags.hosted, key }, 10_000);
        const check = await fetch(new URL("/hooks/session-start", flags.hosted), { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: "{}" })
          .then((r) => r.status).catch(() => 0);
        if (check === 401) throw new Error("The server doesn't accept that key. Make a new one in the app: AI tools, Claude Code, Set up this computer.");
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
      const proposed = cf.store.current(ctx.access.readable).filter((m: Memory) => m.state === "proposed");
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
      if (!rest.length) throw new Error("Say which: ctxfed confirm <id>... (ctxfed review lists them)");
      const { cf } = openLocal(db);
      for (const id of rest) {
        const ok = cf.confirm("local", id);
        if (!ok) process.exitCode = 1;
        console.log(`${ok ? "✓ confirmed" : "✗ not confirmed (unknown id, not proposed, or not yours)"}  ${id}`);
      }
      return;
    }
    case "reject": {
      if (!rest.length) throw new Error("Say which: ctxfed reject <id>... (ctxfed review lists them)");
      const { cf, connection } = openLocal(db);
      for (const id of rest) {
        if (id.startsWith("rvg_") || id.startsWith("mov_") || cf.store.pendingMoves().some((m) => m.record === id)) {
          const ok = cf.rejectMove("local", id);
          if (!ok) process.exitCode = 1;
          console.log(`${ok ? "✓ kept where it was" : "✗ not waiting"}  ${id}`);
          continue;
        }
        const r = await cf.callTool({ ...connection, client: "cli" }, "forget", { ref: id, mode: "delete" });
        if (r.isError) process.exitCode = 1;
        console.log(`${r.isError ? "✗" : "✓ deleted"}  ${id}`);
      }
      return;
    }
    case "end": {
      if (!rest.length) throw new Error("Say which: ctxfed end <id>... (ctxfed search shows ids)");
      const { cf, connection } = openLocal(db);
      for (const id of rest) {
        const r = await cf.callTool({ ...connection, client: "cli" }, "forget", { ref: id, mode: "end", reason: "ended in the terminal" });
        if (r.isError) process.exitCode = 1;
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
      if (!rest.length) throw new Error("Search for what? ctxfed search <words>");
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
      const did = r.structuredContent as { ok?: boolean; bulk?: { matched: number }[] };
      if (r.isError || did.ok === false || did.bulk?.[0]?.matched === 0) process.exitCode = 1;
      return;
    }
    case "rules-file": {
      const { rulesBlock, TARGETS, writeRulesFile } = await import("./rulesfile.js");
      if (flags.for === undefined && flags.file === undefined && !flags.check) {
        // On its own it only shows the block: writing someone's CLAUDE.md takes saying which file.
        const { cf, connection } = openLocal(db);
        console.log(`${rulesBlock(cf, { ...connection, client: "cli" })}\n\nNothing was written. To write this: ctxfed rules-file --for claude   (or --for codex, or --file <path>)`);
        return;
      }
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
      if (typeof flags.out === "string" && /\.zip$/i.test(flags.out)) {
        const { download } = await import("./download.js"), { Library } = await import("./library/store.js");
        const { createWriteStream, renameSync, rmSync } = await import("node:fs"), { pipeline } = await import("node:stream/promises");
        const cf = new CF(new Store(db)), n = { memories: 0, people: 0, documents: 0, skills: 0, chats: 0, left_out: [] as string[] }, part = `${flags.out}.part`;
        if (!cf.store.user(user)) throw new Error(`No user "${user}"`);
        try { await pipeline(download(cf, user, new Library(cf), n), createWriteStream(part, { mode: 0o600 })); renameSync(part, flags.out); }
        catch (e) { rmSync(part, { force: true }); throw e; }
        console.error(`✓ Exported ${n.memories} memories, ${n.people} people and projects, ${n.documents} documents, ${n.skills} skills and ${n.chats} chats to ${flags.out}`);
        for (const x of n.left_out) console.error(`  Not in it: ${x}`);
        return;
      }
      const bundle = exportBundle(new CF(new Store(db)), user);
      const json = JSON.stringify(bundle, null, 2);
      if (typeof flags.out === "string") {
        (await import("node:fs")).writeFileSync(flags.out, json + "\n");
        console.error(`✓ Exported ${bundle.entities.length} entities, ${bundle.memories.length} memories, ${bundle.links.length} links from ${bundle.spaces.length} spaces to ${flags.out}`);
      } else process.stdout.write(json + "\n");
      return;
    }
    case "import": {
      if (!rest[0]) throw new Error("Usage: ctxfed import <file.cfcontext.json or .zip> [--dry-run]");
      const { importBundle } = await import("./bundle.js");
      const user = typeof flags.as === "string" ? flags.as : (openLocal(db), "local");
      let file = (await import("node:fs")).readFileSync(rest[0]);
      if (file.subarray(0, 4).toString("latin1") === "PK\x03\x04") {
        const { unzipSync } = await import("fflate");
        const [found] = Object.values(unzipSync(file, { filter: (f) => /(^|\/)context\.cfcontext\.json$/.test(f.name) && !f.name.startsWith("__MACOSX/") }));
        if (!found) throw new Error(`${rest[0]} has no context.cfcontext.json in it`);
        file = Buffer.from(found);
      }
      const bundle = JSON.parse(file.toString("utf8"));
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
      const { invitesOpenAccountsFromEnv, providersFromEnv, signupPolicyFromEnv } = await import("./hosted/signin.js");
      const port = Number(flags.port ?? process.env.PORT ?? 8787);
      const oidc = providersFromEnv();
      const signup = signupPolicyFromEnv(), invitesOpenAccounts = invitesOpenAccountsFromEnv();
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
                                                                passwordLogin: process.env.CF_PASSWORD_LOGIN !== "0", oidc, signup, invitesOpenAccounts,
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
      const { spacesForUser } = await import("./hosted/accounts.js");
      const user = typeof flags.as === "string" ? flags.as : (openLocal(db), "local");
      const cf = new CF(new Store(db));
      const sub = rest[0];
      // The app shows this command for a server's space too, but it only reaches the store on this computer.
      if (user === "local" && typeof flags.space === "string" && !spacesForUser(cf, user).some((s) => s.path === flags.space))
        throw new Error(`There's no space "${flags.space}" in the store on this computer, which is what ctxfed knowledge works on. For a space on a hosted server, add the files on its Documents page.`);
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
        serverUrl(flags.url);
        const key = await keyFrom(flags, "cfd_", "device key", "The app makes one: AI tools, Claude Code, with \"Keep my chats\" ticked.");
        await lib.login(flags.url, key, typeof flags.label === "string" ? flags.label : undefined); return;
      }
      if (sub === "sources" || !sub) { console.log(lib.sourcesReport()); return; }
      if (sub === "enable" || sub === "disable") { if (!rest[1]) throw new Error(`Usage: ctxfed sessions ${sub} <${lib.SOURCES.join("|")}>`); lib.setSource(rest[1], sub === "enable", flags.archives ? true : undefined); return; }
      if (sub === "exclude") { if (!rest[1]) throw new Error("Usage: ctxfed sessions exclude <folder>"); lib.exclude(rest[1]); return; }
      if (sub === "sync") { await lib.sync({ dryRun: !!flags["dry-run"], only: typeof flags.tool === "string" ? flags.tool as never : undefined, session: typeof flags.session === "string" ? flags.session : undefined, quiet: !!flags.quiet }); return; }
      if (sub === "watch") { await lib.watch(Math.min(Math.max(1, Number(flags.every ?? 10)), 10_080)); return; }
      if (sub === "resume") { if (!rest[1]) throw new Error("Usage: ctxfed sessions resume <ses_id> [--run]"); await lib.resume(rest[1], { run: !!flags.run, cwd: typeof flags.cwd === "string" ? flags.cwd : undefined }); return; }
      if (sub === "handoff") { if (!rest[1]) throw new Error("Usage: ctxfed sessions handoff <ses_id>"); await lib.printHandoff(rest[1]); return; }
      throw new Error("Unknown sessions command. See ctxfed help.");
    }
    case "skills": {
      const { skillsCommand } = await import("./skills/cli.js");
      if (!rest.length) rest.push("list");             // on its own it only looks, like the other groups
      if (rest[0] === "login" && typeof flags.url === "string") serverUrl(flags.url);
      if (rest[0] === "login") flags.key = await keyFrom(flags, "cfd_", "device key", "The app makes one: AI tools, Claude Code, with \"Keep my chats\" ticked.");
      await skillsCommand(rest, flags, () => openLocal(db));
      return;
    }
    case "connections":
    case "revoke": {
      const { CFOAuthProvider } = await import("./hosted/oauth.js");
      if (!rest[0]) throw new Error(cmd === "revoke" ? "Say which: ctxfed revoke <connection-id> (ctxfed connections <user> lists them)" : "Whose? ctxfed connections <user>");
      const cf = hostedCf(db);
      const p = new CFOAuthProvider(cf, new URL("http://localhost/mcp"));
      if (cmd === "revoke") {
        // Someone cutting off a lost laptop must not be told it worked when the id was mistyped.
        if (!cf.store.db.prepare("SELECT 1 FROM oauth_connections WHERE id = ? AND revoked_at IS NULL").get(rest[0])) throw new Error(`Nothing revoked: no active connection ${rest[0]}. ctxfed connections <user> lists them.`);
        p.revokeConnection(rest[0]); console.log(`✓ Revoked ${rest[0]}`); return;
      }
      if (!cf.store.user(rest[0])) throw new Error(`No user "${rest[0]}"`);
      const list = p.listConnections(rest[0]);
      if (!list.length) console.log(`${rest[0]} has no connected AI tools.`);
      for (const c of list) console.log(`${c.id}  ${c.client_name}  granted: ${c.granted.join(", ")}  saves to: ${c.default_write_space}  since ${c.created_at.slice(0, 10)}`);
      return;
    }
    default:
      console.log(shortHelp());
      process.exitCode = 1;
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
