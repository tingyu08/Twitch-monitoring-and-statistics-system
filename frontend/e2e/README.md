# E2E Testing with Playwright

This directory contains end-to-end tests for the Twitch Analytics Dashboard.

## Test Files

| File | Coverage | Tests |
| --- | --- | --- |
| `auth.spec.ts` | Login page, protected-route redirects | 4 |
| `viewer-auth.spec.ts` | Viewer login and consent flow | 14 |
| `dashboard-navigation.spec.ts` | Dashboard loading, profile, logout (mocked auth) | 3 |
| `dashboard-charts.spec.ts` | Summary, time-series, heatmap, tooltips, errors | 6 |
| `viewer-stats.spec.ts` | Viewer stats and charts, custom date calendar on narrow screens, long channel names in the header and list cards | 7 |
| `viewer-footprint.spec.ts` | Viewer footprint dashboard, card overlap, overflow and handle height (zh/en), long channel name on narrow screens, keyboard/mouse layout editing | 10 |
| `privacy.spec.ts` | Viewer privacy settings, consent banner (zh/en) | 5 |
| `display-preferences.spec.ts` | Display preferences | 7 |
| `security-headers.spec.ts` | Security response headers, CSP nonce, browser interception probes | 5 |
| `cross-browser.spec.ts` | Cross-browser rendering smoke checks | 15 |
| `locale-switch.spec.ts` | Language switch persistence (NEXT_LOCALE cookie) | 4 |

Total: **11 spec files, 80 tests** (counts are `test(` occurrences; update
this table when adding specs).

CI split:

- Blocking `e2e` job (`.github/workflows/ci.yml`): every spec in this
  directory, including `cross-browser.spec.ts`, on chromium against a
  production build (`next build` + `E2E_PROD=1 next start`; specs wait
  with `expect` auto-waiting, not `networkidle`).
  New specs are picked up automatically; do not list files in ci.yml.
- `e2e-nightly.yml`: the same specs on firefox and webkit (production
  build), daily on schedule, on manual dispatch, plus on push/PR
  touching `frontend/e2e/**`, `playwright.config.ts`, or
  `e2e-nightly.yml` itself.
- `e2e-fullstack` job (`.github/workflows/ci.yml`): real backend +
  PostgreSQL/Redis + seed data + production frontend, no mocks; see
  "Full-stack E2E" below.

## Running Tests

### Run all E2E tests

```bash
npm run test:e2e
```

### Run with UI mode (interactive)

```bash
npm run test:e2e:ui
```

### Run in debug mode

```bash
npm run test:e2e:debug
```

### View HTML report

The configured reporters (`list` locally; `list` + `github` + `json`
in CI, the json feeding `scripts/report-flaky-e2e.mjs`) do not
produce an HTML report. Generate one first, then view it:

```bash
npx playwright test --reporter=html
npm run test:e2e:report
```

### Run specific test file

Use the path: a bare `auth.spec.ts` is a path regex and also matches
`viewer-auth.spec.ts`.

```bash
npx playwright test e2e/auth.spec.ts
```

### Run tests in headed mode (see browser)

```bash
npx playwright test --headed
```

## Test Strategy

### Mocked Authentication

Tests use mocked authentication to avoid requiring real Twitch OAuth.
Login state comes only from the mocked `/api/auth/me` response (200 for a
logged-in user, 401 otherwise); three specs also set a `twitch-session`
cookie, which the app does not read.

### API Mocking

Specs mock the endpoints they assert on with Playwright's `page.route()`
interception:

- Auth: `/api/auth/{me,logout}`
- Streamer: `/api/streamer/dashboard` (first load);
  `/api/streamer/me/{summary,time-series,heatmap,subscription-trend}`
  (range changes and fallback paths), `/api/streamer/me/game-stats`
  (`cross-browser.spec.ts` mocks it as `[]` and guards the rest of
  `/api/streamer/me/**` with a recorded 500 fallback)
- Viewer: `/api/viewer/channels`, `/api/viewer/channel-detail/:channelId`,
  `/api/viewer/:viewerId/channels/:channelId/lifetime-stats`,
  `/api/viewer/dashboard-layout[/:channelId]`,
  `/api/viewer/pref/{status,opt-all}`,
  `/api/viewer/privacy/{data-summary,deletion-status,settings,export,export/:jobId,delete-account}`

The `page.route()` calls in each spec are authoritative; update this list
when adding mocks. Requests a spec does not mock go to the configured
backend and may fail (CI points it at `localhost:4000` with nothing
listening), so do not rely on them. `security-headers.spec.ts` mostly
checks response headers directly with no mocks (including the CSP
nonce in the HTML), but its two browser tests intercept
`/api/auth/me` with a mocked 401 so the home page fully renders, and
one of them also intercepts the `/en` navigation response to inject a
parser-inserted inline-script probe.

### Test Coverage

See the Test Files table above. No spec in this directory needs a real
backend or Twitch OAuth; the full-stack suite in `../e2e-fullstack/`
covers the real-backend path.

## Configuration

See `playwright.config.ts` in the `frontend/` directory for configuration
details:

- Base URL: `http://localhost:3000`
- Projects: `chromium`, `firefox`, `webkit` (see CI split above)
- Automatic dev server start locally; `E2E_PROD=1` runs `next start`
  against an existing production build instead (run `npm run build`
  first; CI does this as a separate step)
- Screenshot on failure
- Trace on first retry (local retries are 0, so pass `--trace on` locally)

## Best Practices

1. **Use meaningful selectors**: Prefer role-based selectors (`getByRole`) over CSS selectors
2. **Mock external dependencies**: Always mock API calls to ensure test reliability
3. **Wait with expect**: Use `expect(locator).toBeVisible()` auto-waiting when waiting for data (avoid `networkidle`; sockets/polling may never go idle)
4. **Handle timing issues**: Use appropriate timeouts and expect conditions
5. **Test accessibility**: Include keyboard navigation and ARIA attribute checks

## Debugging

### Visual debugging

```bash
npm run test:e2e:ui
```

### Debug specific test

```bash
npx playwright test --debug e2e/auth.spec.ts
```

### View traces

Traces are recorded on first retry, which only happens in CI (local
retries are 0): download the `playwright-traces-e2e` artifact, or run
locally with `--trace on`. Then view a trace with:

```bash
npx playwright show-trace trace.zip
```

## CI/CD Integration

The tests are configured to run in CI environments:

- `retries: 1` - Retry failed tests once in CI; flaky tests (pass on
  retry) are reported as `::warning::` annotations and in the step
  summary by `scripts/report-flaky-e2e.mjs`, not hidden by retries
- `workers: 1` - Run tests serially in CI to avoid conflicts
- Screenshots and traces are automatically captured on failure

## Full-stack E2E

`../e2e-fullstack/fullstack.spec.ts` runs against a real backend
(production mode), real PostgreSQL/Redis, seed data, and a production
frontend build, with no mocks (10 tests): health check through the
frontend origin, unauthenticated home with a real 401, public
game-stats from seeded sessions, a logged-in streamer dashboard
showing real summary data (cookie self-signed with `APP_JWT_SECRET`),
OAuth login redirect/state and callback rejection (no real code
exchange), viewer channels from seeded watch history, privacy writes
persisting and reading back, viewer endpoints rejecting anonymous
calls, a mismatched `tokenVersion`, and cross-origin writes, and the
viewer settings pause toggle persisting across reload.

CI runs it in the `e2e-fullstack` job on every push/PR. To run locally
you need a throwaway PostgreSQL database whose name contains `test`
(the Playwright config refuses anything else, so the test run cannot
point at a real DB; the migrate step below has no such guard, which
is why `DIRECT_DATABASE_URL` is pinned to the same throwaway DB —
`prisma.config.ts` prefers it over `DATABASE_URL` and loads
`backend/.env`):

```bash
# 1. Database: create e2e_test, then from backend/
export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/e2e_test
export DIRECT_DATABASE_URL="$DATABASE_URL"
npx prisma generate
npx prisma migrate deploy
NODE_ENV=test npm run db:seed
export E2E_STREAMER_ID=$(node scripts/e2e-streamer-id.mjs)
export E2E_VIEWER_ID=$(node scripts/e2e-viewer-id.mjs)
export APP_JWT_SECRET=$(openssl rand -hex 32)
npm run build            # backend dist/

# 2. Frontend production build (from frontend/)
BACKEND_URL=http://127.0.0.1:4000 NEXT_PUBLIC_BACKEND_URL=http://localhost:4000 npm run build

# 3. Run (from frontend/; REDIS_URL optional, empty = in-memory)
npx playwright test --config playwright.fullstack.config.ts
```

## Adding New Tests

1. Create a new `.spec.ts` file in the `e2e/` directory
2. Follow the existing test structure:
   - Use `test.describe()` to group related tests
   - Mock authentication in `beforeEach` if needed
   - Mock API endpoints as required
   - Use meaningful test descriptions
3. Run the test to verify it works
4. Update this README with the new test coverage

## Troubleshooting

### Tests timing out

- Increase timeout in test: `test('...', async ({ page }) => { test.setTimeout(60000); ... })`
- Check if dev server is starting correctly
- Verify API mocks are set up before navigation

### Element not found

- Check selector specificity
- Wait for elements: `await expect(page.getByTestId('...')).toBeVisible()` (avoid `networkidle`)
- Use `.or()` for flexible selectors
- Add explicit waits: `await expect(element).toBeVisible({ timeout: 5000 })`

### Authentication issues

- Check the `/api/auth/me` mock is registered before navigation and
  returns the expected user shape (or 401 for logged-out cases)
- Check other API mock responses match expected format
