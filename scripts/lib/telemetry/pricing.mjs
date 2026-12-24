/**
 * pricing.mjs — USD price table for token-bucket cost estimation (#1244, #1470).
 *
 * The subagent ledger records four token buckets per stop record
 * (`token_input_uncached`, `token_cache_read`, `token_cache_creation`,
 * `token_output`). Each bucket is billed at its OWN rate, so a cost estimate
 * that multiplies one blended rate by a single token total is wrong by up to
 * an order of magnitude on a cache-heavy run — which is the whole reason this
 * table exists rather than a single `$/token` constant.
 *
 * ## Every rate is a documented figure
 *
 * All five rates of every row are first-party Anthropic API list prices, read
 * off the price page each row names in `source_url` on the date
 * `PRICING_TABLE_DATE` carries — that constant is the SSOT, never a second date
 * repeated in this prose. Nothing here is multiplied out. Five rates per row
 * since #2436: the page lists the 1-hour cache write in its own column, and
 * `cache_creation_1h` is read off that column, not computed as 2× input. `cache_read` in
 * particular is never derived from `input`: the ratio is not a constant (Opus
 * 5.5 reads at 0.05× its input rate, Fable 5.1 at 0.025×, Fable 5 at 0.1×), so
 * a multiplier would misprice exactly the cache-heavy runs this table exists
 * for. Each row carries its own provenance fields, so a consumer quoting a
 * dollar figure can cite where it came from without reading this file.
 *
 * `verified: false` would mark a PLACEHOLDER row — a best-effort stand-in,
 * never a quoted price. No current row carries it; a consumer publishing a
 * dollar figure must still surface the flag.
 *
 * ## Only exact ids resolve
 *
 * `priceFor()` accepts an exact table key or an explicit `MODEL_ALIASES` entry
 * and nothing else. Until #1470 it fell back to the longest table key an id
 * started with, which handed an unlisted generation the rates of its nearest
 * neighbour, marked verified.
 *
 * ## Series break (#1470, 2026-09-29)
 *
 * Session reports written before this fix priced records through that
 * fallback: `claude-opus-5-5` at `claude-opus-5` rates, `claude-sonnet-5-5` at
 * `claude-sonnet-5` rates (identical numbers, by coincidence rather than
 * evidence), and `claude-fable-5` / `claude-opus-4-8` not at all. Nothing
 * rewrites that history — the metrics ledgers are append-only. Measured
 * 2026-09-29: 0 of the 9 priced sessions.jsonl reports in this repo contained
 * such records (the first one reached subagents.jsonl after the last priced
 * report was written).
 *
 * ## Series break (#2436, 2026-12-17)
 *
 * Re-reading every row on 2026-12-17 found one rate that differs from the
 * page: `claude-sonnet-5-5` `cache_read` was 0.2 here, the page says 0.10
 * (footnote: 0.05× base input on Opus 5.5 and Sonnet 5.5). Session reports
 * written before this fix priced Sonnet 5.5 cache reads at twice the page
 * rate; nothing rewrites them. Whether the page said 0.2 on 2026-09-29 is not
 * measurable today, so no cause is claimed. `claude-fable-5-2` was added the
 * same day. `claude-haiku-5-5` deliberately has NO row: the page prices it per
 * request by prompt length (up to / over 100,000 tokens, a factor of 5), and the
 * ledger only holds per-agent sums, so one flat row would not be a documented
 * figure — it stays null until a per-turn tier split exists (#2494).
 *
 * ## Prompt-length tiers (#2494, 2026-12-17)
 *
 * Each Haiku 5.5 turn uses one rate row for all five buckets, including
 * output. Uncached input plus cache reads and writes selects the row up to
 * and including 100,000 tokens or the row above it. Records without tiered
 * parts stay null. An unknown tier never defaults to the cheaper row.
 *
 * ## Opus 5.6 and Sonnet 5.6 (#2552, 2026-12-22)
 *
 * Both rows were added and every other row, both Haiku 5.5 tiers included, was
 * re-read against the page that day; no rate had changed. Reports written
 * before the rows existed are not rewritten (the ledgers are append-only).
 *
 * ## Null means unknown price, never zero
 *
 * `priceFor()` and `costUsd()` return `null` for a model this table does not
 * know. `null` is an honest absence — the same discipline the token rollup
 * applies to `total_token_input`. Coercing it to `0` fabricates a free run and
 * is the single most damaging misreading of this module.
 *
 * All rates are USD per MILLION tokens.
 *
 * @module telemetry/pricing
 */

/**
 * The date the rates in PRICING_TABLE were read off the price page. Every row's
 * `checked_at` equals it. Any consumer quoting a dollar figure should quote this
 * date beside it — a price without its measurement date ages silently.
 * @type {string}
 */
export const PRICING_TABLE_DATE = '2026-12-22';

/**
 * What a dollar figure computed from this table IS (#1470 Pkt 4): the API
 * list-price equivalent of the metered tokens — never a payment. Subscription
 * quota, purchased credits and what was actually billed are not visible to
 * this module, so a consumer must not present the figure as any of them.
 * Written beside every persisted cost as `cost_basis`; the session validator's
 * `COST_BASES` must contain it (pinned by tests/scripts/emit-session.test.mjs).
 * @type {'api-list-equivalent'}
 */
export const COST_BASIS = 'api-list-equivalent';

/**
 * @typedef {Object} PricingRow
 * @property {number} input           - USD per 1M uncached prompt tokens.
 * @property {number} cache_read      - USD per 1M tokens served from the prompt cache.
 * @property {number} cache_creation  - USD per 1M tokens written to the 5-minute prompt cache
 *   (the `cache_write_ttl` rate).
 * @property {number} cache_creation_1h - USD per 1M tokens written to the 1-hour prompt
 *   cache, read off the page's own column (#2436).
 * @property {number} output          - USD per 1M completion tokens.
 * @property {boolean} verified       - false ⇒ the row is a labelled placeholder, not a quoted price.
 * @property {'documented'|'derived-multiplier'} cache_source - provenance of the three cache rates.
 *   Every current row is 'documented'; 'derived-multiplier' is kept for a future row whose cache
 *   rates are multiplied out and must say so.
 * @property {string} source_url      - the page all five rates were read from.
 * @property {string} checked_at      - ISO date the rates were read; equals PRICING_TABLE_DATE.
 * @property {'anthropic'} provider
 * @property {'5m'} cache_write_ttl   - which cache-write rate `cache_creation` is; the 1-hour
 *   rate is the separate `cache_creation_1h`.
 * @property {string} unit            - 'USD per 1M tokens'.
 * @property {string} surface         - the billing surface and speed the rates apply to.
 * @property {'standard'} tier        - the service tier the rates apply to.
 */

/** Provenance shared by every current row — all read off one page on one date. */
const PROVENANCE = Object.freeze({
  verified: true,
  cache_source: 'documented',
  source_url: 'https://platform.claude.com/docs/en/about-claude/pricing',
  checked_at: PRICING_TABLE_DATE,
  provider: 'anthropic',
  cache_write_ttl: '5m',
  unit: 'USD per 1M tokens',
  surface: 'Claude API (first-party), standard speed',
  tier: 'standard',
});

/**
 * One frozen documented row: five USD rates plus the shared provenance. The
 * rates are spread last, so provenance can never overwrite a price.
 * @param {{input: number, cache_read: number, cache_creation: number,
 *   cache_creation_1h: number, output: number}} rates
 * @returns {PricingRow}
 */
function usd(rates) {
  return Object.freeze({ ...PROVENANCE, ...rates });
}

/** Prompt-length tiers stored on ledger parts, in ascending order (#2494). */
export const PROMPT_TIERS = Object.freeze(['up-to-100k', 'over-100k']);

/** Per-request thresholds and documented USD-per-million rates by exact model id. */
export const TIERED_PRICING = Object.freeze({
  'claude-haiku-5-5': Object.freeze({
    threshold_tokens: 100_000,
    tiers: Object.freeze({
      'up-to-100k': usd({ input: 0.10, cache_read: 0.01, cache_creation: 0.125, cache_creation_1h: 0.20, output: 0.50 }),
      'over-100k': usd({ input: 0.50, cache_read: 0.05, cache_creation: 0.625, cache_creation_1h: 1.0, output: 2.50 }),
    }),
  }),
});

/**
 * Select the tier for one request by exact model id, without aliases.
 * @param {string|null|undefined} model
 * @param {number} promptTokens Uncached input plus all cache reads and writes.
 * @returns {'up-to-100k'|'over-100k'|null} Null for an invalid count or a model without tiers.
 */
export function promptTierFor(model, promptTokens) {
  if (typeof model !== 'string' || !Number.isSafeInteger(promptTokens) || promptTokens < 0) return null;
  const id = model.trim();
  if (!Object.hasOwn(TIERED_PRICING, id)) return null;
  return promptTokens <= TIERED_PRICING[id].threshold_tokens ? 'up-to-100k' : 'over-100k';
}

/**
 * Flat per-model USD-per-million-token rates.
 * @type {Readonly<Record<string, PricingRow>>}
 */
export const PRICING_TABLE = Object.freeze({
  // 1-hour cache writes (#2436): `costUsd()` prices the `tokenCacheCreation1h` share at
  // `cache_creation_1h` and the rest of `tokenCacheCreation` at the 5-minute rate. A record
  // without the split (written before #2436, or a transcript whose usage blocks carry no
  // `usage.cache_creation` object) prices every write at the 5-minute rate, as before.
  // Measured 2026-09-29 over 803,788 assistant usage blocks in 10,745 subagent transcripts:
  // `usage.cache_creation.ephemeral_1h_input_tokens > 0` on 0 blocks; not re-measured since.
  //
  // Ceiling: list price only — fast mode, `inference_geo: "us"` (1.1×) and batch discounts are
  // not modelled. Measured 2026-09-29: `usage.speed` = "fast" on 0 of the 374,331 blocks that
  // carry the field; `inference_geo` = "not_available" on 803,479 and no other value seen.
  // Revisit when either field shows another value.
  //
  // Ceiling: a model absent from both tables prices as null, never at a neighbour's rate, so the
  // rollup reports `total_cost_usd: null` and `cost_records_priced < cost_records_total` — the
  // intended way missing evidence shows up. That ratio also drops below 1 for agents no row can
  // fix: a token-less record (transcript over the hook's size cap, without usage turns, or
  // unreadable), a record with a token-bearing turn that names no model (#1475), a started agent
  // whose stop found no transcript of its own, and an agent seen only in schema_version 1 records
  // (#1487 Pkt 1). The one complete list is the `session-token-rollup.mjs` module doc — the code
  // that decides; this comment and `emit-session.mjs` only point at it (#1498). Revisit when
  // an unpriced record names a model id absent from this table: add that model as its own
  // evidenced row, never as a family prefix or an alias to another generation.
  'claude-fable-5-2': usd({ input: 8.0, cache_read: 0.2, cache_creation: 10.0, cache_creation_1h: 16.0, output: 40.0 }),
  'claude-fable-5-1': usd({ input: 10.0, cache_read: 0.25, cache_creation: 12.5, cache_creation_1h: 20.0, output: 50.0 }),
  'claude-fable-5': usd({ input: 10.0, cache_read: 1.0, cache_creation: 12.5, cache_creation_1h: 20.0, output: 50.0 }),
  'claude-opus-5-6': usd({ input: 4.0, cache_read: 0.2, cache_creation: 5.0, cache_creation_1h: 8.0, output: 20.0 }),
  'claude-opus-5-5': usd({ input: 4.0, cache_read: 0.2, cache_creation: 5.0, cache_creation_1h: 8.0, output: 20.0 }),
  'claude-opus-5': usd({ input: 5.0, cache_read: 0.5, cache_creation: 6.25, cache_creation_1h: 10.0, output: 25.0 }),
  'claude-opus-4-8': usd({ input: 5.0, cache_read: 0.5, cache_creation: 6.25, cache_creation_1h: 10.0, output: 25.0 }),
  'claude-sonnet-5-6': usd({ input: 2.0, cache_read: 0.1, cache_creation: 2.5, cache_creation_1h: 4.0, output: 10.0 }),
  'claude-sonnet-5-5': usd({ input: 2.0, cache_read: 0.1, cache_creation: 2.5, cache_creation_1h: 4.0, output: 10.0 }),
  'claude-sonnet-5': usd({ input: 2.0, cache_read: 0.2, cache_creation: 2.5, cache_creation_1h: 4.0, output: 10.0 }),
  'claude-haiku-4-5': usd({ input: 1.0, cache_read: 0.1, cache_creation: 1.25, cache_creation_1h: 2.0, output: 5.0 }),
});

/**
 * Explicit aliases for model ids that appear in transcripts but are not the
 * canonical table key — a dated snapshot of the SAME model and the `[1m]`
 * context-window suffix the harness stamps on long-context sessions. An alias
 * never points at another generation.
 * @type {Readonly<Record<string, string>>}
 */
export const MODEL_ALIASES = Object.freeze({
  'claude-haiku-4-5-20251001': 'claude-haiku-4-5',
  'claude-opus-5[1m]': 'claude-opus-5',
  'claude-fable-5-1[1m]': 'claude-fable-5-1',
  'claude-sonnet-5[1m]': 'claude-sonnet-5',
});

/**
 * Look up the rate row for a model id.
 *
 * Resolution: exact `PRICING_TABLE` key → explicit `MODEL_ALIASES` entry → `null`,
 * after trimming surrounding whitespace.
 * Nothing else resolves — no prefix, no pattern, no family fallback — so
 * `claude-opus-5-20260401`, `claude-opus-5-99` and `claude-haiku-4-5-20251002` are
 * all UNKNOWN even though each starts with a table key.
 *
 * Why no prefix: from the 4.6 generation on, Anthropic ships dateless pinned
 * model ids (https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions,
 * retrieved 2026-09-29). The ids that extend a current table key are therefore
 * other generations, not snapshots of it — `claude-opus-5-5` extends
 * `claude-opus-5` — and a prefix match priced them at another generation's
 * rates, marked verified (#1470). A future generation gets its own evidenced
 * row, never a family prefix.
 *
 * @param {string|null|undefined} modelId
 * @returns {PricingRow|null} the row, or null when the model is UNKNOWN
 *   (never a zero-rate row — see the module header).
 */
export function priceFor(modelId) {
  if (typeof modelId !== 'string') return null;
  const id = modelId.trim();
  if (!id) return null;

  if (Object.hasOwn(PRICING_TABLE, id)) return PRICING_TABLE[id];

  if (Object.hasOwn(MODEL_ALIASES, id) && Object.hasOwn(PRICING_TABLE, MODEL_ALIASES[id])) {
    return PRICING_TABLE[MODEL_ALIASES[id]];
  }
  return null;
}

/**
 * Non-negative finite number within the exactly-representable integer range,
 * else 0. Absent is 0 — an absent bucket costs nothing; an unknown MODEL is what
 * yields null (in costUsd, not here).
 *
 * The `MAX_SAFE_INTEGER` ceiling is not pedantry: a corrupt bucket of `1e308`
 * is finite, so it passed the old guard and multiplied out to `Infinity`, which
 * `JSON.stringify` writes as `null` — the exact encoding this module reserves
 * for "unknown model". A token count above 2^53 is not a measurement.
 *
 * @param {unknown} n
 * @returns {number}
 */
function num(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER
    ? n
    : 0;
}

/**
 * Estimate the USD cost of one record or one model and prompt-tier part.
 *
 * Each bucket is multiplied by ITS OWN rate — depending on the row, a cache
 * read costs a tenth to a fortieth of an uncached prompt token, a 5-minute
 * cache write 1.25× and a 1-hour cache write 2× as much, so a blended rate is
 * not an approximation of this, it is a different number.
 *
 * `tokenCacheCreation` is ALL cache-write tokens; `tokenCacheCreation1h` is the
 * 1-hour share of it (#2436). The 1-hour share is priced at `cache_creation_1h`,
 * the remainder at the 5-minute `cache_creation`. An absent share is 0, so a
 * record without the split prices exactly as before #2436. A share larger than
 * the total is clamped to the total: the split can never add tokens.
 *
 * @param {object} opts
 * @param {string|null|undefined} opts.model            - model id from the transcript
 * @param {string|null} [opts.promptTier] - required for tiered models, absent for flat rates
 * @param {number|null|undefined} opts.tokenInputUncached
 * @param {number|null|undefined} opts.tokenCacheRead
 * @param {number|null|undefined} opts.tokenCacheCreation    - all cache-write tokens
 * @param {number|null|undefined} [opts.tokenCacheCreation1h] - the 1-hour share of them
 * @param {number|null|undefined} opts.tokenOutput
 * @returns {number|null} USD cost, or `null` for an unknown model, a missing
 *   required tier or a tier on a flat-rate model. **null means "unknown
 *   price", never 0.** A caller that coerces it to 0 reports a free run that
 *   was not free.
 */
export function costUsd({
  model,
  promptTier,
  tokenInputUncached,
  tokenCacheRead,
  tokenCacheCreation,
  tokenCacheCreation1h,
  tokenOutput,
} = {}) {
  const id = typeof model === 'string' ? model.trim() : '';
  let row;
  if (Object.hasOwn(TIERED_PRICING, id)) {
    if (!PROMPT_TIERS.includes(promptTier)) return null;
    row = TIERED_PRICING[id].tiers[promptTier];
  } else {
    if (promptTier !== undefined && promptTier !== null) return null;
    row = priceFor(model);
    if (row === null) return null;
  }
  const perToken = 1e-6;
  const creation = num(tokenCacheCreation);
  const creation1h = Math.min(num(tokenCacheCreation1h), creation);
  const cost =
    num(tokenInputUncached) * row.input * perToken +
    num(tokenCacheRead) * row.cache_read * perToken +
    (creation - creation1h) * row.cache_creation * perToken +
    creation1h * row.cache_creation_1h * perToken +
    num(tokenOutput) * row.output * perToken;
  // Belt and braces beside `num()`'s ceiling: a non-finite total would serialise
  // as JSON `null` and be indistinguishable from "unknown model". Returning null
  // deliberately makes that reading TRUE rather than accidental.
  return Number.isFinite(cost) ? cost : null;
}
