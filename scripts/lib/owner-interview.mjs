/**
 * owner-interview.mjs — First-run Owner Persona Interview (Issues #175 D2 + #173 C4).
 *
 * Provides question definitions and answer processing for the 5-question
 * bootstrap interview that collects owner preferences and hardware-sharing
 * consent. The coordinator drives the AskUserQuestion calls; this module
 * only provides the definitions and applies the validated result to disk.
 *
 * ── Exports ───────────────────────────────────────────────────────────────────
 *
 *   getInterviewQuestions()
 *     Returns an array of 5 AUQ-compatible question objects ready to be passed
 *     to AskUserQuestion in the coordinator. Each object has the shape:
 *       { question, header, options: [{ label, description }], multiSelect }
 *
 *   optionValue(label)
 *     Maps a displayed option label to the value stored in owner.yaml by
 *     stripping the trailing `(Recommended)` marker. The label and the stored
 *     value are deliberately NOT the same string — see the function comment.
 *
 *   applyInterviewAnswers(answers, { path? } = {})
 *     Accepts an array of selected option labels (one per question, same order
 *     as getInterviewQuestions()), resolves each through optionValue(), validates
 *     the result against validateOwnerConfig, and writes owner.yaml via
 *     writeOwnerConfig. An existing file keeps everything the interview does
 *     not ask about and is copied to owner.yaml.bak-<timestamp> first.
 *     Returns { ok, path, errors }.
 *
 *   runOwnerInterview({ skipIfExists?, force?, path? } = {})
 *     Orchestration wrapper used by the bootstrap skill to check idempotency
 *     and coordinate the two steps above.
 *     Returns { status: 'completed'|'skipped'|'cancelled', config: object|null, path: string }.
 *     NOTE: this function does NOT call AskUserQuestion itself — it provides
 *     the question definitions and applies answers once the coordinator supplies them.
 *     When called with `dryRun: true` it returns the questions without writing.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, copyFileSync, chmodSync } from 'node:fs';
import { userInfo } from 'node:os';
import { spawnNativeSync } from './native-command.mjs';
import {
  canonicalizeLanguageTag,
  loadOwnerConfig,
  resolveOwnerYamlPath,
  validateOwnerConfig,
  writeOwnerConfig,
} from './owner-yaml.mjs';

// ---------------------------------------------------------------------------
// Label ←→ stored value
// ---------------------------------------------------------------------------

/**
 * A trailing recommendation marker on an option LABEL — the display half of a
 * label, never part of the stored value.
 *
 * Anchored at the end and non-greedy about whitespace so it can only ever strip
 * a suffix; a value that merely CONTAINS the word (there is none today) survives.
 */
const RECOMMENDED_SUFFIX = /\s*\((?:Recommended|Empfohlen|Default)\)\s*$/u;

/**
 * Map an AUQ option label back to the value that is written to owner.yaml.
 *
 * The label and the stored value used to be the SAME string, which made the
 * label unchangeable: `applyInterviewAnswers()` matches the answer against
 * closed enums (`['direct','neutral','friendly']` and friends) and falls back to
 * a default on any miss. Adding the `(Recommended)` marker AUQ-003 requires
 * would therefore have turned a picked `direct` into a silently-stored
 * `neutral` — a wrong answer written to disk with no error anywhere.
 *
 * Splitting the two keeps the label free for the operator and the value pinned
 * to the enum. Everything before the marker is the value, verbatim.
 *
 * @param {unknown} label — the option label as selected by the operator
 * @returns {string} the enum value to store, or '' for a non-string input
 */
export function optionValue(label) {
  if (typeof label !== 'string') return '';
  return label.replace(RECOMMENDED_SUFFIX, '').trim();
}

// ---------------------------------------------------------------------------
// Question budget
// ---------------------------------------------------------------------------

/** Ceiling on the owner interview (#2230). It does not count bootstrap's own questions. */
export const SETUP_QUESTION_LIMIT = 5;

// ---------------------------------------------------------------------------
// Question definitions
// ---------------------------------------------------------------------------

/**
 * Returns the 5 AUQ-compatible question objects for the owner interview.
 * Order is significant — applyInterviewAnswers() expects answers in the same order.
 * Throws when the list outgrows {@link SETUP_QUESTION_LIMIT}: a sixth question
 * is a decision, not an edit.
 *
 * @returns {Array<{question: string, header: string, options: Array<{label: string, description: string}>, multiSelect: boolean}>}
 */
export function getInterviewQuestions() {
  const questions = [
    {
      question: 'Which language should the assistant answer in?',
      header: 'Language 1/5',
      options: [
        { label: 'de', description: 'German — answers, narration and questions all in Deutsch.' },
        { label: 'en', description: 'English — answers, narration and questions all in English.' },
        { label: 'other', description: 'Type your own tag instead, e.g. fr, pt-BR or zh-Hans. A malformed tag is stored as en. Change it later in owner.yaml (your settings file).' },
      ],
      multiSelect: false,
    },
    {
      question: 'How should the assistant talk to you?',
      header: 'Tone 2/5',
      options: [
        { label: 'direct (Recommended)', description: 'No filler, no praise, straight to the point — fastest to read once you know the project.' },
        { label: 'neutral', description: 'Professional without being terse. Pick this if direct reads too blunt.' },
        { label: 'friendly', description: 'Warm and conversational. Costs a few lines per answer, and suits open-ended exploration.' },
      ],
      multiSelect: false,
    },
    {
      question: 'How much should the assistant write by default?',
      header: 'Output 3/5',
      options: [
        { label: 'full (Recommended)', description: 'Terse but complete: narration trimmed, every fact kept. Safe default — you lose words, never data.' },
        { label: 'lite', description: 'Keeps the explanations and background too. Slower to read, better while the codebase is still new to you.' },
        { label: 'ultra', description: 'Code and decisions only, no narration. You will have to ask why more often.' },
      ],
      multiSelect: false,
    },
    {
      question: 'How much should the assistant explain before it starts working?',
      header: 'Preamble 4/5',
      options: [
        { label: 'minimal (Recommended)', description: 'One line of status, then it works. Safe default — you can still ask for the reasoning afterwards.' },
        { label: 'verbose', description: 'Plan and reasoning before each major action. Costs a few lines every step.' },
      ],
      multiSelect: false,
    },
    {
      question: 'May the plugin share anonymized hardware data to improve its resource defaults?',
      header: 'Sharing 5/5',
      options: [
        { label: 'No (Recommended)', description: 'Nothing leaves this machine. Safe default — you can switch it on later without redoing this interview.' },
        { label: 'Yes', description: 'Shares hashed hardware patterns — never file names, paths or content. Helps tune the wave and session defaults.' },
        { label: 'Preview', description: 'Shows exactly what would be sent, then asks again. Costs one extra step.' },
      ],
      multiSelect: false,
    },
  ];
  if (questions.length > SETUP_QUESTION_LIMIT) {
    throw new Error(`owner interview has ${questions.length} questions, the setup limit is ${SETUP_QUESTION_LIMIT}`);
  }
  return questions;
}

// ---------------------------------------------------------------------------
// Answer application
// ---------------------------------------------------------------------------

/**
 * Name for a profile that has none yet: git identity, then the OS user.
 * Derived, so the interview needs no sixth question.
 *
 * @returns {string} '' when neither is readable (validation then rejects it)
 */
function deriveOwnerName() {
  const git = spawnNativeSync('git', ['config', 'user.name'], { encoding: 'utf8', timeout: 5000 });
  const gitName = git.status === 0 ? (git.stdout ?? '').trim() : '';
  if (gitName) return gitName;
  try {
    return userInfo().username;
  } catch {
    return ''; // no passwd entry for this uid (some containers)
  }
}

/** Why an existing owner.yaml cannot be the base of a reset; [] when it can. */
function rejectExisting(filePath, errors) {
  return errors.length === 0
    ? []
    : [`existing ${filePath} is unreadable or invalid, nothing was written; fix it or move it away first`, ...errors];
}

/**
 * Map interview answer labels to an owner.yaml config object and write it.
 *
 * An existing owner.yaml is the base: only the interview's own fields change,
 * `paths`, `telemetry`, `dispatcher` and unknown keys stay. An unreadable or
 * invalid file is an error and is left as it is. The YAML dump drops comments,
 * so the old file is copied beside it before the write; no copy, no write.
 *
 * Each answer is the LABEL the operator picked, which may carry a trailing
 * `(Recommended)` marker; optionValue() strips it before the enum match below.
 *
 * @param {string[]} answers - Array of selected option labels, one per question (5 total).
 *   answers[0] = language: 'de' | 'en', or a free-text BCP-47 tag (e.g. 'fr', 'pt-br'); 'other' is a placeholder, not a tag
 *   answers[1] = tone style label ('direct' | 'neutral' | 'friendly', ± marker)
 *   answers[2] = output level label ('full' | 'lite' | 'ultra', ± marker)
 *   answers[3] = preamble label ('minimal' | 'verbose', ± marker)
 *   answers[4] = hardware-sharing label ('Yes' | 'No' | 'Preview', ± marker)
 * @param {{ path?: string }} [opts]
 * @returns {{ ok: boolean, path: string, errors: string[] }}
 */
export function applyInterviewAnswers(answers, opts = {}) {
  const filePath = opts.path ?? resolveOwnerYamlPath();

  if (!Array.isArray(answers) || answers.length !== 5) {
    return { ok: false, path: filePath, errors: ['applyInterviewAnswers requires exactly 5 answers'] };
  }

  let current = {};
  const fileExists = existsSync(filePath);
  if (fileExists) {
    const loaded = loadOwnerConfig({ path: filePath });
    if (loaded.errors.length > 0) {
      return { ok: false, path: filePath, errors: rejectExisting(filePath, loaded.errors) };
    }
    current = loaded.config;
  }

  // Strip the display-only `(Recommended)` marker before matching against the
  // enums below — see optionValue(). A non-string answer becomes '' and falls
  // through to the same default it always did.
  const [langRaw, toneRaw, outputLevelRaw, preambleRaw, hwConsentRaw] = answers.map(optionValue);

  // --- Language ---
  // Any well-formed BCP-47 tag is kept in canonical form ('pt-br' -> 'pt-BR').
  // The picker placeholder 'other' and plain words like 'deutsch' are rejected
  // by canonicalizeLanguageTag (primary subtag must be 2–3 letters). A malformed answer
  // falls back to 'en' with a visible WARN (the same stderr convention owner-yaml
  // uses for dropped sections; this module had no note channel of its own).
  const languageTag = canonicalizeLanguageTag(langRaw);
  const language = languageTag ?? 'en';
  if (languageTag === null) {
    console.warn(
      `WARN owner-interview: language answer ${JSON.stringify(langRaw)} is not a BCP-47 tag; storing 'en'. Change owner.language in owner.yaml later.`,
    );
  }

  // --- Tone style ---
  const validToneStyles = ['direct', 'neutral', 'friendly'];
  const toneStyle = validToneStyles.includes(toneRaw) ? toneRaw : 'neutral';

  // --- Output level ---
  const validOutputLevels = ['lite', 'full', 'ultra'];
  const outputLevel = validOutputLevels.includes(outputLevelRaw) ? outputLevelRaw : 'full';

  // --- Preamble ---
  const validPreamble = ['minimal', 'verbose'];
  const preamble = validPreamble.includes(preambleRaw) ? preambleRaw : 'minimal';

  // --- Hardware sharing (C4) ---
  // When user picks 'Yes', generate a random 32-byte hex salt for hashing. A
  // salt from an earlier 'Yes' stays, so the hashes shared so far still match.
  const hwEnabled = hwConsentRaw === 'Yes';
  const hashSalt = hwEnabled
    ? current['hardware-sharing']?.['hash-salt'] || randomBytes(32).toString('hex')
    : '';

  const config = {
    ...current,
    owner: { ...current.owner, name: current.owner?.name || deriveOwnerName(), language },
    tone: { tonality: '', ...current.tone, style: toneStyle },
    efficiency: { ...current.efficiency, 'output-level': outputLevel, preamble },
    'hardware-sharing': { ...current['hardware-sharing'], enabled: hwEnabled, 'hash-salt': hashSalt },
  };

  // Validate before writing (writeOwnerConfig also validates, but we want early errors)
  const validation = validateOwnerConfig(config);
  if (!validation.valid) {
    return { ok: false, path: filePath, errors: validation.errors };
  }

  if (fileExists) {
    const backupPath = `${filePath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      copyFileSync(filePath, backupPath);
    } catch (err) {
      return { ok: false, path: filePath, errors: [`could not back up owner.yaml, nothing was written: ${err.message}`] };
    }
    try { chmodSync(backupPath, 0o600); } catch { /* best effort */ } // copy keeps a loose source mode (#1632)
  }

  const writeResult = writeOwnerConfig(config, { path: filePath });
  if (!writeResult.written) {
    return { ok: false, path: filePath, errors: writeResult.errors };
  }

  return { ok: true, path: filePath, errors: [] };
}

// ---------------------------------------------------------------------------
// Orchestration wrapper
// ---------------------------------------------------------------------------

/**
 * Orchestration entry-point of `/bootstrap --owner-reset` (Phase 3.5). A plain
 * bootstrap does not interview (#2230).
 *
 * The coordinator:
 *   1. Calls runOwnerInterview() — gets back { status, questions, path } when pending.
 *      'invalid' → shows `errors` and stops: the answers could not be saved.
 *   2. Dispatches questions via AskUserQuestion.
 *   3. Calls applyInterviewAnswers(answers) to write owner.yaml.
 *
 * This function itself does NOT call AskUserQuestion.
 *
 * Idempotency:
 *   - skipIfExists=true (default): returns status='skipped' when owner.yaml exists.
 *   - force=true: runs although owner.yaml exists. Writes nothing itself;
 *     applyInterviewAnswers() backs the file up right before it writes.
 *
 * @param {{ skipIfExists?: boolean, force?: boolean, path?: string }} [opts]
 * @returns {{ status: 'pending'|'skipped'|'invalid', questions: Array|null, config: object|null, path: string, errors?: string[] }}
 */
export function runOwnerInterview(opts = {}) {
  const {
    skipIfExists = true,
    force = false,
    path: filePath = resolveOwnerYamlPath(),
  } = opts;

  const fileExists = existsSync(filePath);

  // Idempotency: skip when file exists and no force flag
  if (fileExists && skipIfExists && !force) {
    return { status: 'skipped', questions: null, config: null, path: filePath };
  }

  // The same check applyInterviewAnswers() makes, before the first question (#2567).
  const errors = fileExists ? rejectExisting(filePath, loadOwnerConfig({ path: filePath }).errors) : [];
  if (errors.length > 0) return { status: 'invalid', questions: null, config: null, path: filePath, errors };

  // Return 'pending' with questions — coordinator dispatches AskUserQuestion
  return {
    status: 'pending',
    questions: getInterviewQuestions(),
    config: null,
    path: filePath,
  };
}
