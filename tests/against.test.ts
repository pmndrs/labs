import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runWorkers } from '../src/cli/workers.ts';
import { checkoutRef, openSide, resolveRef } from '../src/cli/worktree.ts';
import { getBaseline } from '../src/store.ts';

const WORKER = fileURLToPath(new URL('../src/worker.ts', import.meta.url));
const STUB = fileURLToPath(new URL('./fixtures/turns.worker.ts', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/blocks.bench.ts', import.meta.url));

describe('worker turn protocol', () => {
  it(
    'asks for a turn before every measurement when given a channel',
    { timeout: 60_000 },
    async () => {
      const resultFile = join(tmpdir(), `labs-turns-${process.pid}.json`);
      const child = spawn(process.execPath, [WORKER], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: {
          ...process.env,
          LABS_BENCH_FILE: pathToFileURL(FIXTURE).href,
          LABS_RESULT_FILE: resultFile,
          LABS_BLOCK_TIME: '1',
          LABS_MIN_SAMPLES: '12',
          LABS_BLOCKS: '3',
        },
      });
      let turns = 0;
      child.on('message', (message) => {
        if (message !== 'turn') return;
        turns++;
        child.send('go');
      });
      const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));

      try {
        expect(code).toBe(0);
        const result = JSON.parse(readFileSync(resultFile, 'utf-8'));
        expect(result.benchmarks).toHaveLength(2);
        for (const trial of result.benchmarks) {
          expect(trial.runs[0].stats.blocks.medians).toHaveLength(3);
        }
        // One turn to start, then one per block of each bench
        expect(turns).toBe(1 + 2 * 3);
      } finally {
        rmSync(resultFile, { force: true });
      }
    }
  );
});

describe('runWorkers', () => {
  const log = join(tmpdir(), `labs-turn-log-${process.pid}`);
  afterEach(() => rmSync(log, { force: true }));

  const stub = (env: Record<string, string>) => ({
    args: [STUB],
    env: { ...process.env, LOG: log, TURNS: '3', ...env },
  });

  it('alternates turns between concurrent workers', async () => {
    await runWorkers([stub({ ID: 'a' }), stub({ ID: 'b', DELAY: '200' })]);

    // Whichever worker asks first leads, the other always follows
    expect(readFileSync(log, 'utf-8')).toMatch(/^(ababab|bababa)$/);
  });

  it('reports each worker failure on its own side', async () => {
    const errors = await runWorkers([stub({ ID: 'a' }), stub({ ID: 'b', FAIL: '1' })]);
    expect(errors[0]).toBeUndefined();
    expect(errors[1]?.message).toContain('code 3');
    expect(readFileSync(log, 'utf-8')).toMatch(/^(ababab|bababa)$/);
  });

  it('finishes timing on both sides before granting a diagnostic replay', async () => {
    await runWorkers([
      stub({ ID: 'a', TURNS: '1', DIAGNOSTICS: '1' }),
      stub({ ID: 'b', DIAGNOSTICS: '1' }),
    ]);
    expect(readFileSync(log, 'utf-8')).toMatch(/^(abbb|babb)(AB|BA)$/);
  });

  it('finishes the surviving worker when its peer fails before requesting a turn', async () => {
    const errors = await runWorkers([stub({ ID: 'a' }), stub({ ID: 'b', FAIL_BEFORE_TURN: '1' })]);
    expect(errors[0]).toBeUndefined();
    expect(errors[1]?.message).toContain('code 3');
    expect(readFileSync(log, 'utf-8')).toBe('aaa');
  });
});

describe('checkoutRef', () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] })
      .toString()
      .trim();

  function setup() {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'labs-repo-')));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'labs@test');
    git('config', 'user.name', 'labs');
    mkdirSync(join(repo, 'node_modules', 'dep'), { recursive: true });
    mkdirSync(join(repo, 'benches'));
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
    writeFileSync(join(repo, 'benches', 'a.bench.ts'), 'export const version = 1;\n');
    git('add', '.');
    git('commit', '-q', '-m', 'v1');
    writeFileSync(join(repo, 'benches', 'a.bench.ts'), 'export const version = 2;\n');
    git('commit', '-q', '-am', 'v2');
  }

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('checks out the revision with the working checkout dependencies', () => {
    setup();
    const checkout = checkoutRef(join(repo, 'benches'), 'HEAD~1', join(repo, 'benches'));

    try {
      expect(checkout.git).toEqual({
        commit: git('rev-parse', 'HEAD~1'),
        branch: null,
        dirty: false,
      });
      expect(readFileSync(join(checkout.dir, 'benches', 'a.bench.ts'), 'utf-8')).toContain(
        'version = 1'
      );
      expect(realpathSync(join(checkout.dir, 'node_modules', 'dep'))).toBe(
        join(repo, 'node_modules', 'dep')
      );
      expect(git('worktree', 'list').split('\n')).toHaveLength(2);
    } finally {
      checkout.dispose();
    }

    expect(existsSync(checkout.dir)).toBe(false);
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('uses an existing worktree as given and links only the dependencies it lacks', () => {
    setup();
    const tree = realpathSync(mkdtempSync(join(tmpdir(), 'labs-agent-')));
    git('worktree', 'add', '--quiet', '-b', 'agent', tree, 'HEAD~1');
    writeFileSync(join(tree, 'benches', 'a.bench.ts'), 'export const version = 3;\n');
    const checkout = openSide(join(repo, 'benches'), tree, join(repo, 'benches'));

    try {
      expect(checkout.dir).toBe(tree);
      expect(checkout.git).toEqual({
        commit: git('rev-parse', 'HEAD~1'),
        branch: 'agent',
        dirty: true,
      });
      expect(realpathSync(join(tree, 'node_modules', 'dep'))).toBe(join(repo, 'node_modules', 'dep'));
    } finally {
      checkout.dispose();
    }

    // The tree and its edits survive, only the link labs made is gone
    expect(readFileSync(join(tree, 'benches', 'a.bench.ts'), 'utf-8')).toContain('version = 3');
    expect(existsSync(join(tree, 'node_modules'))).toBe(false);
    expect(() => openSide(repo, tmpdir(), repo)).toThrow('is not a git checkout');
    rmSync(tree, { recursive: true, force: true });
  });

  it('names the branch a revision points at and rejects unknown revisions', () => {
    setup();
    expect(resolveRef(repo, 'main').branch).toBe('main');
    expect(resolveRef(repo, 'main').commit).toBe(git('rev-parse', 'HEAD'));
    expect(() => resolveRef(repo, 'nope')).toThrow('Unknown git revision "nope"');
  });
});

describe('comparing checkouts through the CLI', () => {
  let dir: string;
  let repo: string;
  let project: string;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../src/cli/cli.ts', import.meta.url)), ...args],
      { cwd: project, encoding: 'utf8', timeout: 30_000 }
    );

  function installLabs(tree: string) {
    const pkg = join(tree, 'node_modules', '@pmndrs', 'labs');
    mkdirSync(pkg, { recursive: true });
    cpSync(fileURLToPath(new URL('../src', import.meta.url)), join(pkg, 'src'), { recursive: true });
    writeFileSync(
      join(pkg, 'package.json'),
      JSON.stringify({ name: '@pmndrs/labs', type: 'module', exports: './src/index.ts' })
    );
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'labs-cli-')));
    repo = join(dir, 'repo');
    project = join(repo, 'project');
    mkdirSync(join(project, 'benches'), { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'labs@test');
    git('config', 'user.name', 'labs');
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n.labs\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(
      join(project, 'labs.config.ts'),
      `import { defineConfig } from ${JSON.stringify(new URL('../src/config.ts', import.meta.url).href)};
       export default defineConfig({ benchDir: 'benches', blocks: 2, blockTime: 0.001, minSamples: 2, heap: false });`
    );
    writeFileSync(join(project, 'payload.txt'), 'reference');
    writeFileSync(
      join(project, 'benches', 'value.bench.ts'),
      `import { bench } from '@pmndrs/labs';
       import { readFileSync } from 'node:fs';
       bench(readFileSync('payload.txt', 'utf8'), () => Array.from({ length: 100 }, (_, i) => i).join(','));`
    );
    git('add', '.');
    git('commit', '-q', '-m', 'reference');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('accounts for a removed suite even when the candidate has no benchmark directory', () => {
    rmSync(join(project, 'benches'), { recursive: true });
    const live = cli('--against', 'HEAD', '--json', '--fail-on-slower');
    expect(live.status, live.stderr).toBe(2);
    const { comparison } = JSON.parse(live.stdout);
    expect(comparison).toMatchObject({
      outcome: 'incomplete',
      benches: [{ file: 'value.bench.ts', verdict: 'missing', reason: 'only in baseline' }],
    });
    const replay = cli('compare', '--last', '--json', '--fail-on-slower');
    expect(replay.status, replay.stderr).toBe(2);
    expect(JSON.parse(replay.stdout)).toEqual(comparison);
  });

  it('preserves a later reference block failure on replay', () => {
    const file = join(project, 'benches', 'value.bench.ts');
    writeFileSync(
      file,
      `import { bench } from '@pmndrs/labs';
      import { existsSync, writeFileSync } from 'node:fs';
      bench('move', function* () {
        if (existsSync('ran')) throw new Error('broken reference');
        writeFileSync('ran', '');
        yield () => Array.from({ length: 100 }, (_, i) => i).join(',');
      });`
    );
    git('add', '.');
    git('commit', '-qm', 'broken reference');
    writeFileSync(file, `import { bench } from '@pmndrs/labs'; bench('move', () => 1);`);
    const live = cli('--against', 'HEAD', '--json', '--fail-on-slower');
    expect(live.status, live.stderr).toBe(1);
    const { comparison } = JSON.parse(live.stdout);
    expect(comparison).toMatchObject({
      outcome: 'failed',
      benches: [{ verdict: 'failed', reason: expect.stringContaining('broken reference') }],
    });
    for (const args of [[], ['--fail-on-slower']]) {
      const replay = cli('compare', '--last', '--json', ...args);
      expect(replay.status, replay.stderr).toBe(1);
      expect(JSON.parse(replay.stdout)).toEqual(comparison);
    }
  });

  it('keeps both worker failures when the same file crashes on each side', () => {
    const file = join(project, 'benches', 'broken.bench.ts');
    writeFileSync(file, 'throw new Error("broken before");');
    git('add', '.');
    git('commit', '-qm', 'broken before');
    writeFileSync(file, 'throw new Error("broken after");');
    const live = cli('--against', 'HEAD', '--json');
    expect(live.status, live.stderr).toBe(1);
    const { comparison } = JSON.parse(live.stdout);
    expect(comparison.outcome).toBe('failed');
    expect(comparison.benches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: 'broken.bench.ts',
          verdict: 'failed',
          reason: expect.stringMatching(/baseline.*broken before/),
        }),
        expect.objectContaining({
          file: 'broken.bench.ts',
          verdict: 'failed',
          reason: expect.stringMatching(/candidate.*broken after/),
        }),
      ])
    );
    const replay = cli('compare', '--last', '--json');
    expect(replay.status, replay.stderr).toBe(1);
    expect(JSON.parse(replay.stdout)).toEqual(comparison);
  });

  it('compares bound values before setup or transport can erase them', { timeout: 40000 }, () => {
    const file = join(project, 'benches', 'value.bench.ts');
    const write = (size: number) =>
      writeFileSync(
        file,
        `import { bench } from '@pmndrs/labs';
      bench('traverse', { args: { nodes: [new Set(Array.from({ length: ${size} }, (_, i) => i))], seed: [1n] } }, function* ({ get }) {
        const nodes = get('nodes');
        const copy = Array.from(nodes);
        nodes.clear();
        yield () => copy.join(',');
      });`
      );
    write(15);
    git('add', '.');
    git('commit', '-qm', 'small set');
    write(1500);
    const live = cli('--against', 'HEAD', '--json', '--fail-on-slower');
    expect(live.status, live.stderr).toBe(2);
    const { comparison } = JSON.parse(live.stdout);
    expect(comparison.benches).toMatchObject([
      { verdict: 'skipped', reason: 'Benchmark arguments differ' },
    ]);
    const replay = cli('compare', '--last', '--json', '--fail-on-slower');
    expect(replay.status, replay.stderr).toBe(2);
    expect(JSON.parse(replay.stdout)).toEqual(comparison);
  });

  it('checks the final state of later frame replays before judging speed', { timeout: 40000 }, () => {
    const file = join(project, 'benches', 'scene.bench.ts');
    const source = `import { bench } from '@pmndrs/labs';
      import { existsSync, writeFileSync } from 'node:fs';
      bench.frames('scene', { hz: 'uncapped', samples: 2, warmup: 0 }, function*(){
        yield () => {};
        return { snapshot: 10 };
      });`;
    writeFileSync(file, source);
    git('add', '.');
    git('commit', '-qm', 'scene');
    const config = join(project, 'labs.config.ts');
    const original = readFileSync(config, 'utf8');
    const tolerance = (value: number) =>
      writeFileSync(config, original.replace('blocks: 2', `blocks: 2, snapshotTolerance: ${value}`));
    tolerance(0.01);
    const vary = (first: number, next: number) => {
      writeFileSync(
        file,
        source.replace(
          'return { snapshot: 10 };',
          `
        const seen = existsSync('seen');
        writeFileSync('seen', '');
        return { snapshot: seen ? ${next} : ${first} };`
        )
      );
    };
    // Each step is within 1% of the previous value, but the second exceeds 1% of the baseline.
    vary(10.08, 10.16);
    const output = cli('scene', '--against', 'HEAD', '--json');
    expect(output.status, output.stderr).toBe(1);
    expect(JSON.parse(output.stdout).comparison.benches[0].verdict).toBe('changed');
    const reopened = cli('compare', '--last', '--json');
    expect(reopened.status, reopened.stderr).toBe(1);
    expect(JSON.parse(reopened.stdout).benches[0].verdict).toBe('changed');

    tolerance(0.02);
    const relaxed = cli('compare', '--last', '--json');
    expect(relaxed.status, relaxed.stderr).toBe(0);
    expect(JSON.parse(relaxed.stdout).benches[0].verdict).toBe('inconclusive');

    tolerance(0.01);
    rmSync(join(project, 'seen'));
    vary(10.08, 9.92);
    const within = cli('scene', '--against', 'HEAD', '--no-save', '--json');
    expect(within.status, within.stderr).toBe(0);
    expect(JSON.parse(within.stdout).comparison.benches[0].verdict).toBe('inconclusive');
  });

  it(
    'pairs every shared frame replay across additions, removals and reordering',
    { timeout: 40000 },
    () => {
      const file = join(project, 'benches', 'scene.bench.ts');
      const write = (names: string[]) =>
        writeFileSync(
          file,
          `import { bench } from '@pmndrs/labs';
      for (const name of ${JSON.stringify(names)}) {
        bench.frames(name, { hz: 'uncapped', samples: 2, warmup: 0 }, function*(){
          yield () => {};
        });
      }`
        );
      write(['b', 'removed', 'd']);
      git('add', '.');
      git('commit', '-qm', 'scenes');
      write(['a', 'd', 'c', 'b', 'e']);
      const output = cli('scene', '--against', 'HEAD', '--no-save', '--json');
      expect(output.status, output.stderr).toBe(0);
      const { benches, reference, comparison } = JSON.parse(output.stdout);
      for (const name of ['b', 'd']) {
        const pairs = (rows: typeof benches) =>
          rows
            .find((b: { name: string }) => b.name === name)
            .frames.traces.map((t: { pair: string }) => t.pair);
        expect(pairs(benches)).toEqual([expect.any(String), expect.any(String)]);
        expect(pairs(benches)).toEqual(pairs(reference.benches));
        expect(comparison.benches).toContainEqual(expect.objectContaining({ name, paired: true }));
      }
    }
  );

  it('refuses different arguments under the same scene name', { timeout: 40000 }, () => {
    const file = join(project, 'benches', 'scene.bench.ts');
    const source = `import { bench } from '@pmndrs/labs';
      bench.frames('scene', { hz: 'uncapped', samples: 3, warmup: 0, args: { size: [1000] } }, function*({get}){
        const size = get('size');
        yield () => ({ drawCalls: size });
      });`;
    writeFileSync(file, source);
    git('add', '.');
    git('commit', '-qm', 'scene');
    writeFileSync(file, source.replace('1000', '200'));
    const output = cli('scene', '--against', 'HEAD', '--json');
    expect(output.status, output.stderr).toBe(0);
    const { benches, reference, comparison } = JSON.parse(output.stdout);
    expect(benches[0].frames.args).not.toBe(reference.benches[0].frames.args);
    expect(comparison.benches[0]).toMatchObject({
      verdict: 'skipped',
      reason: expect.stringContaining('args'),
    });
    const replay = cli('compare', '--last', '--json');
    expect(JSON.parse(replay.stdout).benches).toEqual(comparison.benches);
  });

  it('times matching argument cases back to back with separate probes', { timeout: 40000 }, () => {
    const path = join(dir, 'order');
    const file = join(project, 'benches', 'scene.bench.ts');
    const write = (side: string, sizes: number[]) =>
      writeFileSync(
        file,
        `
      import {bench} from '@pmndrs/labs'
      import {appendFileSync} from 'node:fs'
      bench.frames('scene $size',{ hz: 'uncapped', warmup: 0, samples: 3, args: { size: ${JSON.stringify(sizes)} } }, function*({get}){
        appendFileSync(${JSON.stringify(path)}, '${side}'+get('size'))
        yield ()=>{}
      })
    `
      );
    write('A', [1, 2, 3]);
    git('add', '.');
    git('commit', '-qm', 'cases');
    write('B', [3, 1, 2]);
    const output = cli('scene', '--against', 'HEAD', '--no-save', '--json');
    expect(output.status, output.stderr).toBe(0);
    const { benches, reference } = JSON.parse(output.stdout);
    const order = readFileSync(path, 'utf8');
    const pairs = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const size = 1 + (i % 3);
      expect(order.slice(i * 4, i * 4 + 4)).toMatch(
        new RegExp('^(A' + size + 'B' + size + '|B' + size + 'A' + size + ')$')
      );
      const row = (rows: typeof benches) =>
        rows.find((b: { name: string }) => b.name === 'scene ' + size).frames.traces[
          Math.floor(i / 3)
        ];
      const trace = row(benches);
      expect(trace.pair).toBeTruthy();
      expect(trace.pair).toBe(row(reference.benches).pair);
      expect(trace.cpuRate).toBeGreaterThan(0);
      expect(trace.pairedCpuRate).toBe(row(reference.benches).cpuRate);
      expect(row(reference.benches).pairedCpuRate).toBe(trace.cpuRate);
      pairs.add(trace.pair);
    }
    expect(pairs.size).toBe(6);
  });

  it('keeps quick runs out of the baseline', { timeout: 40000 }, () => {
    const labs = join(project, '.labs');
    const preview = cli('value', '--quick', '-n', 'preview', '--json');
    expect(preview.status, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ saved: true, baseline: false });
    expect(getBaseline(labs)).toBeUndefined();
    expect(cli('baseline', 'preview').status).toBe(1);
    expect(cli('value', '--quick', '--baseline').status).toBe(1);
    const full = cli('value', '-n', 'full', '--json');
    expect(full.status, full.stderr).toBe(0);
    expect(getBaseline(labs)).toBe('full');
    expect(cli('value', '--quick', '-n', 'full', '--force').status).toBe(1);
  });

  it('pairs frame replays and refuses a different action sequence', { timeout: 40000 }, () => {
    const file = join(project, 'benches', 'scene.bench.ts');
    const code = `import { bench } from '@pmndrs/labs'
      bench.frames('scene', { hz: 120, samples: 6, warmup: 2 }, function*(){
        let x=0
        yield { input: ({index: i})=>i+1, step({input}){x+=input} }
        return { snapshot: x }
      })`;
    writeFileSync(file, code);
    git('add', '.');
    git('commit', '-qm', 'scene');
    const output = cli('scene', '--against', 'HEAD', '--json');
    expect(output.status, output.stderr).toBe(0);
    const { benches, reference, comparison } = JSON.parse(output.stdout);
    const frames = benches[0].frames;
    expect(frames.traces).toHaveLength(2);
    expect(frames.traces[0].intervalMs).toHaveLength(6);
    expect(frames.traces[0].pair).toBeTruthy();
    expect(frames.traces[0].pair).toEqual(reference.benches[0].frames.traces[0].pair);
    expect(comparison.benches[0]).toMatchObject({ paired: true, verdict: 'inconclusive' });
    const replay = cli('compare', '--last', '--json');
    expect(JSON.parse(replay.stdout).benches).toEqual(comparison.benches);

    writeFileSync(file, code.replace('i+1', 'i+2'));
    const quick = cli('scene', '--against', 'HEAD', '--quick', '--no-save', '--json');
    expect(quick.status, quick.stderr).toBe(0);
    const changed = JSON.parse(quick.stdout);
    expect(changed.benches[0].frames.traces).toHaveLength(1);
    expect(changed.comparison.benches[0]).toMatchObject({
      verdict: 'skipped',
      reason: expect.stringContaining('inputs'),
    });
  });

  it(
    'measures both checkouts with separate Labs installs and their own working directories',
    { timeout: 40_000 },
    () => {
      const reference = join(dir, 'reference');
      git('worktree', 'add', '--quiet', '--detach', reference, 'HEAD');
      installLabs(repo);
      installLabs(reference);
      writeFileSync(join(project, 'payload.txt'), 'candidate');

      const child = cli('--against', reference, '--no-save', '--json');
      expect(child.status, child.stderr).toBe(0);
      const result = JSON.parse(child.stdout);
      expect(result.crashes).toEqual([]);
      expect(result.benches.map((bench: { name: string }) => bench.name)).toEqual(['candidate']);
      expect(result.reference.benches.map((bench: { name: string }) => bench.name)).toEqual([
        'reference',
      ]);
    }
  );

  it.each(['ts', 'js'])(
    'runs a CommonJS .%s benchmark that requires Labs',
    { timeout: 40_000 },
    (extension) => {
      installLabs(repo);
      // The published package gives require its own CommonJS entry.
      const pkg = join(repo, 'node_modules', '@pmndrs', 'labs');
      writeFileSync(join(pkg, 'index.cjs'), 'throw new Error("second Labs instance");');
      writeFileSync(
        join(pkg, 'package.json'),
        JSON.stringify({
          name: '@pmndrs/labs',
          type: 'module',
          exports: { import: './src/index.ts', require: './index.cjs' },
        })
      );
      writeFileSync(join(project, 'package.json'), JSON.stringify({ type: 'commonjs' }));
      writeFileSync(
        join(project, 'labs.config.ts'),
        `const { defineConfig } = require(${JSON.stringify(fileURLToPath(new URL('../src/config.ts', import.meta.url)))});
       module.exports = defineConfig({ benchDir: 'benches', benchMatch: '**/*.bench.${extension}', blocks: 2, blockTime: 0.001, minSamples: 2, heap: false });`
      );
      writeFileSync(
        join(project, 'benches', `value.bench.${extension}`),
        `const { bench } = require('@pmndrs/labs');
       const value${extension === 'ts' ? ': number' : ''} = 42;
       bench('required', () => value);`
      );
      const child = cli('--no-save', '--json');
      expect(child.status, child.stderr).toBe(0);
      const result = JSON.parse(child.stdout);
      expect(result.crashes).toEqual([]);
      expect(result.benches.map((bench: { name: string }) => bench.name)).toEqual(['required']);
    }
  );

  it.each([false, true])('fails when a worker crashes with JSON output %s', (json) => {
    writeFileSync(
      join(project, 'benches', 'value.bench.ts'),
      'setInterval(() => {}, 1000); throw new Error("broken import");'
    );
    const child = cli('--no-save', ...(json ? ['--json'] : []));
    expect(child.status, child.stderr).toBe(1);
    expect(child.stderr).toContain('broken import');
    if (json) expect(JSON.parse(child.stdout).crashes[0].error).toContain('broken import');
  });

  it('does not establish a baseline from a partially crashed run', { timeout: 40_000 }, () => {
    installLabs(repo);
    writeFileSync(join(project, 'benches', 'broken.bench.ts'), 'throw new Error("broken import");');
    const child = cli('-n', 'partial', '--json');
    expect(child.status, child.stderr).toBe(1);
    const result = JSON.parse(child.stdout);
    expect(result.benches).toHaveLength(1);
    expect(result.crashes).toHaveLength(1);
    expect(result.baseline).toBe(false);
    expect(getBaseline(join(project, '.labs'))).toBeUndefined();

    const replay = cli('compare', 'partial', '--json', '--fail-on-slower');
    expect(replay.status, replay.stderr).toBe(1);
    expect(JSON.parse(replay.stdout)).toMatchObject({
      outcome: 'failed',
      failures: ['No baseline set'],
      benches: [
        {
          file: 'broken.bench.ts',
          verdict: 'failed',
          reason: expect.stringContaining('broken import'),
        },
      ],
    });
    const terminal = cli('compare', 'partial');
    expect(terminal.status, terminal.stderr).toBe(1);
    expect(terminal.stdout).toContain('broken import');
    expect(terminal.stdout).toContain('matched: 0');
  });
});
