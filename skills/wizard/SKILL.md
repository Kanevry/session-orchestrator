---
name: wizard
description: Generate a bash script that guides a person through manual setup steps (domain, account, keys, .env.local, CI secrets). Use when only the human can act and the agent must never see secret values.
user-invocable: true
argument-hint: "[setup-goal]"
model: inherit
---

# Wizard

Generate a standalone bash script from [template.sh](template.sh) that walks a person through steps only they can perform: buying a domain, creating an account, generating API keys, writing `.env.local`, and uploading CI secrets.

## Safety limits

- **Human runs the script.** The person starts the generated script in their own terminal. Never execute the wizard from the agent session, and never ask the user to paste secret values into chat.
- **Zero value exposure.** Values are read hidden, never printed, never passed as arguments, and never logged. Never report value length or leading characters; report only the variable name and `set`.
- **Purchases and publishing stay manual.** The script opens or prints the URL and steps, then waits for the person to act. It never buys domains, creates accounts, or publishes releases.
- **Explicit targets only.** Pin host and project explicitly for every `glab` and `gh` call (`GITLAB_HOST` + `GITLAB_PROJECT`, `GITHUB_HOST` + `GITHUB_REPO`). Never rely on ambient git remotes.
- **Never unmasked.** When GitLab refuses to mask a value, the script stops. Do not add a way around it.

## Process

### 1. Scope the manual steps

Inspect the repository before asking: `.env.example`, config files, CI workflows (`.gitlab-ci.yml`, `.github/workflows/*`), and setup docs.

List every manual step in dependency order and every variable each step produces:

- where the person obtains it (exact URL and menu path; ask rather than guess an unknown UI)
- where it goes (`.env.local`, GitLab CI variable, GitHub Actions secret, or a manual-only step)
- whether it is one line: a PEM key or a JSON key file is a manual-only step, the script refuses it
- whether a GitLab variable should be protected (default) or unprotected (when CI runs on feature branches)

Check that git ignores both `.env.local` and `.env.*.local`; the script stops otherwise.

Confirm the stage list with the user before writing the script.

### 2. Author the script

Read [template.sh](template.sh) first. Copy it to a scratch path (or `scripts/` only when the user wants a reusable setup script committed to the repo).

- Keep the library section above the `STAGES` marker unchanged.
- Write one focused `stage` per step inside `run_wizard`, set `TOTAL_STAGES`, and set explicit `GITLAB_HOST` / `GITLAB_PROJECT` (GitLab first) and/or `GITHUB_HOST` / `GITHUB_REPO` (GitHub).
- Keep the script compatible with bash 3.2 (macOS) and Linux.

### 3. Check and hand off

1. Verify syntax with `bash -n <script>` and make it executable with `chmod +x <script>`. Do not run it.
2. Trace statically that every variable from Step 1 is captured and written to its intended target.
3. Give the person the exact command to run in their own terminal, and remind them to delete a one-off script once finished.

End your answer with one line: `Next:` with the command the person runs now, then `/session-orchestrator:session` (Codex: `$` instead of `/`; Cursor, Pi: without the prefix) once it reports success.
