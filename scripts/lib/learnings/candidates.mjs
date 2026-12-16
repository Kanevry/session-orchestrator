/**
 * learnings/candidates.mjs — build the per-seed CANDIDATE POOL for
 * learning→learning duplicate/contradiction judgment (#1016).
 *
 * ## What this module is
 *
 * The cheap mechanical half of "which learnings might duplicate or contradict
 * this one?". It narrows N² pairs down to a small, bounded, per-seed shortlist.
 * A sibling module makes the actual duplicate/contradiction JUDGMENT on those
 * shortlists; `/evolve` wires the two together.
 *
 * ## What this module is NOT (deliberate boundary)
 *
 *   - **Not a verdict.** A pool member is a *maybe*, never a duplicate. Nothing
 *     here decides, merges, rewrites, or deletes a learning.
 *   - **Not a clustering pass.** No transitive closure, no union-find, no
 *     connected components — see accepted failure mode 2 below. Measured: even
 *     at K=3 the pool graph collapses into an 81-of-94 (86%) giant component,
 *     so "cluster the corpus" returns *the corpus*.
 *   - **Not a ranker of quality.** `confidence` is carried through as metadata
 *     and never scored on. Recency decay lives in `surface.mjs::effectiveScore`;
 *     that time axis stays out of here (the ONLY clock reading is the expiry
 *     gate, and it is injectable).
 *   - **Not a renderer.** No char budgets, no lines, no prompt text —
 *     `select.mjs` owns that shape for the other consumer.
 *
 * ## Import graph (acyclic by construction)
 *
 * `candidates.mjs → {affinity, kebab, io, schema}.mjs`, all of which are leaves
 * or import only `schema.mjs`. Deliberately NOT re-exported from the
 * `scripts/lib/learnings.mjs` barrel — `surface.mjs`, `affinity.mjs` and
 * `kebab.mjs` set that precedent: consumers import the leaf directly.
 *
 * ## The algorithm (measured, not preferred)
 *
 * A wave-1 discovery pass fixed every threshold below against a hand-labelled
 * ground-truth set. They are measured knees. Do not re-tune them from taste;
 * re-measure or leave them alone.
 *
 * **Measurement provenance (PSA-006).** Every corpus figure below is a SNAPSHOT,
 * not a standing fact — the corpus grows each session and records expire out of
 * it, which moves counts, IDF weights and therefore individual pair scores. All
 * figures marked `[m]` were re-measured **2026-08-13 @5d59e62** against
 * `.orchestrator/metrics/learnings.jsonl`: **100 records, 6 expired, 94 in the
 * scored pool, 4,371 pairs.** Figures marked `[gt]` are historical wave-1
 * measurements. The original labels were never persisted to the repo.
 *
 * The independent #1021 fixture at `tests/fixtures/learnings/candidate-floor-gt/`
 * records the blind labels for 47 records frozen on **2026-11-30 @85e53632**.
 * At FLOOR 0.085 and K=8, recall is 24/28 consensus, 8/11 majority and 32/39
 * combined. The maximum best-endpoint ranks are 6, 3 and 6, respectively.
 * The pool contains 160/1,081 unordered pairs, including 33/73 minority pairs.
 * Of the positives, the pool recovers 7/11 involving a German entry and
 * 25/28 involving only English entries. Before the language calibration
 * (Stage 2b, #2374) the same run gave 0/11 and 25/28 at 126/1,081 pairs;
 * after it and before the full German stoplist (#2394, measured 2026-12-11)
 * it gave 23/28, 7/11, 30/39, 5/11 German and 25/28 at 156/1,081 pairs.
 *
 * **Stage 0 — corpus prep (once per run).**
 *   1. Canonicalise producer dialects (`files` → `file_paths`) and type
 *      aliases (`gotcha` → `anti-pattern`): the caller reads through the
 *      existing funnel (`io.mjs::readLearnings` → `schema.mjs::normalizeLearning`),
 *      and the entry point re-applies {@link normalizeDialects} so raw
 *      in-memory records score the same shape.
 *   2. Drop expired records — they may neither seed a pool nor join one.
 *   3. Derive `learning_key` = `` `${type}/${kebab(title || subject)}` `` using
 *      the SHARED {@link kebab}. A divergent kebab does not produce an ugly
 *      slug, it forks the key space (see `kebab.mjs`).
 *   4. Exact-key pass FIRST: identical `learning_key`s are duplicates under the
 *      existing contract and are resolved before any scoring. This fires on
 *      nothing in today's corpus — kept because it is free and it is the rule
 *      that already governs this key space.
 *
 * **Stage 1 — tokenisation.** Lowercase `subject ∪ insight`, apply NFC, normalize German
 * spelling (ä/ö/ü/ß → ae/oe/ue/ss), then take runs of Unicode letters, marks
 * and numbers.
 * Keep tokens of length ≥3 and drop {@link STOPWORDS}.
 *
 *   - `evidence` is deliberately EXCLUDED: 64.4% of the vocabulary is already
 *     hapax `[m]` and `evidence` is dense with dates and one-off identifiers.
 *     (It may also legally be an array — `schema.mjs` documents this and does
 *     not coerce it.)
 *   - The **German half of the stoplist is mandatory, not optional.** 7 of 100
 *     records are German `[m]`, and the highest-scoring pair in the entire
 *     corpus is a German↔German pair whose score is inflated by shared function
 *     words: 0.3523 with the German stoplist DISABLED vs 0.2584 with it enabled
 *     `[m]` — a 27% reduction attributable to function words alone. Without the
 *     stoplist the score measures *language*, not content.
 *
 *     Scope note (re-measurement 2026-08-13): the stoplist SUPPRESSES that
 *     inflation but no longer DEMOTES the pair — it ranks first either way. The
 *     original text read "driven purely by shared function words"; at 0.2584
 *     post-stoplist, "purely" overstates what is measurable today. The
 *     mandatory-stoplist conclusion is unaffected.
 *
 * **Stage 2 — IDF-weighted Dice over all unordered pairs.**
 * ```
 * idf(w)    = log((N+1) / (df(w) + 0.5))            // df over the FILTERED corpus
 * base(i,j) = 2·Σ_{w∈Ti∩Tj} idf(w) / (Σ_{w∈Ti} idf(w) + Σ_{w∈Tj} idf(w))
 * score     = base + pathBoost(i,j)
 * ```
 * IDF-Dice rather than plain Jaccard because plain Jaccard has no usable tail
 * here: 74 pairs ≥0.10 vs 9 `[m]`, and with 47.4-token mean sets and 64.4%
 * hapax its p99 is 0.0805 `[m]`.
 *
 * `type` is **neither a filter nor a boost** — the counter-intuitive measured
 * result. Both strongest ground-truth links are CROSS-type (0.2127 and 0.1735
 * `[gt]`), and a type-equality gate drops ground-truth connectivity from 6/6 to
 * 4/6 `[gt]` while still retaining 27.9% of all pairs `[m]`. It rides along as
 * metadata only.
 *
 * **Stage 2b — language calibration (#2374).** A pair's class is the number of
 * German endpoints (0, 1, 2; {@link isGermanRecord}). Its `base` is scaled by
 * `q₀ / q_class`, where `q` is the {@link CANDIDATE_LANGUAGE_QUANTILE} (p75) of
 * the lexical base within the class, clamped to 1; the path boost is added
 * after the scaling. A class with fewer than {@link LANGUAGE_CALIBRATION_MIN_PAIRS}
 * pairs, or with a quantile of 0, keeps factor 1.
 *
 * What it is: no cross-language EVIDENCE. Shared tokens are still the only
 * signal; the calibration lowers the lexical bar for mixed pairs to the rank
 * an English pair needs. On the #1021 fixture the factors are 1 / 2.63 / 0.68
 * (q = 0.0547 / 0.0208 / 0.0805), so a mixed pair enters at a lexical base of
 * about 0.032 — below the 0.060 ceiling of failure mode 3. That ceiling exists
 * because a lower GLOBAL floor floods the pool; per class, the flood is bounded
 * by the class's own p75. On the fixture the pool gains 41 mixed pairs and
 * loses 4 English-only pairs (pushed out of a seed's top-K) and 7
 * German↔German pairs (factor 0.68); none of the 11 lost pairs is a positive.
 *
 * Measured on the fixture with the changed `buildCandidatePools`
 * (2026-12-09, base 86bbdfd5), positives with a German entry / English-only:
 *   - production floor 0.085: 5/11 and 25/28 at 156/1,081 pairs
 *     (before: 0/11 and 25/28 at 126);
 *   - matched pool, floor 0.093: 5/11 and 25/28 at 126/1,081 pairs;
 *     at 0.094 the fifth German pair drops out (4/11), so read it as 4 solid
 *     plus 1 marginal; the 5 pairs involve only 3 of the 9 German entries;
 *   - leave-one-entry-out (47 runs, each at the pool size of the uncalibrated
 *     run without that entry): German recall rose by at least 2 in every run
 *     and English recall never fell.
 * Of the measured quantiles, p0.5 is unusable (mixed median 0.000), and p0.75,
 * p0.9 and p0.95 give 4–5/11 with English unchanged. Scaling only the mixed
 * class gave 4/11 at the matched pool.
 *
 * CEILING: the German rule is both the feature and the evaluation split, and
 * it was tuned on n=11 positives; the floor stays 0.085 although the pool grew
 * from 126 to 156 pairs (more judge calls in `/evolve`). REVISIT when the #2375
 * holdout has frozen labels: measure this calibration there before changing
 * {@link CANDIDATE_FLOOR}, and drop it if German recall does not rise there.
 * Measured 2026-12-10 on that holdout (146 panel-decided positives, Owner-Klick
 * 18997; fixture README § Messung 2026-12-10) at 0.085/K8, main vs. this
 * calibration: pairs with a German endpoint 37/117 → 66/117 (German↔English
 * 11/74 → 44/74, German↔German 26/43 → 22/43), English↔English 24/29 → 21/29,
 * total 61/146 → 87/146, pool 354 → 602 of 5,670 pairs. 7 of the 8 lost pairs
 * fell beyond the top 8 (displaced by mixed pairs), 1 below the floor; at K=12
 * the calibration finds 94/146 (German↔German 25, English↔English 24), pool 750.
 * Two further limits, measured in review: without the German↔German factor
 * 0.68 (raising mixed pairs only) the matched pool holds 4/11, and that factor
 * pushes the one German↔German positive from 0.0825 to 0.0561; and the German
 * rule also fires on English words such as "die" or "DER-encoded", which then
 * get the mixed factor.
 *
 * **Stage 3 — per-seed pool.** `top-K by score, j ≠ i, score ≥ FLOOR`, with
 * K = {@link CANDIDATE_TOP_K} and FLOOR = {@link CANDIDATE_FLOOR}.
 *
 * ## Why each number
 *
 *   - **FLOOR 0.085** — chosen as the last threshold at which the ground-truth
 *     arc stays connected: at 0.090 the `EXIT0~TOCONTAIN` bridge (0.0882 `[gt]`)
 *     snaps and the arc splits. Retains 152/4,371 = 3.48% of pairs `[m]`
 *     (originally 172/4,950 = 3.47% — the RATIO is stable, both terms are not).
 *
 *     ⚠ **This justification did not reproduce on 2026-08-13 @5d59e62.** The
 *     0.0882 bridge score is not recoverable from today's corpus, and the pair
 *     that best matches the `EXIT0~TOCONTAIN` label by subject now scores
 *     0.0849 — *below* the 0.085 floor it is cited to justify. Expected in
 *     direction (11 recovered + 6 expired records moved every IDF weight), but
 *     it means the floor currently rests on an unverifiable premise. The
 *     constant stays at 0.085. The #1021 fixture above measures its current
 *     behavior. Re-deriving the threshold from that fixture is a separate
 *     decision.
 *   - **K 8** — historically, every ground-truth pair that matters ranked ≤4
 *     for at least one endpoint `[gt]`, so 8 was 2× headroom. The #1021
 *     fixture measures a best-endpoint rank of at most 6 among recovered
 *     positives (2026-11-30 @85e53632), i.e. 1.33× headroom.
 *   - **path boost 0.050** — strictly BELOW the floor, so a zero-token pair can
 *     never enter a pool on paths alone. Hard invariant, pinned by a test.
 *     Arithmetic, not measured: it cannot go stale.
 *   - **dir boost 0.025** — a 2-level directory prefix is an order of magnitude
 *     less selective than an exact path overlap (13.0×: 65 dir-only vs 5 exact
 *     pairs `[m]`; 11.5× when first measured), so it gets strictly less weight.
 *     The ordering is what the constant encodes; the exact multiple drifts with
 *     `file_paths` coverage.
 *
 * ## Accepted failure modes — each with its ceiling and revisit trigger
 *
 *   1. **~82% of the scored pool carries no usable `file_paths`** (81.9% of the
 *      94 active records; 83.0% of all 100 `[m]`), so the boost is identically 0
 *      for them. CEILING: the boost may only ever RAISE a score, never gate one
 *      — `PATH_BOOST_EXACT < CANDIDATE_FLOOR` is the mechanical form of that
 *      ceiling. REVISIT when `file_paths` coverage crosses 50%.
 *   2. **Non-transitivity is by design** — the ground-truth arc is recoverable
 *      only by chaining pools. CEILING: a consumer may walk at most
 *      {@link MAX_POOL_HOPS} hops from a seed; beyond that the reachable set
 *      approaches the giant component. REVISIT only with a fresh component-size
 *      measurement, never on intuition.
 *   3. **Clique recall is 33% (5 of 15) `[gt]` and will not improve by lowering
 *      the floor.** CEILING: never set `floor` below 0.060 — at 0.060 you retain
 *      11.85% of pairs `[m]` to gain exactly ONE more ground-truth pair `[gt]`,
 *      with connectivity unchanged. REVISIT if recall itself becomes the
 *      acceptance criterion, in which case the fix is a better signal, not a
 *      lower floor.
 *   4. **Two languages only (en/de).** A third language enters unstoplisted and
 *      the function-word collision of failure mode 3's German case returns.
 *      REVISIT when a non-en/de record lands in the corpus.
 *
 * ## Cost
 *
 * Single-digit milliseconds for the two pairwise passes at the current corpus
 * size — 7.7 ms / 1.77 µs per pair at N=94 `[m]`, against 13.1 ms / 2.65 µs at
 * N=100 when first measured; both figures predate the second pass (#2374).
 * Wall-clock is HARDWARE-dependent and the two runs are not comparable across
 * machines; the order of magnitude is the durable
 * claim, not the figure. O(N²) is the correct choice — the viability boundary is
 * ~N=2000, which at the observed ~2.3 learnings per learning-producing session
 * (100 records over 43 distinct `source_session` values `[m]`) is years away and
 * is additionally capped by the per-type TTL policy (`LEARNING_TTL_DAYS`).
 * CEILING: do NOT build an inverted index below that boundary; REVISIT at
 * N≈2000.
 *
 * ## Contract
 *
 *   1. **Never throws.** Hostile input yields {@link emptyPools}. This feeds an
 *      `/evolve` housekeeping path; a malformed corpus line must degrade to
 *      "no pools", never abort the run. (Same posture as `affinity()`,
 *      `surfaceTopN()` and `selectLearnings()`.)
 *   2. **Deterministic and clock-injectable.** Same records + same `now` → the
 *      same pools in the same order. Ties break by score DESC → `created_at`
 *      DESC → `id` ASC, mirroring `select.mjs`.
 *   3. **Symmetric scoring, asymmetric pools.** `score(i,j) === score(j,i)`, but
 *      `j ∈ pool(i)` does NOT imply `i ∈ pool(j)` — top-K is per seed.
 *   4. Every emitted `score` is finite and in `[0, 1 + PATH_BOOST_EXACT]`.
 *   5. Expired records never seed and never join a pool.
 *   6. Fields read: `subject`, `insight` (tokens), `file_paths[]` (+ legacy
 *      `files`, via the dialect normalizer), `type` + `title` (key + metadata),
 *      `title` + `subject` + `insight` (language class, Stage 2b),
 *      `expires_at` (the one gate), `created_at`/`id` (tie-breaks only).
 *      Deliberately NOT read: `confidence`, `evidence`, `scope`, `host_class`,
 *      `source_session`.
 */

import { tokenize } from './affinity.mjs';
import { learningKeyOf } from './kebab.mjs';
import { normalizeDialects } from './schema.mjs';

// ---------------------------------------------------------------------------
// Constants — measured knees (see module header). Exported so a consumer can
// cite them rather than restate them; overriding them is a re-measurement, not
// a preference.
// ---------------------------------------------------------------------------

/**
 * Minimum pair score for pool membership. Chosen as the last threshold at which
 * the ground-truth arc stays connected (the 0.0882 `EXIT0~TOCONTAIN` bridge sat
 * just above it). Retains 3.48% of all pairs (152/4,371, measured 2026-08-13
 * @5d59e62). See the module header § Why each number for the ⚠ note: the 0.0882
 * bridge no longer reproduces. The #1021 fixture establishes a reproducible
 * baseline at 0.085. Re-deriving the threshold is a separate decision.
 */
export const CANDIDATE_FLOOR = 0.085;

/** Per-seed pool cap. Historical `[gt]`: ranks ≤4, 2× headroom; #1021 fixture: max rank 6 (see module header § Why each number). */
export const CANDIDATE_TOP_K = 8;

/**
 * Boost for an exact `file_paths` overlap. STRICTLY BELOW {@link CANDIDATE_FLOOR}
 * on purpose: a pair with zero shared tokens can never enter a pool on paths
 * alone. This inequality is a hard invariant, not a coincidence — a test pins it.
 */
export const PATH_BOOST_EXACT = 0.05;

/** Boost for a shared 2-level directory prefix — an order of magnitude less selective (13.0× at 2026-08-13 @5d59e62), so half the weight. */
export const PATH_BOOST_DIR = 0.025;

/**
 * Quantile of the lexical score that calibrates the language classes (#2374).
 * Each class (0, 1 or 2 German endpoints) has its lexical `base` scaled by
 * `q(en↔en) / q(class)` at this quantile. 0.75 is the lowest of the measured
 * quantiles whose mixed-class value is non-zero on the #1021 fixture (the
 * median is 0.000 there: most mixed pairs share no token at all). See the
 * module header § Stage 2b for the measurement and its ceiling.
 */
export const CANDIDATE_LANGUAGE_QUANTILE = 0.75;

/**
 * Minimum number of pairs a language class (and the en↔en reference class)
 * needs before it is calibrated. Below it the factor is 1: a quantile over a
 * handful of pairs is that pair's own score, and scaling it to the reference
 * quantile would pull a single strong German↔German pair DOWN to the English
 * p75. 30 is the common rule-of-thumb sample size, not a measured knee.
 */
export const LANGUAGE_CALIBRATION_MIN_PAIRS = 30;

/**
 * Minimum number of German records (by {@link isGermanRecord}) in the pool before any
 * language class is calibrated. {@link LANGUAGE_CALIBRATION_MIN_PAIRS} counts pairs, and
 * from 31 records on ONE German record already yields 30 mixed pairs, so a single
 * English text with "die" in it calibrated the whole pool (review of !637, note 431479:
 * 0–7 pairs entered and 0–10 left the pool per run, factor 0.54–3.07). 5 is a judgment
 * value, not a measured knee; every measured pool clears it (#1021 fixture and the live
 * store 9 German records each, #2375 stack 1 27, stack 2 pool 49). REVISIT when a store
 * with 1–4 genuinely German records needs the calibration.
 */
export const LANGUAGE_CALIBRATION_MIN_GERMAN = 5;

/**
 * The German-entry rule frozen in the #1021 fixture README: an umlaut or ß, or
 * one of nine German function words, in `title`, `subject` or `insight`.
 * The same rule defines the fixture's evaluation split, so it is both the
 * feature and the yardstick (module header § Stage 2b).
 */
const GERMAN_MARKER = /[äöüß]|\b(?:der|die|das|und|nicht|wird|ein|eine|einen)\b/i;

/** How many leading directory segments define the directory-prefix boost. */
const DIR_PREFIX_SEGMENTS = 2;

/**
 * Documented ceiling for consumers (accepted failure mode 2): a pool graph walk
 * may chain at most this many hops from a seed. Beyond 2 the reachable set
 * approaches the giant component (81 of 94 scored records at K=3, measured
 * 2026-08-13 @5d59e62), i.e. "the corpus".
 */
export const MAX_POOL_HOPS = 2;

/** Token length floor — tokens shorter than this are dropped before stoplisting. */
const MIN_TOKEN_LENGTH = 3;

/** Cap on the reported `sharedTokens` — a diagnostic for the judge, not a payload. */
const SHARED_TOKEN_CAP = 8;

/**
 * English + German function words, dropped after tokenisation.
 *
 * {@link MIN_TOKEN_LENGTH} removes short words before stoplisting. Umlauts
 * in candidate tokens use ae/oe/ue, so "für" and "fuer" both match "fuer".
 *
 * The German half is load-bearing — see the module header. Adding a THIRD
 * language requires extending this set in the same commit (failure mode 4).
 *
 * Deliberately NOT `Object.freeze`d: freezing a Set seals its properties, not
 * its contents — `.add()` still works — so a freeze here would advertise a
 * guarantee it cannot keep. Treat it as read-only by convention.
 */
export const STOPWORDS = /** @type {ReadonlySet<string>} */ (
  new Set([
    // English (standard function-word list, ≥3 chars)
    'about', 'above', 'after', 'again', 'against', 'all', 'and', 'any', 'are',
    'because', 'been', 'before', 'being', 'below', 'between', 'both', 'but',
    'can', 'did', 'does', 'doing', 'down', 'during', 'each', 'few', 'for',
    'from', 'further', 'had', 'has', 'have', 'having', 'her', 'here', 'hers',
    'herself', 'him', 'himself', 'his', 'how', 'into', 'its', 'itself', 'just',
    'more', 'most', 'nor', 'not', 'off', 'once', 'only', 'other', 'our', 'ours',
    'ourselves', 'out', 'over', 'own', 'same', 'she', 'should', 'some', 'such',
    'than', 'that', 'the', 'their', 'theirs', 'them', 'themselves', 'then',
    'there', 'these', 'they', 'this', 'those', 'through', 'too', 'under',
    'until', 'very', 'was', 'were', 'what', 'when', 'where', 'which', 'while',
    'who', 'whom', 'why', 'will', 'with', 'you', 'your', 'yours', 'yourself',
    'yourselves',
    // German — mandatory half (see module header)
    'der', 'die', 'das', 'und', 'nicht', 'ist', 'ein', 'eine', 'einen', 'auf',
    'mit', 'von', 'dem', 'den', 'fuer', 'wird', 'werden', 'sich', 'aber',
    'nur', 'noch', 'schon', 'beim', 'durch',
    // German — the Snowball German stoplist (#2394,
    // https://snowballstem.org/algorithms/german/stop.txt), every entry
    // transliterated like the tokens (ä/ö/ü/ß → ae/oe/ue/ss) and kept when it
    // has ≥3 chars and is not listed above. NOT tuned on a fixture
    // (candidate-holdout-2 is the measuring corpus for #2375). Left out, as
    // content words in this corpus: `bin` (`.bin`, `node_modules/.bin`), `man`
    // (man page), `dir` (`state-dir`, `vault-dir`, `--prd-dir`).
    'alle', 'allem', 'allen', 'aller', 'alles', 'als', 'also', 'ander',
    'andere', 'anderem', 'anderen', 'anderer', 'anderes', 'anderm', 'andern',
    'anderr', 'anders', 'auch', 'aus', 'bei', 'bis', 'bist', 'damit', 'dann',
    'des', 'dass', 'derselbe', 'derselben', 'denselben', 'desselben',
    'demselben', 'dieselbe', 'dieselben', 'dasselbe', 'dazu', 'dein', 'deine',
    'deinem', 'deinen', 'deiner', 'deines', 'denn', 'derer', 'dessen', 'dich',
    'dies', 'diese', 'diesem', 'diesen', 'dieser', 'dieses', 'doch', 'dort',
    'einem', 'einer', 'eines', 'einig', 'einige', 'einigem', 'einigen',
    'einiger', 'einiges', 'einmal', 'ihn', 'ihm', 'etwas', 'euer', 'eure',
    'eurem', 'euren', 'eurer', 'eures', 'gegen', 'gewesen', 'hab', 'habe',
    'haben', 'hat', 'hatte', 'hatten', 'hier', 'hin', 'hinter', 'ich', 'mich',
    'mir', 'ihr', 'ihre', 'ihrem', 'ihren', 'ihrer', 'ihres', 'euch', 'indem',
    'ins', 'jede', 'jedem', 'jeden', 'jeder', 'jedes', 'jene', 'jenem', 'jenen',
    'jener', 'jenes', 'jetzt', 'kann', 'kein', 'keine', 'keinem', 'keinen',
    'keiner', 'keines', 'koennen', 'koennte', 'machen', 'manche', 'manchem',
    'manchen', 'mancher', 'manches', 'mein', 'meine', 'meinem', 'meinen',
    'meiner', 'meines', 'muss', 'musste', 'nach', 'nichts', 'nun', 'oder',
    'ohne', 'sehr', 'sein', 'seine', 'seinem', 'seinen', 'seiner', 'seines',
    'selbst', 'sie', 'ihnen', 'sind', 'solche', 'solchem', 'solchen', 'solcher',
    'solches', 'soll', 'sollte', 'sondern', 'sonst', 'ueber', 'uns', 'unse',
    'unsem', 'unsen', 'unser', 'unses', 'unter', 'viel', 'vom', 'vor',
    'waehrend', 'war', 'waren', 'warst', 'weg', 'weil', 'weiter', 'welche',
    'welchem', 'welchen', 'welcher', 'welches', 'wenn', 'werde', 'wie',
    'wieder', 'wir', 'wirst', 'wollen', 'wollte', 'wuerde', 'wuerden', 'zum',
    'zur', 'zwar', 'zwischen',
  ])
);

/**
 * @typedef {{record: object, key: string|null, score: number, base: number,
 *            boost: number, type: string|null, sharedTokens: string[]}} PoolCandidate
 *
 * @typedef {{seed: object, key: string|null, type: string|null,
 *            candidates: PoolCandidate[]}} CandidatePool
 *
 * @typedef {{key: string, kept: object, dropped: object[]}} DuplicateGroup
 *
 * @typedef {{pools: CandidatePool[], duplicates: DuplicateGroup[],
 *            stats: {input: number, expired: number, unkeyable: number,
 *                    duplicateGroups: number, duplicatesDropped: number,
 *                    scored: number, pairs: number, retained: number,
 *                    seedsWithPool: number,
 *                    languageFactors: [number, number, number]}}} CandidatePools
 */

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** True for a plain-ish object we may read properties off (not null, not array). */
function _isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Canonicalize a repo-relative path: trim, strip leading `./`, strip trailing
 * `/`. Case-SENSITIVE — Linux CI is the authority.
 *
 * Re-stated rather than imported: `affinity.mjs` keeps its equivalent private
 * and that module is frozen. The two must agree on canonical form; they are six
 * lines each and the shape is pinned by a test here.
 */
function _normalizePath(p) {
  if (typeof p !== 'string') return '';
  let s = p.trim();
  while (s.startsWith('./')) s = s.slice(2);
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/** Normalized, deduped, non-empty file paths of a record. Never throws. */
function _recordPaths(record) {
  const raw = Array.isArray(record?.file_paths)
    ? record.file_paths
    : Array.isArray(record?.files)
      ? record.files
      : [];
  const out = [];
  const seen = new Set();
  for (const p of raw) {
    const norm = _normalizePath(p);
    if (norm.length === 0 || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/**
 * The directory key of a path: up to {@link DIR_PREFIX_SEGMENTS} leading
 * DIRECTORY segments (the last segment is the filename and is dropped).
 *
 * `scripts/lib/learnings/candidates.mjs` → `scripts/lib`
 * `hooks/emit.mjs`                       → `hooks`      (only one dir level exists)
 * `README.md`                            → `''`         (no directory at all)
 *
 * A top-level file therefore has NO directory key and can never earn the
 * directory boost — right, because "both live at the repo root" is not evidence
 * of relatedness.
 */
function _dirKey(pathNorm) {
  const segs = pathNorm.split('/').filter(Boolean);
  if (segs.length < 2) return '';
  return segs.slice(0, Math.min(DIR_PREFIX_SEGMENTS, segs.length - 1)).join('/');
}

/** Date.parse or 0 — tie-break only, never a filter. */
function _createdMs(record) {
  const v = record?.created_at;
  if (typeof v !== 'string') return 0;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : 0;
}

/** Epoch ms from a Date | number | undefined clock option. */
function _resolveNowMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

/**
 * The expiry gate. Matches the repo's existing active-filter convention exactly
 * (`surface.mjs::surfaceTopN`, `select.mjs::_isActive`): a record whose
 * `expires_at` parses and is `<= now` is expired. An unparseable or absent
 * `expires_at` reads as not-expired.
 *
 * Deliberately NO confidence floor here — the other two consumers filter on
 * confidence because they INJECT into a prompt. This one only proposes pairs
 * for judgment, and a low-confidence record is exactly the kind that a
 * duplicate/contradiction pass should be allowed to look at.
 */
function _isExpired(record, nowMs) {
  if (typeof record.expires_at !== 'string') return false;
  const ms = Date.parse(record.expires_at);
  return Number.isFinite(ms) && ms <= nowMs;
}

/** Total order over pool candidates: score DESC → created_at DESC → id ASC. */
function _compareCandidates(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  const timeDiff = _createdMs(b.record) - _createdMs(a.record);
  if (timeDiff !== 0) return timeDiff;
  const aId = typeof a.record.id === 'string' ? a.record.id : '';
  const bId = typeof b.record.id === 'string' ? b.record.id : '';
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

/** Representative pick inside an exact-key group: created_at DESC → id ASC. */
function _compareRepresentatives(a, b) {
  const timeDiff = _createdMs(b) - _createdMs(a);
  if (timeDiff !== 0) return timeDiff;
  const aId = typeof a.id === 'string' ? a.id : '';
  const bId = typeof b.id === 'string' ? b.id : '';
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

/** Dialect-normalize one record, falling back to the raw shape on any quirk. */
function _canonical(record) {
  try {
    const out = normalizeDialects(record, { reserializeTimestamps: false });
    return _isRecord(out) ? out : record;
  } catch {
    // A dialect quirk must never abort a pooling run.
    return record;
  }
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/** The zero-value result. Built fresh per call — no shared singleton to mutate. */
export function emptyPools() {
  return {
    pools: [],
    duplicates: [],
    stats: {
      input: 0,
      expired: 0,
      unkeyable: 0,
      duplicateGroups: 0,
      duplicatesDropped: 0,
      scored: 0,
      pairs: 0,
      retained: 0,
      seedsWithPool: 0,
      // Diagnostic: the per-class factors the build applied, by German-endpoint count (#2374).
      languageFactors: [1, 1, 1],
    },
  };
}

/**
 * Logical identity of a learning: `` `${type}/${kebab(title || subject)}` ``.
 *
 * Returns `null` when either half is unusable (non-record input, blank
 * type/title/subject, or an all-symbol title that kebabs to '') — delegates to
 * the shared `kebab.mjs::learningKeyOf` (#1021) so the key space cannot fork
 * from the provenance checker's. An unkeyable record simply does not
 * participate in the exact-key pass. It still seeds and
 * joins pools: a missing title is not a reason to hide a learning from dedupe.
 *
 * @param {unknown} record
 * @returns {string|null}
 */
export function learningKey(record) {
  return learningKeyOf(record);
}

/**
 * True when a record counts as German under the #1021 fixture rule
 * ({@link GERMAN_MARKER} over `title`, `subject`, `insight`). Never throws.
 *
 * @param {unknown} record
 * @returns {boolean}
 */
export function isGermanRecord(record) {
  if (!_isRecord(record)) return false;
  const text = ['title', 'subject', 'insight']
    .map((field) => (typeof record[field] === 'string' ? record[field] : ''))
    .join(' ');
  return GERMAN_MARKER.test(text);
}

/**
 * Per-class factors for the lexical `base`, indexed by the number of German
 * endpoints of a pair (0, 1, 2). Class 0 is the reference and keeps factor 1.
 * A class is calibrated only when it and the reference class both have at least
 * {@link LANGUAGE_CALIBRATION_MIN_PAIRS} pairs and both quantiles are > 0;
 * otherwise its factor is 1. Never throws.
 *
 * @param {ArrayLike<number>} bases — lexical base per unordered pair
 * @param {ArrayLike<number>} classes — German-endpoint count per pair (0..2)
 * @returns {[number, number, number]}
 */
export function languageFactors(bases, classes) {
  if (!bases || !classes) return [1, 1, 1];
  const byClass = [[], [], []];
  for (let k = 0; k < bases.length; k++) {
    const c = classes[k];
    if (c === 0 || c === 1 || c === 2) byClass[c].push(bases[k]);
  }
  const q = byClass.map((scores) => {
    if (scores.length < LANGUAGE_CALIBRATION_MIN_PAIRS) return 0;
    scores.sort((a, b) => a - b);
    return scores[Math.min(scores.length - 1, Math.floor(CANDIDATE_LANGUAGE_QUANTILE * scores.length))];
  });
  const factor = (c) => (q[0] > 0 && q[c] > 0 ? q[0] / q[c] : 1);
  return [1, factor(1), factor(2)];
}

/**
 * Content tokens of one record: `subject ∪ insight`, minus {@link STOPWORDS}.
 *
 * Opts into German spelling normalization in the shared tokenizer. Equivalent
 * spellings count once per record when computing document frequency.
 *
 * @param {unknown} record
 * @returns {string[]} deduped tokens in first-appearance order
 */
export function candidateTokens(record) {
  if (!_isRecord(record)) return [];
  try {
    const out = [];
    const seen = new Set();
    for (const field of ['subject', 'insight']) {
      for (const t of tokenize(record[field], { minTokenLength: MIN_TOKEN_LENGTH, germanOrthography: true })) {
        if (STOPWORDS.has(t) || seen.has(t)) continue;
        seen.add(t);
        out.push(t);
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * File-path boost for one pair: exact overlap > shared 2-level directory prefix
 * > nothing. Returns 0 when either side declares no usable path.
 *
 * The returned value is strictly less than {@link CANDIDATE_FLOOR} by
 * construction, so it can only ever RAISE a score above the floor that token
 * overlap already carried — never create a link on its own (accepted failure
 * mode 1's ceiling).
 *
 * @param {unknown} aPaths — normalized or raw path list
 * @param {unknown} bPaths
 * @returns {number} 0 | PATH_BOOST_DIR | PATH_BOOST_EXACT
 */
export function pathBoost(aPaths, bPaths) {
  const a = Array.isArray(aPaths) ? aPaths.map(_normalizePath).filter(Boolean) : [];
  const b = Array.isArray(bPaths) ? bPaths.map(_normalizePath).filter(Boolean) : [];
  if (a.length === 0 || b.length === 0) return 0;

  const exactB = new Set(b);
  for (const p of a) if (exactB.has(p)) return PATH_BOOST_EXACT;

  const dirsB = new Set();
  for (const p of b) {
    const d = _dirKey(p);
    if (d) dirsB.add(d);
  }
  for (const p of a) {
    const d = _dirKey(p);
    if (d && dirsB.has(d)) return PATH_BOOST_DIR;
  }
  return 0;
}

/**
 * Build the per-seed candidate pools for a set of learnings.
 *
 * @param {unknown} records — learning records (already read from disk)
 * @param {object} [opts]
 * @param {Date|number} [opts.now] — injectable clock for the expiry gate
 * @param {number} [opts.topK=CANDIDATE_TOP_K] — per-seed cap
 * @param {number} [opts.floor=CANDIDATE_FLOOR] — minimum pair score
 * @returns {CandidatePools} pools (non-empty ones only, in input order), the
 *   exact-key duplicate groups, and the counters the thresholds are judged by.
 *
 * The `seed` / `record` values handed back are the DIALECT-NORMALIZED shape
 * (legacy `files` read as `file_paths`, aliased types canonicalized), not the
 * caller's object identity — match them by `id`/`key`, never by `===`.
 * A seed with no candidates emits no pool; absence IS the "nothing related"
 * signal, so no empty-pool placeholders are returned.
 */
export function buildCandidatePools(records, opts = {}) {
  try {
    if (!Array.isArray(records) || records.length === 0) return emptyPools();

    const o = _isRecord(opts) ? opts : {};
    const nowMs = _resolveNowMs(o.now);
    const topK = Number.isInteger(o.topK) && o.topK >= 0 ? o.topK : CANDIDATE_TOP_K;
    const floor =
      typeof o.floor === 'number' && Number.isFinite(o.floor) ? o.floor : CANDIDATE_FLOOR;

    const result = emptyPools();
    const stats = result.stats;
    stats.input = records.length;

    // --- Stage 0.1/0.2: canonicalize + expiry gate ---------------------------
    /** @type {object[]} */
    const active = [];
    // Identity-dedupe: the same object reference passed twice would otherwise
    // become a pair with itself (score 1.0) and pollute every counter.
    const seenRefs = new Set();
    for (const raw of records) {
      if (!_isRecord(raw)) continue;
      if (seenRefs.has(raw)) continue;
      seenRefs.add(raw);
      const record = _canonical(raw);
      if (!_isRecord(record)) continue;
      if (_isExpired(record, nowMs)) {
        stats.expired++;
        continue;
      }
      active.push(record);
    }

    // --- Stage 0.3/0.4: exact learning_key pass, BEFORE any scoring ----------
    /** @type {Map<string, object[]>} */
    const byKey = new Map();
    /** @type {object[]} */
    const unkeyed = [];
    const keyOf = new Map();
    for (const record of active) {
      const key = learningKey(record);
      keyOf.set(record, key);
      if (key === null) {
        stats.unkeyable++;
        unkeyed.push(record);
        continue;
      }
      const group = byKey.get(key);
      if (group) group.push(record);
      else byKey.set(key, [record]);
    }

    /** Survivors of the exact-key pass, in input order. */
    const kept = new Set(unkeyed);
    for (const [key, group] of byKey) {
      if (group.length === 1) {
        kept.add(group[0]);
        continue;
      }
      const ranked = [...group].sort(_compareRepresentatives);
      kept.add(ranked[0]);
      stats.duplicateGroups++;
      stats.duplicatesDropped += ranked.length - 1;
      result.duplicates.push({ key, kept: ranked[0], dropped: ranked.slice(1) });
    }
    const pool = active.filter((r) => kept.has(r));
    stats.scored = pool.length;
    if (pool.length < 2) return result;

    // --- Stage 1: tokenise ---------------------------------------------------
    const tokenSets = pool.map((r) => new Set(candidateTokens(r)));
    const paths = pool.map((r) => _recordPaths(r));

    // --- Stage 2: IDF over the FILTERED corpus -------------------------------
    const n = pool.length;
    /** @type {Map<string, number>} */
    const df = new Map();
    for (const set of tokenSets) {
      for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
    }
    /** @type {Map<string, number>} */
    const idf = new Map();
    for (const [t, count] of df) idf.set(t, Math.log((n + 1) / (count + 0.5)));

    const idfSums = tokenSets.map((set) => {
      let sum = 0;
      for (const t of set) sum += idf.get(t) ?? 0;
      return sum;
    });

    // --- Stage 2/3: two passes over all unordered pairs (Stage 2b, #2374) -----
    // O(N²) by design — 2.65 µs/pair measured, viable to ~N=2000. No inverted
    // index below that boundary (module header § Cost).
    /** @type {PoolCandidate[][]} */
    const perSeed = Array.from({ length: n }, () => []);

    /** Shared tokens of a pair, iterated over the smaller set (half the work). */
    const sharedOf = (i, j) => {
      const [small, large] =
        tokenSets[i].size <= tokenSets[j].size ? [tokenSets[i], tokenSets[j]] : [tokenSets[j], tokenSets[i]];
      const shared = [];
      for (const t of small) if (large.has(t)) shared.push(t);
      return shared;
    };

    // Pass 1: lexical base of every pair, and its language class (#2374).
    const german = pool.map(isGermanRecord);
    const pairCount = (n * (n - 1)) / 2;
    const lexical = new Float64Array(pairCount);
    const classes = new Uint8Array(pairCount);
    for (let i = 0, k = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++, k++) {
        let interIdf = 0;
        for (const t of sharedOf(i, j)) interIdf += idf.get(t) ?? 0;
        const denom = idfSums[i] + idfSums[j];
        lexical[k] = denom > 0 ? (2 * interIdf) / denom : 0;
        classes[k] = (german[i] ? 1 : 0) + (german[j] ? 1 : 0);
      }
    }
    const germanRecords = german.filter(Boolean).length;
    const factors =
      germanRecords >= LANGUAGE_CALIBRATION_MIN_GERMAN ? languageFactors(lexical, classes) : [1, 1, 1];
    stats.languageFactors = factors;

    // Pass 2: calibrated base + path boost, floor, per-seed candidates.
    for (let i = 0, k = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++, k++) {
        stats.pairs++;
        // Clamped to 1 so contract 4 (score ≤ 1 + PATH_BOOST_EXACT) holds.
        const base = Math.min(1, lexical[k] * factors[classes[k]]);
        const boost = pathBoost(paths[i], paths[j]);
        const score = base + boost;
        if (!Number.isFinite(score) || score < floor) continue;
        stats.retained++;

        // Diagnostic only — the strongest shared terms, so a downstream judge
        // can see WHY the pair surfaced. Deterministic: idf DESC, then alpha.
        const shared = sharedOf(i, j);
        shared.sort((a, b) => {
          const d = (idf.get(b) ?? 0) - (idf.get(a) ?? 0);
          return d !== 0 ? d : a < b ? -1 : a > b ? 1 : 0;
        });
        const sharedTokens = shared.slice(0, SHARED_TOKEN_CAP);

        perSeed[i].push({
          record: pool[j],
          key: keyOf.get(pool[j]) ?? null,
          score,
          base,
          boost,
          type: typeof pool[j].type === 'string' ? pool[j].type : null,
          sharedTokens,
        });
        perSeed[j].push({
          record: pool[i],
          key: keyOf.get(pool[i]) ?? null,
          score,
          base,
          boost,
          type: typeof pool[i].type === 'string' ? pool[i].type : null,
          sharedTokens,
        });
      }
    }

    // --- Stage 3: top-K per seed. No union, no closure (failure mode 2). -----
    for (let i = 0; i < n; i++) {
      if (perSeed[i].length === 0) continue;
      perSeed[i].sort(_compareCandidates);
      const candidates = perSeed[i].slice(0, topK);
      if (candidates.length === 0) continue;
      stats.seedsWithPool++;
      result.pools.push({
        seed: pool[i],
        key: keyOf.get(pool[i]) ?? null,
        type: typeof pool[i].type === 'string' ? pool[i].type : null,
        candidates,
      });
    }

    return result;
  } catch {
    // Contract point 1 — every reachable path above is already total; this is
    // the last-resort net for an exotic input shape (throwing getter, Proxy).
    return emptyPools();
  }
}
