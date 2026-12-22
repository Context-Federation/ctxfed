// `ctxfed skills …`: sync confirmed skills into tool folders, propose a local skill, and (with a local store) review
// and confirm proposed versions at the terminal. See the Shared Skills spec §7.
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import type { Connection } from "../types.js";
import { confirmSkill, confirmedFile, pendingSkillsFor, rejectSkill, reviewVersion, skillIndex, skillRecords, type SaveSkillIn } from "./store.js";
import { formatReport, hostedSource, loadConfig, MANIFEST, readFolder, saveConfig, type SaveResult, type SkillSource, syncSkills } from "./sync.js";
import { isCurrent } from "../util.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Flags = Record<string, string | true>;
const list = (v: string | true | undefined) => (typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);

export function localSource(cf: CF, conn: Connection): SkillSource {
  const person = { ...conn, client: "cli" };
  return {
    server: "local",
    index: async () => skillIndex(cf.store, person),
    file: async (s, path) => { const f = confirmedFile(cf.store, person, s.id, s.version, path); if (!f) throw new Error(`${s.name}/${path} is gone`); return f.data; },
    push: async (input: SaveSkillIn, o = {}) => cf.saveSkill(person, { ...input, ...(o.dryRun ? { dry_run: true } : {}) }, { confirmNow: !!o.confirm }) as Promise<SaveResult>,
  };
}

/** The hosted server and device key, from `ctxfed skills login` or else `ctxfed sessions login`. */
function hostedConfig(): { url: string; key: string } | undefined {
  const c = loadConfig();
  if (c.url && c.key) return { url: c.url, key: c.key };
  try {
    const lib = JSON.parse(readFileSync(process.env.CF_LIBRARY_CONFIG ?? join(process.env.HOME ?? "", ".context-federation", "library.json"), "utf8")) as { url?: string; key?: string };
    if (lib.url && lib.key) return { url: lib.url, key: lib.key };
  } catch { /* none */ }
  return undefined;
}

export function printResult(r: SaveResult) {
  const d = r.diff_summary;
  console.log(`${r.merged ? "Unchanged" : r.state === "confirmed" ? "✓ Confirmed" : "✓ Proposed"}: ${r.skill.name} v${r.version} in ${r.skill.space}`);
  for (const [k, v] of [["added", d.added], ["changed", d.changed], ["removed", d.removed]] as const) if (v.length) console.log(`  ${k}: ${v.join(", ")}`);
  for (const w of r.warnings) console.log(`  warning ${w.code}${w.path ? ` (${w.path}${w.line ? `:${w.line}` : ""})` : ""}: ${w.message}`);
  if (r.state === "proposed" && !r.merged) console.log("  It waits for an owner of the space to read the changes and accept it (Needs you in the app, or ctxfed skills review locally).");
}

export async function skillsCommand(rest: string[], flags: Flags, open: () => { cf: CF; connection: Connection }) {
  const sub = rest[0] ?? "sync";
  const hosted = flags.local ? undefined : hostedConfig();
  const source = (): SkillSource => (hosted ? hostedSource(hosted.url, hosted.key) : (() => { const { cf, connection } = open(); return localSource(cf, connection); })());

  if (sub === "login") {
    if (typeof flags.url !== "string") throw new Error("Usage: ctxfed skills login --url <server> (then paste a device key from the app: AI tools, Claude Code, with \"Keep my chats\" ticked)");
    const key = String(flags.key ?? process.env.CF_KEY ?? "").trim();
    if (!key.startsWith("cfd_")) throw new Error("Set CF_KEY to a device key (it starts with cfd_), or run `ctxfed sessions login --url <server>`, which asks for it.");
    const n = (await hostedSource(flags.url, key).index()).length;
    saveConfig({ ...loadConfig(), url: new URL(flags.url).origin, key });
    console.log(`✓ Connected to ${new URL(flags.url).origin}: ${n} confirmed skill${n === 1 ? "" : "s"} shared with you. Run ctxfed skills sync.`);
    return;
  }
  if (sub === "sync") {
    const cfg = loadConfig();
    if (typeof flags["keep-exec"] === "string") { saveConfig({ ...cfg, keep_executable: [...new Set([...(cfg.keep_executable ?? []), ...list(flags["keep-exec"])])] }); }
    const targets = list(flags.target).map((t) => resolve(t.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")));
    if (targets.length && flags.remember) saveConfig({ ...loadConfig(), targets });
    const project = typeof flags.project === "string" ? resolve(flags.project) : undefined;
    if (project && !existsSync(join(project, ".git"))) throw new Error(`${project} isn't a git working tree`);
    const r = await syncSkills(source(), { targets, project, prefer: typeof flags.prefer === "string" ? flags.prefer : undefined,
      proposeLocal: list(flags["propose-local"]), discardLocal: list(flags["discard-local"]), dryRun: !!flags["dry-run"] });
    const text = formatReport(r, { quiet: !!flags.quiet });
    if (text) console.log((flags["dry-run"] ? "Dry run, nothing written.\n" : "") + text);
    return;
  }
  if (sub === "push") {
    const dir = rest[1];
    if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) throw new Error("Usage: ctxfed skills push <folder> --space <space> [--note \"…\"] [--confirm]");
    const { files, skipped } = readFolder(dir);
    if (skipped.length) console.log(`Left out (dot-files and symlinks aren't part of a skill): ${skipped.join(", ")}`);
    let base: number | undefined;
    try { base = (JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as { version?: number }).version; } catch { /* not synced from a server */ }
    const space = typeof flags.space === "string" ? flags.space : hosted ? undefined : "~";
    if (!space) throw new Error("Pass --space <space>, e.g. --space queri");
    const input: SaveSkillIn = { space, files, ...(base ? { base_version: base } : {}), ...(typeof flags.note === "string" ? { note: flags.note } : {}) };
    const src = source();
    if (flags.confirm && !hosted) {
      // A person confirming in the same step sees the diff first (§4.1).
      const preview = await src.push(input, { dryRun: true });
      printResult({ ...preview, state: "proposed", merged: preview.merged });
      if (preview.merged) return;
    }
    if (flags.confirm && hosted) console.log("A device key can't accept it: the space's owner does, in the app under Needs you.");
    printResult(await src.push(input, { confirm: !!flags.confirm && !hosted }));
    return;
  }
  if (sub === "list") {
    const skills = await source().index();
    if (!skills.length) { console.log("No confirmed skills shared with you yet."); return; }
    for (const s of skills) console.log(`${s.name.padEnd(28)} ${`${s.space} v${s.version}`.padEnd(26)} ${s.description.replace(/\s+/g, " ").slice(0, 90)}`);
    return;
  }
  // Review at the terminal: local store only (hosted servers have Needs you in the app).
  if (["review", "confirm", "reject"].includes(sub)) {
    if (hosted && !flags.local) throw new Error("On a hosted server, accept skills in the app, under Needs you. Add --local for this computer's own store.");
    const { cf, connection } = open();
    const access = new Access(cf.store, { ...connection, client: "cli" });
    const find = (ref: string) => skillRecords(cf.store, access.readable).find((s) => isCurrent(s) && (s.id === ref || s.name === ref));
    if (sub === "review") {
      const pending = pendingSkillsFor(cf.store, access, connection.user);
      if (!pending.length) { console.log("No skill versions waiting for review."); return; }
      for (const p of pending) {
        const r = reviewVersion(cf.store, access, p.skill, p.version)!;
        console.log(`\n${r.skill.name} v${p.version} in ${r.skill.space}, from ${p.by.actor.client}${r.version.note ? `: ${r.version.note}` : ""}`);
        if (r.stale_base) console.log(`  The confirmed version changed (now v${r.against!.version}) after this was written; the diff is against v${r.against!.version}.`);
        for (const f of r.frontmatter) console.log(`  ${f.permission ? "PERMISSION " : ""}${f.key}: ${f.old ?? "(none)"} → ${f.new ?? "(removed)"}`);
        for (const w of r.warnings) console.log(`  warning ${w.code}${w.path ? ` (${w.path}${w.line ? `:${w.line}` : ""})` : ""}: ${w.message}`);
        for (const f of r.files.filter((x) => x.status !== "unchanged")) {
          console.log(`  ${f.status} ${f.path}${f.binary ? ` (binary, ${f.old?.bytes ?? 0} → ${f.new?.bytes ?? 0} bytes)` : ""}`);
          for (const h of f.hunks ?? []) { console.log(`    @@ -${h.old_start} +${h.new_start}`); for (const l of h.lines) console.log(`    ${l.op}${l.text}`); }
        }
        console.log(`  Confirm: ctxfed skills confirm ${r.skill.name} ${p.version}   Reject: ctxfed skills reject ${r.skill.name} ${p.version}`);
      }
      return;
    }
    const s = rest[1] ? find(rest[1]) : undefined;
    const v = Number(rest[2]);
    if (!s || !Number.isInteger(v)) throw new Error(`Usage: ctxfed skills ${sub} <name or id> <version> (see ctxfed skills review)`);
    const ok = sub === "confirm" ? confirmSkill(cf.store, connection.user, s.id, v) : rejectSkill(cf.store, connection.user, s.id, v);
    console.log(ok ? `✓ ${sub === "confirm" ? "Confirmed" : "Rejected"} ${s.name} v${v}` : `✗ ${s.name} v${v} isn't waiting for review`);
    return;
  }
  throw new Error("Unknown skills command. See ctxfed help.");
}
