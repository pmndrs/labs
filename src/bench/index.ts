// ── Public API ──────────────────────────────────────────────────────
export { B, type CommonBenchOptions, type BenchOptions, group, registerTrial, run } from './main.ts';
export { measure, do_not_optimize } from './main.ts';
export type { Stats, GcStats, Trial, Context, MeasureOptions, Snapshot } from './types.ts';
