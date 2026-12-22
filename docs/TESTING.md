# Testing

Everything below runs in CI on every push (`.github/workflows/ci.yml`).

**After every change:** `npm run regression` runs all of it (about two minutes; `-- --quick` leaves out the browser) and
ends with one line per part. A change isn't done until it passes, and a new feature comes with its own row, test or
journey here.

| Suite | Command | What it covers |
|---|---|---|
| Unit and integration | `npm test` | Tools, writes, search, spaces, OAuth, the web API, migrations, security, observability (vitest, ~140 tests) |
| Retrieval benchmark | part of `npm test` (`test/retrieval.test.ts`) | 49 real-style questions against a seeded store; fails below recall@5 0.95, recall@1 0.80, MRR 0.85 |
| Access matrix | part of `npm test` (`test/authz-matrix.test.ts`) | Every web API endpoint tried signed out, without CSRF, by an outsider and by each role below the one needed, in a shared, a restricted and a personal space: refused, nothing leaked, nothing changed. A new endpoint without a row fails |
| Shared rules | part of `npm test` (`test/shared-rules.test.ts`) | Who may end, replace, move or merge away what others rely on, from an AI tool and in the web app, and that the brief keeps the rules |
| Hostile input | part of `npm test` (`test/hostile-input.test.ts`, `test/storage.test.ts`) | Files made to use up time or memory (PDF, HTML, ZIP, text): refused within limits while the server answers; a nearly full disk; checks before an upload is read. Needs `dist/` (built by `npm test`) |
| Conformance | `npm run conformance` | Spec fixtures F1–F32, K1–K15, SK1–SK8 |
| Browser | `npm run test:e2e` | Playwright, on desktop, iPhone, Android and iPad viewports (plus WebKit in CI) |

## Browser tests (`e2e/`)

Each test gets a fresh server with an in-memory database, seeded with the same context (`e2e/fixtures.ts`), and
is signed in. Nothing is shared between tests, so they run in parallel.

- `flows.e2e.ts`: what people do, one flow per test: sign in and out, add / edit / end / delete, search and filters,
  history, review (confirm, reject, keep as a preference, merge, keep one of two near-duplicates), map, timeline,
  connections, spaces, not-found.
- `pages.e2e.ts`, for every page:
  - **accessibility**: axe, no serious or critical violations;
  - **layout**: no sideways scrolling; on phones, every field at least 16px (iOS zooms otherwise) and every tap
    target at least 44×44;
  - **visual**: full-page screenshots, light and dark, compared with the approved ones in `e2e/__screenshots__`.

Browser errors in any test fail it.

### After an intended visual change

Screenshots are taken and compared on GitHub's runners (fonts render slightly differently on other machines), so
local runs skip them. To approve new ones: GitHub → core → Actions → **Update screenshots** → Run workflow (pick the
branch). It commits the new images; look at them in that commit. `PW_VISUAL=1` runs the comparison locally anyway.

### Locally

Needs Playwright's Chromium (`npx playwright install chromium`); `PW_WEBKIT=1` adds the WebKit iPhone project if
WebKit is installed. One file or project: `npm run test:e2e -- e2e/flows.e2e.ts --project=phone`.

## Behaviour with real models

Whether real assistants call the brief and save well is measured outside this repository with scripted conversations
against a seeded store (they cost money per run). The retrieval benchmark (`test/retrieval.test.ts`) runs here.
