# GPU example

Blur-like compute dispatches timed on the GPU, the CPU cost of encoding and compiling them, and a render pass drawing one triangle offscreen.

```sh
cd examples/gpu
pnpm bench
pnpm bench --runtime webkit
```

Chrome and WebKit expose the machine's GPU headlessly. Headless Firefox has no WebGPU adapter.

In `bench.gpu`, yield `{ compute }` for a compute pass or `{ render, draw }` for a render pass. To use your own timer, yield `{ time }` and return the elapsed nanoseconds. GPU results report time per pass, resident buffer and texture memory, and memory growth per pass.

The `encode` and `compile` benchmarks use a regular `bench` to measure CPU time. The first returns the finished command buffer so repeated calls measure encoding without filling the GPU queue. The second uses `fresh(shaderSource)` to give the driver a new shader to compile on each call. [Benchmark source](gpu.bench.ts)
