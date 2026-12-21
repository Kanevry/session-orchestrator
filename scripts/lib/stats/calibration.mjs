// Compatibility for direct imports from 5.x. Remove only after the deprecation window.
const warnedFunctions = new Set();

function warnDeprecatedOnce(name) {
  if (warnedFunctions.has(name)) return;
  warnedFunctions.add(name);
  console.warn(`[session-orchestrator] ${name} is deprecated. Move this calculation into your project before the next major upgrade.`);
}

function finite(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
}

function integerAtLeast(value, minimum, name) {
  finite(value, name);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
  }
}

function positive(value, name) {
  finite(value, name);
  if (value <= 0) throw new RangeError(`${name} must be greater than 0`);
}

function probability(value, name) {
  finite(value, name);
  if (value < 0 || value > 1) throw new RangeError(`${name} must be in [0, 1]`);
}

function array(value, name) {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array`);
}

function unitInterval(value) {
  return Math.min(1, Math.max(0, value));
}

/**
 * Wilson score interval for a binomial proportion. With n=0 the interval is [0, 1] and p is NaN.
 * @param {number} successes Number of successes.
 * @param {number} n Number of trials.
 * @param {{z?: number}} [options] Positive normal critical value, defaulting to the 95% interval.
 * @returns {{lower: number, upper: number, p: number}}
 * @deprecated Move this calculation into your project before upgrading to the next major version.
 */
export function wilson(successes, n, { z = 1.959964 } = {}) {
  warnDeprecatedOnce('wilson');
  integerAtLeast(successes, 0, 'successes');
  integerAtLeast(n, 0, 'n');
  positive(z, 'z');
  if (successes > n) throw new RangeError('successes must not exceed n');
  if (n === 0) return { lower: 0, upper: 1, p: NaN };

  const p = successes / n;
  const sqrtN = Math.sqrt(n);
  const scale = Math.hypot(sqrtN, z);
  const sampleWeight = sqrtN / scale;
  const zWeight = z / scale;
  const center = p * sampleWeight ** 2 + zWeight ** 2 / 2;
  const radius = zWeight * Math.hypot(Math.sqrt(p * (1 - p)) * sampleWeight, zWeight / 2);
  return { lower: unitInterval(center - radius), upper: unitInterval(center + radius), p };
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

function quantile(sorted, fraction) {
  const rank = fraction * (sorted.length - 1);
  const lower = Math.floor(rank);
  const weight = rank - lower;
  return (1 - weight) * sorted[lower] + weight * sorted[Math.ceil(rank)];
}

/**
 * Percentile bootstrap over whole groups, with linearly interpolated quantiles.
 * @template Group
 * @param {Group[]} groups Nonempty array of groups. Group contents are passed through intact.
 * @param {(groups: Group[]) => number} statFn Statistic of the group array. Must return finite numbers.
 * @param {{iterations?: number, seed?: number, alpha?: number}} [options]
 *   The seed defaults to 0 and uses the low 32 bits of a safe integer. Alpha must be in (0, 1).
 * @returns {{estimate: number, lower: number, upper: number}}
 * @deprecated Move this calculation into your project before upgrading to the next major version.
 */
export function clusterBootstrap(groups, statFn, { iterations = 2000, seed = 0, alpha = 0.05 } = {}) {
  warnDeprecatedOnce('clusterBootstrap');
  array(groups, 'groups');
  if (groups.length === 0) throw new RangeError('groups must not be empty');
  if (typeof statFn !== 'function') throw new TypeError('statFn must be a function');
  integerAtLeast(iterations, 1, 'iterations');
  if (!Number.isSafeInteger(seed)) throw new TypeError('seed must be a safe integer');
  probability(alpha, 'alpha');
  if (alpha === 0 || alpha === 1) throw new RangeError('alpha must be strictly between 0 and 1');

  const estimate = statFn(groups.slice());
  finite(estimate, 'statFn estimate');
  const random = mulberry32(seed);
  const draws = [];
  for (let iteration = 0; iteration < iterations; iteration++) {
    const sample = Array.from({ length: groups.length }, () => groups[Math.floor(random() * groups.length)]);
    const statistic = statFn(sample);
    finite(statistic, 'statFn bootstrap result');
    draws.push(statistic);
  }
  draws.sort((a, b) => a - b);
  return { estimate, lower: quantile(draws, alpha / 2), upper: quantile(draws, 1 - alpha / 2) };
}

/**
 * Binary confusion counts, class rates, raw agreement, and Cohen's kappa.
 * A rate with a zero denominator is NaN, as is kappa when chance agreement is 1.
 * @param {{truth: boolean, pred: boolean}[]} pairs
 * @returns {{tp: number, fp: number, tn: number, fn: number, tpr: number, tnr: number, agreement: number, kappa: number}}
 * @deprecated Move this calculation into your project before upgrading to the next major version.
 */
export function confusion(pairs) {
  warnDeprecatedOnce('confusion');
  array(pairs, 'pairs');
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const [index, pair] of pairs.entries()) {
    if (typeof pair?.truth !== 'boolean' || typeof pair.pred !== 'boolean') {
      throw new TypeError(`pairs[${index}] must have boolean truth and pred fields`);
    }
    if (pair.truth && pair.pred) tp++;
    else if (pair.truth) fn++;
    else if (pair.pred) fp++;
    else tn++;
  }

  const n = pairs.length;
  const agreement = (tp + tn) / n;
  const expected = ((tp + fn) * (tp + fp) + (tn + fp) * (tn + fn)) / n ** 2;
  return { tp, fp, tn, fn, tpr: tp / (tp + fn), tnr: tn / (tn + fp), agreement, kappa: (agreement - expected) / (1 - expected) };
}

function validateForecasts(probs, outcomes) {
  array(probs, 'probs');
  array(outcomes, 'outcomes');
  if (probs.length !== outcomes.length) throw new RangeError('probs and outcomes must have equal lengths');
  for (const [index, prob] of probs.entries()) {
    probability(prob, `probs[${index}]`);
    const outcome = outcomes[index];
    if (typeof outcome !== 'boolean' && outcome !== 0 && outcome !== 1) {
      throw new TypeError(`outcomes[${index}] must be boolean or 0/1`);
    }
  }
}

/**
 * Mean squared error for binary probability forecasts. Empty input returns NaN.
 * @param {number[]} probs
 * @param {(boolean|0|1)[]} outcomes
 * @returns {number}
 * @deprecated Move this calculation into your project before upgrading to the next major version.
 */
export function brier(probs, outcomes) {
  warnDeprecatedOnce('brier');
  validateForecasts(probs, outcomes);
  return probs.reduce((sum, prob, index) => sum + (prob - Number(outcomes[index])) ** 2, 0) / probs.length;
}

/**
 * Expected calibration error over equal-width bins, weighted by bin counts.
 * Bins are left-closed and right-open, with 1 included in the last bin. Empty input returns NaN.
 * @param {number[]} probs
 * @param {(boolean|0|1)[]} outcomes
 * @param {{bins?: number}} [options]
 * @returns {number}
 * @deprecated Move this calculation into your project before upgrading to the next major version.
 */
export function ece(probs, outcomes, { bins = 10 } = {}) {
  warnDeprecatedOnce('ece');
  validateForecasts(probs, outcomes);
  integerAtLeast(bins, 1, 'bins');
  const binErrors = new Map();
  for (const [index, prob] of probs.entries()) {
    // Multiplication can round across an edge. Compare in probability space.
    const edge = Math.round(prob * bins);
    const bin = Math.min(bins - 1, prob < edge / bins ? edge - 1 : edge);
    binErrors.set(bin, (binErrors.get(bin) ?? 0) + prob - Number(outcomes[index]));
  }
  // The count cancels between the bin mean error and its weight.
  let total = 0;
  for (const error of binErrors.values()) total += Math.abs(error);
  return total / probs.length;
}

/**
 * Holm–Bonferroni adjusted p-values and step-down decisions in original input order.
 * @param {number[]} pValues
 * @param {number} [alpha=0.05]
 * @returns {{p: number, adjusted: number, reject: boolean}[]}
 * @deprecated Move this calculation into your project before upgrading to the next major version.
 */
export function holm(pValues, alpha = 0.05) {
  warnDeprecatedOnce('holm');
  array(pValues, 'pValues');
  probability(alpha, 'alpha');
  const sorted = Array.from(pValues, (p, index) => {
    probability(p, `pValues[${index}]`);
    return { p, index };
  }).sort((a, b) => a.p - b.p);
  const result = [];
  let adjusted = 0;
  for (const [rank, { p, index }] of sorted.entries()) {
    adjusted = Math.min(1, Math.max(adjusted, (sorted.length - rank) * p));
    result[index] = { p, adjusted, reject: adjusted <= alpha };
  }
  return result;
}

function logGamma(value) {
  // Lanczos approximation with g=7. The recurrence keeps arguments >= 1.
  if (value < 1) return logGamma(value + 1) - Math.log(value);
  const coefficients = [
    676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.6150291621406,
    12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
  ];
  const series = coefficients.reduce((sum, coefficient, i) => sum + coefficient / (value + i), 0.9999999999998099);
  const shifted = value + 6.5;
  return 0.5 * Math.log(2 * Math.PI) + (value - 0.5) * Math.log(shifted) - shifted + Math.log(series);
}

function logBeta(a, b) {
  return logGamma(a) + logGamma(b) - logGamma(a + b);
}

function nonzero(value) {
  // Protect the divisions in the modified Lentz algorithm.
  return Math.abs(value) >= 1e-30 ? value : Math.sign(value || 1) * 1e-30;
}

function betaFraction(x, a, b) {
  let c = 1;
  let d = 1 / nonzero(1 - ((a + b) / (a + 1)) * x);
  let fraction = d;
  for (let m = 1; m <= 10000; m++) {
    const even = 2 * m;
    const first = (m / (a + even - 1)) * ((b - m) / (a + even)) * x;
    d = 1 / nonzero(1 + first * d);
    c = nonzero(1 + first / c);
    fraction *= d * c;

    const second = -((a + m) / (a + even)) * ((a + b + m) / (a + even + 1)) * x;
    d = 1 / nonzero(1 + second * d);
    c = nonzero(1 + second / c);
    const delta = d * c;
    fraction *= delta;
    if (Math.abs(delta - 1) < 3e-14) return fraction;
  }
  throw new RangeError('incomplete beta continued fraction did not converge');
}

function logitCoordinates(t) {
  const normalizer = Math.log1p(Math.exp(-Math.abs(t)));
  return [Math.min(0, t) - normalizer, Math.min(0, -t) - normalizer];
}

function betaSurvival(logX, log1mX, a, b, normalization) {
  const logKernel = a * logX + b * log1mX - normalization;
  // Evaluate the continued fraction on the smaller-tail side of the convergence threshold.
  if (logX < Math.log((a + 1) / (a + b + 2))) {
    return unitInterval(-Math.expm1(logKernel + Math.log(betaFraction(Math.exp(logX), a, b) / a)));
  }
  return unitInterval(Math.exp(logKernel + Math.log(betaFraction(Math.exp(log1mX), b, a) / b)));
}

function simpson(width, left, middle, right) {
  return (width / 6) * (left + 4 * middle + right);
}

function integrate(fn, left, right, tolerance) {
  function refine(start, end, atStart, atMiddle, atEnd, coarse, budget, depth) {
    const middle = (start + end) / 2;
    const atLeftMid = fn((start + middle) / 2);
    const atRightMid = fn((middle + end) / 2);
    const leftArea = simpson(middle - start, atStart, atLeftMid, atMiddle);
    const rightArea = simpson(end - middle, atMiddle, atRightMid, atEnd);
    const error = leftArea + rightArea - coarse;
    if (Math.abs(error) <= 15 * budget || depth === 0) return leftArea + rightArea + error / 15;
    return refine(start, middle, atStart, atLeftMid, atMiddle, leftArea, budget / 2, depth - 1)
      + refine(middle, end, atMiddle, atRightMid, atEnd, rightArea, budget / 2, depth - 1);
  }
  const atLeft = fn(left);
  const atMiddle = fn((left + right) / 2);
  const atRight = fn(right);
  const coarse = simpson(right - left, atLeft, atMiddle, atRight);
  return refine(left, right, atLeft, atMiddle, atRight, coarse, tolerance, 24);
}

/**
 * Probability that an independent Beta(a1, b1) draw is below a Beta(a2, b2) draw.
 * Integrates the first density times the second survival function in logit coordinates.
 * CEILING (BV-004): built for panel-sized counts. Shapes around 1e6 take milliseconds;
 * around 1e8 a call takes over a minute, and beyond that the incomplete-beta continued
 * fraction gives up with a RangeError after 10,000 steps. Revisit if a caller needs
 * counts of that size (use a normal approximation there).
 * @param {number} a1 Positive first shape of X.
 * @param {number} b1 Positive second shape of X.
 * @param {number} a2 Positive first shape of Y.
 * @param {number} b2 Positive second shape of Y.
 * @returns {number}
 * @deprecated Move this calculation into your project before upgrading to the next major version.
 */
export function betaLessProb(a1, b1, a2, b2) {
  warnDeprecatedOnce('betaLessProb');
  positive(a1, 'a1');
  positive(b1, 'b1');
  positive(a2, 'a2');
  positive(b2, 'b2');

  const xNormalization = logBeta(a1, b1);
  const yNormalization = logBeta(a2, b2);
  const mode = Math.log(a1) - Math.log(b1);
  const yMode = Math.log(a2) - Math.log(b2);
  const curvatureScale = Math.sqrt(1 / a1 + 1 / b1);
  let area = 0;
  for (const direction of [-1, 1]) {
    // In logit space the tails decay with rates a1 and b1. Scale each
    // half by its tail length as well as the local width around the mode.
    const scale = curvatureScale + 1 / (direction < 0 ? a1 : b1);
    const yLocation = (yMode - mode) / (direction * scale);
    const knots = [0, 1, 2, 4, 8, 16, 32, 64];
    if (yLocation > 0 && yLocation < 64) knots.push(yLocation);
    knots.sort((a, b) => a - b);
    const integrand = (u) => {
      const [logX, log1mX] = logitCoordinates(mode + direction * scale * u);
      const density = Math.exp(a1 * logX + b1 * log1mX - xNormalization + Math.log(scale));
      return density * betaSurvival(logX, log1mX, a2, b2, yNormalization);
    };
    for (let i = 1; i < knots.length; i++) {
      area += integrate(integrand, knots[i - 1], knots[i], 1e-11);
    }
  }
  return unitInterval(area);
}
