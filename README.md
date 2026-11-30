# Context Federation

[![CI](https://github.com/Context-Federation/ctxfed/actions/workflows/ci.yml/badge.svg)](https://github.com/Context-Federation/ctxfed/actions/workflows/ci.yml)
![Status](https://img.shields.io/badge/status-beta-orange)
![License](https://img.shields.io/badge/license-Apache--2.0-blue)
![Node](https://img.shields.io/badge/node-%E2%89%A522.13-green)

**Curated context in spaces, for every AI tool.** One place for what your AI tools should know about you: rules,
preferences, people, projects, decisions and where things stand. Claude, ChatGPT, Claude Code, Codex and any other
[MCP](https://modelcontextprotocol.io) client read and write the same context, so you stop repeating yourself to
each of them. Shared spaces let a family or a team keep context together, with roles.

This repository is the server: an implementation of the open
[Context Federation spec](https://github.com/Context-Federation/specs) (0.2-draft) in TypeScript on the official MCP
SDK, with SQLite through `node:sqlite`. It passes all 21 [conformance fixtures](./conformance).

- **Built-in memory, but yours.** Context lives in your store, in an open format you can export and import anywhere.
- **Every tool gets the same brief.** A short, ranked summary at the start of each conversation, plus search.
- **You stay in charge.** Rules an agent proposes wait for your confirmation. Secrets are refused. Every change is
  on a timeline.
- **Chat library.** Sessions from Claude Code, Codex and Gemini CLI, and ChatGPT or Claude exports, searchable and
  resumable on another machine or in another tool.

Run it on your laptop for yourself, [host it](./docs/SELF-HOSTING.md) for your family or team, or use the managed
service at [contextfederation.dev](https://contextfederation.dev). See [OPEN-CORE.md](./OPEN-CORE.md) for what is open.

## Quick start: Claude Code on your machine

Needs Node 22.13 or later and the `claude` CLI on your PATH.

```bash
git clone https://github.com/Context-Federation/ctxfed && cd ctxfed
npm ci && npm run build
node dist/cli.js connect claude-code --name "Your name"
node dist/cli.js doctor
```

`connect` registers the MCP server for all your projects (`claude mcp add-json --scope user …`) and adds two hooks
to `~/.claude/settings.json` (a backup is kept next to it):

- **SessionStart** puts your brief, focused on the current repository, in front of Claude.
- **UserPromptSubmit** adds up to five strongly matching memories to each prompt; never rules or unconfirmed items.

Your context lives in `~/.context-federation/cf.db`, readable only by you. Nothing leaves your machine. Run
`npm link` once to use `ctxfed` instead of `node dist/cli.js`.

Rules an agent saves wait for you:

```bash
ctxfed review
ctxfed confirm <id>
```

`ctxfed doctor` also shows the last 7 days of usage: how often the agent asked for the brief on its own and how
often the hooks fired.

**Rules in instruction files (experimental).** `ctxfed rules-file --for claude` (or `--for codex`, or
`--file <path>`) writes your confirmed rules into a generated block in `~/.claude/CLAUDE.md` (or
`~/.codex/AGENTS.md`), so they load even when an agent doesn't call the server.

**Your data is portable.** `ctxfed export --out me.cfcontext.json` writes everything you can read (spec §11.1);
`ctxfed import` brings it into any server. Imports are idempotent and rules arrive unconfirmed.

## Hosted: claude.ai, ChatGPT, several devices, shared spaces

The same server over Streamable HTTP with OAuth 2.1, many users, shared spaces and a web app. The quickest way is
Docker with automatic HTTPS: **[docs/SELF-HOSTING.md](./docs/SELF-HOSTING.md)**. Without Docker:

```bash
npm ci && npm run build
node dist/cli.js user add sarah --name "Sarah Chen" --db ./cf.db
node dist/cli.js user password sarah --db ./cf.db
node dist/cli.js hosted serve --base-url https://cf.example.com --port 8787 --db ./cf.db
```

It must sit behind HTTPS at the base URL. In claude.ai or ChatGPT, add a custom connector with the URL
`https://cf.example.com/mcp`: the client discovers OAuth, you sign in, pick the spaces it may see and where it
saves, and you're connected.

**The web app** (`/app`): Home (your brief and first steps), Context (browse, edit, merge), Map, Timeline, Review
(proposed rules), Chats (the chat library), Connections (AI tools and computers), Spaces (members, invites, roles),
Settings (export, import, delete account) and, for admins (`CF_ADMIN_EMAILS`), Admin (people, invites, health).

**Protocol details**

- **Discovery:** `401` with `WWW-Authenticate` pointing at RFC 9728 metadata; one authorization server (this one).
- **Clients:** Client ID Metadata Documents first, Dynamic Client Registration as a fallback; public clients with
  PKCE (S256). Client metadata is fetched with an SSRF guard (no private or internal addresses).
- **Tokens:** opaque, stored hashed, bound to this server's `/mcp` resource, 1 hour; refresh tokens rotate (30 days)
  with reuse detection. `iss` is returned on redirect (RFC 9207).
- **Claude Code against a hosted server:** Connections creates a read-only key, then
  `ctxfed connect claude-code --hosted https://cf.example.com --key cfk_…` installs hooks that fetch the brief from
  it. Only the repository's git remote is sent, never paths or files.

### Sign-in

Username and password, and/or "Continue with Google / Microsoft / any OpenID Connect provider". Register an OAuth
web client with the redirect URI `https://cf.example.com/signin/<id>/callback` (printed on start), then:

```bash
CF_OIDC_GOOGLE_CLIENT_ID=…  CF_OIDC_GOOGLE_CLIENT_SECRET=…        # "Continue with Google"
CF_OIDC_MICROSOFT_CLIENT_ID=…  CF_OIDC_MICROSOFT_CLIENT_SECRET=…  # "Continue with Microsoft" (any tenant)
CF_OIDC_OKTA_ISSUER=https://acme.okta.com  CF_OIDC_OKTA_CLIENT_ID=…  CF_OIDC_OKTA_CLIENT_SECRET=…  CF_OIDC_OKTA_LABEL="Acme SSO"
CF_SIGNUP=off                 # off (default): invited people only | open: anyone | domains:example.com: verified emails there
CF_ADMIN_EMAILS=you@example.com
CF_TRUST_PROXY=1              # the number of reverse proxies in front (default: none)
CF_PASSWORD_LOGIN=0           # optional: providers only
```

Who gets in, in order: someone who signed in before (matched on the provider's subject, never on email), then an
invite (verified email only, used once), then sign-up if `CF_SIGNUP` allows it. Authorization code with PKCE,
`state` tied to a browser cookie, `nonce`; the ID token is checked for issuer, audience and expiry. Only
provider-verified emails are ever used.

## Chat library

Connect a computer on the Chats page (it creates a key), then on that computer:

```bash
ctxfed sessions login --url https://cf.example.com --key cfd_…
ctxfed sessions enable claude-code        # also codex, gemini-cli; --archives keeps the original files
ctxfed sessions watch                     # or `sessions sync` once
ctxfed sessions resume <ses_id> --run     # continue a session here, in its own tool
ctxfed sessions handoff <ses_id>          # a summary to paste into any other AI tool
```

Secrets are replaced on your computer before anything is sent, and again on the server. ChatGPT and Claude exports
can be uploaded on the Chats page. Format: [the session library spec](https://github.com/Context-Federation/specs).

## Develop

```bash
npm ci
npm test               # build, then unit, MCP end-to-end, stdio, hook and conformance tests
npm run typecheck
npm run conformance    # the spec fixtures with a pass/fail table
npm run build:app      # the web app (app/) into assets/app
npm run test:e2e       # browser tests: desktop, phone, tablet, accessibility (see docs/TESTING.md)
node dist/cli.js serve --http   # local mode over HTTP on http://127.0.0.1:8787/mcp, no auth
```

The built web app in `assets/app` is committed so `npx github:Context-Federation/ctxfed` and the Docker image work
without a frontend build; CI checks it matches the source. More in [CONTRIBUTING.md](./CONTRIBUTING.md),
[docs/TESTING.md](./docs/TESTING.md), [docs/DATABASE.md](./docs/DATABASE.md) and
[docs/RETRIEVAL.md](./docs/RETRIEVAL.md).

## Layout

| Path | What it does |
|---|---|
| `src/cf.ts` | Per-request context, tool dispatch, `get_entity`, resources, human confirmation |
| `src/brief.ts` | `get_context_brief` (spec §6.1): sections, rule precedence, budget |
| `src/search.ts` | `search` (§6.2): lexical ranking with identifier, decision and focus boosts |
| `src/write.ts` | `remember` and `forget` (§7): merges, slots, proposed rules, moves |
| `src/access.ts` | Spaces, roles with inheritance, restricted sub-spaces, grants (§4.7) |
| `src/secrets.ts` | Secrets guard (§8.3) |
| `src/mcp.ts` | MCP server: tools, resources, prompts, elicitation |
| `src/store.ts`, `src/migrations.ts` | SQLite store and versioned migrations |
| `src/cli.ts`, `src/main.ts`, `src/hooks.ts`, `src/setup.ts` | The `ctxfed` CLI, Claude Code hooks, `connect`, `doctor` |
| `src/library/` | Chat library: readers, redaction, store, imports, handoffs, the collector |
| `src/hosted/` | Hosted mode: OAuth provider, OpenID Connect sign-in, accounts, JSON API, Express app |
| `app/` | The web app (React, Vite, Tailwind), built into `assets/app` |
| `conformance/`, `test/`, `e2e/` | Spec fixtures, unit and integration tests, browser tests |
| `deploy/`, `Dockerfile` | Self-hosting with Docker and Caddy |

## Roadmap

- MCP `2026-07-28` (spec §5.1) once the SDK supports it: `server/discover`, extensions, multi-round-trip elicitation.
- Semantic search next to the lexical ranking, still running on a small server.
- More chat library sources (Cursor, Copilot CLI, OpenCode).
- Markdown export (§11.2), password reset by email, a second sign-in provider on one account, Postgres.

## Status

Beta. Local mode and hosted mode are in daily use. APIs and storage may still change before 1.0; migrations run
automatically and exports stay importable.

## Contributing and security

Issues and pull requests are welcome: see [CONTRIBUTING.md](./CONTRIBUTING.md). Contributions are accepted under
Apache-2.0 with a DCO sign-off. Please report vulnerabilities privately as described in [SECURITY.md](./SECURITY.md).

## License

[Apache-2.0](./LICENSE). The name and logo are not covered; see [OPEN-CORE.md](./OPEN-CORE.md).
