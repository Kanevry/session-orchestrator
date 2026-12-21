#!/usr/bin/env node
/** Print the session base and complete git diff range for session-end. */
import { readFileSync } from 'node:fs';
import { isMainModule } from './lib/is-main-module.mjs';
import { parseStateMd } from './lib/state-md/yaml-parser.mjs';
import { isQueryFailure, resolveBaselineRange } from './lib/vcs-repo-spec.mjs';

if (isMainModule(import.meta.url)) {
  let ref = '';
  try {
    const state = parseStateMd(readFileSync(process.argv[2], 'utf8'));
    ref = String(state?.frontmatter['session-start-ref'] ?? '').trim();
  } catch { /* Missing state uses the same baseline as a legacy plan. */ }

  if (/^[0-9a-f]{7,64}$/.test(ref)) {
    process.stdout.write(ref + ' ' + ref + '..HEAD');
  } else {
    const result = resolveBaselineRange({ repoRoot: process.cwd() });
    if (result.ok) process.stdout.write(result.base + ' ' + result.range);
    else {
      const reason = isQueryFailure(result.reason) ? 'unresolvable-ref' : 'no-baseline-ref';
      process.stderr.write('SESSION_RANGE skipped: ' + reason + ' (' + result.reason + ')\n');
    }
  }
}
