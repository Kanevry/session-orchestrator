// This shared validator has no imports. Pi can use the startup hook's UUID
// contract without loading the session ledger, lock or YAML parser.
/**
 * Regex for RFC 9562 UUID session IDs — ANY version 1–8, variant `10xx`.
 *
 * Matches: 8-4-4-4-12 hex digits, version nibble in [1-8], variant nibble in
 * {8,9,a,b}. Case-insensitive to accept both uppercase and lowercase hex.
 *
 * Why the version nibble is a RANGE and not the literal `4` (Kanevry#66 / #1091):
 * Claude Code mints UUIDv4 session ids, but Codex CLI mints UUIDv7. Pinning `4`
 * made `parseSessionId()` return `null` for every Codex session, so
 * `hooks/on-session-start.mjs` fell through to a freshly generated
 * `randomUUID()` and every later hook in that session missed the lock.
 *
 * The structure stays strict on purpose: the dash/length layout and the
 * variant nibble are what discriminate a real UUID from a 36-char lookalike,
 * so only the version nibble is widened. Version `0` (nil UUID) and `9`..`f`
 * (unassigned / max UUID) remain rejected — RFC 9562 defines 1–8.
 *
 * @type {RegExp}
 */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
