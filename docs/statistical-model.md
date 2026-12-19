# Statistical model

## What counts as an observation

Timings taken in the same process share a heap and a compiler history. For each benchmark, Labs takes the median time from each fresh process and uses those medians as the observations for a comparison. With the default eight blocks, that gives eight observations for the baseline and eight for the candidate.

The first block runs until it reaches both the time budget and the minimum sample count. Later blocks repeat its batching mode, batch size, and sample count. Labs rotates between benchmarks so their observations span the session. The report uses the individual timing samples for histograms and p99.

## When timings settle

Labs warms the sampling loop so nested functions can optimize. The first block adjusts automatic batching as timings settle. If warm-up times out (500 ms per block by default), Labs finishes the current call or batch and records with a warning.

A timing shift requires medians more than 5% apart and nonoverlapping central ranges. Warm-up compares recent windows. With at least 12 recorded samples, Labs uses cumulative ranks to compare the most distinct stretch with the rest of the block, requiring at least five samples per group.

Labs reports `steadyState` only when every block settles, the clock can resolve the timings and no shift is detected. Labs keeps every sample.

## Comparison contract

- **Coverage** includes every case selected on either side. Labs matches cases by path relative to `benchDir`, group and expanded name.
- **Eligibility** requires one match per side with the same arguments, CPU model, architecture, runtime, clock, batching and GC observation. Frame replays also require matching settings, inputs and render sizes.
- **Outcome** counts worker and benchmark failures on either side, even when timings cannot be compared. Failures and changed outputs take priority over slowdowns, then incomplete comparisons, then passes. Warnings preserve valid verdicts.

Labs fingerprints arguments before setup and records the clock used for each measurement. Rerun older results if Labs cannot verify the path, arguments or timing source.

## Microbenchmark verdicts

Both sides need enough blocks to reach `alpha`. Individual samples can be zero, but every block median must be positive and finite. Otherwise Labs identifies the affected block and skips the comparison.

1. A two-sided Mann–Whitney U test compares all block medians. For up to 50 blocks total, Labs uses an exact permutation test that accounts for ties. Larger comparisons use a normal approximation with tie and continuity corrections.
2. The Hodges–Lehmann estimate is the median of all candidate-to-baseline block ratios minus one. Positive values mean slower.

A speed verdict requires `p ≤ alpha` and a nonzero change of at least `minDelta` in magnitude. Both default to 0.05. Otherwise the verdict is **neutral**, or **inconclusive** if the minimum detectable change exceeds `minDelta`.

With complete calibration data and median rates more than 2% apart, Labs retests after multiplying each block median by its calibration rate. If the verdict changes, Labs keeps the original and reports the adjusted verdict as a warning.

## Reading the estimates

- **change** is the pairwise estimate used for the verdict. It can differ from the percentage change between the displayed medians.
- **Δ CI** gives a rank-based confidence interval around the Hodges–Lehmann estimate, at 95% by default. Its endpoints use exact Mann–Whitney critical ranks for untied data. Ties can make the interval conservative.
- **Minimum detectable change** estimates how much change the run could resolve. For each version, Labs measures the relative spread of its block medians as `1.4826 × MAD / median`, where MAD is the median absolute deviation. It estimates resolution as `2.8 × spread × √(2 / blocks)` and reports the larger of the two estimates.

The resolution formula is a planning estimate based on 5% significance and 80% power for equal-sized groups. Each benchmark has its own p-value, without a suite-wide adjustment for multiple comparisons.

## Frame replays

Live runs probe idle callbacks before setup. A browser target must divide the callback rate evenly, allowing up to 0.5% error capped at 0.49 Hz. Labs retries an unsupported target once. Explicit targets accumulate elapsed time between callbacks. Each callback runs at most one fixed step, so stalls remain visible without skipping inputs or adding catch-up frames.

`--against` compares CPU calibration within pairs. Independent runs use the range across replays of the same case. Drift above 5% flags instability and preserves the verdict.

One fresh scene contributes one observation. CPU (`work`) and GPU use the replay median. Frame time (`interval`) uses elapsed time divided by the number of frames. Stutter sums the time above one target period for each gap of at least 1.5 periods. At 60 Hz this counts gaps of 25 ms or longer. Zero stutter requires measurable elapsed time in every replay. A long gap does not establish a dropped image or its cause.

Choose the metric before running. The terminal tests each metric separately on the same replays. Only the configured metric determines the reported outcome, JSON and CI exit code.

The estimate is the difference in mean observations. Labs tests its absolute value by swapping labels within randomized pairs or reassigning labels across independent runs. It enumerates up to 65,536 assignments, then uses 65,535 reproducible random assignments plus the observed one.

The margin is `minDelta` times the baseline mean, or one frame period times `minDelta` for stutter. A significant change at or beyond that margin is **faster** or **slower**.

For smaller estimates, Labs tests both boundaries under a constant additive shift. It adds the margin to candidate observations and tests for a positive difference, then subtracts it and tests for a negative difference. Both one-sided tests must reach `alpha` for **neutral**. The terminal shows the larger p-value as **equivalence p**. JSON retains `p`, `equivalenceP` and the margin in `marginMs`. Too few replays or unresolved differences are **inconclusive**.

The graph and percentiles use all recorded frames. Live intervals run from one callback to the next. Uncapped CPU steps run back to back. In both cases the last interval ends at the next loop boundary without advancing the scene.

Uncapped GPU replays finish warm-up before sampling and allow two frames in flight. The first interval runs from the start of sampling to the first observed completion. Each later interval ends at the next completion. Labs uses [WebGPU queue notifications](https://developer.mozilla.org/en-US/docs/Web/API/GPUQueue/onSubmittedWorkDone) or [WebGL 2 fences](https://developer.mozilla.org/en-US/docs/Web/API/WebGL2RenderingContext/fenceSync). Browser scheduling can delay or group notifications. The rate measures completed work through the last frame. Display presentation is outside the measurement.

CPU work measures synchronous elapsed time, including submission. GPU pass times can overlap CPU work. WebGPU uses the same pass timestamps as `bench.gpu`, with one readback after the replay. [WebGL 2 timer queries](https://registry.khronos.org/webgl/extensions/EXT_disjoint_timer_query_webgl2/) are read back after sampling. Disjoint or unavailable queries cannot support a GPU verdict.
