# Labs

Labs is JS benchmarking you can trust, with CPU and GPU benchmarks across multiple runtimes. Trying to get good signal is harder than you might think. VMs are non-deterministic, environments are unstable, and typical benchmarks don't give you any sense of a comparison's validity. Labs detects variance, giving feedback on how to fix it, and uses statistical analysis to determine if two runs are actually different.

```bash
npm i @pmndrs/labs
```

### Write

Create a config and a bench file. Benches use a generator where code before `yield` is setup, the yielded function is measured, and code after is teardown.

```ts
// labs.config.ts
import { defineConfig } from '@pmndrs/labs'

export default defineConfig({
  benchDir: '.',
})
```

Use `@tags` in the name string for filtering.

```ts
// array-push.bench.ts
import { bench, group } from '@pmndrs/labs'

group('array @stress', () => {
  bench('push 1k', function* () {
    const arr: number[] = []
    yield () => {
      for (let i = 0; i < 1000; i++) arr.push(i)
    }
  })
})
```

### Run

Run your benchmarks with the `bench` command.

```sh
# Run all benches, save named after the current commit
bench
# Or choose another runtime
bench --runtime chrome # bun | webkit | firefox
# Or filter by file name and tag
bench vec3 matrix @mytag
# Or by group or bench name
bench --filter "normalize"
# Save with a name for easier reading
bench "@mytag" -n 'v1.0.0'
```

In an interactive terminal, a live view shows each benchmark's progress while it runs, then a full-screen results view opens. Select a benchmark to inspect its timings, sample distribution, memory use, and run consistency. Quitting prints a short summary. Reopen saved results with `bench list`.

<details>
<summary>Runtime info</summary>

- **Node.js** is the default runtime.
- **Chrome** requires a local installation and runs headlessly. Set extra flags with `chrome.args`.
- **Bun** requires a local installation. GC diagnostics require the Labs CLI. Heap allocation diagnostics and async workload tiers are unavailable. Set JSC options through `bun.env` with `BUN_JSC_*` names.
- **Firefox** requires `pnpm dlx playwright-core@1.64.1 install firefox`. Heap allocation diagnostics are unavailable.
- **WebKit** requires `pnpm dlx playwright-core@1.64.1 install webkit`. It runs Safari's engine in a separate browser build. Heap allocation diagnostics and async workload tiers are unavailable. Set JSC options through `webkit.env` with `JSC_*` names. WebKit forwards these to its content process on macOS. Set `DEBUG=pw:browser` to see WebKit's diagnostic output.

</details>

<img src="docs/images/bench.png" width="760" alt="Labs run view with a benchmark list, timing measurements, sample histogram, garbage collection, heap per iteration, and run consistency" />

<details>
<summary>How to read the results</summary>

- **⚠ UNSTABLE**: The CPU speed probes taken during the run varied more than 5%, usually from background load, efficiency cores, or throttling. Treat comparisons with other runs carefully. With `--against`, Labs checks drift between paired blocks.
- **✓, ⚠, ✗** indicate a pass, warning, or failure. `results change between runs` means the benchmark returned different outputs across processes. `min detectable change ±N%` estimates the smallest timing change a comparison could detect.
- **avg, p75, p99**: Average time per iteration and the 75th and 99th percentiles. For batched work, percentiles describe batch averages rather than individual calls.
- The heading shows sampling tiers and preparation time, using `Mixed` with warning details when outcomes differ. Yellow marks tier changes, detected deoptimization, or missed optimization targets. Detection depends on available runtime diagnostics.
- **Histogram**: The fastest 99% of timing samples, with the minimum and upper cutoff below. Cyan marks samples below the average, yellow the average bin, and magenta samples above it.
- **gc**: Observed GC time per iteration and its share of sampling time, including gaps between calls. Below is average GC event frequency. The share is not an exact GC contribution to `avg`.
- **gc max**: Longest observed GC event, marked `major` when applicable. Below is the number of major GC events observed.
- **heap**: Median and range of estimated bytes allocated per iteration, including typed array storage. Measured after timing; collections during diagnostics can lower the estimate.
- **consistency**: Each dot represents a fresh process's median time. Larger dots represent multiple runs at the same plotted position. Tight clusters show agreement between runs, while a wider spread shows more variation.

GC figures exclude warmup and heap diagnostics and do not capture all GC overhead. Bun and WebKit label collection elapsed time, including concurrent work, as **gc activity**. Events too close to a sampling boundary to classify are marked uncertain. Firefox counts major collection cycles and times their individual pauses. Disable observation with `gc: false` in config or `.gc(false)` on a benchmark. Set `heap: false` in `labs.config.ts` to skip heap diagnostics and their forced collections while keeping GC observation during timing.

</details>

### Compare

Compare against a baseline.

```sh
bench compare
```

Browse the results in a full-screen comparison view. Select a benchmark to see its timings, memory use, run consistency, and confidence interval.

Alternatively, compare the working tree against a git revision or another checkout. Labs alternates fresh process blocks between both trees in one session to reduce differences in clock speed, thermals, and background load. Both runs are saved, and the reference is compared against the candidate.

```sh
bench --against main
bench --against ../wt-a --candidate ../wt-b
```

<img src="docs/images/compare.png" width="760" alt="Labs comparison view with a benchmark list, baseline and candidate measurements, run consistency, and a 95% confidence interval" />

<details>
<summary>How to read the results</summary>

- **baseline, candidate, Δp50**: Median timings for the reference run and the new run. Δp50 is the percentage change. Negative means faster, positive means slower.
- **▲ faster, ▼ slower, ■ neutral**: Faster or slower requires a statistically significant change of at least 5% by default. Neutral means no clear change was found, not that the runs are identical.
- **p**: Smaller values give stronger evidence of a timing difference. The default cutoff is 0.05. This does not measure the size of the change.
- **Histograms**: Baseline is cyan and candidate is magenta, both on the same time scale. Further left means faster. A wider shape means more variation.
- **p99, gc/iter, heap**: Tail timing, observed GC time per iteration, and estimated bytes allocated per iteration. The shaded row shows descriptive percentage changes, not statistical verdicts.
- **consistency**: Each dot is a fresh process's median time, with baseline above candidate. Larger dots show overlapping runs. Tight clusters mean the runs agree.
- **spread**: The dot shows the estimated change and the line shows its confidence interval. Left of zero means faster, right means slower. A wider interval means more uncertainty. The shaded band marks changes below the configured minimum.

</details>

### Inspect

Use `bench inspect` on Node.js to see where V8 spends time, which calls it inlines, and where it discards optimized code.

```sh
bench inspect
```

Select a benchmark to see findings by file and line. Use `bench inspect --json --bytecode` to share them with an agent.

<img src="docs/images/inspect.png" width="760" alt="Labs inspect view with a benchmark list and, for the selected bench, the tiers it reached, the calls that were inlined or refused, a megamorphic property access, and two deopts with their reasons and positions" />

<details>
<summary>How to read the results</summary>

- **tiers**: The compilers the code went through, in order. `deopt` means optimized code was thrown away and it had to climb again.
- **time**: The share of the sampled time spent in the function's own code, including what was inlined into it.
- **optimized**: `alone` if the code was optimized by itself, or `in the sampling loop` if it was inlined into the loop Labs times it in.
- **inlining**: The bytecode size the optimizer will inline for one call, and for one function in total.
- **inlined**: Calls replaced with the body of the function. Each shows where the function is defined, where it is called, and its bytecode size.
- **not inlined**: Calls the optimizer looked at and left as calls, with their bytecode size and the reason.
- **polymorphic**: Property accesses that saw more than one object shape. Pass `--object-layouts` to see the constructor and property names for each shape. `megamorphic` means too many to track, which is slow. Its count is a lower bound.
- **deopts**: Each time optimized code was thrown away, with the reason and where it happened.
- **called**: Every other function of yours that ran while the bench was sampled, with its share of the time. Each has the same findings as the bench.
- **bytecode**: With `--bytecode`, the bytecode of the bench and of every function named in the findings, by source position. Addresses are left out so two reports can be diffed.

</details>

See the [inspect example](examples/inspect) for a complete suite.

### GPU

Use `bench.gpu` to time WebGPU compute or render passes. The generator receives a device for setup and yields the pass to measure.

```ts
import { bench } from '@pmndrs/labs'

bench.gpu('blur', function* ({ device }) {
  const { pipeline, bind } = build(device)
  yield {
    compute: (pass) => {
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bind)
      pass.dispatchWorkgroups(4096)
    },
  }
})
```

Run GPU benches in Chrome or WebKit. CPU and GPU benches can share a file and interleave their blocks.

```sh
bench --runtime chrome # or webkit
```

Results show time per pass and VRAM use. See the [GPU example](examples/gpu) for a complete suite.

## Guarantees

- Each block of samples runs in a **fresh process**. Benchmarks in the same file take turns to reduce bias from changes in CPU speed.
- **Warm-up and heap checks stay outside the timings.** Labs keeps every recorded sample, including calls that pause for garbage collection.
- By default, Labs **times fast calls in batches** to reduce the overhead of reading the clock. When timing calls individually, it warns if the median is too short to measure reliably.
- Labs warns when **warm-up timings stay unstable** or **recorded outputs differ between processes**. It also flags signs that the engine removed the work or stopped using optimized code during timing.
- Labs reports **faster** or **slower** only when the change across fresh processes is statistically significant and reaches the configured minimum (5% by default). It flags comparisons where timing variation could hide a change of that size.

### Statistical model

Each fresh process contributes one median time, giving eight observations per version by default. Labs compares the baseline and candidate medians with a two-sided Mann–Whitney U test and estimates the relative change with the Hodges–Lehmann estimator. By default, a speed verdict needs both `p ≤ 0.05` and an estimated change of at least 5%. A neutral result means the measurements did not establish a change of that size. [Full statistical method](docs/statistical-model.md)

### Test correctness

A faster result only matters if the work is still correct. Labs keeps the result of the first untimed call and hands it back from `yield` once measurement finishes, so teardown can check it. Use any assertion library, or the small `assert` included with Labs. A failed check exits with code 1, keeps the saved result out of the baseline, and stops the remaining blocks of that bench.

```ts
import { assert, bench } from '@pmndrs/labs'

bench('sort', function* () {
  const result = yield () => [3, 1, 2].toSorted()
  assert.equal(result, [1, 2, 3])
})
```

Return the result from the generator to compare it automatically against the baseline's output.

```ts
bench('sort', function* () {
  const result = yield () => [3, 1, 2].toSorted()
  return result
})
```

For work that mutates state, use a snapshot hook to select the output.

```ts
bench('append', function* () {
  const values: number[] = []
  yield {
    bench: () => values.push(values.length),
    snapshot: () => values,
  }
})
```

## API

### Commands

```sh
# Run benchmarks
pnpm bench                         # Run all benchmarks and save the result
pnpm bench vec3 "@stress"          # Filter by file name and tag
pnpm bench --filter normalize      # Filter by group or benchmark name
pnpm bench --no-save               # Run without saving

# Set a baseline
pnpm bench --baseline -n before    # Run and save a new baseline
pnpm bench baseline before         # Set a saved result as the baseline
pnpm bench baseline                # Choose a baseline interactively

# Compare runs
pnpm bench --compare -n after      # Run, save, and compare with the baseline
pnpm bench compare after           # Compare a saved result with the baseline
pnpm bench compare before after    # Compare two saved results, baseline first
pnpm bench compare                 # Pick a result to compare with the baseline
pnpm bench compare --last          # Reopen the last comparison
pnpm bench --against main          # Benchmark the working tree against main

# Inspect a benchmark
pnpm bench inspect --filter normalize  # See how V8 compiled the matching code

# Manage saved results
pnpm bench list                    # Browse saved results
pnpm bench delete after            # Delete one result
pnpm bench prune                   # Delete unstable results while keeping the baseline
pnpm bench clear                   # Delete all saved results
```

#### Result storage

Labs saves results beside the config file. By default, each result is named after the current Git commit, or a timestamp outside Git.

```sh
# Save a named run to .labs/results/trial.json with a description
pnpm bench -n trial -m "First pass"

# Replace that result on a later run
pnpm bench -n trial --force
```

#### JSON

Runs, comparisons, and inspections can write a JSON report to stdout. Other messages go to stderr.

```sh
# Save a report with a status for each benchmark
pnpm --silent bench --json > run.json

# Compare two saved runs and fail CI on a slowdown
pnpm --silent bench compare before after --json --fail-on-slower > comparison.json
```

| Exit code | Default comparison                        | With slowdown checks in CI                                                   |
| --------- | ----------------------------------------- | ---------------------------------------------------------------------------- |
| 0         | Comparison completed successfully.        | All checks passed.                                                           |
| 1         | A benchmark failed or its output changed. | A failure, changed output, or slowdown.                                      |
| 2         | —                                         | A comparison was skipped or inconclusive, or the candidate run was unstable. |

If both 1 and 2 apply, Labs returns 1.

### Benchmarks

| API                                    | Behavior                                                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `bench(name, fn)`                      | Time a sync or async function. The name is optional.                                                                          |
| `bench(name, generator)`               | The generator receives `state` and yields the work to time. Setup before the yield and teardown afterward run outside timing. |
| `bench.gpu(name, generator)`           | Use `state.device` and yield `{ compute }` or `{ render, draw }` to time a GPU pass. [GPU example](examples/gpu)              |
| `group(name, fn)`                      | Register related benchmarks together. A group’s `@tags` apply to every benchmark inside it.                                   |
| `.args('size', values)`                | Run one case per value. Read it with `state.get('size')` in the generator and use `$size` in the benchmark name.              |
| `.range(name, start, end, factor)`     | Multiply a positive starting value by `factor` (greater than 1, default `8`). Includes `end`.                                 |
| `.dense_range(name, start, end, step)` | Add a positive `step` (default `1`) from `start` through `end`.                                                               |
| `.batch(true)`, `.batch(false)`        | Force grouped or individual timing for this benchmark. Labs chooses automatically by default.                                 |
| `.gc(false)`                           | Disable GC observation for this benchmark.                                                                                    |

<details>
<summary>What a generator can yield</summary>

| Yield                            | Behavior                                                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `yield fn`                       | Time `fn()`. After measurement, `yield` returns the result of the first untimed call.                                                 |
| `yield { 0: makeInput, bench }`  | Prepare the first argument outside timing for every call, including batched calls. Use `1`, `2`, etc. for further arguments.          |
| `yield { before, bench, after }` | Run either optional hook outside timing and await async hooks. Hooks require `concurrency: 1` and disable batching and GC statistics. |
| `yield { bench, snapshot }`      | Capture output after the first untimed call for comparison across runs. [Correctness checks](#test-correctness)                       |
| `yield { time }`                 | Supply your own elapsed time in nanoseconds per call. Self-timed benchmarks run individually.                                         |

</details>

### Configuration

Set these options with `defineConfig` in `labs.config.ts`. Only `benchDir` is required.

| Option              | Default         | Purpose                                                                                          |
| ------------------- | --------------- | ------------------------------------------------------------------------------------------------ |
| `benchDir`          | Required        | Directory containing benchmarks, relative to the config file.                                    |
| `benchMatch`        | `**/*.bench.ts` | Glob used to discover benchmark files.                                                           |
| `resultsDir`        | `.labs`         | Directory for saved results, relative to the config file.                                        |
| `runtime`           | `node`          | Choose `node`, `bun`, `chrome`, `firefox`, or `webkit`. Override with `--runtime`.               |
| `blocks`            | `8`             | Fresh processes per benchmark. Override with `--blocks`.                                         |
| `blockTime`         | `0.2`           | Seconds of timed work to target in the first block. Later blocks repeat its sample count.        |
| `minSamples`        | `20`            | Minimum samples per block.                                                                       |
| `gc`                | `true`          | Observe garbage collection during sampling. Set globally or per runtime, e.g. `{ node: false }`. |
| `heap`              | `true`          | Estimate bytes allocated per iteration after timing.                                             |
| `alpha`             | `0.05`          | Significance threshold for a timing verdict.                                                     |
| `minDelta`          | `0.05`          | Minimum relative change for a faster or slower verdict.                                          |
| `snapshotTolerance` | `1e-9`          | Relative tolerance for numeric output snapshots. Near zero, it serves as the absolute tolerance. |
| `counters`          | Unset           | Hardware counter module, resolved relative to the config file. Requires root on macOS.           |

<details>
<summary>Runtime options and TypeScript support</summary>

| Option      | Default                                     | Settings                                    |
| ----------- | ------------------------------------------- | ------------------------------------------- |
| `nodeFlags` | `['--allow-natives-syntax', '--expose-gc']` | Flags passed to each Node worker.           |
| `bun`       | `{}`                                        | `executablePath`, `args`, `env`             |
| `chrome`    | Headless                                    | `executablePath`, `headless`, `args`        |
| `firefox`   | Headless                                    | `executablePath`, `headless`                |
| `webkit`    | Headless                                    | `executablePath`, `headless`, `args`, `env` |

Bun uses its own TypeScript loader. Node strips type annotations, and browsers load ES modules with the same type stripping. For these runtimes, use real file extensions in imports, such as `./vector.ts`. If your code needs compilation or your browser benchmark imports CommonJS, build first and point `benchMatch` at the output.

</details>

## How to control my CPU

One of the largest sources of noise when running benchmarks is an unstable environment, and the usual culprit is the CPU. The CPU boosts or thermal throttles, or a process gets put on a P-core (performance) instead of an E-core (efficiency). Labs checks the CPU clocks before and after each benchmark file and before each block, and tracks whether they vary across the runs. If it detects too much variance, you will get warned and the run will be flagged. But what can you do about it?

### Windows

You get decent control with Windows by going into the BIOS. 90% of the variance is solved by disabling any kind of CPU turbo.

- Boot into the BIOS and disable turbo + SMT.
- Run the benchmarks on the highest priority.
- Disable as much background tasks as you can.

### MacOS (Apple Silicon)

While Apple Silicon is relatively stable, there isn't much that can be done to control it. The governor cannot be adjusted and the dynamic CPU frequencies cannot be disabled. Expect occasional unstable clock warnings. They do not always mean the results are affected, so check whether run medians agree before discarding a run.

### Linux

Linux gives the most controls getting the best possible environment for testing. [See this LLVM guide for specifics.](https://llvm.org/docs/Benchmarking.html#linux)
