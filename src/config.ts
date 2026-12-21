export type Runtime = 'node' | 'chrome' | 'bun' | 'firefox' | 'webkit';

export interface LabsConfig {
  /** Directory to search for bench files, relative to the config file. */
  benchDir: string;
  /** Glob pattern for bench file discovery. @default "**\/*.bench.ts" */
  benchMatch: string;
  /** Node.js CLI flags passed when running each bench worker. */
  nodeFlags: string[];
  /** Runtime used to execute benchmark blocks. @default "node" */
  runtime?: Runtime;
  /** Assign files to runtimes before import. The first matching glob under benchDir wins. */
  environments?: Record<string, Runtime>;
  chrome?: {
    executablePath?: string;
    headless?: boolean;
    /** Extra Chrome command line flags, added to the Labs defaults. */
    args?: string[];
  };
  firefox?: {
    executablePath?: string;
    headless?: boolean;
  };
  webkit?: {
    executablePath?: string;
    headless?: boolean;
    args?: string[];
    env?: Record<string, string>;
  };
  bun?: {
    executablePath?: string;
    args?: string[];
    env?: Record<string, string>;
  };
  /** Directory for saved results and baseline pointer, relative to config file. @default ".labs" */
  resultsDir: string;
  /**
   * Pilot block's timed work budget in seconds, excluding preparation and heap
   * diagnostics. Later blocks replay its sample count. @default 0.2
   */
  blockTime?: number;
  /** Minimum samples per block. @default 20 */
  minSamples?: number;
  /** Observe GC during sampling. Omitted runtime settings default to true. */
  gc?: boolean | Partial<Record<Runtime, boolean>>;
  heap?: boolean;
  /** Mann-Whitney U significance level. @default 0.05 */
  alpha: number;
  /** Minimum |Hodges-Lehmann delta| required to flag a verdict. Filters environmental noise on identical code. @default 0.05 */
  minDelta: number;
  /**
   * Relative tolerance for numeric snapshots with an absolute floor at one.
   * @default 1e-9
   */
  snapshotTolerance: number;
  /**
   * Fresh-process blocks per bench for saved runs. Each block is a new V8, so
   * between-block spread captures JIT nondeterminism and environment drift
   * that a single process hides. Override per run with `--blocks`. @default 8
   */
  blocks?: number;
  /**
   * Module providing hardware counters, resolved from the config file's
   * directory. Counters are read only where the module supports the platform,
   * which on macOS requires running as root.
   */
  counters?: string;
}

/** Full runs need at least two independent observations. */
export function fullBlockCount(blocks: number): number {
  return Number.isFinite(blocks) && blocks >= 2 ? Math.floor(blocks) : 2;
}

export function defineConfig(config: Partial<LabsConfig> & Pick<LabsConfig, 'benchDir'>): LabsConfig {
  return {
    benchMatch: '**/*.bench.ts',
    nodeFlags: ['--allow-natives-syntax', '--expose-gc'],
    runtime: 'node',
    resultsDir: '.labs',
    blockTime: 0.2,
    minSamples: 20,
    gc: true,
    heap: true,
    alpha: 0.05,
    minDelta: 0.05,
    snapshotTolerance: 1e-9,
    blocks: 8,
    ...config,
  };
}
