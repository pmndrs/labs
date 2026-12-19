import { median, sampleStats } from '../stats.ts';
import { GcObservation, GcScope } from './lib/gc.ts';
import { recordPass, webglCompletion, webglTimer, type GpuPass, type gpuScope } from './lib/gpu.ts';
import { calibrateFrameRate, runFrameLoop, runGpuFrames } from './lib/frame-loop.ts';
import { clockWarning } from './lib/clock.ts';
import { now as runtimeNow } from './lib/runtime.ts';
import { samplingShift } from './lib/warmup.ts';
import type { BenchState, BlockPlan, MeasureOptions, Stats } from './types.ts';
import { argumentDigest, inputDigest } from './lib/snapshot.ts';

export interface FrameOptions<Input = undefined> {
  frames?: number;
  warmup?: number;
  hz?: number | 'uncapped';
  stepHz?: number;
  seed?: number;
  metric?: 'interval' | 'work' | 'gpu' | 'stutter';
  input?: (frame: number, random: () => number) => Input;
}

export interface Frame<Input = unknown> {
  readonly frame: number;
  readonly time: number;
  readonly delta: number;
  readonly input: Input;
}

type Counters = void | { drawCalls?: number; memoryBytes?: number };
type Step<Input> = (frame: Frame<Input>) => Counters;
type Scene<Input> =
  Step<Input> | { step: Step<Input>; gl: WebGL2RenderingContext } | GpuPass<Frame<Input>, Counters>;
export type FrameBench<Input = unknown> = (
  state: BenchState & {
    seed: number;
    random: () => number;
  }
) => Generator<Scene<Input>, unknown, void> | AsyncGenerator<Scene<Input>, unknown, void>;

export interface FrameTrace {
  intervalMs: number[];
  workMs: number[];
  gpuMs?: number[];
  drawCalls?: number[];
  memoryBytes?: number[];
  pair?: string;
  idleHz?: number;
  cpuRate?: number;
  pairedCpuRate?: number;
  elapsedMs?: number;
}

export interface FrameProfile {
  loop: 'raf' | 'paced' | 'uncapped';
  maxInFlight?: number;
  native?: boolean;
  frames: number;
  warmup: number;
  hz: number;
  seed: number;
  args?: string;
  inputs?: string;
  metric: NonNullable<FrameOptions['metric']>;
  viewport?: number[];
  renderSizes?: [frame: number, width: number, height: number][];
  renderer?: string;
  traces: FrameTrace[];
}

// All profile fields describe the workload. Per-replay observations belong in traces.
export function replayMismatch(a: FrameProfile, b: FrameProfile) {
  const fields = Object.keys({ ...a, ...b }) as (keyof FrameProfile)[];
  return fields.find((key) => key !== 'traces' && JSON.stringify(a[key]) !== JSON.stringify(b[key]));
}

function randomSource(seed: number) {
  return () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
}

export async function planFrames<Input>(
  options: FrameOptions<Input>,
  { frameHz, args }: Pick<BlockPlan, 'frameHz'> & Pick<MeasureOptions, 'args'>
) {
  const { frames = 180, warmup = 60, seed = 1, hz: target, metric } = options;
  if (!Number.isSafeInteger(frames) || frames < 1 || !Number.isSafeInteger(warmup) || warmup < 0)
    throw new RangeError('Expected a positive frame count and non-negative warmup count');
  if (target !== 'uncapped' && options.stepHz !== undefined)
    throw new TypeError("stepHz requires .hz('uncapped')");
  const rate = target === 'uncapped' ? options.stepHz : target;
  if (rate !== undefined && (!Number.isFinite(rate) || rate <= 0 || 1000 / rate > 2147483647))
    throw new RangeError('Expected a positive finite frame rate');
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new RangeError('Expected a 32-bit unsigned seed');
  if (metric !== undefined && !['interval', 'work', 'gpu', 'stutter'].includes(metric))
    throw new TypeError('Invalid frame metric');
  const bound = args && argumentDigest(args);
  const browser = typeof window !== 'undefined';
  const loop = target === 'uncapped' ? 'uncapped' : browser ? 'raf' : 'paced';
  const native = loop === 'raf' && target === undefined;
  const idleHz = target === 'uncapped' ? undefined : await calibrateFrameRate(browser, target);
  const hz = rate ?? (native ? (frameHz ?? Math.max(1, Math.round(idleHz!))) : 60);
  const delta = 1000 / hz;
  const random = randomSource(seed);
  const steps = Array.from({ length: warmup + frames }, (_, frame) => ({
    frame,
    time: frame * delta,
    delta,
    input: options.input ? structuredClone(options.input(frame, random)) : (undefined as Input),
  }));
  const profile: Omit<FrameProfile, 'metric' | 'traces'> = { loop, frames, warmup, hz, seed };
  if (native) profile.native = true;
  if (bound) profile.args = bound;
  if (options.input) profile.inputs = inputDigest(steps.map((s) => s.input));
  if (browser) profile.viewport = [innerWidth, innerHeight, devicePixelRatio];
  return { profile, metric, steps, idleHz, state: { seed, random: randomSource(seed) } };
}

async function prepareScene<Input>(
  scene: Scene<Input>,
  profile: FrameProfile,
  gpu: ReturnType<typeof gpuScope>
): Promise<{
  step(frame: Frame<Input>, index: number): Counters;
  checkSize?(frame: number): void;
  begin?(): void;
  end?(): void;
  completion?: () => Promise<void>;
  read?(): Promise<number[] | undefined>;
  dispose?(): void;
}> {
  if (typeof scene === 'function') return { step: scene };
  function recordSize(frame: number, width: number, height: number) {
    const sizes = (profile.renderSizes ??= []);
    const last = sizes.at(-1);
    if (!last || last[1] !== width || last[2] !== height) sizes.push([frame, width, height]);
  }
  if ('gl' in scene) {
    const { gl } = scene;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    profile.renderer = gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    const timer = webglTimer(gl);
    return {
      step: scene.step.bind(scene),
      completion: () => webglCompletion(gl),
      checkSize: (frame) => recordSize(frame, gl.drawingBufferWidth, gl.drawingBufferHeight),
      ...timer,
      async read() {
        const values = await timer?.read();
        if (gl.isContextLost()) throw new Error('WebGL context lost during frame benchmark');
        return values;
      },
    };
  }
  if (!('compute' in scene || 'render' in scene))
    throw new TypeError('Expected a frame step or GPU pass');
  const device = await gpu.get();
  profile.renderer =
    'WebGPU ' +
    [device.adapterInfo?.vendor, device.adapterInfo?.architecture].filter(Boolean).join(' ');
  let target: GPUTextureView | GPUTexture;
  const pass = recordPass(device, scene, profile.frames, (view) => {
    target = view;
  });
  if ('compute' in scene) return pass;
  return {
    ...pass,
    checkSize(frame) {
      const size = gpu.renderSize(target);
      recordSize(frame, size.width, size.height);
    },
  };
}

export async function captureFrames<Input>(
  { profile: plan, metric, steps, idleHz }: Awaited<ReturnType<typeof planFrames<Input>>>,
  scene: Scene<Input>,
  options: MeasureOptions,
  gpu: ReturnType<typeof gpuScope>
): Promise<Stats> {
  const { frames, warmup } = plan;
  const profile: FrameProfile = {
    ...plan,
    metric:
      metric ??
      (plan.loop !== 'uncapped' ? 'stutter' : typeof scene === 'function' ? 'work' : 'interval'),
    traces: [],
  };
  const now = options.now ?? runtimeNow;
  const observer = options.sample_gc ? await GcObservation.create() : undefined;
  const observation = new GcScope(observer);
  const prepared = await prepareScene(scene, profile, gpu);
  const boundaries = new Float64Array(frames + 1);
  const work = new Float64Array(frames);
  const trace: FrameTrace = { intervalMs: [], workMs: [] };
  if (idleHz !== undefined) trace.idleHz = idleHz;
  let i = 0;
  try {
    // Verify native trace coverage before the first warm-up step.
    if (observer && typeof options.gc === 'function' && !options.gc.fallback) options.gc();
    const step = () => {
      const index = i - warmup;
      if (index >= 0) prepared.begin?.();
      const before = now();
      let result;
      try {
        result = prepared.step(steps[i], index);
        if (index >= 0) work[index] = now() - before;
      } finally {
        if (index >= 0) prepared.end?.();
      }
      prepared.checkSize?.(i);
      if (result && 'then' in Object(result)) {
        void Promise.resolve(result).catch(() => {});
        throw new TypeError('Frame steps must be synchronous');
      }
      if (index >= 0 && result) {
        for (const key of ['drawCalls', 'memoryBytes'] as const) {
          const value = result[key];
          if (value === undefined) continue;
          if (!Number.isFinite(value) || value < 0) throw new Error('Invalid ' + key);
          (trace[key] ??= []).push(value);
        }
      }
      i++;
    };
    const { completion } = prepared;
    if (profile.loop === 'uncapped' && completion) {
      profile.maxInFlight = 2;
      const submit = () => {
        step();
        return completion();
      };
      if (warmup) await runGpuFrames(warmup, profile.maxInFlight, submit);
      else await completion();
      observation.start();
      boundaries[0] = now();
      let finished = 0;
      await runGpuFrames(frames, profile.maxInFlight, submit, () => {
        boundaries[++finished] = now();
      });
    } else {
      await runFrameLoop(profile, idleHz, () => {
        const index = i - warmup;
        if (index === 0) observation.start();
        if (index >= 0) boundaries[index] = now();
        if (index === frames) return false;
        step();
        return true;
      });
    }
    const elapsed = boundaries[frames] - boundaries[0];
    const gc = await observation.finish(elapsed, frames, now === runtimeNow);
    trace.elapsedMs = elapsed / 1e6;
    trace.intervalMs = Array.from(work, (_, j) => (boundaries[j + 1] - boundaries[j]) / 1e6);
    trace.workMs = Array.from(work, (ns) => ns / 1e6);
    const gpuNs = await prepared.read?.();
    if (gpuNs?.every((v) => Number.isFinite(v) && v >= 0)) trace.gpuMs = gpuNs.map((ns) => ns / 1e6);
    for (const metric of [trace.drawCalls, trace.memoryBytes]) {
      if (metric && metric.length !== frames)
        throw new Error('Return frame counters on every measured step');
    }
    profile.traces.push(trace);
    const observed =
      profile.metric === 'gpu'
        ? trace.gpuMs
        : profile.metric === 'work'
          ? trace.workMs
          : trace.intervalMs;
    return {
      ...frameStats(profile),
      gc,
      timingShift: observed && samplingShift(Float64Array.from(observed), options.warmup_tolerance!),
      ...(profile.metric === 'work'
        ? clockWarning(median(trace.workMs) * 1e6, options.batch_floor)
        : {}),
    };
  } finally {
    observation.cancel();
    prepared.dispose?.();
  }
}

/** Keep the original order for the graph. The shared stats use nanoseconds. */
export function frameStats(profile: FrameProfile): Stats {
  const samples = Float64Array.from(
    profile.traces.flatMap((t) => t.intervalMs),
    (ms) => ms * 1e6
  );
  return {
    kind: 'frames',
    frames: profile,
    debug: '',
    ticks: samples.length,
    ...sampleStats(samples, 'nearest'),
    plan: {
      batch: false,
      batch_samples: 1,
      batch_unroll: 1,
      samples: profile.frames,
      ...(profile.native ? { frameHz: profile.hz } : {}),
    },
  };
}
