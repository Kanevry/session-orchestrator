---
name: playwright-driver
user-invocable: false
disable-model-invocation: true
tags: [test, driver, web, playwright]
model: haiku
model-preference: sonnet
model-preference-codex: gpt-6.3-astra
model-preference-cursor: claude-sonnet-4-6
description: >
  Run web tests with the `playwright` npm package for `skills/test-runner/`.
  Captures AX snapshots, screenshots, and console output under
  `.orchestrator/metrics/test-runs/<run-id>/` with deterministic JSON output.
---

# Playwright Driver Skill

Read `soul.md` in this skill directory first.

## Phase 0: Bootstrap Gate

Execute `skills/_shared/bootstrap-gate.md`. If `GATE_CLOSED`, invoke `skills/bootstrap/SKILL.md` and wait.

<HARD-GATE>
Wraps `playwright` (Apache-2.0). Never `@playwright/mcp` (4× token cost: ~114K MCP vs ~27K CLI). The R5 grep-canary in `scripts/lib/validate/check-playwright-mcp-canary.mjs` fails validate-plugin on any `@playwright/mcp` or `playwright-mcp` reference under `skills/playwright-driver/**` or `scripts/lib/test-runner/**`.
</HARD-GATE>

## Package & Install

Do not use `@playwright/cli`. Pin or use target-local `playwright@1.60.0` (verified 2026-05-14 via `npm view playwright version`):

| Package | Version (2026-05-14) | Status |
|---|---|---|
| `playwright` | 1.60.0 | **Canonical — use this** |
| `@playwright/test` | 1.60.0 | Test framework (same release train) |
| `@playwright/cli` | 0.1.13 | Unrelated, unstable — DO NOT USE |
| `@playwright/mcp` | 0.0.75 | MCP adapter — R5 hard-gate blocks this |

Install only into the TARGET repo (`scripts/lib/playwright-driver/runner.mjs` exits 2 if local `node_modules` lacks `@playwright/test` or `playwright`; global installs are ignored):

```bash
npm install --save-dev @playwright/test@1.60.0
npx playwright install chromium    # Chromium example. Install each browser the target projects need.
```

Upper-bound advisory: re-validate when upstream crosses `1.65` (check JSON reporter and trace schemas before re-pinning).

## Artifact Layout

All artifacts land under `${RUN_DIR}/` (never inline 50–200K AX-tree dumps into coordinator context; `ux-evaluator` reads from disk):

```
.orchestrator/metrics/test-runs/<run-id>/
  results.json          # Playwright JSON reporter output — orchestrator parses this
  report/
    index.html          # HTML report (served via `playwright show-report ${RUN_DIR}/report`)
  test-results/
    <test-name>/
      trace.zip         # Playwright trace bundle (open via `playwright show-trace`)
  screenshots/          # pre-created by runner.mjs; content written by test fixtures
    <page-slug>-w1440.png   # desktop screenshot
    <page-slug>-w390.png    # mobile screenshot; additional per-step captures may coexist
  ax-snapshots/         # pre-created by runner.mjs; content written by test fixtures
    <page-slug>-w1440.yaml  # desktop aria snapshot
    <page-slug>-w390.yaml   # mobile aria snapshot
    axe-<route-slug>-<timestamp>.json  # axe-core JSON output (written by test fixture using @axe-core/playwright, NOT by driver)
  console.log           # NDJSON console output (written by test fixture via page.on('console', ...), NOT by driver)
```

`runner.mjs` spawns `playwright test` with reporter env vars and pre-creates `ax-snapshots/` and `screenshots/`. Target fixtures/capture harness must navigate `TARGET_URL`, capture the required page pairs, run axe-core, and write `console.log` under `RUN_DIR` (`--target` names the repo, not the navigation URL).

## Per-Page Capture Contract

For every expected page (including intermediate journey pages), capture **both** widths **1440** and **390** as `ax-snapshots/<page-slug>-w<viewport>.yaml` and `screenshots/<page-slug>-w<viewport>.png` with a stable unique slug (`/start` → `start`, `/` → `index`). Pass the page/slug inventory to the evaluator.

```typescript
import fs from 'node:fs/promises';
import path from 'node:path';

await fs.mkdir(path.join(runDir, 'screenshots'), { recursive: true });
await fs.mkdir(path.join(runDir, 'ax-snapshots'), { recursive: true });
for (const width of [1440, 390]) {
  await page.setViewportSize({ width, height: 900 });
  // Wait for this page's responsive content to settle using its ready locator.
  await readyLocator.waitFor({ state: 'visible' });
  const stem = `${pageSlug}-w${width}`;
  await page.screenshot({ path: path.join(runDir, 'screenshots', `${stem}.png`), fullPage: true });
  await fs.writeFile(
    path.join(runDir, 'ax-snapshots', `${stem}.yaml`),
    await page.locator('body').ariaSnapshot(),
  );
  // Evidence for the target label (test-runner Phase 1): the URL actually driven, per page and viewport.
  visited.push({ route, slug: pageSlug, viewport: width, url: page.url(), screenshot: `screenshots/${stem}.png`, ax: `ax-snapshots/${stem}.yaml` });
}
// After the last page: write the visited-URL record next to the artifacts.
await fs.writeFile(path.join(runDir, 'visited-urls.json'), JSON.stringify(visited, null, 2));
```

Declare one `visited` array per pass with `route` (e.g. `/start`); without `visited-urls.json` matching `TARGET_URL`'s origin, test-runner falls back to dev-server. Use `locator.ariaSnapshot()` (keeps link targets for dead-link checks), resize before each capture on the same settled state, never copy desktop into mobile, and avoid parallel writers on one slug.

Verify all four non-empty artifacts per expected page before returning (Playwright exit 0 does not prove captures). If missing, run a capture pass with the same URL, auth, and ready conditions. Report any uncapturable page/viewport and keep it in the expected inventory so the evaluator leaves the report `BLOCKED`.

## Console Capture Pattern

```typescript
// in test or fixture
page.on('console', (msg) => {
  const entry = JSON.stringify({
    ts: Date.now(),
    type: msg.type(),
    text: msg.text(),
    location: msg.location(),
  });
  fs.appendFileSync(path.join(process.env.RUN_DIR, 'console.log'), entry + '\n');
});
```

## Headed vs Headless

Default: headless. `runner.mjs` reads `.orchestrator/policy/test-profiles.json`, adds `--headed` for `mode: headed`, and passes no `--project` flag:

```bash
playwright test --headed    # local debugging
playwright test --debug     # opens Playwright Inspector
playwright show-trace "${RUN_DIR}/test-results/<test>/trace.zip"
playwright show-report "${RUN_DIR}/report"
```

## Composability Contract

### Invocation Shape

Dispatched via Bash by `skills/test-runner/` (`scripts/lib/playwright-driver/runner.mjs`; reporter spec: https://playwright.dev/docs/test-reporters):

```bash
RUN_ID="${pid}-${ms_timestamp}"      # from scripts/lib/test-runner/artifact-paths.mjs:makeRunId()
RUN_DIR=".orchestrator/metrics/test-runs/${RUN_ID}"

# Output paths via env vars (Playwright canonical):
#   PLAYWRIGHT_HTML_OUTPUT_DIR=${RUN_DIR}/report
#   PLAYWRIGHT_JSON_OUTPUT_FILE=${RUN_DIR}/results.json
#   PLAYWRIGHT_HTML_OPEN=never
PLAYWRIGHT_HTML_OUTPUT_DIR="${RUN_DIR}/report" \
PLAYWRIGHT_JSON_OUTPUT_FILE="${RUN_DIR}/results.json" \
PLAYWRIGHT_HTML_OPEN=never \
npx playwright test \
  --output "${RUN_DIR}/test-results" \
  --reporter html,json \
  --trace on
```

Never invoke `npx playwright` per-test in a loop or mix `RUN_ID` values.

### Exit Codes

| Code | Meaning | Orchestrator Action |
|---|---|---|
| 0 | All tests passed | Record pass, continue |
| 1 | At least one test failed | Failures become findings (non-fatal) |
| 2 | Framework error (network, browser-install), or no local Playwright in the target repo (preflight) | Surface as driver error, halt run |

### Outputs the Orchestrator MUST Parse

- `${RUN_DIR}/results.json` — Playwright JSON reporter (`testRun.{expected,unexpected,skipped,status}`)
- `${RUN_DIR}/test-results/**/trace.zip` — per-test traces
- `${RUN_DIR}/screenshots/**/*.png` — per-step screenshots
- `${RUN_DIR}/console.log` — NDJSON console log
- `${RUN_DIR}/ax-snapshots/<page-slug>-w<viewport>.yaml` — paired 1440/390 aria snapshots
- `${RUN_DIR}/ax-snapshots/axe-*.json` — `@axe-core/playwright` JSON (consumed by `ux-evaluator` Check 2)

## Playwright Subcommands Reference

| Subcommand | Purpose |
|---|---|
| `playwright test` | Run test suite |
| `playwright codegen <url>` | Record tests interactively |
| `playwright install` | Download browser binaries |
| `playwright show-report <dir>` | Serve HTML report locally |
| `playwright show-trace <zip>` | Open trace viewer |
| `playwright screenshot <url>` | Single-shot screenshot |
| `playwright open <url>` | Open browser with inspector |
