# Self-hosting

Run your own Context Federation server for yourself, your family or your team: the same app, MCP endpoint, chat
library and shared spaces as the managed service, on your machine, under Apache-2.0. Plans, billing and
organisation-admin features (SSO/SCIM, audit, policy) are not part of it; see [OPEN-CORE.md](../OPEN-CORE.md).

## What you need

- A small Linux machine with Docker (1 GB RAM is enough for a few people; the store is one SQLite file).
- A domain name pointing at it (an A/AAAA record), with ports 80 and 443 open. AI tools such as claude.ai and
  ChatGPT only connect over HTTPS on a public address.
- Optionally a Google or Microsoft OAuth client, or any OpenID Connect provider, for "Continue with …" sign-in.
  Without one, people sign in with a username and password you create.

## Start it (10 minutes)

```bash
mkdir ctxfed && cd ctxfed
curl -fsSLO https://raw.githubusercontent.com/Context-Federation/ctxfed/main/deploy/docker-compose.yml
curl -fsSLO https://raw.githubusercontent.com/Context-Federation/ctxfed/main/deploy/Caddyfile
curl -fsSL -o .env https://raw.githubusercontent.com/Context-Federation/ctxfed/main/deploy/.env.example
```

Edit `.env`: set `CF_DOMAIN`, `CF_ADMIN_EMAILS` (your email) and, if you use one, the sign-in provider. Then:

```bash
docker compose up -d
docker compose logs -f cf
```

Caddy gets a Let's Encrypt certificate on the first request. Open `https://<your domain>/app`.

### Signing in

- **With a provider (recommended):** register the redirect URI the log prints
  (`https://<domain>/signin/google/callback`, …) with your provider, sign in with an email listed in
  `CF_ADMIN_EMAILS`, and your account is created. You see **Admin** in the menu.
- **With a password:**

  ```bash
  docker compose exec cf ctxfed user add sarah --name "Sarah Chen" --email sarah@example.com
  docker compose exec -it cf ctxfed user password sarah
  ```

### Inviting people

Admin → Invites: add the email they'll sign in with, then send them your server's address. Anyone who owns a shared space can
also invite people to it: that lets them open an account too, for 30 days after the invitation and up to 20 per owner in 30 days,
counting whom those people invite in turn (`CF_SPACE_INVITES=off` stops it, a number changes it). Or let people in without invites: `CF_SIGNUP=open` (anyone who can reach the server) or `CF_SIGNUP=domains:example.com`.

### Connecting AI tools

The app's **AI tools** page shows the steps for each tool. The MCP endpoint is `https://<domain>/mcp`
(OAuth 2.1, discovered automatically). Claude Code: the app creates a key and shows these two commands; paste the key
when it asks (never on the command line, so it stays out of shell history):

```bash
npm install -g ctxfed
ctxfed connect claude-code --hosted https://cf.example.com
```

Install it rather than using `npx`: the hooks run the installed program in every session, and npx keeps its copy in a
cache that gets cleared (`connect` refuses to run from there).

## Settings

| Variable | Default | What |
|---|---|---|
| `CF_DOMAIN` | | The public domain (compose sets `CF_BASE_URL=https://$CF_DOMAIN`) |
| `CF_ADMIN_EMAILS` | | Comma-separated emails that may sign up and see Admin |
| `CF_SIGNUP` | `off` | `off` (invites only), `open`, or `domains:a.com,b.com` |
| `CF_SPACE_INVITES` | `20` while `CF_SIGNUP=off`, else `off` | Whether an owner's invitation to a shared space also opens an account: `on`, `off`, or how many per owner in 30 days |
| `CF_PASSWORD_LOGIN` | `1` | `0` turns off username + password sign-in |
| `CF_OIDC_GOOGLE_CLIENT_ID` / `_SECRET` | | "Continue with Google" |
| `CF_OIDC_MICROSOFT_CLIENT_ID` / `_SECRET` | | "Continue with Microsoft" |
| `CF_OIDC_<ID>_ISSUER` / `_CLIENT_ID` / `_CLIENT_SECRET` / `_LABEL` | | Any OpenID Connect provider |
| `CF_TRUST_PROXY` | | Number of proxies in front (compose sets 1 for Caddy) |
| `CF_DB` | `/data/cf.db` | The SQLite store |
| `CF_ARCHIVE_DIR` | `/data/archives` | Original chat files (chat library) |
| `CF_SOURCES_KEY` | none | Turns on knowledge sources (GitHub, Linear, Twenty): 32 random bytes, base64 (`openssl rand -base64 32`), used to encrypt their credentials. Keep it with your backups; without it saved credentials can't be read. `CF_SOURCES_KEY_FILE` names a file instead |
| `CF_SOURCES_PRIVATE_HOSTS` | off | `1` lets sources whose host people choose (Twenty CRM) reach private and loopback addresses and plain http, for a Twenty on your own network. Leave it off on a server open to people you don't run the network for |

## Backups and updates

Everything is in the `cf-data` volume: `cf.db` and `archives/`. Back it up with the server running:

```bash
docker compose exec cf node -e "new (require('node:sqlite').DatabaseSync)('/data/cf.db').exec(\"VACUUM INTO '/data/backup.db'\")"
docker compose cp cf:/data/backup.db ./cf-$(date +%F).db
```

Each person can also download everything they can read as one ZIP from the app (Settings, Download everything). Any server
can take the memories, people, projects and links in it back in; documents, skills and chats are there to keep and read. It
is no replacement for the backup.

Update: `docker compose pull && docker compose up -d`. Database migrations run on start; take a backup first.
Pin a version instead of `latest` with `image: ghcr.io/context-federation/ctxfed:<version>`.

## Without Docker

Node 22.13 or later:

```bash
git clone https://github.com/Context-Federation/ctxfed && cd ctxfed
npm ci && npm run build
CF_ADMIN_EMAILS=you@example.com node dist/cli.js hosted serve --base-url https://cf.example.com --port 8787 --db ./cf.db
```

Put it behind any HTTPS reverse proxy (Caddy, nginx, Traefik) and set `CF_TRUST_PROXY=1`.
