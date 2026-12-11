/**
 * quality-autonomy.mjs — resolver for the host-local `quality.autonomy`
 * preference of the housekeeping `quality-sweep` step (#2391).
 *
 * What the sweep may do with its findings:
 *   - `report`  — summary and event only, no issue, no fix;
 *   - `propose` — one issue per new finding (the default);
 *   - `act`     — like `propose`, and the SAFE class is fixed in the session.
 *
 * Host-local only, like `dispatcher.autonomy` (#679): there is deliberately
 * NO Session Config key. How far a session may act on its own is the
 * operator's posture on this machine, not a property of the repo, and a
 * committed key would let an agent that can edit the instruction file raise
 * its own autonomy.
 *
 * Imports nothing, so it stays safe on any import graph: the CALLER passes the
 * `loadOwnerConfig().config` object from `scripts/lib/owner-yaml.mjs`, the same
 * hand-off `resolveDispatcherAutonomy` uses.
 *
 * `quality:` is a registered optional owner.yaml section
 * (`OPTIONAL_OBJECT_SECTIONS`), so a valid value survives a whole-file discard
 * caused by ANOTHER section. NAMED CEILING (BV-004): when the owner.yaml value
 * itself is lost — the file is unparseable, the YAML parser is missing, or the
 * `quality:` section is malformed and dropped — `propose` applies, which is
 * WIDER than an intended `report`. `--show-autonomy` of the emitter prints the
 * loader's errors as warnings so that case is visible, not silent. REVISIT
 * TRIGGER: a run under `propose` that filed issues on a host meant to be
 * `report` — then fail closed to `report` on a loader error instead.
 *
 * @module scripts/lib/config/quality-autonomy
 */

/** The closed set of values, least autonomous first. */
export const QUALITY_AUTONOMY_VALUES = Object.freeze(['report', 'propose', 'act']);

/** Applies when neither the env var nor owner.yaml names a valid value. */
export const QUALITY_AUTONOMY_DEFAULT = 'propose';

/** Host-local env override, outranks owner.yaml. */
export const QUALITY_AUTONOMY_ENV = 'SO_QUALITY_AUTONOMY';

/**
 * Lowercase, trimmed enum value; `undefined` when unset or empty (fall through
 * silently), `null` when set to something outside the enum (fall through with
 * a warning).
 *
 * @param {unknown} value
 * @returns {string|null|undefined}
 */
function coerce(value) {
  if (value === undefined || value === null) return undefined;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '') return undefined;
  return QUALITY_AUTONOMY_VALUES.includes(normalized) ? normalized : null;
}

/**
 * Resolve the effective `quality.autonomy`.
 *
 * Precedence (highest first): env `SO_QUALITY_AUTONOMY` > owner.yaml
 * `quality.autonomy` > `propose`. An invalid value at a tier is named in
 * `warnings` and the next tier decides — exactly the fall-through of
 * `resolveDispatcherAutonomy`, plus the warning it lacks. Never throws.
 *
 * @param {{ env?: Record<string, string|undefined>, ownerConfig?: object|null }} [opts]
 * @returns {{ autonomy: 'report'|'propose'|'act', source: 'env'|'owner.yaml'|'default', warnings: string[] }}
 */
export function resolveQualityAutonomy({ env = process.env, ownerConfig } = {}) {
  const warnings = [];

  let rawEnv;
  try {
    rawEnv = env?.[QUALITY_AUTONOMY_ENV];
  } catch {
    rawEnv = undefined;
  }
  const envVal = coerce(rawEnv);
  if (typeof envVal === 'string') return { autonomy: envVal, source: 'env', warnings };
  if (envVal === null) {
    warnings.push(
      `${QUALITY_AUTONOMY_ENV}: unknown value ${JSON.stringify(String(rawEnv))} ignored (allowed: ${QUALITY_AUTONOMY_VALUES.join(', ')})`,
    );
  }

  let rawOwner;
  try {
    const section = ownerConfig?.quality;
    rawOwner = section !== null && typeof section === 'object' ? section.autonomy : undefined;
  } catch {
    rawOwner = undefined;
  }
  const ownerVal = coerce(rawOwner);
  if (typeof ownerVal === 'string') return { autonomy: ownerVal, source: 'owner.yaml', warnings };
  if (ownerVal === null) {
    warnings.push(
      `owner.yaml quality.autonomy: unknown value ${JSON.stringify(String(rawOwner))} ignored (allowed: ${QUALITY_AUTONOMY_VALUES.join(', ')})`,
    );
  }

  return { autonomy: QUALITY_AUTONOMY_DEFAULT, source: 'default', warnings };
}
