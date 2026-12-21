import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

describe('CLI options', () => {
  let cwd: string;

  afterEach(() => {
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  });

  function cli(...args: string[]) {
    return [fileURLToPath(new URL('../src/cli/cli.ts', import.meta.url)), ...args];
  }

  function run(...args: string[]) {
    cwd = mkdtempSync(join(tmpdir(), 'labs-cli-'));
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(
      join(cwd, 'labs.config.ts'),
      `import { defineConfig } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
      export default defineConfig({ benchDir: '.', blockTime: 1e-9, minSamples: 2, blocks: 1 });`
    );
    for (const [name, tag] of [
      ['alpha', '@fast'],
      ['beta', '@fast'],
      ['gamma', '@slow'],
    ])
      writeFileSync(
        join(cwd, `${name}.bench.ts`),
        `import { bench } from '@pmndrs/labs'; bench('${name} ${tag}', () => 1);`
      );
    return spawnSync(process.execPath, cli(...args), { cwd, encoding: 'utf8', timeout: 30_000 });
  }

  it('prints usage for --help without a config', () => {
    const output = run('--help');
    expect(output.status).toBe(0);
    expect(output.stdout).toContain('labs [files...] [options]');
    expect(output.stdout).toContain('--against <rev|dir>');
  });

  it('rejects an unknown option before running', () => {
    const output = run('--blcoks', '4');
    expect(output.status).toBe(1);
    expect(output.stderr).toContain('Unknown option "--blcoks" for labs run');
  });

  it('takes every positional as a filter token', () => {
    const output = run('--no-save', '--json', 'alpha', 'beta @fast');
    expect(output.status, output.stderr).toBe(0);
    const files = JSON.parse(output.stdout).benches.map((bench: { file: string }) => bench.file);
    expect(files).toEqual(['alpha.bench.ts', 'beta.bench.ts']);
  });

  it('matches bench paths and excludes scratch and saved results', () => {
    cwd = mkdtempSync(join(tmpdir(), 'labs-discovery-'));
    writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(cwd, 'labs.config.ts'),
      `import { defineConfig } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
       export default defineConfig({ benchDir: '.', resultsDir: 'suites/output',
         benchMatch: './suites/{api,ui,.labs,output}/**/*.bench.{js,ts}', blockTime: 1e-9, blocks: 2 });`
    );
    for (const dir of [
      'suites/api/nested',
      'suites/ui',
      'suites/.labs',
      'suites/output',
      'other/api',
    ]) {
      mkdirSync(join(cwd, dir), { recursive: true });
      const name = dir.split('/').at(-1)!;
      writeFileSync(
        join(cwd, dir, name + (name === 'ui' ? '.bench.js' : '.bench.ts')),
        `import { bench } from '@pmndrs/labs'; bench('${name}', () => 1);`
      );
    }
    const output = spawnSync(process.execPath, cli('--no-save', '--json'), { cwd, encoding: 'utf8' });
    expect(output.status, output.stderr).toBe(0);
    expect(JSON.parse(output.stdout).benches.map((bench: { name: string }) => bench.name)).toEqual([
      'nested',
      'ui',
    ]);
  });

  it(
    'keeps equal filenames in different directories distinct in saved comparisons',
    { timeout: 30_000 },
    () => {
      cwd = mkdtempSync(join(tmpdir(), 'labs-paths-'));
      writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
      writeFileSync(
        join(cwd, 'labs.config.ts'),
        `import { defineConfig } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
      export default defineConfig({benchDir:'benches', blocks:2, gc:false, heap:false})`
      );
      const command = (...args: string[]) =>
        spawnSync(process.execPath, cli(...args), { cwd, encoding: 'utf8' });
      for (const folder of ['alpha', 'beta']) {
        const dir = join(cwd, 'benches', folder);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'scene.bench.ts'),
          `import {bench} from '@pmndrs/labs'
        bench.frames('draw', { hz: 'uncapped', samples: 3, warmup: 0 }, function*(){yield ()=>{}})`
        );
        const saved = command(folder, '-n', folder, '--json');
        expect(saved.status, saved.stderr).toBe(0);
        expect(JSON.parse(saved.stdout).benches[0].file).toBe(folder + '/scene.bench.ts');
      }
      const output = command('compare', 'alpha', 'beta', '--fail-on-slower', '--json');
      expect(output.status, output.stderr).toBe(2);
      expect(JSON.parse(output.stdout)).toMatchObject({
        outcome: 'incomplete',
        benches: [
          { file: 'alpha/scene.bench.ts', verdict: 'missing' },
          { file: 'beta/scene.bench.ts', verdict: 'missing' },
        ],
      });
      const terminal = command('compare', '--last');
      expect(terminal.status).toBe(0);
      expect(terminal.stdout).toContain('alpha/scene.bench.ts');
      expect(terminal.stdout).toContain('beta/scene.bench.ts');
      expect(terminal.stdout).toContain('matched: 0');
    }
  );

  it('runs only the benches a name filter selects', () => {
    const output = run('--no-save', '--json', '-F', 'GAM');
    expect(output.status, output.stderr).toBe(0);
    const names = JSON.parse(output.stdout).benches.map((bench: { name: string }) => bench.name);
    expect(names).toEqual(['gamma']);
  });

  it('saves the Node host when a benchmark installs a DOM', () => {
    cwd = mkdtempSync(join(tmpdir(), 'labs-dom-'));
    writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(cwd, 'labs.config.ts'),
      `import { defineConfig } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
       export default defineConfig({ benchDir: '.', blocks: 2, blockTime: 1e-9 });`
    );
    writeFileSync(
      join(cwd, 'dom.bench.ts'),
      `import { bench } from '@pmndrs/labs';
       Object.assign(globalThis, { window: globalThis, document: {} });
       bench('render', () => 1);`
    );

    const output = spawnSync(process.execPath, cli('-n', 'dom'), { cwd, encoding: 'utf8' });
    expect(output.status, output.stderr).toBe(0);
    const saved = JSON.parse(readFileSync(join(cwd, '.labs/results/dom.json'), 'utf8'));
    expect(saved.hardware).toMatchObject({
      runtime: 'node',
      arch: `${process.arch}-${process.platform}`,
      cpu: cpus()[0]?.model || null,
    });
    expect(saved.context.version).toBe(process.versions.node);
  });

  it('applies the same strict policy when a requested comparison has no baseline or no cases', () => {
    const empty = run(
      '--compare',
      '--no-save',
      '--json',
      '--fail-on-slower',
      'alpha',
      '-F',
      'absent'
    );
    expect(empty.status, empty.stderr).toBe(2);
    expect(JSON.parse(empty.stdout).comparison.outcome).toBe('incomplete');
    const missing = spawnSync(
      process.execPath,
      cli('alpha', '--compare', '--no-save', '--json', '--fail-on-slower'),
      { cwd, encoding: 'utf8' }
    );
    expect(missing.status, missing.stderr).toBe(2);
    expect(JSON.parse(missing.stdout).comparison).toMatchObject({
      outcome: 'incomplete',
      failures: ['No baseline set'],
    });
    const saved = spawnSync(process.execPath, cli('alpha', '--quick', '-n', 'preview', '--json'), {
      cwd,
      encoding: 'utf8',
    });
    expect(saved.status, saved.stderr).toBe(0);
    const replay = spawnSync(
      process.execPath,
      cli('compare', 'preview', '--json', '--fail-on-slower'),
      {
        cwd,
        encoding: 'utf8',
      }
    );
    expect(replay.status, replay.stderr).toBe(2);
    expect(JSON.parse(replay.stdout)).toMatchObject({
      outcome: 'incomplete',
      candidate: 'preview',
      failures: ['No baseline set'],
    });
  });

  it('compares two saved results by name', () => {
    expect(run('-n', 'one', 'alpha').status).toBe(0);
    expect(
      spawnSync(process.execPath, cli('-n', 'two', 'alpha'), { cwd, encoding: 'utf8' }).status
    ).toBe(0);
    const output = spawnSync(process.execPath, cli('compare', 'one', 'two', '--json'), {
      cwd,
      encoding: 'utf8',
    });
    expect(output.status, output.stderr).toBe(0);
    expect(JSON.parse(output.stdout).benches).toHaveLength(1);
    const self = spawnSync(
      process.execPath,
      cli('compare', 'one', 'one', '--json', '--fail-on-slower'),
      {
        cwd,
        encoding: 'utf8',
      }
    );
    expect(self.status, self.stderr).toBe(2);
    expect(JSON.parse(self.stdout)).toMatchObject({
      outcome: 'incomplete',
      failures: ['Saved result is the baseline'],
    });
    const extra = spawnSync(process.execPath, cli('compare', 'one', 'two', 'three'), {
      cwd,
      encoding: 'utf8',
    });
    expect(extra.status).toBe(1);
    expect(extra.stderr).toContain('at most two result names');
  });

  it('shows the advice for a package without a type once instead of in every worker', () => {
    cwd = mkdtempSync(join(tmpdir(), 'labs-cli-'));
    writeFileSync(join(cwd, 'package.json'), '{}');
    writeFileSync(
      join(cwd, 'labs.config.ts'),
      `import { defineConfig } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
      export default defineConfig({ benchDir: '.', blockTime: 1e-9, minSamples: 2, blocks: 2 });`
    );
    writeFileSync(
      join(cwd, 'work.bench.ts'),
      `import { bench } from '@pmndrs/labs'; const value: number = 1; bench('work', () => value);`
    );
    const output = spawnSync(process.execPath, cli('--no-save', '--json'), {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(output.status, output.stderr).toBe(0);
    expect(JSON.parse(output.stdout).benches).toHaveLength(1);
    expect(output.stderr.match(/MODULE_TYPELESS_PACKAGE_JSON/g)).toHaveLength(1);
  });

  it('rejects run options on subcommands', () => {
    const output = run('compare', 'v1', '--blocks=4');
    expect(output.status).toBe(1);
    expect(output.stderr).toContain('Unknown option "--blocks" for labs compare');
  });
});
