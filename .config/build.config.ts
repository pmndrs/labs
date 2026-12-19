import { fileURLToPath } from 'node:url';

import { defineConfig } from 'tsdown';

const cwd = fileURLToPath(new URL('..', import.meta.url));

export default defineConfig([
  {
    cwd,
    entry: {
      index: './src/index.ts',
      'cli/cli': './src/cli/cli.ts',
      worker: './src/worker.ts',
    },
    format: ['esm', 'cjs'],
    outExtensions({ format }) {
      return {
        js: format === 'es' ? '.mjs' : '.cjs',
        dts: format === 'es' ? '.d.ts' : '.d.cts',
      };
    },
    tsconfig: './tsconfig.build.json',
    // TypeScript only reads library references before the first declaration.
    banner: { dts: '/// <reference lib="dom" />' },
    dts: {
      generator: 'tsgo',
    },
    clean: true,
    copy: ['src/bench/inspect-scripts.cjs', 'src/ts5.d.ts'],
    deps: {
      alwaysBundle: ['fast-string-width', 'fast-string-truncated-width'],
      neverBundle: ['bun:jsc'],
    },
  },
  {
    cwd,
    entry: { browser: './src/browser.ts' },
    platform: 'browser',
    target: 'esnext',
    format: 'esm',
    outExtensions: () => ({ js: '.mjs' }),
    outputOptions: { codeSplitting: false },
    tsconfig: './tsconfig.build.json',
    dts: false,
    clean: false,
    deps: { neverBundle: ['node:perf_hooks', 'node:timers/promises', 'node:v8', 'bun:jsc'] },
  },
]);
