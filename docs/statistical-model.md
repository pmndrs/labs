# Statistical model

## What counts as an observation

Timings taken in the same process share a heap and a compiler history. For each benchmark, Labs takes the median time from each fresh process and uses those medians as the observations for a comparison. With the default eight blocks, that gives eight observations for the baseline and eight for the candidate.

The first block runs until it reaches both the time budget and the minimum sample count. Later blocks repeat its batching mode, batch size, and sample count. Labs rotates between benchmarks so their observations span the session. The report uses the individual timing samples for histograms and p99.

## How a verdict is calculated

Saved runs must match on CPU model, architecture, and runtime. Labs skips a benchmark’s timing comparison if batching or GC observation differs between runs, or if there are too few blocks for the test to reach the configured significance level.

1. A two-sided Mann–Whitney U test compares the ranks of the two sets of block medians. With up to 50 blocks combined, Labs computes an exact permutation p-value that accounts for tied ranks. Larger comparisons use a normal approximation with tie and continuity corrections.
2. The Hodges–Lehmann estimator measures the size of the change. Labs divides each candidate median by each positive baseline median, takes the median of those ratios, and subtracts one. Positive values mean the candidate took longer.

For an eligible comparison, Labs reports faster or slower when `p ≤ alpha` and the absolute estimated change reaches `minDelta`. The defaults are 0.05 for both. An eligible comparison that misses either threshold is neutral.

When both runs have calibration readings for every block and their median calibration rates differ by more than 2%, Labs repeats the test after multiplying each block median by its calibration rate. If the verdict changes, Labs skips the timing comparison because clock speed could explain the difference.

## Reading the estimates

- **Δp50** shows the percentage change between the median baseline block and the median candidate block. It can differ from the pairwise estimate used for the verdict.
- **Δ CI** gives a rank-based confidence interval around the Hodges–Lehmann estimate, at 95% by default. Its endpoints use exact Mann–Whitney critical ranks for untied data. Ties can make the interval conservative.
- **Minimum detectable change** estimates how much change the run could resolve. For each version, Labs measures the relative spread of its block medians as `1.4826 × MAD / median`, where MAD is the median absolute deviation. It estimates resolution as `2.8 × spread × √(2 / blocks)` and reports the larger of the two estimates.

The resolution formula is a planning estimate based on 5% significance and 80% power for equal-sized groups. When the estimate exceeds `minDelta`, a neutral result is inconclusive at that scale. A large, consistent change can still earn a verdict. Each benchmark has its own p-value, without a suite-wide adjustment for multiple comparisons.
