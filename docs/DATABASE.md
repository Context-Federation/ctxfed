# Database

SQLite (`node:sqlite`), one file. WAL mode. The schema is defined only by migrations.

## Changing the schema

1. Add a migration at the end of `CORE_MIGRATIONS` in `src/migrations.ts`, with the next id. Never edit one that has shipped.
2. Run `UPDATE_SCHEMA=1 npx vitest run test/schema.test.ts` and commit the updated `test/schema.snapshot.sql` with it.
3. If the change moves data, add an upgrade case to `test/schema.test.ts` that builds the old shape, migrates, and checks the data.

Migrations run when the store opens, in order, each in a transaction, and are recorded in `schema_migrations`
(per namespace: `core`, and a product's own, e.g. `myproduct`). Before changing a database that already has tables, the
file is copied to `<file>.pre-<namespace>-<id>.bak`; the newest three are kept. Code refuses to start against a
database from newer code, so a rollback after a migration needs the backup, not just the old image.

## Tables

| Table | What | Notes |
|---|---|---|
| `records` | Entities, memories, links and skills: JSON documents | `type`, `space` pulled out for filtering. History: a memory replaced by a new version keeps `valid_to` and the new one points back with `supersedes` |
| `spaces`, `members` | Personal and shared spaces, roles | |
| `users` | People (JSON) | `me` points at their own entity |
| `skill_versions`, `skill_blobs` | Every version of a skill (state, hash, file list, warnings) and its file contents, content-addressed per skill | deleted with the skill's record (a trigger) |
| `pending_moves` | Moves into wider spaces waiting for review, and which AI tool asked (`client`) | |
| `answers` | What somebody else answered to a suggestion, for who made it; gone when they have read it, or after 30 days | |
| `usage` | Tool calls (event, client, time) | no content |
| `oauth_*` | Connected tools: clients, transactions, connections (with when each last read and last saved, to the minute), codes and tokens (hashed) | |
| `web_sessions`, `signin_states`, `identities`, `credentials`, `invites` | Browser sign-in | tokens and passwords hashed |
| `space_invites`, `hook_keys`, `merge_dismissed`, `data_imports` | Invitations, Claude Code keys, dismissed duplicate pairs, import previews | |
| `schema_migrations` | Applied migrations | |

Products keep their own tables in their own namespace (e.g. `myproduct_subscriptions`).

## Later

- Postgres, when one VM stops being enough: the store is the only module that writes SQL for records.
- Purge expired rows (`oauth_txns`, `signin_states`, `data_imports`, expired tokens) on a schedule.
