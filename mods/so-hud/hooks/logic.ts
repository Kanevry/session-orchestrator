import type { SoBeacon, SoProfile, SoSnapshot } from '../types/index'
import type { Lang } from './rules'

export function ownerQuestion(answer: string): boolean {
  let fence: string | null = null
  const plain = answer.split('\n').filter(line => {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (mark) {
      if (!fence) fence = mark
      else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null
      return false
    }
    return fence === null
  }).join('\n').trim()
  return plain.endsWith('?') || /weiter mit|soll ich|welche option|freigabe für/i.test(plain.slice(-400))
}
export const tables = {
  de: { red: 'rot', error: 'Fehler', off: 'aus', partial: 'teilweise gemessen', setup: 'nicht eingerichtet', norun: 'noch kein Lauf', measurement: 'Messung fehlgeschlagen', mirror: 'Vault-Spiegel fehlgeschlagen', peer: 'Peer im selben Working Copy', scope: 'Peer ohne bekannten Scope im selben Working Copy', waveless: 'Peer ohne gemessene Welle im selben Working Copy (Schreibzugriff unbekannt)', gate: 'Gate rot', context: 'Kontext', cold: 'Cache kalt' },
  en: { red: 'red', error: 'error', off: 'off', partial: 'partially measured', setup: 'not configured', norun: 'no run yet', measurement: 'Measurement failed', mirror: 'Vault mirror failed', peer: 'Peer in the same working copy', scope: 'Peer with unknown scope in the same working copy', waveless: 'Peer with no measured wave in the same working copy (write access unknown)', gate: 'Gate red', context: 'Context', cold: 'Cache cold' },
} as const
/** The `language` setting (GH#102). Only the exact value `en` is English; anything else keeps the default `de`. */
export const languageOf = (value: unknown): Lang => value === 'en' ? 'en' : 'de'
/** Bound each displayed field; replace terminal controls and line separators. */
export function displayText(value: unknown, limit = 120): string {
  const plain = String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
  return plain.length <= limit ? plain : `${plain.slice(0, limit - 1)}…`
}
const measurementProblems = new Set(['refresh-failed', 'collector-failed', 'invalid-snapshot'])
function measurementFailure(problems: readonly string[]): string[] {
  return problems.filter(p => measurementProblems.has(p))
}
// The reasons for a call that used up its limit (GH#101), by the call that did: what stopped, and what to do about it.
const TIMEOUTS: Readonly<Record<string, Record<Lang, readonly [string, string]>>> = {
  'timeout-collector': {
    de: ['Collector', 'SO_HUD_TIMEOUT_MS erhöhen (bis 60000)'],
    en: ['collector', 'raise SO_HUD_TIMEOUT_MS (up to 60000)'],
  },
  'timeout-plugin-list': {
    de: ['claude plugin list', 'soRoot setzen oder node scripts/so-hud.mjs --register-root, sonst SO_HUD_TIMEOUT_MS erhöhen (bis 60000)'],
    en: ['claude plugin list', 'set soRoot or run node scripts/so-hud.mjs --register-root, else raise SO_HUD_TIMEOUT_MS (up to 60000)'],
  },
  'timeout-beacon': {
    de: ['Beacon-Helfer', 'SO_HUD_TIMEOUT_MS erhöhen (bis 60000)'],
    en: ['beacon helper', 'raise SO_HUD_TIMEOUT_MS (up to 60000)'],
  },
}
/** One full sentence per timed-out call, with the limit that applied. Longer than a field: bounded at 240. */
function timeoutTexts(problems: readonly string[], language: Lang, timeoutMs: number): string[] {
  return problems.flatMap(problem => {
    const entry = TIMEOUTS[problem]?.[language]
    if (!entry) return []
    const [what, remedy] = entry
    return [displayText(language === 'en' ? `Timed out: ${what} stopped after ${timeoutMs} ms; ${remedy}`
      : `Zeitüberschreitung: ${what} nach ${timeoutMs} ms abgebrochen; ${remedy}`, 240)]
  })
}
export function time(at: string | null): string {
  if (!at || !Number.isFinite(Date.parse(at))) return '?'
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
export function statusText(s: SoSnapshot | null, profile: SoProfile, language: Lang = 'de', problems: readonly string[] = [], timeoutMs = PROCESS_TIMEOUT_MS): string {
  const t = tables[language]
  if (!s) {
    const failed = measurementFailure(problems)
    // A collector or plugin-list timeout is why there is no measurement; a beacon timeout only comes on top.
    const explained = problems.includes('timeout-collector') || problems.includes('timeout-plugin-list')
    const reason = failed.length ? `${t.measurement} (${failed.join(', ')})` : explained ? null : t.setup
    return displayText(`SO ${[reason, ...timeoutTexts(problems, language, timeoutMs), profile].filter(Boolean).join(' · ')}`, 800)
  }
  const g = s.gate.last
  const vault = s.vault
  const bad = vault.last_run && (vault.last_run.aborted || (vault.last_run.failed ?? 0) > 0)
  // enabled null has two causes: no vault-integration block (not configured) or an unreadable CLAUDE.md/AGENTS.md (unknown).
  const vaultUnset = s.degraded.includes('config:unreadable') ? '?' : t.setup
  // Enabled but never mirrored is a state, not an unknown; '?' stays for a run whose time does not parse.
  const vaultOn = vault.last_run === null ? t.norun : time(vault.last_run?.at ?? null)
  // A repo where no session ever wrote events is fresh, not partially measured (F13): nothing is missing there.
  const partial = s.degraded.some(d => d !== 'events:absent')
  return displayText([s.state.session_type, s.wave.number !== null ? `W${s.wave.number}/${s.state.total_waves ?? '?'}` : null,
    s.wave.role, agentsText(s.agents),
    g ? `Gate ${g.passed === true ? 'ok' : g.passed === false ? t.red : '?'} ${time(g.at)}` : null,
    `${s.degraded.some(d => /discovery|registry/.test(d)) ? '?' : s.peers.length} Peer`, `Vault ${vault.enabled === false ? t.off : bad ? t.error : vault.enabled === true ? vaultOn : vaultUnset}`, profile,
    partial ? t.partial : null].filter(Boolean).map(value => displayText(value)).join(' · '), 800)
}
/**
 * The running agents of this session from the collector's live map (#1580, #1633): a number is measured, `null`
 * is unknown (`? Agents`, a map older than the session says nothing). Shown not at all without a session
 * (`no-session`: nothing to count for) or from a collector before #1580 that sends no `running` — never as 0.
 */
function agentsText(agents: SoSnapshot['agents'] | undefined): string | null {
  const running = agents?.running
  if (running === undefined || agents?.stale_reason === 'no-session') return null
  const decayed = agents?.decayed
  // Agents without a Stop past 24 h (a parallel collector change): counted apart, shown only when there are some.
  const stale = typeof decayed === 'number' && Number.isSafeInteger(decayed) && decayed > 0 ? ` (+${decayed} ?)` : ''
  return `${typeof running === 'number' && Number.isSafeInteger(running) && running >= 0 ? running : '?'} Agents${stale}`
}
export function findings(s: SoSnapshot | null, context: { percent?: number; tokens?: number }, lastRequest: string | null, now: number, problems: readonly string[] = [], language: Lang = 'de', timeoutMs = PROCESS_TIMEOUT_MS): string[] {
  const t = tables[language]
  const failed = measurementFailure(problems)
  const out: string[] = failed.length ? [`${t.measurement}: ${failed.join(', ')}`] : []
  if (s?.gate.last?.passed === false) out.push(`${t.gate}: ${s.gate.last.variant ?? '?'} ${s.gate.last.check_failed === true ? 'check_failed' : s.gate.last.exit_code ?? '?'}`)
  // GH#103: a peer without a scope is a writer without one only if it has a wave. No measured wave does not prove that
  // it only reads (a session can edit outside waves), so that case says "unknown".
  const peers = s?.peers.filter(p => p.gleiches_working_copy) ?? []
  const unscoped = peers.filter(p => p.scope_paths === null)
  if (peers.length) out.push(!unscoped.length ? t.peer : unscoped.some(p => p.current_wave !== null) ? t.scope : t.waveless)
  if (s?.vault.enabled && s.vault.last_run && (s.vault.last_run.aborted || (s.vault.last_run.failed ?? 0) > 0)) out.push(`${t.mirror}: ${s.vault.last_run.aborted ?? s.vault.last_run.failed}`)
  if ((context.percent ?? -1) >= 80) out.push(`${t.context} ${context.percent} %`)
  if (lastRequest && now - Date.parse(lastRequest) >= 3_600_000 && (context.tokens ?? 0) >= 100_000) out.push(t.cold)
  return [...timeoutTexts(problems, language, timeoutMs), ...out.map(value => displayText(value))]
}
export const validId = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v)
/**
 * True for an absolute Session Orchestrator root on any host (GH#89): POSIX `/x`, a Windows drive path with a
 * separator (`C:\x`, `C:/x`) or UNC `\\server\share`. Rejects relative, drive-relative `C:x`, root-relative `\x`,
 * empty and non-string values. A regex, not node:path: the mod's tsconfig loads no Node types and no hook imports a
 * Node module (and `path.win32.isAbsolute('\\x')` is true for a path that still depends on the current drive).
 */
export const isAbsoluteRoot = (v: unknown): v is string => typeof v === 'string' && /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/])/.test(v)
/**
 * The one comparable spelling of a path from any host (GH#100, #104, #106): every `\` becomes `/`, a drive path
 * (`C:\x`, `C:/x`) and Git Bash's `/c/x` both become `/c/x` with the drive letter lower-cased, UNC `\\server\share`
 * becomes `//server/share`. Only for paths from a Windows host ({@link windowsPath}): on POSIX a `\` is part of a
 * name, and splitting `x\y.ts` into two parts would hide a match a pattern `a/*` had. Trailing separators are kept: a
 * scope pattern `dir/` means "below dir", and the collision guard's own normalizer drops them for root and file.
 * Ceiling: past the drive letter, case is kept, so `C:\Repo` and `C:\repo` stay apart on case-insensitive NTFS;
 * revisit if a report shows a model writing a path in another case than git prints it.
 */
/** A drive (`C:\x`, `C:/x`) or UNC (`\\server\share`, `//server/share`) path: the session runs on a Windows host. */
export const windowsPath = (path: string): boolean => /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/.test(path)
export function comparablePath(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  const drive = /^([A-Za-z]):(?=\/)/.exec(slashed)
  if (drive) return `/${(drive[1] ?? '').toLowerCase()}${slashed.slice(2)}`
  return slashed.replace(/^\/([A-Za-z])(?=\/|$)/, (_, letter: string) => `/${letter.toLowerCase()}`)
}
/**
 * A folder printed by a shell, as the host can use it as a working folder (GH#106): on a Windows host (the session's
 * own folder is a drive or UNC path) Git Bash's `/c/x` becomes `C:/x`, a drive or UNC path stays, and any other POSIX
 * path (`/tmp` is Git's own install folder there) is null, which asks. On any other host an absolute POSIX path stays.
 */
export function hostFolder(printed: string, sessionCwd: string): string | null {
  if (!windowsPath(sessionCwd)) return printed.startsWith('/') ? printed : null
  if (/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]|\/\/[^/]+\/[^/])/.test(printed)) return printed
  const drive = /^\/([a-z])(\/.*)?$/.exec(comparablePath(printed))
  return drive ? `${(drive[1] ?? '').toUpperCase()}:${drive[2] ?? '/'}` : null
}
/** The default limit for each beacon-io, `claude plugin list` and collector call (ms); slower hosts raise it (GH#101). */
export const PROCESS_TIMEOUT_MS = 3000
/**
 * The limit from `SO_HUD_TIMEOUT_MS`: whole milliseconds from 1000 to 60000, surrounding blanks ignored; anything else
 * (unset, blank, a fraction, out of range) is the default. The 15-second refresh never overlaps itself, so 60 s is safe.
 */
export function processTimeoutMs(raw: string | null | undefined): number {
  const text = (raw ?? '').trim()
  const ms = /^\d{1,6}$/.test(text) ? Number(text) : Number.NaN
  return ms >= 1000 && ms <= 60_000 ? ms : PROCESS_TIMEOUT_MS
}
export function validateBeacon(v: unknown): v is SoBeacon {
  if (!v || typeof v !== 'object') return false
  const b = v as SoBeacon
  const date = (s: unknown) => typeof s === 'string' && Number.isFinite(Date.parse(s))
  const nullableString = (s: unknown) => s === null || typeof s === 'string'
  return b.schema_version === 1 && validId(b.session_id) && ['arbeitet', 'wartet', 'bereit', 'blockiert', 'unbekannt'].includes(b.zustand)
    && date(b.seit) && date(b.aktualisiert_at) && (b.letzter_request_at === null || date(b.letzter_request_at))
    && [b.name, b.repo_name, b.branch, b.modell].every(nullableString)
    && (b.pid === null || Number.isSafeInteger(b.pid) && b.pid > 0)
    && (b.welle === null || Number.isSafeInteger(b.welle) && b.welle > 0)
    && (b.kontext_prozent === null || Number.isFinite(b.kontext_prozent) && b.kontext_prozent >= 0 && b.kontext_prozent <= 100)
    && typeof b.heuristisch === 'boolean' && [null, 'dialog', 'freigabe', 'frage'].includes(b.warte_grund)
    && (b.zustand === 'wartet' ? b.warte_grund !== null : b.warte_grund === null)
    && b.heuristisch === (b.warte_grund === 'frage')
}
export function ageBeacon(b: SoBeacon, now: number, alive: boolean): SoBeacon {
  return now - Date.parse(b.aktualisiert_at) > 120_000 && !alive
    ? { ...b, zustand: 'unbekannt', warte_grund: null, heuristisch: false } : b
}
export function completeState(answer: string): Pick<SoBeacon, 'zustand' | 'warte_grund' | 'heuristisch'> {
  return ownerQuestion(answer) ? { zustand: 'wartet', warte_grund: 'frage', heuristisch: true } : { zustand: 'bereit', warte_grund: null, heuristisch: false }
}

// ---- Which hooks the git steps before a push can fire (#1574 proposal 3) ----
// Per step as rules.ts records it (`gitStep`), the hook names githooks(5) of git 2.56 lists for that command.
// A ref update fires reference-transaction, an index write post-index-change; commit and fetch end in
// `gc --auto` (pre-auto-gc); a step that reads the index may query a core.fsmonitor hook. Options a step may carry
// are not seen here (`commit --amend` → post-rewrite, `--no-verify` skips pre-commit), so each entry is the union.
const FIREABLE_HOOKS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['add', ['post-index-change', 'fsmonitor-watchman']],
  ['status', ['post-index-change', 'fsmonitor-watchman']],
  ['diff', ['post-index-change', 'fsmonitor-watchman']],
  ['ls-files', ['fsmonitor-watchman']],
  ['commit', ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-rewrite', 'reference-transaction', 'post-index-change', 'pre-auto-gc', 'fsmonitor-watchman']],
  ['fetch', ['reference-transaction', 'pre-auto-gc']],
  ['checkout -- <paths>', ['post-checkout', 'post-index-change', 'fsmonitor-watchman']],
  ...['log', 'show', 'log [signature]', 'show [signature]', 'rev-parse', 'branch --show-current', 'tag --list'].map((step): [string, readonly string[]] => [step, []]),
])

/**
 * The hook names the git steps earlier on a push's line can fire; null when any step is not in the map, which
 * means any hook may run (fail-closed). Steps outside rules.ts's LOCAL_GIT already ask there, so they need no entry.
 */
export function fireableHooks(steps: readonly string[] | undefined): ReadonlySet<string> | null {
  const names = new Set<string>()
  for (const step of steps ?? []) {
    const fired = FIREABLE_HOOKS.get(step)
    if (fired === undefined) return null
    for (const name of fired) names.add(name)
  }
  return names
}

/**
 * Whether a hook defined in config (`git config --null --get-regexp ^hook\.` output) runs on one of `names`
 * (null: on any event): a `hook.<friendly-name>.event` naming one of them, or a friendly name that is one.
 * `.enabled` is not honoured (a disabled hook still counts). null when the output does not parse or holds a
 * `hook.*` key git 2.56 does not document (asks).
 */
export function configHooksFire(output: string, names: ReadonlySet<string> | null): boolean | null {
  if (!output.endsWith('\0')) return null
  let fires = false
  for (const entry of output.slice(0, -1).split('\0')) {
    const cut = entry.indexOf('\n')
    const key = cut === -1 ? entry : entry.slice(0, cut)
    if (key === 'hook.jobs') continue
    const parts = /^hook\.(.+)\.(command|event|enabled|parallel|jobs)$/.exec(key)
    if (!parts) return null
    const [, friendly = '', variable] = parts
    if (cut === -1 && (variable === 'event' || variable === 'command')) return null
    const value = entry.slice(cut + 1).trim().toLowerCase()
    if (variable === 'event' && value !== '' && (names === null || names.has(value))) fires = true
    if (variable === 'command' && (names === null || names.has(friendly.toLowerCase()))) fires = true
  }
  return fires
}

// ---- Profile band and /profile (#1552). SSOT of the effects: docs/mods.md § Profiles. ----
export const PROFILES: readonly SoProfile[] = ['locker', 'ausgewogen', 'streng']
const PROFILE_TEXTS: Record<Lang, { effect: Record<SoProfile, string>; always: string; head: string; unchosen: string; change: string }> = {
  de: {
    effect: {
      locker: 'Regel-Fallen und Kollisionen nur Warnung.',
      ausgewogen: 'Regel-Fallen abgelehnt, Kollision fragt.',
      streng: 'Regel-Fallen und Kollisionen abgelehnt.',
    },
    always: 'Auf jedem Profil: Secrets ausgeben wird abgelehnt, Außenwirkung wird zweimal bestätigt (interaktiv).',
    head: 'Profil', unchosen: ' (Vorgabe, noch nicht gewählt)',
    change: `Wechseln: im Band über dem Prompt (${PROFILES.join(', ')}) oder in /config, Eintrag strictness von so-hud.`,
  },
  en: {
    effect: {
      locker: 'Rule traps and collisions only warn.',
      ausgewogen: 'Rule traps are refused, a collision asks.',
      streng: 'Rule traps and collisions are refused.',
    },
    always: 'On every profile: printing secrets is refused, outward actions are confirmed twice (interactive).',
    head: 'Profile', unchosen: ' (default, not chosen yet)',
    change: `Change it in the band above the prompt (${PROFILES.join(', ')}) or in /config, entry strictness of so-hud.`,
  },
}
/** Any value outside the three profiles falls back to the default `ausgewogen`, as the engine does for a stored value outside `options`. */
export function profileOf(value: unknown): SoProfile {
  return value === 'locker' || value === 'streng' ? value : 'ausgewogen'
}
/** The band's lines: the profile (marked when it is only the default), what it loosens or locks, what holds on every profile. */
export function profileLines(profile: SoProfile, chosen: boolean, language: Lang = 'de'): string[] {
  const t = PROFILE_TEXTS[language]
  return [`${t.head}: ${profile}${chosen ? '' : t.unchosen}`, t.effect[profile], t.always]
}
/** /profile's output: readable alone in `claude -p "/profile"`, where no band is drawn. */
export function profileText(profile: SoProfile, chosen: boolean, language: Lang = 'de'): string {
  return [...profileLines(profile, chosen, language), PROFILE_TEXTS[language].change].join('\n')
}
/** Whether settings hold an explicit strictness for this plugin under `pluginConfigs[<plugin>[@<marketplace>]].options`. */
export function holdsProfile(settings: unknown, plugin: string): boolean {
  const configs: unknown = (settings as { pluginConfigs?: unknown } | null)?.pluginConfigs
  if (!configs || typeof configs !== 'object') return false
  return Object.entries(configs).some(([key, entry]) => key.split('@')[0] === plugin
    && (PROFILES as readonly unknown[]).includes((entry as { options?: { strictness?: unknown } } | null)?.options?.strictness))
}

// ---- Texts of the gates, dialogs and toasts (GH#102) ----
type GateTexts = {
  stepOne: readonly [string, string]; stepTwo: readonly [string, string]
  command: string; folder: string; unresolved: string; unmeasured: string; outgoing: (to: string, count: number) => string
  approve: (labels: string) => string; approveOnce: (labels: string) => string; headerOutward: string; headerConfirm: string; headerCollision: string
  writeAnyway: (file: string) => string; refused: (labels: string) => string; notAsked: string; moved: string; expired: string
  headless: (labels: string) => string; again: string; noOneToAsk: (who: string) => string; collisionNotAsked: string
  suggest: (command: string) => string; aborted: string; withheld: string; unchecked: string; failed: string
  receiptFailed: string; redacted: (kinds: string) => string; errorRedacted: string; secretNote: (kinds: string) => string
  commandDescription: string; commandFailed: string; close: string; noRow: string; notSaved: (why: string) => string; writeFailed: string; saved: (profile: SoProfile) => string
}
export const gateTexts: Record<Lang, GateTexts> = {
  de: {
    stepOne: ['Weiter zur Bestätigung', 'Ablehnen'], stepTwo: ['Jetzt genau einmal ausführen', 'Ablehnen'],
    command: 'Befehl', folder: 'Ordner', unresolved: 'nicht auflösbar', unmeasured: 'Ausgehende Commits: nicht messbar',
    outgoing: (to, count) => `Ausgehende Commits nach ${to}: ${count === 0 ? 'keine' : count}`,
    approve: labels => `${labels} freigeben?`, approveOnce: labels => `${labels} jetzt genau einmal ausführen?`,
    headerOutward: 'Außenwirkung', headerConfirm: 'Bestätigen', headerCollision: 'Kollision',
    writeAnyway: file => `Trotzdem in ${file} schreiben?`,
    refused: labels => `[so-hud] Der Owner hat ${labels} abgelehnt; nichts ausgeführt. Denselben Aufruf nicht erneut versuchen.`,
    notAsked: '[so-hud] Die Rückfrage an den Owner ließ sich nicht stellen; nichts ausgeführt. Der Owner hat nicht entschieden; erneut versuchen, sobald gefragt werden kann.',
    moved: '[so-hud] Stand hat sich geändert; neu bestätigen. Nichts ausgeführt.',
    expired: '[so-hud] Bestätigung verfallen; nichts ausgeführt.',
    headless: labels => `[so-hud] ${labels} abgelehnt: kein Owner erreichbar (Lauf ohne Oberfläche, outwardHeadless: deny); nichts ausgeführt. Freigeben: denselben Schritt in einer Sitzung mit Oberfläche ausführen, oder in /config den Eintrag outwardHeadless von so-hud auf allow stellen.`,
    again: '[so-hud] Dieser Aufruf wurde bereits weitergereicht und läuft nicht erneut.',
    noOneToAsk: who => `[so-hud] Kollision mit ${who} und niemand zum Fragen da (kopfloser Lauf); nichts geschrieben.`,
    collisionNotAsked: '[so-hud] Die Rückfrage an den Owner ließ sich nicht stellen; nichts geschrieben. Der Owner hat nicht entschieden.',
    suggest: command => `Nichts geschrieben. Vorschlag: ${command} — dort weiterarbeiten.`,
    aborted: '[so-hud] Abgebrochen; nichts geschrieben. Nicht erneut versuchen, ohne den Owner zu fragen.',
    withheld: '[so-hud] Ausgabe zurückgehalten (Fehler im Schutz-Hook).',
    unchecked: '[so-hud] Schutz-Hook fehlgeschlagen; der Aufruf läuft ungeprüft (Profil locker).',
    failed: '[so-hud] Schutz-Hook fehlgeschlagen; der Aufruf läuft nicht.',
    receiptFailed: '[so-hud] Aktionsbeleg ließ sich nicht schreiben.',
    redacted: kinds => `[so-hud] Secret in der Ausgabe geschwärzt (${kinds}); rotieren.`,
    errorRedacted: '[so-hud] Fehlerausgabe enthielt ein Secret und ist geschwärzt:',
    secretNote: kinds => `[so-hud] Die Ausgabe enthielt ein Secret (${kinds}) und ist geschwärzt. Den Wert nicht erneut ausgeben; den Owner auf Rotation hinweisen.`,
    commandDescription: 'so-hud: Profil zeigen und wechseln (locker, ausgewogen, streng)',
    commandFailed: '[so-hud] /profile ließ sich nicht anlegen; Profil in /config wechseln.',
    close: 'Schließen', noRow: '[so-hud] Profil nicht gespeichert: /config hat keinen Eintrag strictness von so-hud.',
    notSaved: why => `[so-hud] Profil nicht gespeichert: ${why}`, writeFailed: '[so-hud] Profil nicht gespeichert (Fehler beim Schreiben).',
    saved: profile => `[so-hud] Profil ${profile} gespeichert (/config).`,
  },
  en: {
    stepOne: ['Continue to confirmation', 'Refuse'], stepTwo: ['Run exactly once now', 'Refuse'],
    command: 'Command', folder: 'Folder', unresolved: 'cannot be resolved', unmeasured: 'Outgoing commits: cannot be measured',
    outgoing: (to, count) => `Outgoing commits to ${to}: ${count === 0 ? 'none' : count}`,
    approve: labels => `Approve ${labels}?`, approveOnce: labels => `Run ${labels} exactly once now?`,
    headerOutward: 'Outward', headerConfirm: 'Confirm', headerCollision: 'Collision',
    writeAnyway: file => `Write to ${file} anyway?`,
    refused: labels => `[so-hud] The owner refused ${labels}; nothing ran. Do not try the same call again.`,
    notAsked: '[so-hud] The question to the owner could not be asked; nothing ran. The owner has not decided; try again once a question can be shown.',
    moved: '[so-hud] The facts changed; confirm again. Nothing ran.',
    expired: '[so-hud] The confirmation expired; nothing ran.',
    headless: labels => `[so-hud] ${labels} refused: no owner can be reached (run without a surface, outwardHeadless: deny); nothing ran. To allow it, run the same step in a session with a surface, or set the outwardHeadless entry of so-hud to allow in /config.`,
    again: '[so-hud] This call was already passed on and does not run again.',
    noOneToAsk: who => `[so-hud] Collision with ${who} and nobody to ask (headless run); nothing was written.`,
    collisionNotAsked: '[so-hud] The question to the owner could not be asked; nothing was written. The owner has not decided.',
    suggest: command => `Nothing was written. Suggestion: ${command} — and keep working there.`,
    aborted: '[so-hud] Aborted; nothing was written. Do not try again without asking the owner.',
    withheld: '[so-hud] Output withheld (the protection hook failed).',
    unchecked: '[so-hud] The protection hook failed; the call runs unchecked (profile locker).',
    failed: '[so-hud] The protection hook failed; the call does not run.',
    receiptFailed: '[so-hud] The action receipt could not be written.',
    redacted: kinds => `[so-hud] Secret redacted in the output (${kinds}); rotate it.`,
    errorRedacted: '[so-hud] The error output held a secret and is redacted:',
    secretNote: kinds => `[so-hud] The output held a secret (${kinds}) and is redacted. Do not print the value again; tell the owner to rotate it.`,
    commandDescription: 'so-hud: show and change the profile (locker, ausgewogen, streng)',
    commandFailed: '[so-hud] /profile could not be created; change the profile in /config.',
    close: 'Close', noRow: '[so-hud] Profile not saved: /config has no strictness entry of so-hud.',
    notSaved: why => `[so-hud] Profile not saved: ${why}`, writeFailed: '[so-hud] Profile not saved (write failed).',
    saved: profile => `[so-hud] Profile ${profile} saved (/config).`,
  },
}
