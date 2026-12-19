# Frame examples

[Orbit](orbit.bench.ts) moves particles toward a target in Node.js. [Ripple](material.bench.ts) draws a WebGL 2 shader in Chrome. Both replay the same inputs on each run.

```sh
cd examples/frames
pnpm bench orbit --runtime node --quick --no-save
pnpm bench material --quick --no-save
```

## Compare materials

Keep the viewport and input path fixed while changing the fragment shader.

```sh
pnpm bench material -n before
# Edit the fragment shader
pnpm bench material -n after
pnpm bench compare before after
```

If both revisions include the benchmark, use `pnpm bench material --against HEAD` to run each pair in random order.

## Reading the report

Each graph runs left to right. A column shows the peak across replays at those frame positions. Both rows share a scale. Use `--json` for individual readings in `benches[].frames.traces`. Each trace includes `elapsedMs` for the replay, `cpuRate` for relative CPU calibration and, in live mode, `idleHz` for the idle callback rate.

WebGL 2 GPU timings require timer queries. Without them, Labs still reports frame intervals and work time.
