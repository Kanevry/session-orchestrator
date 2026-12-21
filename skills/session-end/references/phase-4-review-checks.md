# Review-Checks after 4.2

From the repository root, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/review-checks.mjs" run` only if
`.orchestrator/review/checks/*.md` files exist. Even if that fails, always run
`node "${CLAUDE_PLUGIN_ROOT}/scripts/review-checks.mjs" approvability --json` on the committed HEAD.

Copy `Review-Checks: <verdict> @ <sha8> (<reason_codes>)` into the Session Summary and, in fleet
mode, under **Vollzogen** in this session's existing handover. Use the first eight characters
of the returned head and join codes with commas. Update only that line in the handover using
the harness file tool. Never create a handover or train manifest during close.

Warn on failure or a mismatched HEAD and continue to 4.3. Never block close or push.
Only the lead decides on a merge (LSO ADR-002).
