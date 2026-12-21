/// <reference types="@webgpu/types" />

import type { Frame, FrameProfile } from '../frames.ts';
import { assertSynchronous, type Row } from '../measurements.ts';
import { gpuAdapter, timerExtension } from '../requirements.ts';
import { now } from './runtime.ts';

let shared: Promise<GPUDevice> | undefined;

/** The WebGPU device GPU benches share, created once with timestamp queries. */
export function gpuDevice(): Promise<GPUDevice> {
  return (shared ??= gpuAdapter(true).then((adapter) =>
    adapter.requestDevice({ requiredFeatures: ['timestamp-query'] })
  ));
}

/** Texture views are opaque after creation. Remember the extent of the selected mip. */
function trackRenderViews() {
  const views = new WeakMap<GPUTextureView, { width: number; height: number }>();
  const original = Object.getOwnPropertyDescriptor(GPUTexture.prototype, 'createView')!;
  const createView: GPUTexture['createView'] = original.value;
  GPUTexture.prototype.createView = function (descriptor) {
    const view = createView.call(this, descriptor);
    if (descriptor?.baseMipLevel) {
      const scale = 2 ** descriptor.baseMipLevel;
      views.set(view, {
        width: Math.max(1, Math.floor(this.width / scale)),
        height: Math.max(1, Math.floor(this.height / scale)),
      });
    } else views.set(view, this);
    return view;
  };
  return {
    views,
    restore() {
      Object.defineProperty(GPUTexture.prototype, 'createView', original);
    },
  };
}

/** One validation scope covers setup and all submissions without waiting between passes. */
export function gpuScope(frames = false) {
  let request: Promise<GPUDevice> | undefined;
  let targets: ReturnType<typeof trackRenderViews> | undefined;
  return {
    get: () =>
      (request ??= gpuDevice().then((device) => {
        if (frames) targets = trackRenderViews();
        device.pushErrorScope('validation');
        return device;
      })),
    renderSize(view: GPUTextureView | GPUTexture) {
      const size = 'width' in view ? view : targets?.views.get(view);
      if (!size) throw new Error('Create frame render targets during benchmark setup or rendering');
      return size;
    },
    async finish() {
      // Setup may have handled an unavailable device before a scope opened.
      const device = await request?.catch(() => undefined);
      targets?.restore();
      if (!device) return;
      const error = await device.popErrorScope();
      if (error) throw new Error('WebGPU validation failed: ' + error.message);
    },
  };
}

let fresh = 0;

/** Appends a unique comment so the pipeline cache cannot serve an earlier compile. */
export function freshShader(code: string): string {
  return `${code}\n// labs ${++fresh} ${Date.now()}`;
}

/**
 * Times passes on the GPU. `encode` records one pass between the given
 * timestamp writes. The sampler submits passes and resolves to a
 * pass's GPU time in nanoseconds. Four stay in flight, since the GPU clock
 * climbs only under continuous load and falls as soon as the queue runs dry,
 * so each call tops the queue up and returns the oldest pass's time. The
 * function keeps submission in the call path prepared before sampling.
 */
export interface TimedPass {
  sample: () => Promise<number>;
  encodes: number;
  /** Waits for the passes still in flight and frees the timing resources. */
  finish(): Promise<void>;
}

type Encode = (encoder: GPUCommandEncoder, timestamps: GPUComputePassTimestampWrites) => Row | void;

/** Reuse the query pair in submission order. A replay reads every interval in one mapping. */
function timestampBuffer(device: GPUDevice, count: number) {
  const query = device.createQuerySet({ type: 'timestamp', count: 2 });
  const resolve = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
  });
  const read = device.createBuffer({
    size: count * 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const timestamps = { querySet: query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 };
  return {
    submit(encode: Encode, index = 0) {
      const encoder = device.createCommandEncoder();
      const result = encode(encoder, timestamps);
      assertSynchronous(result);
      encoder.resolveQuerySet(query, 0, 2, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, read, index * 16, 16);
      device.queue.submit([encoder.finish()]);
      return result;
    },
    async read<T>(consume: (stamps: BigUint64Array) => T): Promise<T> {
      await read.mapAsync(GPUMapMode.READ);
      try {
        return consume(new BigUint64Array(read.getMappedRange()));
      } finally {
        read.unmap();
      }
    },
    dispose() {
      query.destroy();
      resolve.destroy();
      read.destroy();
    },
  };
}

function elapsedNs(stamps: BigUint64Array, index = 0) {
  return Number(stamps[2 * index + 1] - stamps[2 * index]);
}

function timedPass(device: GPUDevice, encode: Encode): TimedPass {
  const slots = Array.from({ length: 4 }, () => timestampBuffer(device, 1));
  let next = 0;
  const enqueue = () => {
    pass.encodes++;
    const slot = slots[next++ % slots.length];
    slot.submit(encode);
    return slot.read(elapsedNs);
  };
  const inflight: Array<Promise<number>> = [];
  const pass: TimedPass = {
    encodes: 0,
    async sample() {
      while (inflight.length < slots.length) inflight.push(enqueue());
      const time = await inflight.shift()!;
      inflight.push(enqueue());
      return time;
    },
    async finish() {
      try {
        await Promise.all(inflight.splice(0));
      } finally {
        for (const slot of slots) slot.dispose();
      }
    },
  };
  return pass;
}

/** Bytes a texture occupies from its size, format, mip chain and sample count. */
function textureBytes(descriptor: GPUTextureDescriptor): number {
  const size = descriptor.size as number[] | GPUExtent3DDict;
  const [width, height, depth] = Array.isArray(size)
    ? [size[0], size[1] ?? 1, size[2] ?? 1]
    : [size.width, size.height ?? 1, size.depthOrArrayLayers ?? 1];
  const format = descriptor.format;
  const starts = (...prefixes: string[]) => prefixes.some((prefix) => format.startsWith(prefix));
  const texel = starts('rgba32')
    ? 16
    : starts('rgba16', 'rg32')
      ? 8
      : starts('r16', 'rg8', 'depth16')
        ? 2
        : starts('r8', 'stencil8')
          ? 1
          : 4;
  const levels = descriptor.mipLevelCount ?? 1;
  const chain = (1 - 0.25 ** levels) / 0.75;
  return width * height * depth * texel * chain * (descriptor.sampleCount ?? 1);
}

/**
 * Counts the bytes of buffers and textures created on the device, less those
 * destroyed, until stopped. GPU memory is not readable, so what a pass
 * allocates is the measure of its memory cost, as the heap is on the CPU.
 */
export function meterAllocations(device: GPUDevice): { bytes(): number; stop(): number } {
  let bytes = 0;
  const createBuffer = device.createBuffer.bind(device);
  const createTexture = device.createTexture.bind(device);
  const track = <T extends { destroy(): void }>(resource: T, size: number): T => {
    bytes += size;
    const destroy = resource.destroy.bind(resource);
    resource.destroy = () => {
      bytes -= size;
      size = 0;
      destroy();
    };
    return resource;
  };
  device.createBuffer = (descriptor) => track(createBuffer(descriptor), descriptor.size);
  device.createTexture = (descriptor) => track(createTexture(descriptor), textureBytes(descriptor));
  let stopped = false;
  return {
    bytes: () => bytes,
    stop() {
      if (!stopped) {
        device.createBuffer = createBuffer;
        device.createTexture = createTexture;
        stopped = true;
      }
      return bytes;
    },
  };
}

export type GpuPass<Context = unknown> =
  | {
      readonly kind: 'webgpu.compute';
      readonly run: (pass: GPUComputePassEncoder, context: Context) => Row | void;
    }
  | {
      readonly kind: 'webgpu.render';
      readonly target: GPURenderPassDescriptor | ((context: Context) => GPURenderPassDescriptor);
      readonly run: (pass: GPURenderPassEncoder, context: Context) => Row | void;
    };

export interface WebGLFrame<Input = unknown> {
  readonly kind: 'webgl';
  readonly context: WebGL2RenderingContext;
  readonly run: (frame: Frame<Input>) => Row | void;
}

export type NativeFrame<Input = unknown> = WebGLFrame<Input> | GpuPass<Frame<Input>>;

/** Time a frame on the WebGL 2 context that submits its draws. */
export function webgl<Input>(
  gl: WebGL2RenderingContext,
  draw: (frame: Frame<Input>) => Row | void
): WebGLFrame<Input> {
  return { kind: 'webgl', context: gl, run: draw };
}

export const webgpu = {
  /** Time one compute pass per submission. */
  compute<Context>(
    dispatch: (pass: GPUComputePassEncoder, context: Context) => Row | void
  ): GpuPass<Context> {
    return { kind: 'webgpu.compute', run: dispatch };
  },

  /** A descriptor factory can acquire a fresh canvas texture for each pass. */
  render<Context>(
    target: GPURenderPassDescriptor | ((context: Context) => GPURenderPassDescriptor),
    draw: (pass: GPURenderPassEncoder, context: Context) => Row | void
  ): GpuPass<Context> {
    return { kind: 'webgpu.render', target, run: draw };
  },
};

function isGpuPass(step: NativeFrame | GpuPass<undefined>) {
  return step?.kind === 'webgpu.compute' || step?.kind === 'webgpu.render';
}

/** Issue the same timestamped pass for a continuous benchmark or one simulation step. */
function encodePass<Context>(
  spec: GpuPass<Context>,
  encoder: GPUCommandEncoder,
  timestampWrites: GPUComputePassTimestampWrites,
  context: Context,
  onTarget?: (view: GPUTextureView | GPUTexture) => void
): Row | void {
  if (spec.kind === 'webgpu.compute') {
    const pass = encoder.beginComputePass({ timestampWrites });
    const result = spec.run(pass, context);
    pass.end();
    return result;
  }
  const { target } = spec;
  const descriptor = typeof target === 'function' ? target(context) : target;
  assertSynchronous(descriptor);
  const passDescriptor = { ...descriptor, timestampWrites };
  if (onTarget) {
    const colors = passDescriptor.colorAttachments;
    if (!Array.isArray(colors))
      passDescriptor.colorAttachments = Array.from<GPURenderPassColorAttachment | null>(colors);
    // All attachments in a valid pass share the same render extent.
    const view =
      passDescriptor.colorAttachments.find(Boolean)?.view ??
      passDescriptor.depthStencilAttachment?.view;
    if (view) onTarget(view);
  }
  const pass = encoder.beginRenderPass(passDescriptor);
  const result = spec.run(pass, context);
  pass.end();
  return result;
}

export function gpuPass(device: GPUDevice, spec: GpuPass<undefined>) {
  if (!isGpuPass(spec))
    throw new TypeError('Expected webgpu.compute(dispatch) or webgpu.render(target, draw)');
  return timedPass(device, (encoder, timestamps) => encodePass(spec, encoder, timestamps, undefined));
}

/** One submission per step. Warm-up reuses the first slot until sampling starts. */
function recordPass(
  device: GPUDevice,
  spec: GpuPass<Frame>,
  count: number,
  onTarget: (view: GPUTextureView | GPUTexture) => void
) {
  const buffer = timestampBuffer(device, count);
  return {
    step(input: Frame, index: number) {
      return buffer.submit(
        (encoder, timestamps) => encodePass(spec, encoder, timestamps, input, onTarget),
        Math.max(0, index)
      );
    },
    read: () =>
      buffer.read((stamps) => Array.from({ length: count }, (_, i) => elapsedNs(stamps, i))),
    dispose: () => buffer.dispose(),
  };
}

/**
 * The GPU's current speed as a rate, the way the calibration probe reads the
 * CPU's. A fixed dispatch of about 100 µs, well above Chrome's 65 µs timestamp
 * quantum, runs until its timings settle, since the clock climbs under load,
 * and the median of the settled passes is the reading.
 */
export async function probeGpuRate(device: GPUDevice): Promise<number> {
  const module = device.createShaderModule({
    code: `@group(0) @binding(0) var<storage, read_write> data: array<f32>;
      @compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
        var v = data[id.x];
        for (var i = 0u; i < 32u; i++) { v = sin(v) * 1.0001 + 0.5; }
        data[id.x] = v;
      }`,
  });
  const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module } });
  const buffer = device.createBuffer({ size: (1 << 20) * 4, usage: GPUBufferUsage.STORAGE });
  const bind = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer } }],
  });
  const pass = gpuPass(
    device,
    webgpu.compute((pass) => {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bind);
      pass.dispatchWorkgroups(4096);
    })
  );
  const times: number[] = [];
  for (let i = 0; i < 64; i++) times.push(await pass.sample());
  const settled = times.slice(32).sort((a, b) => a - b);
  await pass.finish();
  buffer.destroy();
  return 1 / settled[settled.length >> 1];
}

/** Read GPU timestamps only after the last frame so the render queue stays asynchronous. */
function webglTimer(gl: WebGL2RenderingContext, required: boolean) {
  const ext = timerExtension(gl, required);
  if (!ext) return;
  const queries: WebGLQuery[] = [];
  gl.getParameter(ext.GPU_DISJOINT_EXT);
  return {
    begin() {
      const query = gl.createQuery();
      if (!query) throw new Error('Could not allocate a GPU timer query');
      queries.push(query);
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    },
    end() {
      gl.endQuery(ext.TIME_ELAPSED_EXT);
    },
    async read() {
      const until = now() + 2e9;
      gl.flush();
      while (!gl.getQueryParameter(queries.at(-1)!, gl.QUERY_RESULT_AVAILABLE)) {
        if (gl.isContextLost() || now() >= until) return;
        await new Promise((resolve) => setTimeout(resolve, 4));
      }
      if (gl.getParameter(ext.GPU_DISJOINT_EXT)) return;
      const values = queries.map((q): number => gl.getQueryParameter(q, gl.QUERY_RESULT));
      return values;
    },
    dispose() {
      for (const query of queries) gl.deleteQuery(query);
    },
  };
}

export interface PreparedFrame {
  step(frame: Frame, index: number): Row | void;
  checkSize?(frame: number): void;
  begin?(): void;
  end?(): void;
  read?(): Promise<number[] | undefined>;
  dispose?(): void;
}

/** Open timers once, after the generator has prepared the scene. */
export async function prepareGpuFrame(
  step: NativeFrame,
  profile: FrameProfile,
  gpu: ReturnType<typeof gpuScope>
): Promise<PreparedFrame> {
  function recordSize(frame: number, width: number, height: number) {
    const sizes = (profile.renderSizes ??= []);
    const last = sizes.at(-1);
    if (!last || last[1] !== width || last[2] !== height) sizes.push([frame, width, height]);
  }
  if (step?.kind === 'webgl') {
    const gl = step.context;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    profile.renderer = gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    const timer = webglTimer(gl, profile.metric === 'gpu');
    return {
      step: step.run,
      checkSize: (frame) => recordSize(frame, gl.drawingBufferWidth, gl.drawingBufferHeight),
      ...timer,
      async read() {
        const values = await timer?.read();
        if (gl.isContextLost()) throw new Error('WebGL context lost during frame benchmark');
        return values;
      },
    };
  }
  if (!isGpuPass(step))
    throw new TypeError('Expected a frame step, webgl(), webgpu.compute() or webgpu.render()');
  const device = await gpu.get();
  profile.renderer =
    'WebGPU ' +
    [device.adapterInfo?.vendor, device.adapterInfo?.architecture].filter(Boolean).join(' ');
  let target: GPUTextureView | GPUTexture;
  const pass = recordPass(device, step, profile.frames, (view) => {
    target = view;
  });
  if (step.kind === 'webgpu.compute') return pass;
  return {
    ...pass,
    checkSize(frame) {
      const size = gpu.renderSize(target);
      recordSize(frame, size.width, size.height);
    },
  };
}
