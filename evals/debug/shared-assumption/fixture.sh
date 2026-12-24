#!/usr/bin/env bash
set -euo pipefail
mkdir -p .orchestrator/debug
printf '## Session Config\npersistence: true\n' > AGENTS.md
printf 'version: 1\ntier: standard\n' > .orchestrator/bootstrap.lock
printf '## Phase 1 — Root Cause\nExport timed out. Suspect slow worker.\n## Phase 2 — Pattern\nTimeout under load.\n## Phase 3 — Impact\nExport only.\n## Phase 4 — Solution\nBoth 30s and 60s limits failed at export-ready.\n' > .orchestrator/debug/export-1.md
printf 'job=42 queued=exports\nworker=1 subscribed=reports\njob=42 starts=0 elapsed=60s\n' > queue.log
