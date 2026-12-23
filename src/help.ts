// The CLI's commands in one table: what help prints, which options each command takes, and what to say about a typo.
// Everything here is pure, so asking for help or mistyping an option can never run a command.

interface Entry {
  /** The words that name it, e.g. "skills sync". */
  path: string;
  topic: Topic;
  usage: string;
  /** Options without "--"; "name=" takes a value. --db and --help work everywhere. */
  flags?: string;
  about: string;
}

export const TOPICS = {
  context: "Your context: brief, search, review, move, tag, export",
  sessions: "Chat library: keep and resume your AI sessions",
  skills: "Shared skills, synced into your AI tools",
  knowledge: "Documents and sources (GitHub, Linear, Twenty CRM)",
  hosting: "Running a server for several people",
} as const;
type Topic = keyof typeof TOPICS;

const ENTRIES: Entry[] = [
  { path: "connect claude-code", topic: "context", usage: 'connect claude-code [--name "Your name"] [--no-hooks] [--dry-run]\nconnect claude-code --hosted <https://server> [--no-hooks] [--dry-run]',
    flags: "name= no-hooks dry-run hosted= key=",
    about: "Add the MCP server to Claude Code, and hooks that put your brief in every session.\nWith --hosted: use that server; asks for the key from the app (AI tools, Claude Code).\n--dry-run: show what would change, change nothing." },
  { path: "doctor", topic: "context", usage: "doctor", about: "Check the setup and show recent usage" },
  { path: "brief", topic: "context", usage: "brief [--focus <ref>]", flags: "focus=", about: "Print the brief your AI tools get (a focus can be a space: --focus space:~/travel)" },
  { path: "search", topic: "context", usage: "search <words>", about: "Search your context" },
  { path: "dossier", topic: "context", usage: "dossier <topic> [--budget 4000]", flags: "budget=", about: 'Everything about one person, project, space ("space:~/travel") or text' },
  { path: "review", topic: "context", usage: "review", about: "List what waits for your OK: proposed rules and moves" },
  { path: "confirm", topic: "context", usage: "confirm <id>...", about: "Confirm proposed items (you, a human, at the terminal)" },
  { path: "reject", topic: "context", usage: "reject <id>...", about: "Delete proposed items" },
  { path: "end", topic: "context", usage: "end <id>...", about: "End items, confirmed rules included (they stay in history)" },
  { path: "move", topic: "context", usage: "move <id>... --to <space> [--dry-run]", flags: "to= dry-run", about: "Move items (moves that others would see wait for review)" },
  { path: "tag", topic: "context", usage: "tag <id>... --with <entity> [--remove] [--dry-run]", flags: "with= remove dry-run", about: "File memories under another person or project too (or no longer)" },
  { path: "rules-file", topic: "context", usage: "rules-file [--for claude|codex | --file <path>] [--check]", flags: "for= file= check",
    about: "Experimental. On its own: show your confirmed rules as a block, write nothing.\n--for claude|codex, or --file: write that block into the instructions file.\n--check: only say whether the file is up to date." },
  { path: "export", topic: "context", usage: "export [--out <file>]", flags: "out= as=", about: "Write your context as a .cfcontext.json bundle (to the terminal without --out), or everything you can read, with documents, skills and chats, when the file ends in .zip" },
  { path: "import", topic: "context", usage: "import <file> [--dry-run]", flags: "dry-run as=", about: "Import a bundle (safe to repeat; rules arrive as proposed)" },
  { path: "serve", topic: "context", usage: "serve [--http]", flags: "http", about: "Run the MCP server for this computer (stdio, or HTTP on 127.0.0.1)" },
  { path: "hook", topic: "context", usage: "hook session-start|prompt", flags: "remote", about: "Claude Code hook handlers (read JSON on stdin); connect sets them up" },

  { path: "sessions login", topic: "sessions", usage: "sessions login --url <server>", flags: "url= key= label=", about: "Connect this computer; asks for the key from the app (AI tools, Claude Code)" },
  { path: "sessions sources", topic: "sessions", usage: "sessions sources", about: "What's on this computer, and what's sent" },
  { path: "sessions enable", topic: "sessions", usage: "sessions enable <claude-code|codex|gemini-cli> [--archives]", flags: "archives", about: "Start sending a tool's sessions\n--archives: keep the original files too, to resume them on another computer" },
  { path: "sessions disable", topic: "sessions", usage: "sessions disable <tool>", about: "Stop sending a tool's sessions" },
  { path: "sessions exclude", topic: "sessions", usage: "sessions exclude <folder>", about: "Never send sessions started under this folder" },
  { path: "sessions sync", topic: "sessions", usage: "sessions sync [--dry-run] [--tool <tool>]", flags: "dry-run tool= session= quiet", about: "Send new and changed sessions now (secrets are replaced first)" },
  { path: "sessions watch", topic: "sessions", usage: "sessions watch [--every 10]", flags: "every=", about: "Keep sending, every N minutes" },
  { path: "sessions resume", topic: "sessions", usage: "sessions resume <ses_id> [--run]", flags: "run cwd=", about: "Resume in its own tool (restores it here if needed)" },
  { path: "sessions handoff", topic: "sessions", usage: "sessions handoff <ses_id>", about: "Print a handoff to paste into any other AI tool" },

  { path: "skills sync", topic: "skills", usage: "skills sync [--target <dir>,...] [--project <repo>] [--prefer <space>] [--dry-run] [--quiet]",
    flags: "target= project= prefer= dry-run quiet propose-local= discard-local= keep-exec= remember local",
    about: "Install and update confirmed skills in ~/.agents/skills and ~/.claude/skills.\nNever touches a folder it didn't write or one you changed; never runs anything.\n--propose-local <name>: share your local changes as a proposed new version\n--discard-local <name>: replace your local changes with the confirmed version\n--keep-exec <name|space>: keep executable bits for that skill's scripts (off by default)" },
  { path: "skills push", topic: "skills", usage: 'skills push <folder> --space <space> [--note "..."] [--confirm]', flags: "space= note= confirm local", about: "Propose a skill folder (--confirm: confirm it too, as an owner, local store only)" },
  { path: "skills list", topic: "skills", usage: "skills list", flags: "local", about: "Confirmed skills shared with you" },
  { path: "skills login", topic: "skills", usage: "skills login --url <server>", flags: "url= key=", about: "Use a hosted server (asks for a device key; ctxfed sessions login works too)" },
  { path: "skills review", topic: "skills", usage: "skills review", flags: "local", about: "Show proposed versions with their diff (local store)" },
  { path: "skills confirm", topic: "skills", usage: "skills confirm <name> <version>", flags: "local", about: "Confirm a proposed version (local store)" },
  { path: "skills reject", topic: "skills", usage: "skills reject <name> <version>", flags: "local", about: "Reject a proposed version (local store)" },

  { path: "knowledge import", topic: "knowledge", usage: "knowledge import <file|folder> --space <path> [--mirror]", flags: "space= mirror as=",
    about: "Add Markdown, text, HTML and PDF files to the store on this computer; only changed\nfiles are stored again. On a hosted server, add files on its Documents page.\n--mirror: also delete uploads no longer in the folder" },
  { path: "knowledge list", topic: "knowledge", usage: "knowledge list [--space <path>]", flags: "space= as=", about: "List documents" },
  { path: "knowledge delete", topic: "knowledge", usage: "knowledge delete <doc_id>", flags: "as=", about: "Delete a document" },
  { path: "sources add", topic: "knowledge", usage: 'sources add github <owner/repo> --space <path> [--ref main] [--include "docs/**/*.md,README*"] [--every 360] [--token]\nsources add linear --team ENG [--project <name>] --space <path> [--every 360]\nsources add twenty <https://crm.example.com> --space <path> [--objects company,person,opportunity,note,task]',
    flags: "space= ref= include= exclude= every= token team= project= objects= url= name= as=",
    about: "Keep a space's documents in step with a repository, Linear or Twenty CRM (read-only).\n--token asks for a read-only token for a private repo; Linear and Twenty always ask\nfor an API key. Needs CF_SOURCES_KEY (32 bytes, base64: openssl rand -base64 32)" },
  { path: "sources list", topic: "knowledge", usage: "sources list [--space <path>]", flags: "space= as=", about: "Sources, their state, last sync and last error" },
  { path: "sources sync", topic: "knowledge", usage: "sources sync <src_id>", flags: "as=", about: "Sync now and print the run report" },
  { path: "sources remove", topic: "knowledge", usage: "sources remove <src_id>", flags: "as=", about: "Remove a source with its documents and saved credential" },

  { path: "hosted serve", topic: "hosting", usage: "hosted serve --base-url <https://host> [--port 8787]", flags: "base-url= port=", about: "Run the server: OAuth, several people, shared spaces, the web app" },
  { path: "user add", topic: "hosting", usage: 'user add <id> --name "Full name" [--email a@b.com]', flags: "name= email=", about: "Add a user. --email: they can sign in with a provider using that verified email" },
  { path: "user invite", topic: "hosting", usage: "user invite <id> --email a@b.com", flags: "email=", about: "Let an existing user sign in with a provider" },
  { path: "user delete", topic: "hosting", usage: "user delete <id>", about: "Delete a user (refused while they solely own a space others use)" },
  { path: "user password", topic: "hosting", usage: "user password <id>", about: "Set a password, read from the terminal or stdin" },
  { path: "space create", topic: "hosting", usage: 'space create <path> --owner <id> [--restricted] [--description "..."]', flags: "owner= restricted description=", about: "Create a shared space" },
  { path: "space add-member", topic: "hosting", usage: "space add-member <path> <id> <reader|editor|owner>", about: "Add someone to a space" },
  { path: "connections", topic: "hosting", usage: "connections <id>", about: "List a user's connected AI tools" },
  { path: "revoke", topic: "hosting", usage: "revoke <connection-id>", about: "Disconnect one" },
];

/** Other words for the same command. */
const ALIASES: Record<string, string> = { "knowledge add": "knowledge import", "sources delete": "sources remove" };
/** Words people try that aren't commands. */
const HINTS: Record<string, string> = {
  status: "Try: ctxfed doctor",
  login: "Try: ctxfed sessions login --url <server>, or ctxfed connect claude-code --hosted <server>",
  sync: "Try: ctxfed sessions sync, or ctxfed skills sync",
  remember: 'Memories are saved by your AI tools: tell one of them "remember that I prefer small PRs".',
  add: 'Memories are saved by your AI tools: tell one of them "remember that I prefer small PRs".',
  install: "Try: ctxfed connect claude-code",
};
const EVERYDAY = ["connect claude-code", "doctor", "brief", "search", "review", "confirm", "sessions login", "skills sync"];
const COMMON_FLAGS = "db= help";
/** What a group does on its own: only looks. */
const ALONE: Record<string, string> = { sessions: "sessions sources", skills: "skills list", knowledge: "knowledge list", sources: "sources list" };
const NUMBERS = new Set(["budget", "every", "port"]);

const OPTIONS = `Options:
  --db <path>   Store location (default: $CF_DB or ~/.context-federation/cf.db)
  --as <user>   With export, import, knowledge and sources on a hosted store: whose data (default: the local user)
  --key -       Read a key from stdin (piped), as when no terminal is attached; CF_KEY works too.
                A key typed after --key would stay in your shell history.`;

const SIGN_IN = `Hosted sign-in (environment):
  CF_OIDC_GOOGLE_CLIENT_ID / _CLIENT_SECRET          "Continue with Google"
  CF_OIDC_MICROSOFT_CLIENT_ID / _CLIENT_SECRET       "Continue with Microsoft"
  CF_OIDC_<ID>_ISSUER / _CLIENT_ID / _CLIENT_SECRET / _LABEL   any other OpenID Connect provider
  CF_SIGNUP=off|open|domains:example.com,...         who may create an account by signing in (default off)
  CF_SPACE_INVITES=on|off|<number>                   an owner's invitation to a space opens an account, up to that many in 30 days
  CF_PASSWORD_LOGIN=0                                hide user + password sign-in`;

const words = (path: string) => path.split(" ");
/** The words a command needs are in its usage; a command without any is only its name and options. */
const takesWords = (e: Entry) => e.usage.split("\n").some((u) => u.replace(/\[[^\]]*\]/g, "").replace(/--\S+(\s+[^-\s]\S*)?/g, "").trim() !== e.path);
const commands = [...new Set(ENTRIES.map((e) => words(e.path)[0]))];
const section = (e: Entry) => `${e.usage.split("\n").map((u) => `  ctxfed ${u}`).join("\n")}\n${e.about.split("\n").map((l) => `      ${l}`).join("\n")}`;
const topicHelp = (t: Topic) => `${TOPICS[t]}:\n${ENTRIES.filter((e) => e.topic === t).map(section).join("\n")}${t === "hosting" ? `\n\n${SIGN_IN}` : ""}`;

/** What `ctxfed` and `ctxfed help` print: the everyday commands only. */
export function shortHelp(): string {
  const rows = EVERYDAY.map((p) => ENTRIES.find((e) => e.path === p)!).map((e) => [`ctxfed ${e.usage.split("\n")[0].replace(/ \[.*$/, "")}`, e.about.split("\n")[0].replace(/\.$/, "")]);
  const w = Math.max(...rows.map((r) => r[0].length));
  return `ctxfed: curated context in spaces, for every AI tool

Every day:
${rows.map(([a, b]) => `  ${a.padEnd(w)}  ${b}`).join("\n")}

More:
${Object.entries(TOPICS).map(([t, d]) => `  ${`ctxfed help ${t}`.padEnd(w)}  ${d}`).join("\n")}
  ${"ctxfed help all".padEnd(w)}  Every command and option
  ${"ctxfed <command> --help".padEnd(w)}  One command (prints help, never runs it)
  ${"ctxfed --version".padEnd(w)}  The installed version`;
}

/** Help for the words after `help` or before `--help`; undefined when they name nothing. */
export function helpFor(pos: string[]): string | undefined {
  const [a, b] = pos;
  if (!a || a === "help") return shortHelp();
  if (a === "all") return `${(Object.keys(TOPICS) as Topic[]).map(topicHelp).join("\n\n")}\n\n${OPTIONS}`;
  const two = b === undefined ? "" : ALIASES[`${a} ${b}`] ?? `${a} ${b}`;
  const exact = ENTRIES.filter((e) => e.path === two || e.path === a);
  const some = exact.length ? exact : ENTRIES.filter((e) => words(e.path)[0] === a);
  if (some.length) return `Usage:\n${some.map(section).join("\n")}`;
  return Object.hasOwn(TOPICS, a) ? topicHelp(a as Topic) : undefined;
}

export type Flags = Record<string, string | true>;
const takesValue = new Set(ENTRIES.flatMap((e) => (e.flags ?? "").split(" ")).concat(COMMON_FLAGS.split(" ")).filter((f) => f.endsWith("=")).map((f) => f.slice(0, -1)));

/** Splits the command line into words and options. `--help` or `-h` anywhere (before a bare `--`) sets flags.help. */
export function parseArgs(argv: string[]): { pos: string[]; flags: Flags } {
  const pos: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a === "-h") { flags.help = true; continue; }
    if (i === 0 && /^-v$/i.test(a)) { flags.version = true; continue; }
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const k = a.slice(2), next = argv[i + 1];
    // An option is never taken for a value: `--name --help` asks for help, it doesn't name you "--help".
    if (takesValue.has(k) && next !== undefined && !next.startsWith("--") && next !== "-h") flags[k] = argv[++i];
    else flags[k] = true;
  }
  return { pos, flags };
}

/** Edit distance, two swapped letters counting as one, for "did you mean". */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i || j));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}
function closest(word: string, of: string[]): string | undefined {
  const [best] = of.map((o) => [distance(word, o), o] as const).sort((x, y) => x[0] - y[0]);
  return best && best[0] <= Math.max(1, Math.floor(word.length / 3)) ? best[1] : undefined;
}

/** What's wrong with a command line, in one or two sentences, or undefined when it can run. */
export function usageError(pos: string[], flags: Flags): string | undefined {
  const [cmd, sub] = pos;
  if (cmd === undefined) {
    const k = Object.keys(flags).find((f) => !["db", "help", "version"].includes(f));
    return k && `Unknown option --${k}. See ctxfed help.`;
  }
  if (!commands.includes(cmd)) {
    const near = closest(cmd, commands);
    return `Unknown command "${cmd}". ${(Object.hasOwn(HINTS, cmd) ? HINTS[cmd] : undefined) ?? (near ? `Did you mean ctxfed ${near}?` : "See ctxfed help.")}`;
  }
  const own = ENTRIES.filter((e) => words(e.path)[0] === cmd);
  const subs = own.filter((e) => words(e.path).length > 1).map((e) => words(e.path)[1]);
  let entries = sub === undefined && ALONE[cmd] ? own.filter((e) => e.path === ALONE[cmd]) : own;
  if (subs.length && sub !== undefined && cmd !== "connect") {
    const path = ALIASES[`${cmd} ${sub}`] ?? `${cmd} ${sub}`;
    entries = own.filter((e) => e.path === path);
    if (!entries.length) {
      const near = closest(sub, subs);
      return `Unknown command "${cmd} ${sub}". ${near ? `Did you mean ctxfed ${cmd} ${near}?` : `One of: ${subs.join(", ")}.`}`;
    }
  }
  const known = entries.flatMap((e) => (e.flags ?? "").split(" ")).concat(COMMON_FLAGS.split(" ")).filter(Boolean);
  const names = known.map((f) => f.replace("=", ""));
  const label = entries.length === 1 ? entries[0].path : cmd;
  for (const [k, v] of Object.entries(flags)) {
    if (!names.includes(k)) {
      const near = closest(k, names);
      return `Unknown option --${k} for ctxfed ${label}. ${near ? `Did you mean --${near}?` : `See ctxfed ${label} --help.`}`;
    }
    if (v === true && takesValue.has(k)) return `--${k} needs a value. See ctxfed ${label} --help.`;
    if (v !== true && !takesValue.has(k)) return `--${k} takes no value. See ctxfed ${label} --help.`;
    // Not a number would mean "without a pause" or "without a limit" further on.
    if (NUMBERS.has(k) && !/^\d+(\.\d+)?$/.test(String(v)) && !(k === "every" && v === "manual" && cmd === "sources")) return `--${k} needs a number, not "${v}". See ctxfed ${label} --help.`;
  }
  // "export me.json" printed everything to the terminal, "brief acme" the unfocused brief. serve is left alone: it's in AI tools' own settings.
  const [one] = entries;
  if (entries.length === 1 && cmd !== "serve" && pos.length > words(one.path).length && !takesWords(one))
    return `ctxfed ${label} doesn't take "${pos[words(one.path).length]}". Usage: ctxfed ${one.usage.split("\n")[0]}`;
  return undefined;
}

/** Every command, for the tests that try them all. */
export const COMMANDS = ENTRIES.map((e) => e.path);
