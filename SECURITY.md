# Security policy

Context Federation stores personal context, and hosted servers sign people in and issue OAuth tokens, so we take
reports seriously.

## Reporting a vulnerability

Please report privately, not in a public issue:

- **GitHub:** Security → "Report a vulnerability" on this repository (private vulnerability reporting), or
- **Email:** hello@contextfederation.dev (subject "Security")

Include what you found, how to reproduce it, and the version or commit. We aim to acknowledge within 3 working days
and to agree a fix and disclosure date with you within 14 days. We credit reporters who want to be credited.

## Supported versions

Until 1.0, only the latest release and `main` get security fixes. Self-hosters: update with
`docker compose pull && docker compose up -d` (see [docs/SELF-HOSTING.md](./docs/SELF-HOSTING.md)).

## Scope

In scope: this repository (the server, the CLI and its hooks, the web app, the Docker image). The managed service
at contextfederation.dev is in scope too; please don't access other people's data, degrade the service or run
automated scanners against it.

## Design notes

- OAuth 2.1 with PKCE; tokens and keys are stored as hashes; refresh tokens rotate with reuse detection.
- Client metadata is fetched with an SSRF guard that checks the address actually connected to.
- Accounts are linked by the provider's subject, never by email; only provider-verified emails are used.
- Agents can't add rules on their own: proposed rules wait for a person. Secrets are refused when saving and
  replaced before chat sessions leave a computer.
