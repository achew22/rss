# Claude Code Instructions

This file contains instructions for Claude Code when working on this repository.

## Project Overview

This is an RSS Reader application built on Cloudflare Workers. It includes:

- **Backend**: Cloudflare Worker that serves API endpoints and handles RSS/Atom feed parsing
- **Frontend**: Vanilla JavaScript SPA served as static assets
- **Storage**: Cloudflare KV for persisting feeds, articles, and starred items
- **Cron**: Automatic feed refresh every 15 minutes

## New Backend (`backend/`)

`backend/` is a separate Worker that will replace the KV-based app in `src/`. It is multi-user
(Google sign-in or Cloudflare Access; anyone can sign up, but an account has a feed limit of 0 until an admin approves it), stores data in D1, and fetches feeds through a Queue:

- `backend/migrations/` - D1 schema
- `backend/src/scheduler.js` - cron tick: claims due feeds and enqueues them; daily maintenance
- `backend/src/consumer.js`, `fetcher.js`, `parser.js` - queue consumer, per-feed fetch, feed parsing
- `backend/src/auth.js`, `quota.js`, `subscriptions.js`, `admin.js`, `api.js` - auth, quotas and API
- `backend/src/google.js` - "Sign in with Google" (OIDC code flow with PKCE) and sessions; active when
  `GOOGLE_CLIENT_ID` and the `GOOGLE_CLIENT_SECRET` secret are set, otherwise Cloudflare Access is used
- `backend/src/articles.js` - timeline, article bodies, read and starred state
- `backend/src/opml.js` - OPML import and export
- `backend/src/status.js` - records cron runs and queue activity; data for the admin System page
- `backend/public/` - frontend (vanilla JS), served as static assets by the same Worker
- `backend/test/` - unit tests (`npm run test:backend`; also run by `npm test`)
- `backend/e2e/smoke.mjs` - browser test of the whole stack, including a hostile feed
  (`npm run test:backend:e2e`; not run in CI)

Article HTML is untrusted. The API returns it unmodified and the frontend sanitizes it in
`backend/public/js/sanitize.js` (DOMPurify). That module is the only place a string may become
markup; everything else uses `textContent`. `backend/public/_headers` adds a Content-Security-Policy
with Trusted Types as a second layer. Do not add `innerHTML` or sanitize in the backend.

Runtime dependencies: `fast-xml-parser` (Worker) and `dompurify` (browser, vendored into
`backend/public/js/vendor/` by `npm run vendor`). Run locally with `npm run dev:backend`; set
`DEV_USER_EMAIL` in `backend/.dev.vars` to skip Access.

## Development Commands

```bash
# Start local development server
npm run dev

# Run unit tests
npm test

# Run integration tests (against deployed URL)
npm run test:integration

# Run E2E tests with Playwright
npm run test:e2e

# Run E2E tests in headed mode (visible browser)
npm run test:e2e:headed

# Run E2E tests with UI
npm run test:e2e:ui

# Deploy to Cloudflare
npm run deploy
```

## Testing

### Unit Tests
Located in `src/*.test.js`, run with Vitest using the Cloudflare Workers pool.

### Integration Tests
Located in `src/integration.test.js`, run against the deployed worker.

### E2E Tests
Located in `e2e/*.e2e.js`, run with Playwright. These tests:
1. Spin up the RSS Worker using Miniflare (via wrangler's unstable_dev)
2. Spin up a mock RSS feed server with sample feeds
3. Test the full application flow in a real browser
4. Take screenshots demonstrating functionality

E2E test artifacts (screenshots, reports) are uploaded as GitHub Actions artifacts.

## Pull Request Workflow

### IMPORTANT: Run Tests Locally Before Pushing

Before pushing any changes:

1. **Run unit tests locally** and ensure they pass:
   ```bash
   npm test
   ```

2. **Do NOT push if tests are failing locally** - Fix the issues first

3. **The task is NOT complete if local tests fail**

### IMPORTANT: Monitor CI Checks After Pushing

After pushing a PR or commits to a branch:

1. **Watch the CI checks** - Do not consider the task complete until all checks pass
2. **Use GitHub CLI to monitor status**:
   ```bash
   # Check PR status and CI results
   gh pr view --json statusCheckRollup

   # List workflow runs for the current branch
   gh run list --branch <branch-name>

   # View specific run details
   gh run view <run-id>

   # View run logs if there are failures
   gh run view <run-id> --log-failed
   ```

3. **If checks fail**:
   - Investigate the failure using `gh run view <run-id> --log-failed`
   - Fix the issues in your code
   - Commit and push the fixes
   - Wait for the new CI run to complete
   - Repeat until all checks pass

4. **The task is NOT complete if any CI checks are failing**

### Using Cloudflare CLI

You have access to the Cloudflare API via the `CLOUDFLARE_API_TOKEN` environment variable. You can use wrangler commands to:

```bash
# View deployment logs
wrangler tail

# Check worker status
wrangler whoami
```

## Code Style

- No frameworks on the frontend (vanilla JS)
- No external dependencies in the worker (uses native Cloudflare APIs)
- Use ESM modules
- Follow existing patterns in the codebase

### Semantic HTML

Always use proper semantic HTML elements instead of reimplementing browser features:

- **Links**: Use `<a>` tags with `href` attributes for all navigational links and external URLs
  - Include `target="_blank"` and `rel="noopener noreferrer"` for external links
  - Users should be able to right-click, middle-click, and copy links

- **Buttons**: Use `<button>` elements for interactive actions
  - Never use `<div>` or `<span>` with click handlers for buttons
  - Ensures proper keyboard navigation and accessibility

- **Interactive Elements**: All clickable elements should be semantic (`<a>`, `<button>`, etc.)
  - Avoid adding click handlers to non-interactive elements like `<li>`, `<div>`, or `<span>`

- **Navigation**: Use native browser navigation features
  - Don't prevent default link behavior unless absolutely necessary
  - Let the browser handle link opening, history, and context menus

Before adding any new HTML, ask: "Does the browser have a built-in element for this?"

## Key Files

- `src/index.js` - Main Worker entry point with API routes
- `public/js/app.js` - Frontend SPA
- `public/css/style.css` - Styling
- `wrangler.toml` - Cloudflare Workers configuration
- `e2e/` - E2E tests and helpers
  - `mock-rss-server.js` - Mock RSS feed server for testing
  - `test-helper.js` - Helper functions for E2E tests
  - `rss-app.e2e.js` - Playwright test file
