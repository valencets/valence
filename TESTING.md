# Testing Guide

## Quick Start

```bash
pnpm db:up              # Start local PostgreSQL
pnpm build              # Required before first test run
pnpm test               # All workspace tests
pnpm test:integration   # Integration tests (requires PostgreSQL)
pnpm test:e2e           # Playwright E2E tests
pnpm test:visual:ci     # GitHub-parity visual regression in Ubuntu container
pnpm test:coverage      # Unit tests with coverage report
pnpm test:mutate        # Stryker mutation testing
pnpm test:watch         # Watch mode for local development
pnpm ci:local           # Full local pre-PR gate (lint, build, tests, coverage, API check, Lighthouse)
```

## Test Architecture

### Layers

| Layer | Tool | Location | DB Required | Speed |
|-------|------|----------|-------------|-------|
| **Unit** | Vitest | `packages/*/src/__tests__/*.test.ts` | No (mocked) | Fast (~5s) |
| **Integration** | Vitest + Supertest | `tests/integration/*.test.ts` | Yes (PostgreSQL) | Medium (~10s) |
| **E2E** | Playwright | `tests/e2e/*.spec.ts` | Yes (full app) | Slow (~30s) |
| **Contract** | Vitest | `tests/contracts/*.test.ts` | No | Fast (~1s) |

### Directory Structure

```
tests/
├── integration/           # Integration tests (real DB)
│   ├── setup.ts           # DB lifecycle (create/migrate/teardown)
│   ├── test-app.ts        # HTTP server builder for supertest
│   ├── db-helpers.ts      # Per-test isolation helpers
│   ├── auth.integration.test.ts
│   ├── crud.integration.test.ts
│   ├── schema.integration.test.ts
│   └── telemetry.integration.test.ts
├── contracts/             # Package boundary + type-level contracts
│   ├── contracts.test.ts
│   └── contracts.test-d.ts
├── e2e/                   # Playwright E2E tests
│   ├── auth.setup.ts      # Global auth (login + save state)
│   ├── auth.spec.ts
│   ├── content.spec.ts
│   ├── schema.spec.ts
│   ├── errors.spec.ts
│   └── pages/             # Page Object Models
│       ├── login.page.ts
│       ├── dashboard.page.ts
│       ├── list.page.ts
│       └── edit.page.ts
├── factories/             # Test data builders
│   └── index.ts
├── mocks/                 # MSW v2 request handlers
│   ├── handlers.ts        # Happy-path API mocks
│   ├── server.ts          # Node.js (Vitest)
│   └── browser.ts         # Browser (Playwright)
└── vitest-tags.d.ts       # Tag type augmentation
```

## Writing Tests

### Unit Tests

Co-located in each package at `src/__tests__/*.test.ts`. Use mock pools from test helpers:

```typescript
import { makeMockPool } from './test-helpers.js'

it('creates a document', async () => {
  const pool = makeMockPool([{ id: '123', title: 'Test' }])
  const result = await createDocument(pool, { title: 'Test' })
  expect(result.isOk()).toBe(true)
})
```

### Integration Tests

Use real PostgreSQL. Each test file manages its own database:

```typescript
import { startTestApp } from './test-app.js'
import supertest from 'supertest'

const app = await startTestApp({ pool, collections: [...] })
const res = await supertest(app.server).get('/api/posts').expect(200)
```

### E2E Tests

Use Page Object Models for maintainability:

```typescript
import { LoginPage } from './pages/login.page.js'

test('login flow', async ({ page }) => {
  const loginPage = new LoginPage(page)
  await loginPage.goto()
  await loginPage.login('admin@test.local', 'admin123')
  await expect(page).toHaveURL('/admin')
})
```

### MSW Mocks

Override happy-path handlers per test:

```typescript
import { server } from '../mocks/server.js'
import { http, HttpResponse } from 'msw'

it('handles server error', async () => {
  server.use(
    http.get('/api/posts', () => HttpResponse.json({ error: 'fail' }, { status: 500 }))
  )
  // test error handling...
})
```

## Test Tags

Tests can be tagged for selective execution:

- **smoke** — Critical path tests, run on every PR
- **regression** — Bug fix verification (mandatory for every fix)
- **unit** — Standard isolated tests
- **flaky** — Known flaky tests, quarantined with auto-retry

## CI Pipeline

GitHub Actions runs these jobs in order:

1. **lint** — ESLint
2. **typecheck** — `pnpm build` (tsc all packages)
3. **unit** — All unit tests (needs lint + typecheck)
4. **integration** — Real PostgreSQL via GitHub service container
5. **e2e** — Playwright with trace upload on failure
6. **coverage** — Report with 80% threshold
7. **security** — `pnpm audit` + CodeQL analysis
8. **publish** — npm publish on master (needs all gates)

## Conventions

- TDD workflow: RED → GREEN → REFACTOR with micro-commits
- Result monads everywhere in production code — avoid try/catch in shared logic
- Integration tests create/drop their own test database
- E2E tests use `storageState` for auth (login once, reuse)
- Pre-commit: `lint-staged` on staged code and shell files
- Commit messages: Conventional Commits, with required TDD suffixes for code commits
- Commit sequence: `GREEN` must immediately follow a same-scope `RED`; `REFACTOR` must immediately follow a same-scope `GREEN`
- Pre-push: branch-local TDD sequence validation, then `pnpm validate`, `pnpm check:patterns`, and `pnpm test:smoke`
- Full pre-push parity is opt-in: `VALENCE_PREPUSH_FULL=1 git push`

## Known Caveats

- Integration and E2E tests need PostgreSQL on `localhost:55432` (`pnpm db:up`) and `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD` set to match. Without those variables both suites use the `pnpm db:up` defaults; neither needs libpq tools such as `pg_isready` on the host.
- Telemetry has its own integration suite: `pnpm --filter @valencets/telemetry test:integration`.
- Unit tests make no wall-clock speed assertions, so they pass on a busy machine. Reactive throughput numbers are an opt-in run: `pnpm --filter @valencets/reactive bench`.
- Visual baseline refreshes must be run from the Ubuntu parity path, for example:

```bash
pnpm test:visual:ci -- --update-snapshots tests/e2e/visual/admin-login.spec.ts --project=chromium
```

## Pre-PR Gate

Before opening a PR, run:

```bash
pnpm ci:local
```

Local prerequisites:

- PostgreSQL must be running. `pnpm db:up` is the standard local setup path.
- Playwright browsers must already be installed
- `pnpm install` must have been run against the current lockfile so local tools such as `@lhci/cli` are available

This mirrors the main CI workflow locally in CI order:

- lint + banned patterns
- typecheck/build + bundle size
- security audit
- API review
- unit, contract, integration, Ubuntu-parity visual, and sharded E2E tests
- CMS coverage gate
- Lighthouse smoke run

It assumes local PostgreSQL is reachable via `PGHOST`, `PGPORT`, and `PGUSER`. Defaults are `localhost`, `55432`, and `postgres`.
Treat `pnpm ci:local` as the last gate before `git push` or `gh pr create`. GitHub CI should confirm a local pass, not discover missing manifest or typecheck drift first.

For the two non-visual Playwright shard runs inside `pnpm ci:local`, Playwright output is redirected into `/tmp`. That keeps stale repo-owned `test-results/` and `playwright-report/` directories from breaking the local gate after containerized or root-owned runs.

For repo-standard local database setup:

```bash
pnpm db:up
```

This starts `postgres:16-alpine` via [`docker-compose.dev.yml`](./docker-compose.dev.yml) with:

- `PGHOST=localhost`
- `PGPORT=55432`
- `PGUSER=postgres`
- `PGPASSWORD=postgres`

## Visual Parity

Host screenshots are not source of truth. Visual baselines are accepted only from the GitHub-parity path:

```bash
pnpm test:visual:ci
pnpm test:visual:ci -- --update-snapshots tests/e2e/visual/admin-list.spec.ts --project=chromium
```

What `pnpm test:visual:ci` does:

- requires a clean git worktree so it can mirror PR state
- creates a temporary clean worktree from `HEAD`
- runs `pnpm install --frozen-lockfile`
- runs `pnpm build`
- runs Playwright inside the matching Ubuntu Playwright container
- copies refreshed snapshot files back into the main workspace when `--update-snapshots` is used

It also depends on local Docker availability and the repo-installed Lighthouse/Playwright toolchain from `pnpm install`.

This is intentionally not part of `pre-commit`. It is too slow and too dependent on the runner environment. It is part of the pre-PR gate instead.

## Flaky Test Quarantine

Flaky tests are tagged `@flaky` and registered in `flaky-tests.json`. They are excluded from the main CI suite and run in an isolated quarantine job with `continue-on-error`. Every quarantined test has a **30-day SLA** — it must be fixed or deleted before its deadline.

See [FLAKY-TESTS.md](./FLAKY-TESTS.md) for the full identify → tag → register → isolate → fix/remove → alert cycle.

```bash
pnpm test:quarantine        # Run only quarantined flaky tests
pnpm test:flaky:deadlines   # Check for expired quarantine SLAs
pnpm test:flaky:detect      # Detect new flaky tests (2x Vitest + 5x Playwright)
```
## API Surface Tracking

API surface changes are tracked via [Microsoft API Extractor](https://api-extractor.com/). Every public package has a committed `*.api.md` report that documents its exported types. Changes to the API surface are caught in CI before they ship.

### How it works

- Each package (`core`, `db`, `cms`, `telemetry`, `ui`, `valence`, `graphql`) has an `api-extractor.json` config.
- The generated `*.api.md` files are committed to Git and serve as the reference baseline.
- The `api-review` CI job runs `pnpm api:check` after every build. If the generated report differs from the committed baseline, the job fails.

### Workflow for API changes

1. Make your change (add, remove, or rename an export).
2. Run `pnpm build` to recompile TypeScript.
3. Run `pnpm api:update` to regenerate all `*.api.md` files.
4. Review the diffs — removals and signature changes are breaking changes.
5. Commit the updated `*.api.md` files alongside your code change.

```bash
# After changing a public export
pnpm build
pnpm api:update
git add packages/*/\*.api.md
git commit -m "feat: update API surface for <change>"
```

### Scripts

| Script | Description |
|---|---|
| `pnpm api:check` | Runs API Extractor in strict mode — fails if any `.api.md` differs |
| `pnpm api:update` | Regenerates all `.api.md` baselines (use `--local` mode) |

### CI job: `api-review`

Runs after `typecheck` on every push and PR. Executes `pnpm api:check`. Fails with:

```
API surface changed — review the diff and run `pnpm api:update` to accept
```

if any package's API surface has changed without an updated baseline.
