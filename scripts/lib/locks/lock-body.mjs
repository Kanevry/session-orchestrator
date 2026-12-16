/**
 * locks/lock-body.mjs — shared leaf helpers for the short-lived lock protocols
 * (STATE.md write-lock + staging-fence commit-mutex) split out of
 * session-lock.mjs in #630 (A1 barrel-preserving split).
 *
 * Both state-md-lock.mjs and staging-fence-lock.mjs import `nowIso` and `delay`.
 * Keep this module independent of the session-lock barrel to avoid a cycle.
 */

/**
 * Return the current time as an ISO-8601 string.
 * @returns {string}
 */
export function nowIso() {
  return new Date().toISOString();
}

/**
 * Sleep helper for the acquire poll-loop. Promise-returning, so the loop is
 * async without blocking the event loop.
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse a lock-file body shared by the state-lock and staging-fence-lock.
 * Both locks use the same { pid, host, acquiredAt, holder } fields.
 * Returns null on any malformed input.
 *
 * @param {string} raw
 * @returns {{ pid: number, host: string, acquiredAt: string, holder: string }|null}
 */
export function parseLockBody(raw) {
  try {
    const obj = JSON.parse(raw);
    if (
      typeof obj === 'object' &&
      obj !== null &&
      typeof obj.pid === 'number' &&
      typeof obj.host === 'string' &&
      typeof obj.acquiredAt === 'string' &&
      typeof obj.holder === 'string'
    ) {
      return obj;
    }
    return null;
  } catch {
    return null;
  }
}
