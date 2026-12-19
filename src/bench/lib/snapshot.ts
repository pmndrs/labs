import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { Snapshot } from '../types.ts';

/** Serializes supported values deterministically for equality and hashing. */
export function serialize(value: unknown): string {
  const seen = new Set<object>();

  const walk = (v: unknown): string => {
    if (v === null) return 'null';
    switch (typeof v) {
      case 'undefined':
        return 'undefined';
      case 'boolean':
      case 'number':
        return String(v);
      case 'bigint':
        return `${v}n`;
      case 'string':
        return JSON.stringify(v);
      case 'symbol':
        return v.toString();
      case 'function':
        return `[Function ${v.name || 'anonymous'}]`;
    }

    const o = v as object;
    if (seen.has(o)) throw new TypeError('cannot serialize a circular structure');
    seen.add(o);

    try {
      // Array.from preserves sparse slots as undefined.
      if (Array.isArray(o)) return `[${Array.from(o, walk).join(',')}]`;
      if (o instanceof DataView) {
        return `DataView[${Array.from(new Uint8Array(o.buffer, o.byteOffset, o.byteLength)).join(',')}]`;
      }
      if (ArrayBuffer.isView(o)) return `${o.constructor.name}[${Array.from(o as any).join(',')}]`;
      if (o instanceof ArrayBuffer) return `ArrayBuffer[${Array.from(new Uint8Array(o)).join(',')}]`;
      if (o instanceof Date) return `Date(${o.getTime()})`;
      if (o instanceof RegExp) return String(o);
      if (o instanceof Error) return `${o.name}(${JSON.stringify(o.message)})`;
      if (o instanceof Map) {
        const entries = [...o].map(([k, val]) => `${walk(k)}=>${walk(val)}`).sort();
        return `Map{${entries.join(',')}}`;
      }
      if (o instanceof Set) return `Set{${[...o].map(walk).sort().join(',')}}`;

      const ctor = (o as any).constructor;
      const tag = ctor && ctor !== Object ? ctor.name : '';
      const fields = Object.keys(o)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${walk((o as any)[k])}`);
      return `${tag}{${fields.join(',')}}`;
    } finally {
      seen.delete(o);
    }
  };

  return walk(value);
}

/** Extracts a JSON-safe numeric snapshot within the value limit. */
function numeric(value: unknown, budget: { left: number }): Snapshot | null {
  if (typeof value === 'number') {
    if (--budget.left < 0) return null;
    return Number.isFinite(value) ? value : String(value);
  }
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) value = Array.from(value as any);
  if (!Array.isArray(value)) return null;
  const out: Snapshot[] = [];
  for (const item of value) {
    const n = numeric(item, budget);
    if (n === null) return null;
    out.push(n);
  }
  return out;
}

function digest(text: string) {
  return bytesToHex(sha256(new TextEncoder().encode(text))).slice(0, 16);
}

/** Capture bound values before setup can mutate them or worker transport can erase their types. */
export function argumentDigest(args: Record<string, unknown>) {
  const names = Object.keys(args).sort();
  if (names.length) return inputDigest(names.map((name) => [name, args[name]]));
}

/** Preserves numeric values and hashes other outputs. */
export function toSnapshot(value: unknown): Snapshot {
  return numeric(value, { left: 16384 }) ?? digest(serialize(value));
}

/** Replay inputs preserve iteration order, sparse slots and shared references within a step. */
export function inputDigest(inputs: unknown[]) {
  const ids = new Map<object, number>();
  function encode(value: unknown): unknown {
    if (typeof value === 'function' || typeof value === 'symbol')
      throw new TypeError('Unsupported frame input ' + typeof value);
    if (typeof value === 'number' && Object.is(value, -0)) return '-0';
    if (value === null || typeof value !== 'object') return serialize(value);
    const id = ids.get(value);
    if (id !== undefined) return ['ref', id];
    ids.set(value, ids.size);
    if (value instanceof Map)
      return ['map', ...Array.from(value, ([k, v]) => [encode(k), encode(v)])];
    if (value instanceof Set) return ['set', ...Array.from(value, encode)];
    if (ArrayBuffer.isView(value))
      return [value.constructor.name, value.byteOffset, value.byteLength, encode(value.buffer)];
    if (value instanceof ArrayBuffer) return ['bytes', bytesToHex(new Uint8Array(value))];
    if (value instanceof Date || value instanceof RegExp) return serialize(value);
    if (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype) {
      const entries = Object.entries(value).map(([key, item]) => [key, encode(item)]);
      return Array.isArray(value) ? ['array', value.length, entries] : ['object', entries];
    }
    throw new TypeError('Unsupported frame input ' + Object.prototype.toString.call(value));
  }
  return digest(JSON.stringify(inputs.map(encode)));
}

/** Compares finite numbers with relative tolerance and an absolute floor at one. */
function close(a: number, b: number, tolerance: number): boolean {
  if (a === b) return true;
  return Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b));
}

/** Compares finite numbers with tolerance and other values exactly. */
export function snapshotsDiffer(a: Snapshot, b: Snapshot, tolerance: number): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a !== b;
  if (typeof a === 'number' || typeof b === 'number') {
    return typeof a !== typeof b || !close(a as number, b as number, tolerance);
  }
  if (a.length !== b.length) return true;
  return a.some((item, i) => snapshotsDiffer(item, b[i], tolerance));
}
