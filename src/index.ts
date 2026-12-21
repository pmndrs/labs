import type { FrameBench, FrameOptions } from './bench/frames.ts';
import type { StepOptions } from './bench/measurements.ts';
import {
  B,
  type CommonBenchOptions,
  type BenchOptions,
  group as _group,
  registerTrial,
} from './bench/index.ts';
import type { GeneratorBench, NativeGpuBench, ReportedGpuBench } from './bench/types.ts';

export type { BenchOptions };
export { webgl, webgpu, type WebGLFrame, type GpuPass } from './bench/lib/gpu.ts';
export type NativeGpuOptions = CommonBenchOptions & { [K in keyof StepOptions]?: never };
export type ReportedGpuOptions = CommonBenchOptions & StepOptions & { metric: string };
export type GpuBenchOptions = NativeGpuOptions | ReportedGpuOptions;
export type FrameBenchOptions = CommonBenchOptions & FrameOptions;
export {
  ms,
  type Sample,
  type InputContext,
  type StepBench,
  type StepState,
  type StepResult,
} from './bench/measurements.ts';
export type { GpuState, NativeGpuBench, ReportedGpuBench } from './bench/types.ts';
export type GpuBench<Input = unknown> = NativeGpuBench | ReportedGpuBench<Input>;
export type { Requirement } from './bench/requirements.ts';
export type { Frame, FrameBench, FrameTrace, FrameProfile } from './bench/frames.ts';
export { assert, AssertionError } from './assert.ts';
export { defineConfig } from './config.ts';
export type { LabsConfig, Runtime } from './config.ts';

const tagStack: string[][] = [];
const groupNameStack: string[] = [];
const grepTags: string[] =
  ((globalThis as any).process?.env?.LABS_GREP_TAGS ?? (globalThis as any).__LABS_GREP_TAGS)
    ?.split(',')
    .filter(Boolean) ?? [];
// A name filter compares the way file filters do, ignoring case and separators.
const plain = (text: string) => text.toLowerCase().replace(/[-\s_]+/g, '');
const grepName = plain(
  (globalThis as any).process?.env?.LABS_GREP_NAME ?? (globalThis as any).__LABS_GREP_NAME ?? ''
);

// Ordered registry of (groupName, benchAlias) built as bench() calls execute.
// worker.ts zips this with the engine's benchmarks[] array (same registration order)
// to attach groupName to each trial in the saved JSON.
const benchRegistry: Array<{ groupName: string; alias: string }> = [];

export function getBenchRegistry(): Array<{ groupName: string; alias: string }> {
  return benchRegistry;
}

function parseTags(name: string): { cleanName: string; tags: string[] } {
  const tags: string[] = [];
  const cleanName = name
    .replace(/@\S+/g, (m) => {
      tags.push(m);
      return '';
    })
    .trim();
  return { cleanName, tags };
}

function effectiveTags(ownTags: string[]): string[] {
  return [...tagStack.flat(), ...ownTags];
}

function matchesGrep(tags: string[], name: string): boolean {
  if (!plain(`${groupNameStack.at(-1) ?? ''} ${name}`).includes(grepName)) return false;
  if (grepTags.length === 0) return true;
  if (tags.length === 0) return false;
  return grepTags.some((t) => tags.includes(t));
}

export type Benchmark = Pick<B, 'run'>;
type Work = (...args: any[]) => any;
const skipped: Benchmark = {
  run: async () => ({
    alias: '',
    group: 0,
    kind: 'static',
    args: {},
    runs: [],
    gcMode: false,
    baseline: false,
    style: { compact: false, highlight: false },
  }),
};

function register(
  mode: B['mode'],
  name: string,
  optionsOrFn: BenchOptions | Work,
  fn?: Work
): Benchmark {
  const { cleanName, tags } = parseTags(name);
  if (!matchesGrep(effectiveTags(tags), cleanName || 'anonymous')) return skipped;
  const trial =
    typeof optionsOrFn === 'function'
      ? new B(cleanName, optionsOrFn, {}, mode)
      : new B(cleanName, fn!, optionsOrFn, mode);
  benchRegistry.push({ groupName: groupNameStack.at(-1) ?? '', alias: cleanName || 'anonymous' });
  return registerTrial(trial);
}

// A generator must satisfy the yield contract even if it takes no arguments.
type BenchFn<Result> = () => Result extends Generator | AsyncGenerator ? never : Result;

export function bench<Input = unknown>(gen: GeneratorBench<Input>): Benchmark;
export function bench<Input = unknown>(name: string, gen: GeneratorBench<Input>): Benchmark;
export function bench<Input = unknown>(
  name: string,
  options: BenchOptions,
  gen: GeneratorBench<Input>
): Benchmark;
export function bench<Result>(fn: BenchFn<Result>): Benchmark;
export function bench<Result>(name: string, fn: BenchFn<Result>): Benchmark;
export function bench<Result>(name: string, options: BenchOptions, fn: BenchFn<Result>): Benchmark;
export function bench(name: string | Work, optionsOrFn?: BenchOptions | Work, fn?: Work): Benchmark {
  if (typeof name === 'function') return register('cpu', name.name || 'anonymous', name);
  return register('cpu', name, optionsOrFn!, fn);
}

/** Yield a WebGPU pass for native timestamps or a step for renderer-reported measurements. */
function gpu(name: string, fn: NativeGpuBench): Benchmark;
function gpu(name: string, options: NativeGpuOptions, fn: NativeGpuBench): Benchmark;
function gpu<Input = unknown>(
  name: string,
  options: ReportedGpuOptions,
  fn: ReportedGpuBench<Input>
): Benchmark;
function gpu(name: string, options: GpuBenchOptions | Work, fn?: Work): Benchmark {
  return register('gpu', name, options, fn);
}

/** Run a deterministic scene once per frame. */
function frames<Input = unknown>(name: string, fn: FrameBench<Input>): Benchmark;
function frames<Input = unknown>(
  name: string,
  options: FrameBenchOptions,
  fn: FrameBench<Input>
): Benchmark;
function frames(name: string, options: FrameBenchOptions | Work, fn?: Work): Benchmark {
  return register('frames', name, options, fn);
}

bench.frames = frames;
bench.gpu = gpu;

export function group(f: () => any): void;
export function group(name: string, f: () => any): void;
export function group(nameOrFn: string | (() => any), fn?: () => any): void | Promise<void> {
  if (typeof nameOrFn === 'function') return _group(nameOrFn);

  const { cleanName, tags } = parseTags(nameOrFn);
  tagStack.push(tags);
  groupNameStack.push(cleanName);

  const result = _group(cleanName, fn!);
  const maybePromise = result as unknown as { finally?: (cb: () => void) => unknown };
  if (typeof maybePromise?.finally === 'function') {
    return maybePromise.finally(() => {
      tagStack.pop();
      groupNameStack.pop();
    }) as Promise<void>;
  }
  tagStack.pop();
  groupNameStack.pop();
  return result;
}
