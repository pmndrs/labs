import type { FrameBench } from './bench/frames.ts';
import {
  B,
  FrameTrial,
  GpuTrial,
  bench as _bench,
  group as _group,
  registerTrial,
} from './bench/index.ts';
import type { GeneratorBench, GpuGeneratorBench } from './bench/types.ts';

export { ms, type Sample, type StepBench, type StepResult } from './bench/measurements.ts';
export type { GpuGeneratorBench as GpuBench } from './bench/types.ts';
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

const NOOP_B = new Proxy({} as B, {
  get: (_, prop) => (prop === 'run' ? () => Promise.resolve({}) : () => NOOP_B),
});

// A generator must satisfy the yield contract even if it takes no arguments.
type BenchFn<Result> = () => Result extends Generator | AsyncGenerator ? never : Result;

export function bench(gen: GeneratorBench): B;
export function bench(name: string, gen: GeneratorBench): B;
export function bench<Result>(fn: BenchFn<Result>): B;
export function bench<Result>(name: string, fn: BenchFn<Result>): B;
export function bench(nameOrFn: string | ((...args: any[]) => any), fn?: any): B {
  if (typeof nameOrFn === 'function') {
    if (!matchesGrep(effectiveTags([]), 'anonymous')) return NOOP_B;
    benchRegistry.push({ groupName: groupNameStack.at(-1) ?? '', alias: 'anonymous' });
    return _bench(nameOrFn);
  }

  return namedTrial(nameOrFn, (name) => new B(name, fn));
}

function namedTrial<T extends B>(name: string, create: (name: string) => T): T {
  const { cleanName, tags } = parseTags(name);
  if (!matchesGrep(effectiveTags(tags), cleanName || 'anonymous')) return NOOP_B as T;
  benchRegistry.push({ groupName: groupNameStack.at(-1) ?? '', alias: cleanName || 'anonymous' });
  return registerTrial(create(cleanName));
}

/**
 * Yield a WebGPU pass for native timestamps or a step for renderer-reported measurements.
 */
bench.gpu = <Input = unknown>(name: string, gen: GpuGeneratorBench<Input>): GpuTrial<Input> =>
  namedTrial(name, (alias) => new GpuTrial<Input>(alias, gen)).gpu();

/** Run a deterministic scene once per frame. */
bench.frames = <Input = unknown>(name: string, gen: FrameBench<Input>): FrameTrial<Input> =>
  namedTrial(name, (alias) => new FrameTrial<Input>(alias, gen));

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
