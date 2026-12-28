# Phase 3.5: Package Legitimacy Audit — Procedure

> Sub-file of the plan skill, moved unchanged from `SKILL.md` § Phase 3.5 (#887). Read it only when `slopcheck.enabled: true` and `slopcheck.sources` includes `plan`, after Phase 4 has written the PRD and before Phase 5 starts.

After the PRD is generated, scan the PRD body for package mentions and run
`classifyPackages()` from `scripts/lib/slopcheck.mjs` against them.

### Detection

Look for these patterns in the PRD body:
- npm: code-fenced blocks with `pnpm add`, `npm install`, `npm i`, or
  bare package names in `## Dependencies` / `## Affected Files` sections
- pip: `pip install`, `requirements.txt` references
- cargo: `cargo add`, `Cargo.toml` deps section

Extract package names + registry tuples: `[{name: 'react', registry: 'npm'}, ...]`.

### Dispatch

```javascript
import { classifyPackages } from '../../scripts/lib/slopcheck.mjs';
const results = await classifyPackages(detectedPackages);
```

### Handling per classification

- **LEGITIMATE**: no action, continue.
- **ASSUMED**: append "Package Legitimacy Audit" section to PRD body with the
  ASSUMED list. No user interaction required. Operator can review before close.
- **SUS**: AskUserQuestion: "Package <name> has audit warning: <evidence>.
  Continue anyway, replace, or remove?"
- **SLOP**: AskUserQuestion (BLOCKING): "Package <name> not found in <registry>
  registry. Possible LLM hallucination. Options: abort plan, correct name,
  mark as experimental in PRD body."

### Fail-Soft

If `classifyPackages` returns `{classification: 'ASSUMED', evidence: 'registry-timeout'}`
or `'cache-error'`, treat as ASSUMED + log to stderr. Never block plan
generation due to slopcheck failure — log + continue.

### Skip Conditions

- `slopcheck.enabled: false` in Session Config (default)
- PRD contains no package mentions
- `slopcheck.sources` does not include `plan` (e.g., set to `[discovery]` only)
