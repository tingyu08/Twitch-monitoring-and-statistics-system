# E2E Testing with Playwright

This directory contains end-to-end tests for the Twitch Analytics Dashboard.

## Test Files

| File | Coverage | Tests |
| --- | --- | --- |
| `auth.spec.ts` | Login page, protected-route redirects | 4 |
| `viewer-auth.spec.ts` | Viewer login and consent flow | 14 |
| `dashboard-navigation.spec.ts` | Dashboard loading, profile, logout (mocked auth) | 3 |
| `dashboard-charts.spec.ts` | Summary, time-series, heatmap, tooltips, errors | 6 |
| `viewer-stats.spec.ts` | Viewer stats and charts | 4 |
| `viewer-footprint.spec.ts` | Viewer footprint dashboard | 5 |
| `privacy.spec.ts` | Viewer privacy settings | 4 |
| `display-preferences.spec.ts` | Display preferences | 7 |
| `security-headers.spec.ts` | Security response headers | 3 |
| `cross-browser.spec.ts` | Cross-browser rendering smoke checks | 15 |

Total: **10 spec files, 65 tests** (counts are `test(` occurrences; update
this table when adding specs).

CI split (`.github/workflows/ci.yml`):

- Blocking `e2e` job: every spec in this directory, including
  `cross-browser.spec.ts` (chromium only; specs wait with `expect`
  auto-waiting, not `networkidle`).
  New specs are picked up automatically; do not list files in ci.yml.
- `cross-browser` firefox/webkit projects are local-only and not verified
  in CI; run `npx playwright install firefox webkit` first, then
  `npm run test:e2e:cross-browser` (all three projects) or
  `test:e2e:firefox` / `test:e2e:safari`.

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

The configured reporters (`list` locally, `list` + `github` in CI) do not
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
backend and may fail (CI points it at a fake host), so do not rely on
them. `security-headers.spec.ts` mocks nothing and checks response
headers directly.

### Test Coverage

See the Test Files table above. No spec needs a real backend or Twitch
OAuth.

## Configuration

See `playwright.config.ts` in the `frontend/` directory for configuration
details:

- Base URL: `http://localhost:3000`
- Projects: `chromium`, `firefox`, `webkit` (CI runs chromium; see CI split above)
- Automatic dev server start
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

- `retries: 2` - Retry failed tests twice in CI
- `workers: 1` - Run tests serially in CI to avoid conflicts
- Screenshots and traces are automatically captured on failure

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
