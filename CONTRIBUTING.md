# Contributing

Thanks for helping. This repository is the open core of Context Federation, licensed under
[Apache-2.0](./LICENSE). Please follow the [code of conduct](./CODE_OF_CONDUCT.md).

## Ground rules

- **Licence of contributions:** inbound = outbound. By contributing you agree your contribution is licensed under
  Apache-2.0.
- **Sign-off:** add a Developer Certificate of Origin sign-off to each commit (`git commit -s`), see
  https://developercertificate.org.
- **What belongs here:** anything a person or a small team needs to use Context Federation well. Features only an
  organisation's administrators need (SSO/SCIM, audit, policy consoles, billing) belong to the commercial side.
  When in doubt, it's open. See [OPEN-CORE.md](./OPEN-CORE.md).
- **The spec comes first.** This server implements the [Context Federation spec](https://github.com/Context-Federation/specs).
  A change to behaviour the spec defines starts there, with a conformance fixture; `conformance/` here is a copy of
  the spec repository's fixtures (CC BY 4.0).
- **Clean room:** written from the spec. Don't copy code from other implementations.
- **Security issues** go through [SECURITY.md](./SECURITY.md), not public issues.

## Setup

Node 22.13 or later.

```bash
npm ci                 # also builds dist/
npm run typecheck
npm test               # unit, MCP end-to-end, stdio, hooks, conformance, retrieval benchmark
```

The web app lives in `app/` (React, Vite, Tailwind):

```bash
cd app && npm ci && npm run dev        # against a local hosted server, see app/vite.config.ts
npm run build:app                      # from the root: builds into assets/app, which is committed
```

`assets/app` is committed so the CLI (`npx github:Context-Federation/ctxfed`) and the Docker image work without a
frontend build. CI fails if it doesn't match the source, so commit it with your app changes.

## Browser tests

`npm run test:e2e` runs the Playwright suite (desktop, phone, Android, tablet; accessibility and layout checks).
Needs `npx playwright install chromium`. Screenshot comparisons run only in CI, because fonts render differently
on each machine; after an intended visual change a maintainer re-takes them (Actions → Update screenshots).
See [docs/TESTING.md](./docs/TESTING.md).

## Style

- TypeScript, strict. Small modules with a comment at the top saying what the module is for.
- Comments explain why, not what. User-facing text is plain and short.
- Database changes are migrations (see [docs/DATABASE.md](./docs/DATABASE.md)); never edit an applied one.
- Commit messages: a short imperative subject line, then the why if it isn't obvious.

## Pull requests

Keep them focused. Describe what changes and why, and how you tested it. The checklist in the pull request
template covers the rest.
