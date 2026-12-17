// `ctxfed sources …`: connect a GitHub repository, Linear or a Twenty CRM workspace to a space's knowledge library, list sources, sync one now,
// remove one. Works on the store directly (local mode, or a self-hosted store with --db and --as), with the same rules
// as the web app: owners add and remove, editors and owners sync. Tokens are read from the terminal without echo (or
// CF_SOURCE_TOKEN), never from the command line, and stored encrypted with CF_SOURCES_KEY.
import type { CF } from "../cf.js";
import { sourcesFromEnv } from "./sources.js";
import type { RunReport } from "./types.js";

type Flags = Record<string, string | true>;
const list = (v: string | true | undefined) => (typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : undefined);

export function printReport(r: RunReport, out: (s: string) => void = console.log) {
  const c = r.counts;
  out(`${r.outcome === "ok" ? "✓" : r.outcome === "partial" ? "!" : "✗"} ${c.added} added, ${c.updated} updated, ${c.unchanged} unchanged, ${c.removed} removed` +
      `${c.skipped ? `, ${c.skipped} skipped` : ""}${c.failed ? `, ${c.failed} failed` : ""}${r.full_listing ? " (full listing)" : ""}`);
  for (const d of r.documents.filter((x) => x.change === "skipped" || x.change === "failed").slice(0, 20)) out(`  ${d.change} ${d.item_id}: ${d.message ?? d.code}`);
  for (const d of r.documents.filter((x) => x.redactions).slice(0, 20)) out(`  ${d.item_id}: ${d.redactions} secret${d.redactions === 1 ? "" : "s"} replaced with [REDACTED]; rotate ${d.redactions === 1 ? "it" : "them"} upstream`);
  for (const e of r.errors) out(`  error ${e.code}: ${e.message}`);
}

export async function sourcesCommand(cf: CF, user: string, rest: string[], flags: Flags, readToken: (what: string) => Promise<string>) {
  const src = cf.sources ?? sourcesFromEnv(cf);
  if (!src) throw new Error("Sources need a key to encrypt their credentials with. Set CF_SOURCES_KEY to 32 random bytes, base64 encoded (openssl rand -base64 32), and keep it: without it, saved credentials can't be read.");
  const sub = rest[0];
  if (sub === "add") {
    const kind = rest[1];
    if (typeof flags.space !== "string" || (kind !== "github" && kind !== "linear" && kind !== "twenty"))
      throw new Error("Usage: ctxfed sources add github <owner/repo> --space <path> | ctxfed sources add linear --team ENG --space <path> | ctxfed sources add twenty <https://crm.example.com> --space <path>");
    const every = flags.every === "manual" ? null : typeof flags.every === "string" ? Number(flags.every) : undefined;
    let config: Record<string, unknown>, secret: string | undefined;
    if (kind === "github") {
      if (!rest[2]) throw new Error("Usage: ctxfed sources add github <owner/repo> --space <path> [--ref main] [--include …] [--token]");
      config = { repo: rest[2], ...(typeof flags.ref === "string" ? { ref: flags.ref } : {}), ...(list(flags.include) ? { include: list(flags.include) } : {}),
                 ...(list(flags.exclude) ? { exclude: list(flags.exclude) } : {}) };
      if (flags.token) secret = await readToken("fine-grained GitHub token (read-only Contents and Metadata)");
    } else if (kind === "twenty") {
      const base = rest[2] ?? (typeof flags.url === "string" ? flags.url : undefined);
      if (!base) throw new Error("Usage: ctxfed sources add twenty <https://crm.example.com> --space <path> [--objects company,person,opportunity,note,task]");
      config = { base_url: base, ...(list(flags.objects) ? { objects: list(flags.objects) } : {}) };
      secret = await readToken("Twenty API key (Settings, APIs & Webhooks; a role that can only read)");
    } else {
      config = { teams: list(flags.team) ?? [], projects: list(flags.project) ?? [] };
      secret = await readToken("Linear API key (read-only)");
    }
    const view = await src.add(user, { space: flags.space, kind, config, secret, every_minutes: every, ...(typeof flags.name === "string" ? { name: flags.name } : {}) });
    console.log(`✓ Connected ${view.name} (${view.id}) to ${view.space}: ${view.summary}. Every member of ${view.space} can read what it brings in. First sync:`);
    await src.idle();
    const r = cf.knowledge.runs(view.id)[0];
    if (r) printReport(r);
    return;
  }
  if (sub === "list" || !sub) {
    const spaces = typeof flags.space === "string" ? [flags.space] : (await import("../hosted/accounts.js")).spacesForUser(cf, user).filter((s) => s.writable).map((s) => s.path);
    let n = 0;
    for (const space of spaces) {
      for (const s of src.list(user, space)) {
        n++;
        const err = s.last_run?.errors[0];
        console.log(`${s.id}  ${s.space}  ${s.kind}  ${s.name}  [${s.state}]  ${s.documents} documents  last OK ${s.last_ok_at?.slice(0, 16).replace("T", " ") ?? "never"}` +
                    `${"every_minutes" in s.schedule ? `  every ${s.schedule.every_minutes} min` : "  manual"}${err ? `\n    last error ${err.code}: ${err.message}` : ""}`);
      }
    }
    if (!n) console.log("No sources yet. Add one with: ctxfed sources add github <owner/repo> --space <path>");
    return;
  }
  if (sub === "sync") {
    if (!rest[1]) throw new Error("Usage: ctxfed sources sync <src_id>");
    const r = await src.syncNow(user, rest[1], { wait: true });
    if (r) { printReport(r); if (r.outcome === "failed") process.exitCode = 1; }
    return;
  }
  if (sub === "remove" || sub === "delete") {
    if (!rest[1]) throw new Error("Usage: ctxfed sources remove <src_id>");
    const r = await src.remove(user, rest[1]);
    console.log(`✓ Removed ${rest[1]} with its ${r.documents} document${r.documents === 1 ? "" : "s"} and saved credential.`);
    return;
  }
  throw new Error("Unknown sources command. See ctxfed help.");
}
