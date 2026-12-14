# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/)
(before 1.0, minor versions may change APIs and storage, with automatic migrations).

## [Unreleased]

### Added
- Listed in the official MCP Registry as `io.github.Context-Federation/ctxfed`: `server.json` (the npm package and the
  hosted connector), `mcpName` in package.json, and a workflow that publishes on each version tag with GitHub OIDC.
- Every MCP tool has a title. `glama.json` lets the maintainers claim the Glama listing.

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
