import { spawnSync } from 'node:child_process';

// Release builds can accept useDollarVM without exposing the debugging global.
const probe = spawnSync(
  process.env.LABS_BUN_EXECUTABLE ?? 'bun',
  [
    '-p',
    `JSON.stringify({
      executablePath: process.execPath,
      hasDollarVM: typeof globalThis.$vm?.ftlTrue === 'function'
    })`,
  ],
  { encoding: 'utf8', env: { ...process.env, BUN_JSC_useDollarVM: '1' } }
);

export const bun: { executablePath: string; hasDollarVM: boolean } | undefined =
  probe.status === 0 ? JSON.parse(probe.stdout) : undefined;
