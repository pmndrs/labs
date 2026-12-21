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

Run `npx labs` or `pnpm exec labs` from your project directory.

```sh
# Run all benches, save named after the current commit
npx labs
# Or choose another runtime
npx labs --runtime chrome # bun | webkit | firefox
# Or filter by file name and tag
npx labs vec3 matrix @mytag
# Or by group or bench name
npx labs --filter "normalize"
# Save with a name for easier reading
npx labs "@mytag" -n 'v1.0.0'
```

In an interactive terminal, a live view shows each benchmark's progress while it runs, then a full-screen results view opens. Select a benchmark to inspect its timings, sample distribution, memory use, and run consistency. Quitting prints a short summary. Reopen saved results with `npx labs list`.

<details>
<summary>Runtime info</summary>

- **Node.js** is the default runtime.
- **Chrome** requires a local installation and runs headlessly. Set extra flags with `chrome.args`.
- **Bun** requires a local installation. GC diagnostics require the Labs CLI. Heap allocation diagnostics are unavailable. JIT tiers require a build that exposes `$vm` and a synchronous workload. Set JSC options through `bun.env` with `BUN_JSC_*` names.
- **Firefox** requires `pnpm dlx playwright-core@1.64.1 install firefox`. Heap allocation diagnostics are unavailable.
- **WebKit** requires `pnpm dlx playwright-core@1.64.1 install webkit`. It runs Safari's engine in a separate browser build. Heap allocation diagnostics and async workload tiers are unavailable. Set JSC options through `webkit.env` with `JSC_*` names. WebKit forwards these to its content process on macOS. Set `DEBUG=pw:browser` to see WebKit's diagnostic output.

</details>

<img src="docs/images/bench.png" width="760" alt="Labs run view showing the timing histogram, garbage collection, heap use, and consistency across eight runs of a single pose copy" />

<details>
<summary>How to read the results</summary>

- **⚠ UNSTABLE** means CPU calibration varied more than 5%. With `--against`, Labs checks drift between paired blocks. The readings alone cannot identify the cause.
- **✓, ⚠, ✗** indicate a pass, warning, or failure. `results change between runs` means the benchmark returned different outputs across processes. `min detectable change ±N%` estimates the smallest timing change a comparison could detect.
- **avg, p75, p99**: Average time per iteration and the 75th and 99th percentiles. For batched work, percentiles describe batch averages rather than individual calls.
- **TurboFan**, **Maglev** and similar names show how the engine compiled the benchmark function. An arrow marks a change during sampling. `Mixed tiers` means runs differed. Nested functions can optimize separately.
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
npx labs compare
```

Browse the results in a full-screen comparison view. Select a benchmark to see its timings, memory use, run consistency, and confidence interval.

Alternatively, compare the working tree against a git revision or another checkout. Labs alternates fresh process blocks between both trees in one session to reduce differences in clock speed, thermals, and background load. Both runs are saved, and the reference is compared against the candidate.

```sh
npx labs --against main
npx labs --against ../wt-a --candidate ../wt-b
```

Labs checks every case selected on either side. A speed verdict requires one match per side by path under `benchDir`, group and expanded name. Arguments and measurement settings must agree.

<img src="docs/images/compare.png" width="760" alt="Labs comparison showing a 51.7% drop in time per pose copy, with both timing distributions and a 95% confidence interval" />

<details>
<summary>How to read the results</summary>

- **baseline p50** and **candidate p50** show the median time across fresh runs. **change** compares every candidate run with every baseline run. Negative means faster, positive means slower.
- **faster** and **slower** require a statistically significant change of at least 5% by default. **neutral** means the data support no meaningful change. **inconclusive** means there’s too much uncertainty to decide.
- **sample times** shows both distributions on the same scale. Cyan is the baseline and magenta is the candidate. Further left means faster.
- **p99** shows the 99th percentile time. **gc/iter** and **gc max** show GC time per iteration and the longest observed collection. **heap/iter** estimates bytes allocated per iteration.
- **consistency** plots the median for each fresh run, with baseline above candidate. Larger dots show overlapping runs.
- **95% CI** shows the uncertainty around the estimated change. The dot marks the estimate. Left of zero means faster, right means slower.
- **p** tests for a difference. For small frame changes, **equivalence p** tests whether the change falls within the threshold. Smaller values give stronger evidence. The default cutoff is 0.05.

</details>

### Inspect

Use `npx labs inspect` on Node.js to see where V8 spends time, which calls it inlines, and where it discards optimized code.

```sh
npx labs inspect
```

Select a benchmark to see findings by file and line. Use `npx labs inspect --json --bytecode` to share them with an agent.

<img src="docs/images/inspect.png" width="760" alt="Labs inspect view showing a TurboFan deoptimization warning, compiler tiers, and four inlined calls for the shape change benchmark" />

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
npx labs --runtime chrome # or webkit
```

Results show time per pass and VRAM use. See the [GPU example](examples/gpu) for a complete suite.

### Frames

Use `bench.frames` to replay the same inputs and spot stutters. This WebGL 2 example measures GPU time along a fixed camera path.

```ts
// flight.bench.ts
import { bench } from '@pmndrs/labs'

bench
  .frames<number>('flight', function* ({ random }) {
    const scene = createScene(random)
    yield {
      gl: scene.gl,
      step({ time, input }) {
        scene.moveCamera(input)
        scene.render(time)
      },
    }
    return { snapshot: scene.positions() }
  })
  .input((frame) => Math.sin(frame / 30))
  .metric('gpu')
```

```sh
npx labs flight --runtime chrome --quick --no-save # Preview one replay
npx labs flight --runtime chrome --against main    # Compare with main
```

Live results show FPS, frame time percentiles, long frames, and stutter. The graph overlays CPU time (yellow) and GPU time (magenta, when available) on frame time (cyan). The dashed line marks the frame budget. See the [frame examples](examples/frames).

<img src="docs/images/frame.png" width="760" alt="Labs frame graph showing a CPU spike near frame 90 that pushes frame time above the 16.67 ms budget despite an average of 60 FPS" />

<details>
<summary>Frame options</summary>

- **Live** measures callback cadence. Browsers follow animation callbacks. Node.js and Bun default to 60 Hz. Use `.hz(30)` to set a target. Labs rejects a target if two idle checks show it can’t be paced evenly. Slow replays still get a result and a warning.
- **Uncapped** runs synchronous CPU steps back to back with `.hz('uncapped')`. Results show steps per second, step times and CPU budget overruns. Use `.stepHz(120)` to change the simulation clock and budget from 60 Hz.
- **Timing** defaults to `.warmup(60).frames(180)`. `time` and `delta` advance in fixed steps. A stall stretches the measured interval. Every action still runs once.
- **Inputs** are prepared before timing with `.input((frame, random) => …)`. Frames start at zero and include warm-up. `.seed(1)` controls input and setup randomness. `bench.frames<number>` types both the input callback’s return value and the step’s `input`.
- **Comparison** supports median CPU time (`work`) and average step or frame time (`interval`). Live runs also support `stutter` and median GPU time (`gpu`). The default is `stutter` for live runs and `work` for uncapped runs.
- **In compare**, use ↑↓ to select a benchmark and ←→ to cycle through its verdicts. Each metric is tested separately. JSON and CI use the configured metric.
- **Simulation** benchmarks yield a synchronous step. Each step can return `drawCalls` and `memoryBytes`.
- **WebGPU** uses `await gpu` in setup and the same passes as `bench.gpu`. Pass callbacks receive the frame as their second argument. Use `render(frame)` for a fresh canvas view.

</details>

### Reported measurements

Return counters from each step and deferred measurements from the generator. Use `ms` for durations in milliseconds.

```ts
import { bench, ms, type StepBench } from '@pmndrs/labs'

const operator: StepBench<View> = async function* ({ gpu }) {
  const scene = await createScene(await gpu)
  try {
    yield ({ input, index }) => {
      scene.render(input, index)
      return { drawCalls: scene.drawCalls }
    }
    return {
      measurements: { renderGpu: ms(await scene.readGpuTimes()) },
      snapshot: scene.pose(),
    }
  } finally {
    scene.dispose()
  }
}

bench.frames('Operator', operator).input(approach).metric('renderGpu')
bench.gpu('Render', operator).input(approach).metric('renderGpu')
```

GPU steps run back to back. Frames follow the display. Both default to 60 warmup steps and 180 samples. Return one value per step in submission order, including warmup. Labs drops warmup before computing statistics.

## Guarantees

- Labs measures CPU work with the runtime clock and GPU passes with timestamp queries.
- Labs warms up microbenchmarks until typical timings settle. If time runs out first, Labs continues with a warning.
- Labs replays each action once at a fixed time step. Comparisons require matching arguments, settings, input order and render sizes.
- Labs measures callback intervals for live frames and CPU steps for uncapped runs. WebGL and WebGPU scenes require live pacing.
- Labs checks warmed calls against clock resolution, batches fast calls by default and warns when samples are too short.
- Each block runs in a fresh process with the same sampling plan. Warm-up and heap checks stay outside the timings. Labs keeps every recorded sample, including GC pauses.
- Labs flags timing shifts, compiler changes and variation in machine speed.
- Each fresh process contributes one observation. Microbenchmarks require positive, finite block medians. Frame replays require measurable elapsed time.
- Labs gives a verdict for every valid comparison, even when it reports warnings.

### Statistical model

Labs defaults to eight fresh processes per version, a significance cutoff of `p ≤ 0.05`, and a minimum change of 5%.

- **Microbenchmarks** use a two-sided Mann–Whitney U test on process medians. The Hodges–Lehmann estimator gives the relative change.
- **Frames** use permutation tests on replay means. `--against` pairs replays in random order. A neutral verdict requires evidence that the change is within the threshold. For stutter, the threshold is a fraction of one frame period.

[Full statistical method](docs/statistical-model.md)

### Test correctness

For CPU benchmarks, Labs keeps the result of the first untimed call and hands it back from `yield` once measurement finishes, so teardown can check it. Use any assertion library, or the small `assert` included with Labs. A failed check exits with code 1, keeps the saved result out of the baseline, and stops the remaining blocks of that bench.

```ts
import { assert, bench } from '@pmndrs/labs'

bench('sort', function* () {
  const result = yield () => [3, 1, 2].toSorted()
  assert.equal(result, [1, 2, 3])
})
```

To compare output with the baseline, replace a bare generator return with `return { snapshot: result }`. For frames, Labs checks every replay against the first baseline output using `snapshotTolerance`.

```ts
bench('sort', function* () {
  const result = yield () => [3, 1, 2].toSorted()
  return { snapshot: result }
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

<details>
<summary>Upgrading from 0.14</summary>

- Replace `yield { time }` and `yield { manual }` with a function that does the work. For WebGPU, yield a compute or render pass.
- Record a fresh baseline if Labs cannot verify the arguments or timing source of an older run.
- With `--fail-on-slower`, incomplete comparisons now exit with code 2.

</details>

### Commands

```sh
# Run benchmarks
pnpm exec labs                         # Run all benchmarks and save the result
pnpm exec labs vec3 "@stress"          # Filter by file name and tag
pnpm exec labs --filter normalize      # Filter by group or benchmark name
pnpm exec labs --no-save               # Run without saving
pnpm exec labs --quick                 # Preview one block (cannot be a baseline)

# Set a baseline
pnpm exec labs --baseline -n before    # Run and save a new baseline
pnpm exec labs baseline before         # Set a saved result as the baseline
pnpm exec labs baseline                # Choose a baseline interactively

# Compare runs
pnpm exec labs --compare -n after      # Run, save, and compare with the baseline
pnpm exec labs compare after           # Compare a saved result with the baseline
pnpm exec labs compare before after    # Compare two saved results, baseline first
pnpm exec labs compare                 # Pick a result to compare with the baseline
pnpm exec labs compare --last          # Reopen the last comparison
pnpm exec labs --against main          # Benchmark the working tree against main

# Inspect a benchmark
pnpm exec labs inspect --filter normalize  # See how V8 compiled the matching code

# Manage saved results
pnpm exec labs list                    # Browse saved results
pnpm exec labs delete after            # Delete one result
pnpm exec labs prune                   # Delete unstable results while keeping the baseline
pnpm exec labs clear                   # Delete all saved results
```

#### Result storage

Labs saves results beside the config file. By default, each result is named after the current Git commit, or a timestamp outside Git.

```sh
# Save a named run to .labs/results/trial.json with a description
pnpm exec labs -n trial -m "First pass"

# Replace that result on a later run
pnpm exec labs -n trial --force
```

#### JSON

Runs, comparisons, and inspections can write a JSON report to stdout. Other messages go to stderr.

```sh
# Save a report with a status for each benchmark
pnpm exec labs --json > run.json

# Compare two saved runs and fail CI on a slowdown
pnpm exec labs compare before after --json --fail-on-slower > comparison.json
```

Live and saved comparisons share one `outcome` across the terminal, JSON and CI. Precedence runs from `failed` to `slower`, `incomplete` and `passed`. A failure on either side always counts.

| Exit code | Default comparison                        | With slowdown checks in CI              |
| --------- | ----------------------------------------- | --------------------------------------- |
| 0         | No benchmark failed or changed output.    | All comparisons passed.                 |
| 1         | A benchmark failed or its output changed. | A failure, changed output, or slowdown. |
| 2         | —                                         | The comparison was incomplete.          |

A complete comparison requires two compatible runs, stable CPU calibration and a conclusive verdict for every selected case. Missing or skipped cases make it incomplete. Exit 1 takes precedence.

### Benchmarks

Pass a sync or async function to measure it directly. Use a generator to prepare each case outside the timer, then yield the function to measure.

```ts
import { bench, group } from '@pmndrs/labs'

group('json @parse', () => {
  // Both benchmarks inherit the @parse tag.
  bench('parse an object', () => JSON.parse('{"id":1}'))

  bench('parse $size items', function* ({ get }) {
    const json = JSON.stringify(Array(get('size')).fill(0)) // Prepare once per case and block
    yield () => JSON.parse(json)
  }).args('size', [16, 64, 256]) // Register three sizes as separate cases
})
```

For setup and cleanup on **every call**, yield an object with hooks. In this Node.js example, only the file read is timed.

```ts
import { bench } from '@pmndrs/labs'
import { open, type FileHandle } from 'node:fs/promises'

bench('read a file', function* () {
  let file: FileHandle

  yield {
    async before() {
      file = await open(new URL(import.meta.url)) // Open a fresh handle before each read
    },
    bench: () => file.readFile(), // Timing includes the asynchronous read
    after: () => file.close(), // Labs waits for cleanup before the next call
  }
})
```

Either hook is optional. Hooks require a concurrency of one and disable batching and GC observation.

<details>
<summary>Fresh inputs, batching, and ranges</summary>

For a fast operation that consumes its input, a numbered factory supplies a fresh argument for each call, even in a batch.

```ts
import { bench } from '@pmndrs/labs'

bench('pop from $size items', function* ({ get }) {
  const size = get('size')
  yield {
    0: () => Array(size).fill(1), // Prepare the first argument before timing
    bench: (items: number[]) => items.pop(),
  }
})
  .range('size', 2, 32, 4) // Multiply by 4 for sizes 2, 8, and 32
  .batch(true) // Time calls in groups
```

Use `.dense_range('size', 8, 32, 8)` for evenly spaced sizes (8, 16, 24, 32). Labs chooses batching automatically unless you set it. Use `.batch(false)` to time individual calls or `.gc(false)` to turn off GC observation for one benchmark.

</details>

For output snapshots, see [Test correctness](#test-correctness). For WebGPU passes, see the [GPU example](examples/gpu).

#### Dead code elimination (DCE)

A JavaScript engine can discard a calculation if nothing uses its result. Return the computed value from the timed function. If a CPU benchmark runs about as fast as an empty call, Labs flags it as “likely optimized out.”

```ts
import { bench } from '@pmndrs/labs'

bench('sum of squares', function* () {
  const values = Float64Array.from({ length: 256 }, (_, i) => i)
  yield () => {
    let sum = 0
    for (const value of values) sum += value * value
    return sum // Labs consumes this value on each timed call
  }
})
```

### Configuration

Run browser files alongside Node benchmarks with `environments: { '**/*.browser.bench.ts': 'chrome' }`. Labs uses the first matching glob relative to `benchDir` before importing a file. Unmatched files use `runtime`.

Use `bench.frames('flight', fly).requires('browser', 'webgl2').metric('gpu')` to skip setup when WebGL 2 or GPU timing is unavailable. Requirements include `node`, `bun`, `browser`, `webgl2` and `webgpu`. Labs reports why a case was skipped and won't make the run a baseline automatically.

Set these options with `defineConfig` in `labs.config.ts`. Only `benchDir` is required.

| Option              | Default         | Purpose                                                                                          |
| ------------------- | --------------- | ------------------------------------------------------------------------------------------------ |
| `benchDir`          | Required        | Directory containing benchmarks, relative to the config file.                                    |
| `benchMatch`        | `**/*.bench.ts` | Glob used to discover benchmark files.                                                           |
| `resultsDir`        | `.labs`         | Directory for saved results, relative to the config file.                                        |
| `runtime`           | `node`          | Choose `node`, `bun`, `chrome`, `firefox`, or `webkit`. Override with `--runtime`.               |
| `environments`      | Unset           | Map benchmark file globs to runtimes. With routes, `--runtime` filters files.                    |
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
