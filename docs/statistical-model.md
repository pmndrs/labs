# Statistical model

## What counts as an observation

Timings taken in the same process share a heap and a compiler history. For each benchmark, Labs takes the median time from each fresh process and uses those medians as the observations for a comparison. With the default eight blocks, that gives eight observations for the baseline and eight for the candidate.

The first block runs until it reaches both the time budget and the minimum sample count. Later blocks repeat its batching mode, batch size, and sample count. Labs rotates between benchmarks so their observations span the session. The report uses the individual timing samples for histograms and p99.

## When timings settle

Labs warms the sampling loop so nested functions can optimize. The first block adjusts automatic batching as timings settle. If warm-up times out (500 ms per block by default), Labs finishes the current call or batch and records with a warning.

A timing shift requires medians more than 5% apart and nonoverlapping central ranges. Warm-up compares recent windows. With at least 12 recorded samples, Labs uses cumulative ranks to compare the most distinct stretch with the rest of the block, requiring at least five samples per group.

Labs reports `steadyState` only when every block settles, the clock can resolve the timings and no shift is detected. Labs keeps every sample.

## How a verdict is calculated

Runs must match on CPU model, architecture, runtime, clock (CPU or GPU), batching mode and GC observation. They need enough blocks to reach `alpha`. Individual samples can be zero, but every block median must be positive and finite. Otherwise Labs identifies the affected block and skips the comparison.

1. A two-sided Mann–Whitney U test compares all block medians. For up to 50 blocks total, Labs uses an exact permutation test that accounts for ties. Larger comparisons use a normal approximation with tie and continuity corrections.
2. The Hodges–Lehmann estimate is the median of all candidate-to-baseline block ratios minus one. Positive values mean slower.

A speed verdict requires `p ≤ alpha` and a nonzero change of at least `minDelta` in magnitude. Both default to 0.05. Otherwise the verdict is **neutral**, or **inconclusive** if the minimum detectable change exceeds `minDelta`.

With complete calibration data and median rates more than 2% apart, Labs retests after multiplying each block median by its calibration rate. If the verdict changes, Labs keeps the original and reports the adjusted verdict as a warning.

## Reading the estimates

- **change** is the pairwise estimate used for the verdict. It can differ from the percentage change between the displayed medians.
- **Δ CI** gives a rank-based confidence interval around the Hodges–Lehmann estimate, at 95% by default. Its endpoints use exact Mann–Whitney critical ranks for untied data. Ties can make the interval conservative.
- **Minimum detectable change** estimates how much change the run could resolve. For each version, Labs measures the relative spread of its block medians as `1.4826 × MAD / median`, where MAD is the median absolute deviation. It estimates resolution as `2.8 × spread × √(2 / blocks)` and reports the larger of the two estimates.

The resolution formula is a planning estimate based on 5% significance and 80% power for equal-sized groups. Each benchmark has its own p-value, without a suite-wide adjustment for multiple comparisons.
