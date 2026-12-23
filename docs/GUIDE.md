# The guide

Everything the README skips: local mode, hosted mode, sign-in, the chat library and where the code lives. Running
your own server with Docker: [SELF-HOSTING.md](./SELF-HOSTING.md).

## Local mode: Claude Code on your machine

Needs Node 22.13 or later and the `claude` CLI on your PATH.

```bash
npm install -g ctxfed
ctxfed connect claude-code --name "Your name"
ctxfed doctor
```

`ctxfed help` lists the everyday commands and `ctxfed help all` every one; `--help` after a command explains it and
never runs it.

`connect` registers the MCP server for all your projects (`claude mcp add-json --scope user …`) and adds two hooks
to `~/.claude/settings.json` (a backup is kept next to it):

- **SessionStart** puts your brief, focused on the current repository, in front of Claude.
- **UserPromptSubmit** adds up to five strongly matching memories to each prompt; never rules or unconfirmed items.

Your context lives in `~/.context-federation/cf.db`, readable only by you. Nothing leaves your machine.

Rules an agent saves wait for you:

```bash
ctxfed review
ctxfed confirm <id>
```

`ctxfed doctor` ends with "All good" or the one thing to fix first. Right after connecting, "Open Claude Code in this
folder once" and "run /mcp to sign in" are notes, not problems. It also shows the last 7 days of usage: how often the agent asked for the brief on its own and how
often the hooks fired.

**Rules in instruction files (experimental).** `ctxfed rules-file --for claude` (or `--for codex`, or
`--file <path>`) writes your confirmed rules into a generated block in `~/.claude/CLAUDE.md` (or
`~/.codex/AGENTS.md`), so they load even when an agent doesn't call the server. Without either, it shows the block and
writes nothing.

**Your data is portable.** `ctxfed export --out me.cfcontext.json` writes your memories, people, projects and links (spec
§11.1). `ctxfed export --out me.zip` writes everything you can read: that file, your memories as Markdown, documents, skills
with their files, and chats (§11.2). The web app has the same ZIP (Settings, Download everything).
`ctxfed import` takes either and brings the memories, people, projects and links into any server; those of a shared space
only where a space with the same short name is and you can add to it. Imports are idempotent and rules arrive unconfirmed.

## Hosted mode: claude.ai, ChatGPT, several devices, shared spaces

The same server over Streamable HTTP with OAuth 2.1, many users, shared spaces and a web app. The quickest way is
Docker with automatic HTTPS: **[SELF-HOSTING.md](./SELF-HOSTING.md)**. Without Docker:

```bash
npm install -g ctxfed
ctxfed user add sarah --name "Sarah Chen" --db ./cf.db
ctxfed user password sarah --db ./cf.db
ctxfed hosted serve --base-url https://cf.example.com --port 8787 --db ./cf.db
```

It must sit behind HTTPS at the base URL. In claude.ai or ChatGPT, add a custom connector with the URL
`https://cf.example.com/mcp`: the client discovers OAuth, you sign in, pick the spaces it may see and where it
saves, and you're connected.

**The web app** (`/app`) has the same entries on a phone and a computer: Home, Context, AI tools, Spaces (once you share
one) and Settings.

- **Home** shows one thing at a time: an invitation, then what waits for your answer (Accept, Edit or Dismiss on the
  card), then a set-up that isn't finished. Above it, once, what became of a rule you suggested to a shared space; a dismissed
  one can be edited and suggested again. Under it, one field to tell your AI tools something new, and what they read
  first, in plain groups; tap a line to change it.
- **Needs you** (`/app/review`, from Home) lists everything that waits: rules, moves AI tools asked for, suggestions from
  documents, changed skills, the oldest first. Each says who asks, what it would replace, and who starts or stops seeing it.
  A move that would take a space past its owner's plan is refused in plain words, and keeps waiting.
  Rules are accepted one by one, in the version you saw; if one changed meanwhile, you are asked again. Accepting can be
  undone. A waiting memory opened in Context asks the same. **Tidy up**, folded at the end, holds likely duplicates and memories whose document changed.
  A pair you answered stays where it was, with **Undo**.
- **Context** is everything saved: search, one Filter, Add, and More (Select several, Map, History, Bring things in,
  Skills once there is one; and Add documents and Keep your chats until you have some). Edits you didn't save are still there when
  you open that memory again. **End them** ends all you ticked, with Undo. Documents and Chats are tabs there once you have any. Documents opens in the first space that has some, with
  the list and the search first; **Add documents** opens a panel, and **Sources** its own page, for the people who can use them.
- **AI tools** connects tools and says when each last read your context.
- **Settings** holds the rest: sharing with other people, bringing things in, downloading everything, deleting the
  account and, for admins (`CF_ADMIN_EMAILS`), Admin (people, invites, health). A product with plans adds "Plan and people".
- **Bring things in** (`/app/settings/import`) takes three things: what another AI knows about you (copy the question, paste
  its answer), your old chats (a ChatGPT or Claude export, where chats are kept) and a Context Federation file (the ZIP from Download everything, or the `.cfcontext.json` in it). You see what
  would be saved and where, and untick what you don't want; nothing is saved before that. Answers and chats go to Personal.
  An answer in another form than asked for becomes separate notes, always information and never rules; rules in a sorted
  answer wait for you to accept them. Who has to do with whom stands under their name; other names for somebody in an answer
  aren't kept. Passwords and keys are never saved. Undo, for 15 minutes, takes back what was added and not changed since,
  and spaces a file made that are empty again.

Someone who shares nothing sees no roles, members or space pickers. Addresses from before (`/app/review`,
`/app/connections#claude-code`, `/app/settings#import`, …) keep working.

### Nothing is lost

Ending or changing a memory can always be taken back, by anyone who may write it where it is:

- **Undo** is in the message right after **End it** and after **Save changes**.
- **Use this version**, under Earlier versions in a memory's panel (More), makes an earlier text count again. It is saved
  as a new version in place of the current one, which joins the history: no version is ever rewritten or removed. Each
  wording is listed once.
- **Bring it back** is on everything that ended in **History** (Context, More), whose rows open the memory itself
  and say who ended it.

It is done at once when nothing else happens. When something does, the panel says it before the button: which newer memory
ends for it, what a rule would be for then, who will see words they can't see now, or that an owner has to accept it. For a
rule in a shared space, someone who isn't an owner has **Suggest it again** instead: it waits under Needs you, which tells the
owner when the rule ended, and History says so until it is answered. What nobody had accepted when it ended waits again too.
If something changed since the page was loaded, nothing is done and the panel shows what is there now. Another memory with
the same words is never touched: when you have it already, or it waits already, that is said instead. AI tools can't bring anything back: they can
only suggest it as something new. **Delete for good** is the exception: it says that it is final, and it is.

`GET /api/v1/memories/<id>/history` returns the versions, each with `back` (what bringing it back would do, and `seen`)
when you may; `POST /api/v1/memories/<id>/reopen` with that `seen`, and `over` (the memory it takes the place of), does it.

### A space's page

Each shared space has one page (`/app/spaces/<path>`, from Spaces or Home), with only what is there:
who is in it, one line when something needs you, where things stand (statuses, next steps and decisions; statuses older than
30 days say **Needs an update**), what it knows (people and projects), then rows for documents, skills and spaces inside it,
and **What AI tools read about** it. A source that stopped working is a line in red. Your own space has no such page: its
address opens Context filtered to Personal.

- **People**: tap the row to see everyone and what they can do. Owners invite by email there, change what someone can do
  (**Can read**, **Can add and edit**, **Owner**; more when the space around it gives them more), remove people, and copy or cancel a waiting invitation. Nobody else sees
  email addresses or invitations. Removing somebody also takes back every invitation that would let them in again,
  and those they sent themselves: an invitation counts only while its sender is an owner.
- **Add**: a memory, documents, or things you already have in Personal (ticked by you, then the Move sheet says who will
  see them). Never suggested: things already waiting to move, you and memories mainly about you, and your family.
- **More**: the name and description (owners; AI tools read the description when they choose where to save. The short name in
  links stays, and is shown next to a name that says something else), map, history, a new space inside it,
  leave and delete (its short name typed out). Chats kept there move to the Personal space of the person who saved them.

For its first two weeks an owner also sees three first steps, each done on the page: move in what you already know, invite
people, let your AI tools use it.

Everything counts only what you can read: the space and the spaces inside it that you can read. A restricted one you
aren't a member of isn't counted, listed or named. Readers don't see sources, as on the Documents page.

JSON API: `GET /api/v1/spaces` (each space with its people, invitations and what needs you, and `no_more`: why you can't make
another one), `GET /api/v1/spaces/<path>/overview`, `PATCH /api/v1/spaces/<path>` with `{ "name"?, "description"? }` (owners, up to
60 and 200 characters), `GET /api/v1/graph?space=<path>` and `GET /api/v1/spaces/<path>/move-suggestions` (owners). Paths with a slash
are URL-encoded (`novapay%2Fengineering`).

### Moving things to another space

**Move** is in the edit panel (Where), in Context's Select (tick things, or a whole person or project at its heading) and
on a space's page. Choose where to, or name a new shared space right there. Above the button the sheet says who will see
it, by name, invited people included; who stops seeing it; which rules an owner still has to accept (one they turn down is
deleted); which of your AI tools stop seeing it; and what stays and why. **Read everything that moves** shows the longer
notes, details and sources saved with it. A project a memory is about comes along unless you untick it; people,
organisations and what else you saved about a project are only offered. One tap moves
it, and the message has **Undo**. If the connection drops, the message keeps **Try again**. Undo puts things back, within the same rules: it can't make anyone forget what they
have read. A rule moved in by someone who isn't an owner waits for an owner, as before. A move an AI tool asks for
still waits under Needs you when more people would see it: no tool can confirm one. When you move a thing by hand, such a request
of your own tools for it is dropped, so it can't take the thing somewhere else later.

JSON API: `POST /api/v1/move/preview` with `{ "ids": […], "offer": true }` answers what each space would mean, with a
`seen` value per space; `POST /api/v1/bulk` with `{ "ids": […], "move_to": "novapay", "confirm": true, "seen": "…" }`
moves them and says how to undo it. When who would see them, or the things themselves, changed since the preview, it
answers 409 with `changed: true` and a `reason` (`changed`, `already`, `gone`, `accepted`, `refused`) and moves nothing. `confirm` works only for a person signed in to the
web app.

### Who may change what in a shared space

- **Rules** are in force once an owner of the space confirmed them, however they got there. An editor's rule, saved
  there or moved in, waits for an owner under Needs you. An owner who writes one in the web app has confirmed it by saving.
- **Ending, deleting, replacing or moving out** a confirmed rule or skill takes an owner, in the web app. An editor is
  told so and can save a changed version, which waits; the current one stays in force. AI tools never can, and they
  can't rename or move the project those rules apply to, or drop its other names. Whoever owns the space the project is
  in can delete, merge or move it themselves.
- Tools get a space's rules when a conversation is about it or something in it, or when they save there by default.
- **Taking anything else out**, so that others stop seeing it, is for the person who saved it or an owner. An AI tool's
  request waits for that person under Needs you.
- **Merging** duplicates keeps the one more people see. The other's names and description go there only if you tick it.
- **Removing a member** lists the spaces inside where they'd stay, and removes them there too unless you untick it.

The policy is in `src/policy.ts`; the rules behind it are in the spec, §4.7.4 and §8.1.

### Share with other people

**New space** (`/app/share`) is one screen: a name, the email addresses of who should be in it, and Create. The name can be
anything; AI tools and links use a short name made from it (Apollo Labs becomes `apollo-labs`), which you can change before
you create it, not after. The name itself can be changed later. When a name could be mistaken for another space's, the app shows the short name with it: NovaPay
(novapay-2). Words the app uses itself (Personal, Only you, Everything) can't be a name. Separate areas inside it (engineering, go-to-market, and leadership for only the people you add) are
there if you open them, and off. Either all of it is made or nothing is.

The server sends no email: **Copy invitation** gives you the text to send, with the space's name, where to sign in and with
which address, and nothing about what is in it. The person signs in with that address and presses Join. While `CF_SIGNUP=off`, a waiting
invitation from an owner also lets that verified address open an account, for 30 days after it was written (`CF_SPACE_INVITES`,
below). Whom those new people invite in turn counts towards the same owner's number.

JSON API: `POST /api/v1/spaces` with `{ "name", "slug"?, "description"?, "areas"?: [{ "name", "slug"?, "description"?, "restricted"? }],
"invite"?: ["ana@example.com"] }`, all in one transaction. With `"parent": "<path>"` (its owners) it goes inside another space, and
`"restricted": true` keeps the parent's members out. A taken short name answers 400 with `error: "taken"` and a free
`suggestion`; a name, short name or address that can't be used says which with `field`. A product's `beforeCreateSpace` may refuse a new top-level space; its message is shown when the screen opens.
`POST /api/v1/spaces/<path>/invites` invites one more person.

**Protocol details**

- **Discovery:** `401` with `WWW-Authenticate` pointing at RFC 9728 metadata; one authorization server (this one).
- **Clients:** Client ID Metadata Documents first, Dynamic Client Registration as a fallback; public clients with
  PKCE (S256). Client metadata is fetched with an SSRF guard (no private or internal addresses).
- **Tokens:** opaque, stored hashed, bound to this server's `/mcp` resource, 1 hour; refresh tokens rotate (30 days)
  with reuse detection. `iss` is returned on redirect (RFC 9207).
- **What a tool may use:** chosen on the Allow page, changed later under AI tools (`PATCH /api/v1/connections/:id`), only by
  the signed-in person it belongs to, never by the tool. It applies at once to tokens already issued. A space includes the
  ones inside it, except restricted ones, which are ticked on their own.
- **Losing a space:** when someone leaves a space or it is deleted, their tools lose it for good. Joining again gives it to
  no tool by itself, and no other space takes its place. A lost place to save becomes "ask".
- **Allow only counts when it was meant:** the button works once the page has been visible and in focus for 0.7 seconds
  (`assets/allow.js`). Without scripts, the person signs in again for that authorization.
- **Without a connection:** `GET /api/v1/brief?paste=1` is what the steps offer to copy: only the Personal space.
- **Proof that it works:** AI tools shows when each tool last read your context, noted at most once a minute.
- **Claude Code against a hosted server:** AI tools creates a read-only key, then
  `ctxfed connect claude-code --hosted https://cf.example.com` (it asks for the `cfk_…` key) installs hooks that fetch the brief from
  it. Only the repository's git remote is sent, never paths or files.

### Sign-in

Username and password, and/or "Continue with Google / Microsoft / any OpenID Connect provider". Register an OAuth
web client with the redirect URI `https://cf.example.com/signin/<id>/callback` (printed on start), then:

```bash
CF_OIDC_GOOGLE_CLIENT_ID=…  CF_OIDC_GOOGLE_CLIENT_SECRET=…        # "Continue with Google"
CF_OIDC_MICROSOFT_CLIENT_ID=…  CF_OIDC_MICROSOFT_CLIENT_SECRET=…  # "Continue with Microsoft" (any tenant)
CF_OIDC_OKTA_ISSUER=https://acme.okta.com  CF_OIDC_OKTA_CLIENT_ID=…  CF_OIDC_OKTA_CLIENT_SECRET=…  CF_OIDC_OKTA_LABEL="Acme SSO"
CF_SIGNUP=off                 # off (default): invited people only | open: anyone | domains:example.com: verified emails there
CF_SPACE_INVITES=20           # an owner's invitation to a space opens an account: on, off, or how many per owner in 30 days (default: 20 while CF_SIGNUP=off, else off)
CF_ADMIN_EMAILS=you@example.com
CF_TRUST_PROXY=1              # the number of reverse proxies in front (default: none)
CF_PASSWORD_LOGIN=0           # optional: providers only
```

Who gets in, in order: someone who signed in before (matched on the provider's subject, never on email), then an
invite (verified email only, used once), then sign-up if `CF_SIGNUP` allows it, then a waiting invitation to a shared space
(verified email only, no older than 30 days, within the owner's `CF_SPACE_INVITES`, and not for an address that has an account
already; they still choose whether to join). Authorization code with PKCE,
`state` tied to a browser cookie, `nonce`; the ID token is checked for issuer, audience and expiry. Only
provider-verified emails are ever used.

## Chat library

In the app: AI tools, Claude Code, with "Keep my chats" ticked. It gives you one command and the keys to paste. Or
step by step:

```bash
ctxfed sessions login --url https://cf.example.com     # paste the cfd_… key when asked
ctxfed sessions enable claude-code        # also codex, gemini-cli; --archives keeps the original files
ctxfed sessions watch                     # or `sessions sync` once
ctxfed sessions resume <ses_id> --run     # continue a session here, in its own tool
ctxfed sessions handoff <ses_id>          # a summary to paste into any other AI tool
```

Secrets are replaced on your computer before anything is sent, and again on the server. ChatGPT and Claude exports
can be uploaded under Settings, Bring things in. A chat stays in the space it went to first: once you can't save there any
more, or with a key that may not, the sync says so and adds nothing to it. Format: [the session library spec](https://github.com/Context-Federation/specs).

## Shared skills

A skill is a folder with a `SKILL.md` (frontmatter with `name` and `description`, then instructions) and any other
files, in the open [Agent Skills](https://agentskills.io/specification) format. ctxfed keeps skills in spaces, so a
team shares one copy, and follows [the Shared Skills spec](https://github.com/Context-Federation/specs/blob/main/skills.md).

**How a skill gets shared.** An AI tool calls `save_skill`, or a person runs `ctxfed skills push <folder> --space
<space>`. Either way the version is *proposed*: nobody gets it yet. An owner of the space opens Needs you (or the
Skills page) and sees the diff: permission changes (`allowed-tools` and similar) first, then warnings (scripts, hidden
characters, `curl … | sh`, long encoded text, binary files), then every file line by line. Accepting makes it the
version that is served and synced; the previous one keeps being served until then. Editors can propose, only owners
confirm, and an AI tool can't end or delete a confirmed skill.

**How AI tools get it.**

- Over MCP, in any tool: the brief names the skills that apply (names only), `list_skills` lists them, and
  `get_skill` loads one (only the confirmed version, framed with who confirmed it). Scripts come back as text.
- In tools that read skill folders, `ctxfed skills sync` writes the confirmed skills into `~/.agents/skills` (Codex,
  Gemini CLI, Copilot, Cursor, OpenCode) and `~/.claude/skills` (Claude Code, when it's installed):

```bash
ctxfed sessions login --url https://cf.example.com   # or: CF_KEY=cfd_… ctxfed skills login --url …
ctxfed skills sync                                   # install and update; prints what it did per folder
ctxfed skills sync --quiet                           # for a session-start hook: prints only changes
ctxfed skills sync --project ~/code/app              # also .claude/skills and .agents/skills in that repo,
                                                     # for skills about it (they show in git status)
ctxfed skills list
```

The device key comes from the app (AI tools, Claude Code, with "Keep my chats" ticked); give it the spaces whose skills you want. It may name
spaces you can only read. Without a server login, `ctxfed skills …` uses your local store (`--local` forces that),
where `ctxfed skills review`, `confirm <name> <version>` and `reject` do the review at the terminal, and
`ctxfed skills push <folder> --confirm` confirms your own skill in the same step after showing the diff.

**Your own skills are safe.** Each folder sync writes gets a `.cf-skill.json` manifest with the file hashes. Sync
only updates or removes a folder that has its manifest and is unchanged. A folder of the same name without one (your
own skill, or a copy committed in a repo) is skipped as a name conflict; a synced folder you edited is kept and
reported as modified locally: run `--propose-local <name>` to share your edit as a proposed version, or
`--discard-local <name>` to take the confirmed one. A symlink at a target is never followed. Files are written
without the executable bit unless you turn it on with `--keep-exec <name or space>`, and sync never runs anything.
When the server can't be reached, what's installed stays as it is.

**Limits.** 100 files, `SKILL.md` up to 64 KiB, 1 MiB per file, 5 MiB per version (512 KiB through `save_skill`
over MCP; `ctxfed skills push` uploads over HTTP), 50 versions kept. A skill counts as one item, and its storage is
its distinct file contents. Secrets are refused like everywhere else.
Sync checks every name and path from the server again before it writes, reports a skill that breaks the rules as
refused, and only talks to a server over https (http is fine for localhost).

## Knowledge library

Documents (runbooks, specs, notes) that AI tools can search and cite, per space. They are information, never
instructions, and stay out of the brief and normal `search`: tools reach them through `search_knowledge` and
`get_document`. Format: [the knowledge library spec](https://github.com/Context-Federation/specs).

```bash
ctxfed knowledge import ./docs --space acme/engineering   # a file or a folder; --mirror also removes files you deleted
ctxfed knowledge list --space acme/engineering
ctxfed knowledge delete <doc_id>
```

These work on the store on this computer (or a server's own store, on the server, with `--db` and `--as`).

In hosted mode, add files on the Documents page (pick a space, then Add documents), or with the JSON API:
`PUT /api/v1/knowledge/documents?space=<path>&name=<file name>` with the file as the body, `GET /api/v1/knowledge`
(`?space=`, `?q=`), `GET` and `DELETE /api/v1/knowledge/documents/<id>`.

- Markdown (`.md`), plain text (`.txt`), HTML (`.html`, `.htm`) and PDF (`.pdf`). Word, PowerPoint, Excel and other
  office files are refused with a message: save them as PDF first.
- **PDF**: the text layer is read page by page (with [unpdf](https://github.com/unjs/unpdf), MIT, a build of Mozilla's
  pdf.js loaded only when a PDF arrives). Each passage keeps the page it starts on: `search_knowledge` and
  `get_document` return `page`, and their text shows `[doc_...#c3, p. 4]`. Pages without text are skipped and counted.
  There is no OCR: a scan with no text layer at all is refused, saying so; run OCR on it first. Password-protected
  PDFs are refused too.
- **HTML** becomes Markdown: headings, paragraphs, lists, links (http, https and mailto only), code blocks and tables
  are kept; scripts, styles, navigation, forms and embedded media are dropped. Nothing in the page runs or is fetched.
- Files are read as a stream, up to 25 MB each and 1,000,000 characters of text (longer text is cut at a chunk
  boundary and marked as truncated); at most 10,000 documents per source.
- PDF, HTML and skill ZIPs are read by a **separate process** with limits (memory 300 MB, a minute for a PDF, 15 seconds
  for the others, 64 MB unpacked per PDF page), one file at a time with up to four waiting, one per person and 15 seconds
  at most; past that, uploads are refused for a moment (`rate_limited`). An upload has two minutes to arrive, and closing
  the page gives its place to the next. That process can't read the database, the server's environment or anything
  but the file. A file that breaks a limit is refused with the reason and the server carries on.
- Role, plan (`beforeKnowledge` with `delta_bytes: 0`) and room on the server are checked before a file is read.
- Secrets are replaced with `[REDACTED:kind:hash]` before anything is stored. Rotate any secret you find in a file.
- Documents are split into chunks at headings (at most about 800 tokens each, 10,000 per document). A citation is `doc_...#c3` plus the
  chunk's hash, so it still finds the passage after the document changes, or says it changed.
- Search is lexical (SQLite FTS5 with BM25 over the chunks you can read only, so hidden spaces never affect scores or
  counts), and hybrid when semantic search is on (below).
- Importing the same file again does nothing if it is unchanged, and makes a new version if it changed.
- Memories that cite a document from an AI tool wait under Needs you before they count.
- Products gate or meter the library with the `beforeKnowledge` hook (read, add, update, delete with the size change).

### Sources: GitHub, Linear and Twenty CRM

A space's owners can connect **sources** that keep its documents in step with an upstream, read-only: a GitHub
repository's docs, a Linear team's issues, projects and project documents, or a Twenty CRM workspace's companies. Editors and owners see each source's
state, last sync and last error, and can sync it now or pause it. Readers only see the documents.

```bash
export CF_SOURCES_KEY=...        # 32 random bytes, base64: openssl rand -base64 32 (keep it: credentials need it)
ctxfed sources add github novapay/expense-api --space novapay/engineering            # public repository
ctxfed sources add github novapay/infra --space novapay/engineering --token           # private: asks for a token
ctxfed sources add linear --team ENG --space novapay/engineering                       # asks for an API key
ctxfed sources add twenty https://crm.novapay.example --space novapay/sales             # asks for an API key
ctxfed sources list --space novapay/engineering
ctxfed sources sync <src_id>
ctxfed sources remove <src_id>                                                         # with its documents and credential
```

In hosted mode, use Documents, Sources, Connect a source, or the JSON API: `GET /api/v1/knowledge/sources?space=`,
`POST /api/v1/knowledge/sources` (`{ space, kind, config, secret?, every_minutes? }`), `PATCH`, `DELETE` and
`POST .../sync` on `/api/v1/knowledge/sources/<id>`, `GET .../runs` for the last 20 run reports.

- **Credentials** (a token or API key) are stored encrypted with AES-256-GCM under the server key `CF_SOURCES_KEY`
  (or a file named by `CF_SOURCES_KEY_FILE`), which is not in the database. Without a key, sources are off, which only admins are told. Tokens are
  never shown again, logged, exported or returned. Products can plug in their own `CredentialStore`.
- A saved credential is only used where it was given for: pointing a source at another host or repository needs a new
  one, whoever asks. Only the person who entered it can make it read more; another owner enters their own. When that
  person stops being an owner of the space, or deletes their account (which deletes the credential), the source pauses
  until another owner takes it over: Resume for a public repository, or Enter your token (or API key) on the
  Sources page. A repository that went private gets its token there too: Add a token. Replace token does the same for one that expired. The documents stay. A source that failed is named
  at the top of the Documents page.
- **GitHub**: `repo`, `ref` (default branch), `include` and `exclude` globs (`**` matches any number of folders).
  By default: READMEs, `AGENTS.md`, `CLAUDE.md` and `GEMINI.md` files, and Markdown under `docs/`, `adr/` and `rfc/`.
  Public repositories need no token; for a private one, make a fine-grained token for that repository only, with
  read-only Contents and Metadata. Every run lists the tree; an unchanged ref costs one conditional request, and only
  files whose blob SHA changed are fetched. Files over 1 MB are skipped.
- **Linear**: `teams` (keys such as `ENG`) and/or `projects` (names, slug ids or ids). Issues (state, assignee,
  labels, project, cycle, links, description, comments), projects (status, lead, target date, updates) and project
  documents. Canceled and archived issues are left out. Use a personal API key with read access. Runs fetch what
  changed since the last one; a full listing once a day removes what was deleted or moved out of scope.
- **Twenty CRM** ([twenty.com](https://twenty.com), Twenty's cloud or self-hosted): `base_url` (the address you open
  Twenty at; `https://api.twenty.com` for Twenty's cloud), `objects` (any of `company`, `person`, `opportunity`, `note`,
  `task`; all by default, `company` required) and optional `fields` (extra fields to show per object, by API name, such
  as `{ "company": ["tier"] }`). One document per company: its website, size, location and other fields, its people
  (name and job title only), its opportunities (stage, amount, close date, point of contact), and its notes and tasks
  in time order, each saying which opportunity or person it is about. Opportunities without a company, and notes and
  tasks that reach no company, are documents of their own; people without a company are left out. Email addresses,
  phone numbers, social links, cities and avatars of people are never read into documents, even if listed in
  `fields` (what someone typed in a note stays as written). Make the API key in Twenty (Settings, APIs & Webhooks,
  Create API key) with a role that can only read companies, people, opportunities, notes and tasks; select values
  show as their labels when the role can also read the data model, else as words. Runs fetch only the records changed
  or deleted since the last one, and rebuild just the documents they belong to; a full listing once a day removes
  what was deleted. The workspace's address must be public https: private, loopback and link-local addresses (cloud
  metadata) are refused and redirects aren't followed, unless a self-hosted server sets `CF_SOURCES_PRIVATE_HOSTS=1`
  to reach a Twenty on its own network.
- **Sync**: every 6 hours by default (15 minutes at the shortest, or only when asked). One run at a time per server
  by default, one document in memory at a time. A source stops (state "Stopped") when the upstream refuses the
  credential or can't find the repository or team, or after three failed runs in a row; Sync now tries again.
- Deleting a synced document by hand adds it to the source's `exclude` list, so the next sync doesn't bring it back.
- Products gate sources with the `beforeSource` hook (add, change, run, delete), for example by plan.

### Room on the server

`cf.storage = { maxDiskUse: 0.85 }` (or `library.limits.maxDiskUse` in `createHostedApp`) refuses new data of every
kind (memories, skills, documents, sessions, original files, imports) while the disk is fuller than that, with a clear
message (HTTP 507 on the web API). Reading, exporting and deleting always work, and sources wait. Products add budgets
of their own with the `beforeStore` hook, which hears of each write with its kind, person and size.

### Time on the server

Everything runs on one thread, so what one person can ask of it is limited: 300 requests a minute to the web app's API
(`apiRateLimit`) and from each connection (`mcpRateLimit`), 2,000 characters for one source of a record, 500 spaces in one tree.
Products limit how much a person keeps with `beforeTool` and `beforeImport`.

### When an account is deleted

`onUserDeleting({ user, emails })` in `CFHooks` runs first, in the same transaction, with the person's verified emails:
delete the product's own rows there. `onDeleteUser` in `HostedOptions` runs afterwards, for work outside the database.

## Semantic search (optional)

Word matching misses questions phrased differently from the answer ("how do we ship to production?" against
"Deploys go out on Tuesday mornings"). With semantic search on, `search` and `search_knowledge` also rank by meaning
and fuse both rankings (reciprocal rank fusion, spec §6.2.1). It is **off by default**; off, the server behaves
exactly as before and advertises `search_modes: ["lexical"]`.

```bash
npm install onnxruntime-node        # optional package (MIT): the ONNX runtime, about 50 MB per platform
CF_EMBEDDINGS=local ctxfed hosted serve --base-url https://cf.example.com
```

- **Model:** `multilingual-e5-small`, int8 (MIT; about 100 languages, Swedish included; 384 dimensions). Its files
  (about 120 MB) are downloaded from Hugging Face on first use, checked against pinned hashes, and kept in
  `CF_EMBEDDINGS_CACHE` (default: `models/` next to the database). Nothing is sent anywhere else: embedding runs on
  your machine. For an offline machine, copy a prepared cache folder there.
- **Process:** the model runs in a separate worker process at low CPU priority, one batch at a time, queries first.
  It starts on first use and stops after `CF_EMBEDDINGS_IDLE_MINUTES` (default 15, 0 keeps it) without work.
- **Memory:** the worker uses about 260 MB once loaded and peaked at about 320 MB while embedding; the server itself
  grows by about 10 MB. It is stopped if it goes over `CF_EMBEDDINGS_MAX_MB` (default 400). It doesn't start unless
  about 300 MB plus `CF_EMBEDDINGS_MIN_FREE_MB` (default 150) is available, background embedding pauses below
  `CF_EMBEDDINGS_MIN_FREE_MB`, and the worker stops when available memory falls below half of it. On a 1 GB machine
  that is tight but workable; 2 GB is comfortable.
- **Speed** (one thread of a laptop-class CPU): loading about 0.6 s, about 190 short records a second, a query
  embedding about 5 ms and a hybrid search over 1,000 records about 25 ms. A small shared cloud CPU is several times
  slower. `CF_EMBEDDINGS_THREADS` (default 1) gives the model more cores.
- **Background:** new and changed memories, entities and knowledge chunks are embedded within about a minute; until
  then they are found by words. Existing items are backfilled in bounded passes (512 items per pass). Background work
  also pauses when the database's disk has less than 500 MB free.
- **Privacy and access:** vectors are stored in the database (int8, 384 bytes each), filtered to the spaces a
  connection can read before ranking, deleted with their record or chunk, and never exported. Hidden counts never
  depend on the query.
- **When it can't answer** (starting up, over its cap, too little memory), search answers by words and adds a
  `semantic_unavailable` warning; it never fails. `remember.bulk` selects by words only.
- **Scale:** similarity is brute force over the readable vectors, a few milliseconds per thousand. Past about 200,000
  readable vectors per query an approximate index (sqlite-vec) would be the next step.
- **Mirror:** `CF_EMBEDDINGS_MIRROR` downloads the model files from another host with the same layout.

Products can plug in another provider with `cf.enableEmbeddings(embedder)` (the `Embedder` interface). The real
model has an optional slow test: `npm run test:embeddings-real` (needs `onnxruntime-node` and downloads the model once).
## Code layout


| Path | What it does |
|---|---|
| `src/cf.ts` | Per-request context, tool dispatch, `get_entity`, resources, human confirmation |
| `src/brief.ts` | `get_context_brief` (spec §6.1): sections, rule precedence, a space as the focus, budget |
| `src/dossier.ts` | `get_dossier` (§5.4.6): everything about one entity, space or text, within a budget, with citations |
| `src/search.ts` | `search` (§6.2): lexical ranking with identifier, decision and focus boosts |
| `src/write.ts` | `remember` and `forget` (§7): merges, slots, proposed rules, moves, bulk moves and re-tags (§5.4.4.1) |
| `src/access.ts` | Spaces, roles with inheritance, restricted sub-spaces, grants (§4.7) |
| `src/secrets.ts` | Secrets guard (§8.3) |
| `src/mcp.ts` | MCP server: tools, resources, prompts, elicitation |
| `src/store.ts`, `src/migrations.ts` | SQLite store and versioned migrations |
| `src/cli.ts`, `src/main.ts`, `src/help.ts`, `src/hooks.ts`, `src/setup.ts` | The `ctxfed` CLI, its table of commands and options, Claude Code hooks, `connect`, `doctor` |
| `src/skills/` | Shared skills: file rules, hashes, warnings and diffs; the store and review; the sync client and `ctxfed skills` |
| `src/knowledge/` | Knowledge library: normalisation, chunking, store and sync engine, search tools, sources and their runner, the credential store, GitHub, Linear and Twenty profiles, PDF and HTML readers |
| `src/library/` | Chat library: readers, redaction, store, imports, handoffs, the collector |
| `src/hosted/` | Hosted mode: OAuth provider, OpenID Connect sign-in, accounts, JSON API, Express app |
| `app/` | The web app (React, Vite, Tailwind), built into `assets/app` |
| `conformance/`, `test/`, `e2e/` | Spec fixtures, unit and integration tests, browser tests |
| `deploy/`, `Dockerfile` | Self-hosting with Docker and Caddy |

