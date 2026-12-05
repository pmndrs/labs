# Inspect example

Five benchmarks that each give `bench inspect` something different to report. The workloads
are small geometry routines written locally in `geometry.ts` with no dependencies.

```sh
pnpm inspect                     # open the report
pnpm inspect --filter "shapes"   # only the benches of one group, or one bench by name
pnpm inspect --object-layouts    # show constructor and property names for each shape
pnpm inspect --bytecode          # also list the bytecode of each workload
pnpm inspect --json              # the same report as JSON on stdout
```

## inlining

- **inlined calls** measures the length of a path. `pathLength` calls `distance`, which calls
  `lengthSq`. All three are small, so the report lists them under `inlined` as a tree, each
  with the position it was called from.
- **refused calls** multiplies two matrices and halves the trace of the result. `multiply` is
  written out in full and is too large to inline, and `pinned` is barred from optimization.
  Both appear under `not inlined` with V8's reason, and under `called` with their share of
  the time.

<img src="../../docs/images/inspect-calls.png" width="760" alt="Labs inspect view of the refused calls bench, listing multiply and pinned under not inlined with V8's reasons" />

## deopts

- **shape change** measures the same path, but a point with an extra field arrives a few
  times while the bench runs. The optimized code assumed every point had the same shape, so
  V8 throws it away each time. The bench is marked with the warning a normal run gives it,
  and `deopts` lists each bailout with its reason and its position inside the inlined calls.
  The changes are timed, so how many land in sampling varies from run to run.

## shapes

- **mixed shapes** reads `x` from three kinds of point and calls `sides` on five kinds of
  shape. The report lists both accesses under `polymorphic`. The first stays polymorphic,
  and the second is megamorphic because V8 stops tracking shapes after four. Run
  `pnpm inspect --filter "mixed shapes" --object-layouts` to see the layouts shown below.

<img src="../../docs/images/inspect-shapes.png" width="760" alt="Labs inspect view of the mixed shapes bench, listing one polymorphic and one megamorphic property access" />

## tiers

- **slow work** sorts 4,096 numbers. It is too slow to batch, so Labs calls it once per
  sample and the report shows it `optimized alone` instead of `in the sampling loop`.

<details>
<summary>Generated functions, bytecode, and JSON output</summary>

Inspect runs a single block on Node.js with V8 logging enabled. Use the default `nodeFlags` for inspection and a normal benchmark run for timings. A function appears under `called` when the profiler samples it.

To give code created with `new Function` a recognizable name in the report, add a comment such as `//# sourceURL=walks/records.js` to the generated body. Source positions include V8's function wrapper.

`pnpm inspect --json` writes each benchmark's status and findings to stdout. The `inspection` field contains sampled time, compiler tiers, inlined and rejected calls, property accesses, and deoptimizations. It is `null` when inspection fails or V8 reports no findings. Add `--bytecode` for instruction listings by function and source position, or `--object-layouts` for the constructors and properties observed at each access.

</details>
