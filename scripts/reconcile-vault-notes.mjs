#!/usr/bin/env node
/**
 * reconcile-vault-notes.mjs — one-time migration: add the `- vault-note:` line to
 * EXISTING generated rules (#2168, follow-up of #1135).
 *
 * `/reconcile` writes the line only into rules it renders now; rules already on
 * disk are never rewritten by the engine. This command fills the gap for every
 * provenance pair whose learning resolves to an existing, non-private vault
 * note — but only as many as fit under the generated-rule byte ceiling, which
 * is never raised (lead decision 2026-11-30, option a).
 *
 * All planning and writing lives in `scripts/lib/reconcile/vault-note.mjs`
 * (`planVaultNoteMigration` / `applyVaultNoteMigration`); this file is argv
 * parsing, output and exit codes. Order of the list and the cut: rule file name
 * (code-point order), then provenance pairs in document order; the ceiling cuts
 * a prefix.
 *
 * SAFETY: the dry run is the DEFAULT and writes nothing. `--apply` is the only
 * write path and rewrites TRACKED files under `.claude/rules/`.
 *
 * Usage:
 *   node scripts/reconcile-vault-notes.mjs [--dry-run|--apply] [--json] [--repo-root PATH]
 *
 * Exit codes:
 *   0  Success — dry run, applied, or nothing to do (a second `--apply` is a no-op)
 *   1  Usage error (unknown flag or missing value)
 *   2  Error — planning failed, `.claude/rules/` could not be enumerated, or a
 *      write was refused/failed on the `--apply` path
 *   3  Fail-closed — the vault is configured but the owner privacy policy could
 *      not be loaded; nothing was (or would be) written, in either mode
 */

import path from 'node:path';
import { isMainModule } from './lib/is-main-module.mjs';
import { applyVaultNoteMigration, planVaultNoteMigration } from './lib/reconcile/vault-note.mjs';

const NAME = 'reconcile-vault-notes';

function printHelp() {
  process.stdout.write(
    `Usage: node scripts/reconcile-vault-notes.mjs [--dry-run|--apply] [--json] [--repo-root PATH]

Adds "- vault-note: \`<path>\`" after each "- learning-id:" line of the existing
generated rules in .claude/rules/ whose learning has a vault note, as far as the
generated-byte-ceiling allows (never raised). Order: rule file name, then pair order.

Options:
  --dry-run         List affected rules, bytes per rule, free space and the cut (DEFAULT)
  --apply           Write the selected lines
  --json            Emit one machine-parseable JSON line
  --repo-root PATH  Repo root (default: process.cwd())

Exit codes:  0 success  1 usage error  2 error  3 privacy policy unavailable (fail-closed)
`,
  );
}

function usageError(message) {
  process.stderr.write(`${NAME}: ${message}\n`);
  process.exit(1);
}

export function parseArgs(argv) {
  const args = { dryRun: true, json: false, repoRoot: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') args.dryRun = false;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--json') args.json = true;
    else if (a === '--repo-root') {
      const raw = argv[++i];
      if (typeof raw !== 'string' || raw.length === 0) usageError('--repo-root requires a path');
      args.repoRoot = path.resolve(raw);
    } else if (a === '--help' || a === '-h') {
      printHelp();
      process.exit(0);
    } else {
      usageError(`unknown argument: ${a}`);
    }
  }
  return args;
}

/** Per-file roll-up of the plan, the unit an operator reads first. */
function summarizeFiles(entries) {
  const files = new Map();
  for (const e of entries) {
    const f = files.get(e.file) ?? { file: e.file, pairs: 0, present: 0, selected: 0, cut: 0, skipped: 0, selectedBytes: 0, cutBytes: 0 };
    f.pairs += 1;
    f[e.status] = (f[e.status] ?? 0) + 1;
    if (e.status === 'selected') f.selectedBytes += e.bytes;
    if (e.status === 'cut') f.cutBytes += e.bytes;
    files.set(e.file, f);
  }
  return [...files.values()];
}

function printHuman(plan, args, applied) {
  const { budget } = plan;
  const count = (status) => plan.entries.filter((e) => e.status === status).length;
  const out = [];
  out.push(
    `${NAME}: ${args.dryRun ? 'dry-run' : 'applied'} — status ${plan.status}; ` +
      `${plan.entries.length} provenance pair(s): ${count('selected')} selected, ${count('cut')} cut by the ceiling, ` +
      `${count('present')} already present, ${count('skipped')} skipped`,
  );
  out.push(
    `  generated rules: ${budget.before.generated} B of ${budget.ceilings.generated} B, free ${budget.free.generated} B; ` +
      `requested +${budget.requestedBytes} B, selected +${budget.selectedBytes} B → ${budget.after.generated} B`,
  );
  out.push(
    `  path-scoped rules: ${budget.before.pathScoped} B of ${budget.ceilings.pathScoped} B, free ${budget.free.pathScoped} B → ${budget.after.pathScoped} B`,
  );
  out.push(`  order: ${plan.order}`);
  for (const f of summarizeFiles(plan.entries)) {
    out.push(
      `  ${f.file}: ${f.pairs} pair(s), +${f.selectedBytes} B selected (${f.selected}), ` +
        `${f.cut} cut (+${f.cutBytes} B), ${f.present} present, ${f.skipped} skipped`,
    );
  }
  for (const e of plan.entries) {
    if (e.status === 'selected' || e.status === 'cut') {
      out.push(`    ${e.status} ${e.file} ${e.learningId} +${e.bytes} B → ${e.notePath}`);
    }
  }
  const reasons = new Map();
  for (const e of plan.entries.filter((x) => x.status === 'skipped')) {
    reasons.set(e.reason, (reasons.get(e.reason) ?? 0) + 1);
  }
  for (const [reason, n] of reasons) out.push(`    skipped ×${n}: ${reason}`);
  if (applied) out.push(`  written: ${applied.written.length} file(s), ${applied.errors.length} error(s)`);
  process.stdout.write(`${out.join('\n')}\n`);
}

async function main(argv) {
  const args = parseArgs(argv);

  let plan;
  try {
    plan = await planVaultNoteMigration({ repoRoot: args.repoRoot });
  } catch (err) {
    process.stderr.write(`${NAME}: planning failed: ${err?.message ?? err}\n`);
    process.exit(2);
  }

  const applied = args.dryRun ? null : applyVaultNoteMigration(plan, { repoRoot: args.repoRoot });

  if (args.json) {
    const { writes: _writes, ...rest } = plan;
    process.stdout.write(
      `${JSON.stringify({ dry_run: args.dryRun, ...rest, files: summarizeFiles(plan.entries), ...(applied ? { applied } : {}) })}\n`,
    );
  } else {
    printHuman(plan, args, applied);
  }

  if (plan.status === 'policy-unavailable') {
    process.stderr.write(
      `${NAME}: the owner privacy policy could not be loaded — fail-closed, nothing written\n`,
    );
    process.exit(3);
  }
  if (applied) {
    for (const e of applied.errors) process.stderr.write(`${NAME}: ${e.file}: ${e.error}\n`);
    if (applied.errors.length > 0) process.exit(2);
  }
  if (!plan.ok) {
    process.stderr.write(`${NAME}: .claude/rules/ exists but could not be enumerated — the plan is INCOMPLETE\n`);
    process.exit(2);
  }
}

if (isMainModule(import.meta.url)) {
  await main(process.argv.slice(2));
}
