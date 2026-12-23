# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/)
(before 1.0, minor versions may change APIs and storage, with automatic migrations).

## [Unreleased]

### Added
- **Download everything** (Settings, `GET /api/v1/data/download`, `ctxfed export --out me.zip`): one ZIP with the context
  bundle, the memories as Markdown, documents as text, skills with their files, and chats to read and as JSON (spec §11.2).
  It is written while it is read, and who may read what is checked all the way. Bring things in takes the ZIP as it is.
  Deleting a space or the account waits until the person's own download is done.

### Changed
- Syncing a chat refuses `created_at` and `updated_at` that aren't dates, and drops parts that aren't objects.
- `ctxfed import` takes the ZIP as well as the `.cfcontext.json`.

## [0.2.0] - 2026-12-23

The simpler web app, a knowledge library with sources, shared skills, and what two security reviews found.

### Security
- An invitation counts only while the person who sent it owns the space: removing an owner, or making them less, cancels
  what they sent and says so. Before, somebody they had invited could still become an owner. A waiting invitation shows its
  role and who sent it (spec §4.7.2).
- A chat that is in a shared space gets nothing new once its author can't save there any more, or with a key that lost
  the space (`skipped_reason`; session library §5.3). When a space is deleted, its chats go to the Personal space of
  whoever saved them; those left by spaces deleted before go there with the next clean-up.
- An imported file is built field by field, so nothing in it can break other people's pages. What it brings is always from
  the person who imported it, on that day, and can be taken back (spec §11.1).
- The card that stands for a person (`me`) can't be moved, ended, deleted or merged. One that was moved to a shared space,
  ended or deleted before comes back to its person at start-up (spec §4.7.4, fixture F36).
- Leaving a space answers the same for one you can't see and one that doesn't exist.
- One account can't take everybody's time: a source holds at most 2,000 characters (`max_source_chars`) and a record's
  sources 8,000; a search reads the first 1,000 characters (200 in the app's filter); a tree holds 500 spaces; and one
  person may ask the web app's API 300 times a minute (`apiRateLimit`). Pages read only what is in force, not years of
  what ended.
- `CFHooks.beforeTool` gets each new thing with the space the person picked for it, so a product can check that space's owner.
- Uploaded PDF, HTML and skill ZIP files are read by a separate process with limits on time and memory, one at a time,
  so a small file can't hold up or crash the server. Text handling (HTML, chunks, redaction) takes time in line with length.
- Role, plan and room on the server are checked before an upload is read.
- A saved source credential is only used for the host, account or repository it was given for: pointing a source elsewhere
  needs a new one, and only its owner can widen what it reads.
- Deleting an account deletes every source credential the person saved and pauses the sources that used them. Products hear
  of it first, with the person's verified emails (`CFHooks.onUserDeleting`).
- One storage brake for every kind of data (`CF.storage`, `CFHooks.beforeStore`); `library.limits.maxDiskUse` now sets it.
- `ctxfed skills sync` checks names and paths from the server before it writes, and refuses plain http except to localhost.
- One policy decides who may change what others in a shared space rely on (`src/policy.ts`, spec §4.7.4 and §8.1,
  fixtures F28 to F31): a rule is in force there only once an owner confirmed it, also when it is moved in; ending,
  deleting, replacing, splitting, merging or moving out a confirmed rule or skill takes an owner in the web app; and
  taking anyone's shared record away from others takes its author or an owner, and waits in Review when an AI tool asks.
- The brief keeps a space's rules when status and handoff texts are long: those are shortened first. When a rule still
  doesn't fit, the footer says how many and what `max_tokens` to ask for (`omitted.rules`, fixture F32). It names who
  wrote shared information, labels descriptions, decisions and links as information, drops invisible characters, and
  no longer slows down with thousands of memories.
- Removing somebody takes back every invitation that would let them in again, also one nobody sees because they were in
  already. `takeOutOfSpaces` finds a person by any of their verified addresses and stays quick with hundreds of spaces.
- A pasted answer shows its connections in words and leaves out other names for people, so nothing is saved unseen.
- Removing a member says which spaces inside they still see and can remove them there too (`?inside=1`).
- An answer in the review decides only what the page listed. The page names everything that accepting ends, the end date
  and who stops seeing what is moved; a move that waits is dropped once its memory has ended or was replaced; and a waiting
  memory can no longer be put in force by saving it like any other. `POST /api/v1/review/documents/:doc` takes `items`
  (`id` and `seen` of each) in place of `seen` and `except` (spec §8.1).
- Merging keeps the one more people see and copies the other's names and description there only on request.
- Deleting something that a colleague's rule was limited to ends that rule instead of making it apply everywhere.
- Names of things in other people's private spaces are never shown in Review or among duplicates; item counts and
  delete messages leave out what's in restricted spaces you can't read.
- `helpful` counts once per memory, person and day. A bulk move leaves skills alone.
- Whoever owns a space can always delete, merge or move the things in it, also when a rule of another space is limited
  to them. Rules they don't own aren't ended or changed with it; one left without anything it applies to ends.
- Confirming a rule in Review never carries out a move of it that an AI tool also asked for: that waits for its own answer.
- The Context page and Timeline name who wrote something in a shared space, instead of "you" for everything added in the
  web app.
- An owner who saves or rewords a rule that waits to replace another ends the one it replaces, as confirming it does.

- Allow can't be pressed by a double click meant for another window: it works once its page has been visible and in focus
  for a moment, and without scripts the person signs in again. The page names a website only when access goes to one, and
  an app's name is one short line without hidden characters.
- Someone who leaves a space, or whose space is deleted, loses it in all their connections and keys: joining again gives it
  to no tool by itself, and a key that could use only that space never falls back to their Personal space.
- A chat key belongs to a computer because they were set up together, not because the names match.
- `ctxfed sessions login` and `ctxfed connect claude-code --hosted` refuse plain http too, except to this computer, before
  they ask for a key.
- Accepting a move that an AI tool asked for goes through the product's own check (`beforeTool`), as a move by hand does:
  it can no longer take a space past its owner's plan. The page shows the reason.
- One person can't fill the queue of files to be read: one file each, 15 seconds of waiting instead of 60, two minutes for
  an upload to arrive (408), and a place is free as soon as its person has left.

### Added
- A space can be renamed by its owners (More on its page). Its short name, and so links and AI tools, stay as they are.
- Whoever suggested a rule to a shared space reads on Home who accepted or dismissed it, and can edit a dismissed one and
  suggest it again (`answers` and `suggested` in `GET /me`, `DELETE /review/answers/:id`; spec §8.1).
- Several memories can be ended at once in Context, with Undo (`POST /items/end`, `POST /items/back`); Undo under Tidy up too.
- A move that waits says which AI tool asked for it.
- Edits that weren't saved are still there when the memory is opened again.
- For products: `appNoticesFor` (what Home says first), `appDocumentsNote` and `onMemberGone` (what an owner reads when somebody
  left), and `beforeConnect` may answer with links to where the person can do something about it.
- **Nothing is lost**: Undo after ending or changing a memory, **Use this version** on earlier versions, and **Bring it back**
  in History, whose rows now open the memory. Only for signed-in people who may write there, bound to what the page showed;
  a shared rule brought back by someone who isn't an owner waits for one, and what it would replace or show to others is said
  first (spec §7.5 and §8.1, fixture F34). `POST /api/v1/memories/:id/reopen`; `undo` in the answers of `PATCH /memories/:id`
  and `POST /items/:id/end`; `GET /memories/:id/history` returns `space`, `in_force`, `back`, `why`, `same` and `newer`.
  It ends exactly what the page named and touches no other memory with the same words. History calls a suggestion one, says
  who it waits for and who ended a memory (`waits`, `again`, `by`); Needs you says when the same words were in force before.
- Back on a phone closes the panels of History and Add documents. Adding files says in the panel what arrived and what didn't,
  and tries again only what can work. A GitHub source that needs a token has a button for it, and paused sources say so.
- The edit panel shows and saves a memory's longer note (`detail`), which used to be dropped by an edit.
- **Share with other people** (`/app/share`): one screen with a name, email addresses and Create, for a family, a team or a
  company. The space keeps the name as typed (Apollo Labs) beside its short name (`apollo-labs`). `POST /api/v1/spaces` takes
  `slug`, `areas` and `invite`, and makes all of it or nothing; a taken name comes with a free `suggestion`. It replaces the
  company set-up in three steps, whose address leads here.
- A space whose name could be mistaken for another one is shown with its short name, NovaPay (novapay-2), wherever you choose or
  join a space; the app's own words (Personal, Only you) can't be a space's name.
- **Copy invitation**: the text to send someone, with the space's name and where to sign in. The server still sends no email.
- **An invitation to a shared space can open an account.** Where sign-up is off, a waiting invitation from an owner now lets
  that verified address in, up to 20 new accounts per owner in 30 days, counting whom those people invite in turn. An invitation
  older than 30 days, or for an address that has an account, opens none. **This is on after the upgrade**: set
  `CF_SPACE_INVITES=off` (`invitesOpenAccounts: false`) to keep new accounts to Admin's invites, or a number to change the limit.
- **Move in one go, with Undo** in the web app: from the edit panel, Context's Select and a space's page. The sheet says
  first who will see it, which rules wait for an owner, which AI tools stop seeing it and what stays; one tap moves.
  `POST /api/v1/move/preview`, and `confirm` with `seen` on `POST /api/v1/bulk`: bound to what was shown, only for the
  signed-in person (spec §4.7.4 and §8.1, fixture F33: no tool argument confirms a move).
- One message area on every page of the web app, in view above the bottom bar, that stays for moves and errors.
- `POST /api/v1/claude-code/keys/:id/renew`: a new key for a set-up that wasn't finished; the old one stops working.
- Owners can enter a new token or API key for a source on its page: when it expired, or when the person who
  connected the source left. The source's documents stay.
- `ctxfed --version`, `ctxfed help <command or topic>` and `ctxfed help all`. `ctxfed` on its own shows the everyday
  commands. Unknown commands and options are named, with the closest one suggested.
- `npm run app-commands`: runs every command the web app shows with the package npm would publish, in CI and in
  `npm run regression`.
- A test that keeps what tool definitions and instructions cost every session within today's size.
- AI tools: change which spaces a connected AI tool uses and where it saves, without connecting it again
  (`PATCH /api/v1/connections/:id`, and `/claude-code/keys/:id`; spec §4.7.3). Only its signed-in owner can, and it counts
  at once. After creating or joining a space, one tap lets your tools use it.
- AI tools shows when each tool last read your context, so you can see that it works.
- **Bring things in** (`/app/settings/import`): what another AI knows about you, old ChatGPT or Claude chats, and a Context
  Federation file on one page. Any answer can be pasted: one that isn't in the form asked for becomes separate notes, as
  information and never as rules. Everything is shown before it is saved, can be left out line by line, and has See them and
  Undo afterwards (`POST /api/v1/data/apply/:id` takes `leave` and returns `undo`; `POST /api/v1/data/undo/:id`). A file
  that can't be read, or can't be saved in full, says why; choosing is a step the browser's Back and Forward know.
- For products: `appPlanFor` (a line on the "Plan and people" row in Settings), and `peopleOf`, `inviteToSpaces` and
  `takeOutOfSpaces` for the people in the spaces somebody owns, by the same rules as a space's own page. The page reads
  `notice_link` from `GET /plan`, `ends` from `POST /plan/cancel` and the error codes `card`, when another card may help, and `approve`, with the `url` where the person approves the payment, and `earlier` from
  `GET /plan/quote`: the part of the amount that is for changes made before and never charged.

### Changed
- **Documents** starts with the list and the search. The space picker is there only with more than one space, adding files is
  in a panel with one line about formats, and sources have their own page (`/app/knowledge/sources`). One that failed is named
  above the list. How to turn sources on is told to the server's admins and nobody else. A search result opens at its passage.
- Chats starts with its list too.
- Ending a memory no longer asks twice: it can be undone.
- Billing and Team are one page, "Plan and people" (`/app/billing`), for products that have plans. What a change costs is
  shown before the button, and a seat and a space are two choices. `/app/team` leads there.
- `POST /api/v1/data/paste` answers with a list to choose from, and `GET /api/v1/data/prompts` no longer has `connected`.
- Importing pasted text or chats never ends a current status.
- Looking for possible duplicates, which happens each time the app opens, no longer slows down with thousands of memories or names.
- The web app has five entries, the same on a phone and a computer: Home, Context, AI tools, Spaces (once you share one)
  and Settings. The phone's Menu is gone. Map, History, Skills and selecting are under More in Context; Documents and
  Chats are tabs there; Team, Billing, Admin and signing out are in Settings. Every old address keeps working.
- New names: Connections is AI tools, Review is Needs you, Knowledge is Documents, Timeline is History, "Only you" is Personal.
- Home shows one card at a time (an invitation, a decision to accept, edit or dismiss there, an unfinished set-up), one
  field to tell your AI tools something new, and what they read first as lines you can tap to change. The checklist and
  the stacked notices are gone.
- Needs you shows only the groups that have something, rules one by one and never all at once; duplicates and changed
  documents are folded under Tidy up and no longer counted in the badge.
- API: an answer to something that waits (`POST /api/v1/review/:id`, `/review/documents/:doc`) must send the `seen`
  value that came with it, and is refused with 409 (`changed`) when it changed since. New: action `undo`, which takes
  an acceptance back. `GET /review` groups moves by what was asked. `GET /brief` also returns `sections`. `GET /me` has
  `invitations`, `last_read`, `tools` and `counts.decisions`, and no longer `onboarding`.
- **A space's page fits on a screen**: who is in it, one line when something needs you, where things stand, what it knows, and
  rows only for what exists. Inviting, roles, leaving and deleting moved there from Spaces, which is now a plain list with
  spaces inside indented. Figures, gaps, the six-step checklist and the empty boxes are gone; new owners get three first steps,
  done on the page. The page of your own space leads to Context.
- `GET /api/v1/spaces/<path>/overview` and `GET /api/v1/spaces` answer what these pages show; `GET /api/v1/spaces/health` and
  `?stale_days=` are removed.
- Connecting a tool: one list of steps for Claude, ChatGPT, Claude Code, Codex, Cursor and others, on a page that notices by
  itself when the tool is connected and has read your context. "I've added it", "Skip" and
  `POST /api/v1/connections/:id/setup` are gone. Claude Code and keeping its chats are one set-up with one command.
- The Allow page no longer asks someone who is signed in to sign in again; "Switch account" is one tap. It says in plain
  words what the tool gets, lists restricted spaces apart, and keeps your choices after an error (spec §9.2).
- `remember` answers in words what waits, for whom and where to confirm it, and what a new memory resembles. Errors
  say what to do next, suggest close names, and name the spaces a connection can save to. A brief whose `focus`
  matches nothing says so.
- An owner's own rule, written in the web app in a space they own, is confirmed by saving it.
- `ctxfed rules-file` on its own shows the block and writes nothing; `--for claude`, `--for codex` or `--file` writes.
  `ctxfed skills` on its own lists skills instead of syncing.
- `ctxfed confirm`, `reject` and `end` exit 1 when an id did nothing or none was given.
- A new store prints no migration lines; an upgrade prints one, with where the copy from before is.
- `ctxfed doctor` ends with "All good" or the first thing to fix. "Not checked" and "Needs authentication" are notes
  with the next step, and hooks whose program is gone are reported.
- Shorter tool descriptions.
- `/me` has what waits by kind in `counts.waiting`.
- A space's page no longer suggests moving things because they match the space's description, nor family.
- A new page in the web app starts at its top with its heading focused. Without a connection, pages say so in plain
  words with Try again.

### Fixed
- A space's rules reach AI tools that ask for it by name, also with other capitals or spaces: "NovaPay" missed the space
  `novapay` (spec §6.1, fixture F35).
- A refused save at a plan's limit said "Added". It answers 413 now, and the words stay in the field.
- Documents that are there can be opened in the web app on any plan; only AI tools and adding are part of one (`via: "web"` in
  `beforeKnowledge`).
- Large text and narrow phones: titles, roles and buttons wrap in place of running off the page. Every page has its own title.
- Skills say who wrote them, History says connections as sentences, and what goes with a deleted account or space is counted.
- `/signin/<a provider this server doesn't have>` is a page that doesn't exist (404), not an error (502).
- `--help` and `-h` never run a command. `connect claude-code --help` used to edit Claude Code's settings, and
  `rules-file --help` wrote `~/.claude/CLAUDE.md`.
- `ctxfed connect` reads `settings.json` before changing anything or asking for a key, and names the file and line it
  can't read. It refuses to run through npx, whose temporary folder the hooks would point into.
- `ctxfed sources add twenty --objects a,b` ignored the list and synced every object. Values with "=" in them, given
  as `--option=value`, were cut at the second "=".
- `ctxfed sessions watch --every 10m` retried without any pause; options that take a number now refuse anything else.
- `ctxfed revoke` said "Revoked" for an id that doesn't exist. Words a command doesn't take are refused:
  `ctxfed export me.json` printed the whole store instead of writing the file.
- `ctxfed doctor` told people connected to a server to run a command that would have moved them to a local store.

## [0.1.1] - 2026-12-17 (never published on its own; part of 0.2.0)

### Added
- Set up your company (`/app/setup/company`, from Spaces and offered to anyone without a shared space): the company's
  name, then suggested spaces inside it (`engineering`, `go-to-market`, an optional restricted `leadership`; editable
  descriptions, untick any, add others), then invites per space with a role, landing on the company space's overview
  and its checklist. Stops where something fails and carries on from there on Try again. `POST /api/v1/spaces` takes
  `parent` (owners of the parent; `beforeCreateSpace` runs for top-level spaces only) and `restricted`.
- Move your existing items: on a shared space's overview, its owners see personal items that look as if they belong
  there (named like the space or its parents, linked to such a thing, saved about one, or found by a search on the
  space's name and description), tick what should move and move it with the bulk move, so the moves wait in Review as
  one group. Never automatic. `GET /api/v1/spaces/<path>/move-suggestions`.
- Health lines on the Spaces list: per space, active projects with a current status, gaps, what waits for your review
  and documents, the overview's own figures counted only over what you can read, each linking to that part of the
  overview. `GET /api/v1/spaces/health`.

- Space overview (`/app/spaces/<path>`): one page per space with its description (owners edit it), members and roles,
  freshness, gaps, review and library figures, where things stand from the space-focused brief (stale statuses
  flagged), what it knows about grouped by type with freshness, gaps as lists, knowledge and sources with sync state
  and errors, what waits for review, shared skills, the map and the timeline limited to the space, and a
  getting-started checklist for shared spaces ticked from real state (describe, invite, documents, drafting, first
  review, connect a tool). Counts cover only readable spaces, so a restricted sub-space is never counted or named;
  a plan that refuses the knowledge library shows as unavailable, not as an error. Linked from Spaces and Home's
  space switcher; a new space opens on its overview. JSON API `GET /api/v1/spaces/<path>/overview`,
  `PATCH /api/v1/spaces/<path>` (description) and `GET /api/v1/graph?space=<path>`; the Map and Timeline pages take
  `?space=`.
- Twenty CRM as a knowledge source (knowledge library spec §6.4): one document per company with its people (names and
  job titles only), opportunities, notes and tasks, read-only over Twenty's REST API with an API key, on Twenty's
  cloud or a self-hosted workspace. Incremental by `updatedAt` and `deletedAt` (only the documents of changed records
  are rebuilt), a daily full listing removes deleted records, select values as labels, extra fields per object. Email
  addresses, phone numbers and other personal fields of people are never rendered. Hosts people choose must be public
  https (no private or metadata addresses, no redirects) unless `CF_SOURCES_PRIVATE_HOSTS=1`. In the Sources section
  of the Knowledge page, the JSON API and `ctxfed sources add twenty <url>`.
- PDF and HTML in the knowledge library (spec §4.1, §4.3.7): PDFs are read page by page with `unpdf` (MIT, loaded only
  when a PDF arrives) and each passage carries the page it starts on (`page` in `search_knowledge` and `get_document`,
  `p. 4` beside the anchor, shown in the app); scans without a text layer and password-protected PDFs are refused with
  a message (no OCR). HTML becomes Markdown without running or fetching anything. Office files are refused with a
  message to save them as PDF. Conformance fixture K14.
- Draft now (knowledge library spec §9.1): on servers that draft (`serverProposals`), editors and owners can ask for
  drafts from a source or one document now, from the Sources section or the document view
  (`POST /api/v1/knowledge/sources/:id/draft`, `POST /api/v1/knowledge/documents/:id/draft`, `cf.requestDrafting`).
  Core hands the request to `onKnowledgeChanged` with `trigger: "request"` and documents marked `requested`; the
  product answers with what it queued (`DraftingAnswer`) or refuses with a CFError. Not for sources set to `off`.
- Source changed (knowledge library spec §9.5): confirmed memories whose cited passage changed or was deleted in a
  later sync are listed on the Review page with what they quoted, the closest passage now and a link to it, and in the
  `review_memories` prompt. Nothing changes on its own: "Still true" points the citation at the current passage (or
  drops a deleted document's citation), or the person ends the memory. Counted in the Review badge.
- Proposals from documents (knowledge library spec §9): the Review page groups proposals drafted from documents by
  document, with the cited passage beside each (and a note when it changed or was deleted), a possible duplicate with
  "keep that one, add this source to it", a warning when confirming shares a document with more people, edit before
  confirming, and confirm all (rules excluded) or reject all per document. A rejected proposal isn't offered again from
  the same document (`conflict`, `previously_rejected`; migration 13 keeps a hash of the text). Near-duplicate
  warnings carry `possible_duplicate`. For products that draft in the background: the `onKnowledgeChanged` hook after a
  run that changed documents, `system_actor` on a connection (writes as actor `system`, always proposed),
  `cf.serverProposals` (the `server_proposals` capability, and sources may then choose `propose: "on_change"`),
  `cf.reject`, `cf.editProposal`, `cf.decideDocument` and `cf.keepExisting`. Core drafts nothing itself.
  Conformance fixtures K11 to K13 and a `reject` step.
- Semantic search, optional and off by default (spec §6.2.1): `CF_EMBEDDINGS=local` embeds memories, entities and
  knowledge chunks with `multilingual-e5-small` (int8 ONNX, downloaded on first use, run in a separate worker process
  with a memory cap, idle stop, and memory and disk guards; needs the optional package `onnxruntime-node`). `search`
  and `search_knowledge` fuse lexical and semantic rankings (reciprocal rank fusion) over readable candidates only;
  exact identifier matches stay first, a similarity floor keeps noise out, and when the model can't answer, search
  answers by words with a `semantic_unavailable` warning. Vectors live in SQLite (migration 11), are deleted with
  their record and never exported. Off, nothing changes. `Embedder` interface and `cf.enableEmbeddings()` for other
  providers. Conformance fixture F26; the fixtures also run with semantic search on.
- Knowledge sources (knowledge library spec 0.1-draft, §6.2, §6.3, §7): owners of a space connect a GitHub
  repository (public, or private with a read-only fine-grained token; path globs, default READMEs, agent files and
  docs, adr and rfc Markdown) or Linear (teams and/or projects; issues, projects and project documents) and its
  documents stay in step: incremental runs with a private cursor (commit SHA and ETag for GitHub, `updatedAt` for
  Linear), full listings that remove what was deleted upstream, provenance on every document (source, upstream id and
  URL, version, fetched time), run reports, states (active, paused, stopped) and errors shown to the space's editors
  and owners. A scheduler runs due sources in the server process, one at a time by default, with time limits; "Sync
  now" runs one at once. Credentials are encrypted at rest (AES-256-GCM) with a server key from `CF_SOURCES_KEY`;
  without it sources are off. Pluggable `CredentialStore` and a `beforeSource` hook for products. CLI
  `ctxfed sources add|list|sync|remove`, JSON API `/api/v1/knowledge/sources`, and a Sources section on the Knowledge
  page. Linear API keys are now caught by the secrets guard and redaction.
- Knowledge library (knowledge library spec 0.1-draft): documents per space, chunked at headings, secrets redacted
  before storage, searched lexically with SQLite FTS5 and access applied before ranking. MCP tools
  `search_knowledge` and `get_document` (chunk ranges, `around`, an outline when not everything fits, citations
  `doc_...#cN` with the chunk's hash that resolve after a document changes). Documents never appear in the brief or
  `search`. Import with `ctxfed knowledge import <file|folder> --space <path>` (Markdown and text only, streamed),
  the JSON API (`/api/v1/knowledge`) or the new Knowledge page (list, read with chunks, add files, delete).
  `get_dossier` now includes knowledge passages. The `beforeKnowledge` hook lets products gate the library and
  count its storage; `cf.knowledge.semantic` lets them fuse in a semantic ranker. Conformance fixtures K1 to K10.
- Memories that cite a document, written by an AI tool, are always proposed; proposed memories never end the memory
  they would replace until confirmed.
- A space as the brief's focus (spec §6.1): `focus: "space:novapay/engineering"`, or the bare path when no entity
  matches. The brief shows where things stand across the space and its sub-spaces, its recent decisions and the rules
  that apply there. Home has a "Brief for" picker, and each space on Spaces links to its brief.
- `remember.bulk` (spec §5.4.4.1): select records by ids, space (and sub-spaces), kinds, record types, subject or a
  search query, then move them and/or file memories under more entities, in place. Moves that let more people see
  something wait as one review group, confirmed or rejected together on Review, where single items can be left out.
  `dry_run` returns the counts first. In the app: Select on Context, then Move to or Also about. In the terminal:
  `ctxfed move <id>... --to <space>` and `ctxfed tag <id>... --with <entity>`. JSON API: `POST /api/v1/bulk`.
- `get_dossier` (spec §5.4.6, optional tool, advertised in `optional_tools`): everything about one entity, space or
  piece of text within a token budget (default 4000, at most 16000), measured with the brief's estimator: state,
  scoped rules, decisions and facts, links with their status, and a bounded second hop, with every memory cited.
  `ctxfed dossier <topic>` and `GET /api/v1/dossier`. Knowledge passages come with the knowledge library.
- Conformance fixtures F22 to F25 and F27; the runner understands `requires` and skips F26 (semantic search).
- `selectBulk` for products that need to check a bulk item before it runs (plan limits).
- Shared skills (the Shared Skills spec 0.1-draft, fixtures SK1 to SK8): `SKILL.md` skills as versioned records in
  spaces, with every file, a content hash, who wrote and who confirmed each version. Agents and editors propose; an
  owner of the space confirms after a diff that shows permission changes and warnings first (Review, and a new Skills
  page). MCP tools `list_skills`, `get_skill` (confirmed versions only) and `save_skill`; skill names in the brief;
  the `skills` capability in the extension block.
- `ctxfed skills sync` writes confirmed skills into `~/.agents/skills` and `~/.claude/skills` (and, with
  `--project`, a repo's own folders), with a `.cf-skill.json` manifest so it never overwrites a skill you made or
  edited; `--propose-local` and `--discard-local` for synced skills you changed. Also `ctxfed skills push`, `list`,
  `login`, and `review` / `confirm` / `reject` for a local store. Nothing is executed; executable bits are off unless
  you turn them on.
- HTTP API for sync clients under `/skills/v1` (device keys): the index, files of confirmed versions, and uploads as
  JSON or ZIP (always proposed). Device keys may now also name spaces you can only read, for their skills.
- Listed in the official MCP Registry as `io.github.Context-Federation/ctxfed`: `server.json` (the npm package and the
  hosted connector), `mcpName` in package.json, and a workflow that publishes on each version tag with GitHub OIDC.
- Every MCP tool has a title. `glama.json` lets the maintainers claim the Glama listing.

### Security
- Password sign-in has a per-account limit on failures as well as the per-IP rate limit: after 5 wrong passwords for a
  user name, each further failure locks that name for 30 seconds, doubling up to 15 minutes; a correct password
  resets the count and a day without failures forgets them. While locked, even the right password is refused (429
  with `Retry-After`). Unknown names are treated the same, so the message doesn't reveal which accounts exist.
- Chat export uploads (web import, up to 100 MB) are streamed to a temporary file instead of memory; the ZIP's
  central directory is read from the file, only the conversations files are inflated, as streams, with the unpacked
  size counted as it really unpacks, and the JSON is read one conversation at a time (each at most 32 MB) and saved in
  batches. Still one import at a time per server.
- Changing a password signs that person out of every browser session.
- Original session files are streamed to disk as they upload, never held in memory; a declared size over the limit
  is refused before the body is read.
- `search` reports the same hidden count whatever the query (spec 0.2-draft, 14 Dec), so a connection limited to some
  spaces can't probe the others by keyword.
- Bundle import applies the checks `remember` does (lengths, kinds, states, slug and type characters); a record that
  fails is skipped and reported.
- Keys stay off the command line: `ctxfed sessions login` and `ctxfed connect claude-code --hosted` read the key from
  `CF_KEY`, from stdin, or ask for it. `--key <value>` still works, with a warning. The app's setup commands no
  longer contain the key.
- The daily purge deletes dynamically registered (DCR) clients nothing has used for 7 days.

### Fixed
- Owners of a space can invite to, and manage members of, the spaces inside it that aren't restricted (they own them
  through the parent); before, only a role set on the sub-space itself counted.
- `ctxfed sessions login --url <server>`, `--label`, `--tool`, `--every`, `--session` and `--cwd` now take a value
  after a space, as the help shows.

## [0.1.0] - 2026-11-30

First public release.

### Added
- MCP server implementing the Context Federation spec 0.2-draft: `get_context_brief`, `search`, `get_entity`,
  `remember`, `forget`, resources and prompts; passes all 21 conformance fixtures.
- Local mode for Claude Code: stdio server, SessionStart and UserPromptSubmit hooks, `connect`, `doctor`, review
  and confirmation of proposed rules in the terminal, rules files for Claude and Codex.
- Hosted mode: OAuth 2.1 authorization server (Client ID Metadata Documents, Dynamic Client Registration, PKCE,
  rotating refresh tokens), password and OpenID Connect sign-in, invites, shared spaces with roles.
- Web app: Home, Context, Map, Timeline, Review, Chats, Connections, Spaces, Settings, Admin.
- Chat library: sessions from Claude Code, Codex and Gemini CLI, ChatGPT and Claude exports; redaction, search,
  handoffs and resume.
- Export and import in the open `.cfcontext.json` format.
- Self-hosting: Docker image, compose file with automatic HTTPS, `CF_ADMIN_EMAILS`.
