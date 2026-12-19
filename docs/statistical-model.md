# Statistical model

## What counts as an observation

Timings taken in the same process share a heap and a compiler history. For each benchmark, Labs takes the median time from each fresh process and uses those medians as the observations for a comparison. With the default eight blocks, that gives eight observations for the baseline and eight for the candidate.

The first block runs until it reaches both the time budget and the minimum sample count. Later blocks repeat its batching mode, batch size, and sample count. Labs rotates between benchmarks so their observations span the session. The report uses the individual timing samples for histograms and p99.

## When timings settle

Clock-timed benchmarks share a warm-up budget of 500 ms per block by default. Labs uses up to one fifth to estimate the cost of a call. It then warms the sampling loop for at least 10,000 calls or until 80% of the budget has elapsed, whichever comes first. This gives nested functions time to optimize even after the benchmark entry reaches its highest compiler tier. An in-flight call or batch can finish past the deadline.

During warm-up the first block can switch between individual calls and batches, or resize a batch in either direction. If individual calls are too short for the clock, Labs estimates their cost from the total time across a group of calls. A slow call can fill a timing window on its own. When a batch leaves too little time for another window, Labs uses its duration to reduce the batch size or switch to individual calls. An explicit batching mode stays fixed. Once recording begins, every block follows the same plan.

Labs checks whether the median cost changes by more than 5% and the central ranges of two windows separate. A broad, repeatable distribution can settle. Warm-up compares the middle half of recent timings.

With at least 12 samples, Labs uses cumulative timing ranks to find the stretch that differs most from the rest of the block. Differences within 5% count as ties. Labs checks for separation between that stretch and the remaining samples, with at least five samples in each group. This can detect a slowdown or speedup even when the original speed returns.

The run JSON marks `steadyState` true only when all blocks settled, the clock could resolve the samples and no timing shift was detected. Otherwise the timings describe the observed run. No sample is removed or retried because of a warning.

## How a verdict is calculated

Saved runs must match on CPU model, architecture, and runtime. A timing comparison requires the same clock (CPU or GPU), batching mode and GC observation mode. Both runs need enough blocks to reach the configured significance level.

Every block on both sides must have a positive, finite median time. A sample can round to zero and still contribute to a positive median. If a block median is zero or invalid, Labs keeps the measurements, identifies the affected block and skips the relative comparison. With `--fail-on-slower`, a skipped comparison exits 2 unless another result already requires exit 1.

1. A two-sided Mann–Whitney U test compares the ranks of the two sets of block medians. With up to 50 blocks combined, Labs computes an exact permutation p-value that accounts for tied ranks. Larger comparisons use a normal approximation with tie and continuity corrections.
2. The Hodges–Lehmann estimator measures the size of the change. Labs divides each candidate median by each baseline median, takes the median of all those ratios, and subtracts one. Positive values mean the candidate took longer.

Labs reports faster or slower when `p ≤ alpha` and the estimated change is nonzero and reaches `minDelta` in magnitude. The defaults are 0.05 for both. Otherwise the result is neutral if the estimated resolution is fine enough to detect `minDelta`, and inconclusive if it is coarser.

When both runs have calibration readings for every block and their median calibration rates differ by more than 2%, Labs repeats the test after multiplying each block median by its calibration rate. If that changes the verdict, Labs reports both the original verdict and a warning with the adjusted result. Calibration can reveal a possible influence on timing. It cannot identify the cause.

## Reading the estimates

- **change** shows the same pairwise estimate in the terminal and JSON. The percentage between the two displayed medians can differ because it compares just two summary values.
- **Δ CI** gives a rank-based confidence interval around the Hodges–Lehmann estimate, at 95% by default. Its endpoints use exact Mann–Whitney critical ranks for untied data. Ties can make the interval conservative.
- **Minimum detectable change** estimates how much change the run could resolve. For each version, Labs measures the relative spread of its block medians as `1.4826 × MAD / median`, where MAD is the median absolute deviation. It estimates resolution as `2.8 × spread × √(2 / blocks)` and reports the larger of the two estimates.

The resolution formula is a planning estimate based on 5% significance and 80% power for equal-sized groups. A large, consistent change can still earn a verdict even when the estimated resolution exceeds `minDelta`. Each benchmark has its own p-value, without a suite-wide adjustment for multiple comparisons.
