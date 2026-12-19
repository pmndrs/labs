/**
 * Non-parametric benchmark sample comparison.
 * Mann-Whitney U test that is robust to GC-induced outliers and
 * non-normal distributions. No external dependencies.
 */

/** Median of values already sorted ascending. */
function sortedMedian(s: Float64Array): number {
  if (s.length === 0) return 0;
  const mid = s.length >> 1;
  if (s.length % 2 === 1) return s[mid];
  return s[mid - 1] + (s[mid] - s[mid - 1]) / 2;
}

/** Median absolute deviation around `m`, reusing `scratch` for the deviations. */
function deviationMedian(a: ArrayLike<number>, m: number, scratch: Float64Array): number {
  for (let i = 0; i < a.length; i++) scratch[i] = Math.abs(a[i] - m);
  return sortedMedian(scratch.sort());
}

export function median(a: number[]): number {
  return sortedMedian(Float64Array.from(a).sort());
}

/** Median absolute deviation, a robust spread metric paired with median. */
export function mad(a: number[]): number {
  if (a.length < 2) return 0;
  const sorted = Float64Array.from(a).sort();
  return deviationMedian(a, sortedMedian(sorted), sorted);
}

/** Largest combined sample size where the exact Mann-Whitney distribution is used. */
const MW_U_EXACT_MAX_TOTAL = 50;

/**
 * Exact two-sided Mann-Whitney p-value from the conditional permutation
 * distribution of the observed ranks. Doubled integer ranks keep tied
 * midranks exact, while treating equal-valued observations as distinct
 * assignments gives every allocation of group labels its proper weight.
 */
function exactMannWhitneyP(ranks: Float64Array, n1: number, observedRankSum: number): number {
  // Ranks arrive in ascending order, so the largest attainable sum takes the last n1.
  let maxRankSum = 0;
  for (let k = ranks.length - n1; k < ranks.length; k++) maxRankSum += Math.round(ranks[k] * 2);

  // counts[selected * width + sum] ways to pick `selected` ranks summing to `sum`
  const width = maxRankSum + 1;
  const counts = new Float64Array((n1 + 1) * width);
  counts[0] = 1;

  for (let k = 0; k < ranks.length; k++) {
    const rank = Math.round(ranks[k] * 2);
    for (let selected = Math.min(n1, k + 1); selected >= 1; selected--) {
      const row = selected * width;
      const previous = row - width;
      for (let sum = maxRankSum; sum >= rank; sum--) {
        counts[row + sum] += counts[previous + sum - rank];
      }
    }
  }

  const observed = Math.round(observedRankSum * 2);
  const last = n1 * width;
  let lower = 0;
  let upper = 0;
  let total = 0;
  for (let sum = 0; sum <= maxRankSum; sum++) {
    const count = counts[last + sum];
    total += count;
    if (sum <= observed) lower += count;
    if (sum >= observed) upper += count;
  }

  return total === 0 ? 1 : Math.min(1, (2 * Math.min(lower, upper)) / total);
}

/**
 * Mann-Whitney U test (two-tailed).
 * Ranks all combined samples and sums ranks for group A. Samples with at most
 * 50 values combined get the exact conditional permutation distribution,
 * including ties. Larger samples use the tie-corrected normal approximation.
 *
 * Returns { U, z, p } where p is the two-tailed p-value.
 */
export function mannWhitneyU(a: number[], b: number[]): { U: number; z: number; p: number } {
  const n1 = a.length;
  const n2 = b.length;
  if (n1 === 0 || n2 === 0) return { U: 0, z: 0, p: 1 };

  const total = n1 + n2;

  // Sort each group, then merge so every combined position knows its group.
  const sortedA = Float64Array.from(a).sort();
  const sortedB = Float64Array.from(b).sort();
  const values = new Float64Array(total);
  const fromA = new Uint8Array(total);
  for (let k = 0, i = 0, j = 0; k < total; k++) {
    if (j >= n2 || (i < n1 && sortedA[i] <= sortedB[j])) {
      values[k] = sortedA[i++];
      fromA[k] = 1;
    } else {
      values[k] = sortedB[j++];
    }
  }

  // Average ranks for ties
  let tieTerm = 0;
  let R1 = 0;
  const ranks = new Float64Array(total);
  let i = 0;
  while (i < total) {
    let j = i;
    while (j < total - 1 && values[j + 1] === values[i]) j++;
    const tieSize = j - i + 1;
    tieTerm += tieSize ** 3 - tieSize;
    const avgRank = (i + j) / 2 + 1; // 1-indexed
    for (let k = i; k <= j; k++) {
      ranks[k] = avgRank;
      if (fromA[k] === 1) R1 += avgRank;
    }
    i = j + 1;
  }

  const U1 = R1 - (n1 * (n1 + 1)) / 2;
  const mean = (n1 * n2) / 2;
  const variance = (n1 * n2 * (total + 1 - (total > 1 ? tieTerm / (total * (total - 1)) : 0))) / 12;
  const sd = Math.sqrt(Math.max(0, variance));
  const centered = U1 - mean;
  const continuityCorrected = Math.sign(centered) * Math.max(0, Math.abs(centered) - 0.5);
  const z = sd === 0 ? 0 : continuityCorrected / sd;

  if (total <= MW_U_EXACT_MAX_TOTAL) {
    return { U: U1, z, p: exactMannWhitneyP(ranks, n1, R1) };
  }

  // Two-tailed p-value via erfc: p = erfc(|z| / sqrt(2))
  const p = erfc(Math.abs(z) / Math.SQRT2);

  return { U: U1, z, p };
}

/** Complementary error function approximation (Abramowitz & Stegun 7.1.26). */
function erfc(x: number): number {
  if (x < 0) return 2 - erfc(-x);
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return poly * Math.exp(-(x * x));
}

/** Exact tie-free null distribution of the Mann-Whitney U statistic, P(U = u). */
function mannWhitneyNullDistribution(n1: number, n2: number): Float64Array {
  const width = n1 * n2 + 1;
  // table[m * width + u] = P(U = u) for m group-one values among m + n combined
  const table = new Float64Array((n1 + 1) * width);
  for (let m = 0; m <= n1; m++) table[m * width] = 1;

  // Rows update in place in ascending m. Row m reads its own previous value at
  // the same u and row m - 1, which already holds the current n.
  for (let n = 1; n <= n2; n++) {
    for (let m = 1; m <= n1; m++) {
      // Largest remaining value is from group one with probability m/(m+n),
      // contributing n to U, otherwise from group two contributing nothing
      const pm = m / (m + n);
      const row = m * width;
      const fromOne = row - width;
      for (let u = width - 1; u >= 0; u--) {
        table[row + u] = pm * (u >= n ? table[fromOne + u - n] : 0) + (1 - pm) * table[row + u];
      }
    }
  }

  return table.subarray(n1 * width);
}

/** Largest u with P(U ≤ u) ≤ alpha/2 under the exact null, or -1 if none. */
function mannWhitneyCriticalU(n1: number, n2: number, alpha: number): number {
  const dist = mannWhitneyNullDistribution(n1, n2);
  let cumulative = 0;
  let critical = -1;
  for (let u = 0; u < dist.length; u++) {
    cumulative += dist[u];
    if (cumulative <= alpha / 2 + 1e-12) critical = u;
    else break;
  }
  return critical;
}

/**
 * Hodges-Lehmann relative shift between two positive samples, with a
 * confidence interval from inverting the exact Mann-Whitney test: the
 * estimate is the median of all pairwise candidate/baseline ratios and the
 * interval endpoints are the ratios at the exact critical ranks. Critical
 * values assume no ties, so ties make the interval slightly conservative.
 *
 * Returns relative deltas (ratio − 1); positive means candidate is larger.
 */
function hodgesLehmannDelta(baseline: number[], candidate: number[], alpha: number) {
  const ratios = new Float64Array(candidate.length * baseline.length);
  let index = 0;
  for (const c of candidate) {
    for (const b of baseline) ratios[index++] = c / b;
  }
  ratios.sort();
  const critical = mannWhitneyCriticalU(baseline.length, candidate.length, alpha);
  return {
    hl: sortedMedian(ratios) - 1,
    ciLow: ratios[critical] - 1,
    ciHigh: ratios[ratios.length - 1 - critical] - 1,
  };
}

/** A zero sample is allowed. Every fresh process must resolve a positive median. */
export function timingProblem(medians: number[]): string | undefined {
  const index = medians.findIndex((value) => !Number.isFinite(value) || value <= 0);
  if (index < 0) return;
  const problem = medians[index] === 0 ? 'a zero' : 'an invalid';
  return `block ${index + 1} has ${problem} median. Relative change requires positive, finite times.`;
}

/**
 * Fraction of fresh-run median spread explained by calibration-rate
 * differences. Compares raw run medians with calibration-normalized medians.
 * A value of 1 means normalization removes all spread; 0 means it does not
 * help or makes the spread worse.
 */
export function calibrationExplainedFraction(medians: number[], calibrationRates: number[]): number {
  if (medians.length < 2 || medians.length !== calibrationRates.length) return 0;
  if (calibrationRates.some((rate) => !(rate > 0))) return 0;
  const time = relativeSpread(medians);
  if (time <= 0) return 0;
  const normalized = relativeSpread(medians.map((median, i) => median * calibrationRates[i]));
  return Math.max(0, Math.min(1, 1 - (normalized / time) ** 2));
}

/**
 * Robust relative spread: MAD scaled to a sigma equivalent, over the median.
 * Applied to block medians it captures process-to-process variation, and
 * applied to one block's samples it captures within-process noise.
 */
export function relativeSpread(values: number[]): number {
  if (values.length < 2) return 0;
  const sorted = Float64Array.from(values).sort();
  const m = sortedMedian(sorted);
  if (m <= 0) return 0;
  return (1.4826 * deviationMedian(values, m, sorted)) / m;
}

/**
 * Rough planning estimate of the smallest relative delta a comparison of two
 * runs with this fresh-run median spread could detect. The 2.8 constant is the
 * normal-theory factor for alpha 0.05 at 0.8 power comparing equal-size
 * means, while actual verdicts use a rank test on run medians, so treat
 * this as an order-of-magnitude guide, not a guarantee.
 */
export function minDetectableEffect(spread: number, freshRuns: number): number {
  if (freshRuns < 2 || spread <= 0) return 0;
  return 2.8 * spread * Math.sqrt(2 / freshRuns);
}

/**
 * A benchmark's comparison resolution: the smallest relative delta its
 * fresh-run median spread could plausibly detect. Derived from saved medians
 * on demand, so it always reflects the data and
 * whatever threshold the current config compares it against.
 */
export function comparisonResolution(medians: number[]): number {
  return minDetectableEffect(relativeSpread(medians), medians.length);
}

/** Smallest attainable two-sided exact Mann-Whitney p-value for two sample sizes. */
export function minMannWhitneyP(n1: number, n2: number): number {
  if (n1 < 1 || n2 < 1) return 1;
  const total = n1 + n2;
  const selected = Math.min(n1, n2);
  let logCombinations = 0;
  for (let i = 1; i <= selected; i++) {
    logCombinations += Math.log(total - selected + i) - Math.log(i);
  }
  return Math.min(1, 2 * Math.exp(-logCombinations));
}

export type Verdict = 'faster' | 'slower' | 'neutral' | 'inconclusive';

export interface ClassifyOptions {
  /** Mann-Whitney U two-tailed significance level. @default 0.05 */
  alpha?: number;
  /** Minimum |Hodges-Lehmann delta| to flag a verdict (practical significance). @default 0.05 */
  minDelta?: number;
}

export interface TimeEstimate {
  verdict: Verdict;
  p: number;
  d: number;
  hl: number;
  ciLow: number;
  ciHigh: number;
  comparisonResolution: number;
}

/** Use every block for the rank test, relative change and confidence interval. */
export function classify(
  baseline: number[],
  candidate: number[],
  opts: ClassifyOptions = {}
): TimeEstimate | { verdict: 'skipped'; reason: string } {
  const { alpha = 0.05, minDelta = 0.05 } = opts;
  const n = baseline.length;
  const m = candidate.length;
  if (n < 2 || m < 2) {
    return {
      verdict: 'skipped',
      reason: `insufficient block replication (baseline: ${n}, candidate: ${m}). Need at least two blocks per side.`,
    };
  }
  for (const [side, medians] of [
    ['baseline', baseline],
    ['candidate', candidate],
  ] as const) {
    const problem = timingProblem(medians);
    if (problem) return { verdict: 'skipped', reason: `${side} ${problem}` };
  }
  const minP = minMannWhitneyP(n, m);
  if (minP > alpha) {
    return {
      verdict: 'skipped',
      reason: `block counts cannot reach α=${alpha} (baseline: ${n}, candidate: ${m}, smallest attainable p=${minP.toPrecision(2)}). Add blocks.`,
    };
  }

  const { hl, ciLow, ciHigh } = hodgesLehmannDelta(baseline, candidate, alpha);
  if (!(Number.isFinite(ciLow) && ciLow <= hl && hl <= ciHigh && Number.isFinite(ciHigh))) {
    return {
      verdict: 'skipped',
      reason: 'Cannot resolve a finite relative change and confidence interval.',
    };
  }
  const { p, U } = mannWhitneyU(baseline, candidate);
  // Cliff's delta counts wins minus losses over the same pairs. Ties add half a win to U.
  const d = (2 * U - n * m) / (n * m);
  const resolution = Math.max(comparisonResolution(baseline), comparisonResolution(candidate));
  let verdict: Verdict = resolution > minDelta ? 'inconclusive' : 'neutral';
  if (p <= alpha && hl !== 0 && Math.abs(hl) >= minDelta) {
    verdict = hl > 0 ? 'slower' : 'faster';
  }
  return { verdict, p, d, hl, ciLow, ciHigh, comparisonResolution: resolution };
}
