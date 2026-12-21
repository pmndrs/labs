import type { FrameProfile, FrameTrace } from './bench/frames.ts';
import type { FreqSample, SavedFile } from './store.ts';

export const CPU_DRIFT_LIMIT = 0.05;

function valid(rate?: number): rate is number {
  return rate !== undefined && Number.isFinite(rate) && rate > 0;
}

function drift(a?: number, b?: number) {
  return valid(a) && valid(b) ? Math.abs(a - b) / ((a + b) / 2) : 0;
}

function variation(rates: (number | undefined)[]) {
  const readings = rates.filter(valid);
  return drift(Math.min(...readings), Math.max(...readings));
}

function assessment(cpuSpeedVaried: number, pairedDrift?: number, threshold = CPU_DRIFT_LIMIT) {
  return {
    cpuSpeedVaried,
    ...(pairedDrift === undefined ? {} : { pairedDrift }),
    stable: (pairedDrift ?? cpuSpeedVaried) <= threshold,
  };
}

/** A comparison uses only its own partner. A saved run carries its original paired readings. */
export function frameCalibration(profile: FrameProfile, other?: FrameProfile, paired = false) {
  const rates = profile.traces.map((t) => t.cpuRate);
  if (other) rates.push(...other.traces.map((t) => t.cpuRate));
  let pairedDrift: number | undefined;
  for (const [i, trace] of profile.traces.entries()) {
    const partner = other ? (paired ? other.traces[i].cpuRate : undefined) : trace.pairedCpuRate;
    if (valid(partner) && valid(trace.cpuRate))
      pairedDrift = Math.max(pairedDrift ?? 0, drift(trace.cpuRate, partner));
  }
  return assessment(variation(rates), pairedDrift);
}

function* profiles(files: SavedFile[]) {
  for (const file of files)
    for (const trial of file.benchmarks)
      for (const run of trial.runs ?? []) if (run.stats?.frames) yield run.stats.frames;
}

/** Keep the paired evidence on both sides so either report can be reopened alone. */
export function pairFrameProbes(a: SavedFile, b: SavedFile) {
  const byPair = new Map<string, FrameTrace>();
  for (const profile of profiles([a]))
    for (const trace of profile.traces) if (trace.pair) byPair.set(trace.pair, trace);
  for (const profile of profiles([b])) {
    for (const trace of profile.traces) {
      const partner = trace.pair && byPair.get(trace.pair);
      if (!partner || !valid(trace.cpuRate) || !valid(partner.cpuRate)) continue;
      trace.pairedCpuRate = partner.cpuRate;
      partner.pairedCpuRate = trace.cpuRate;
    }
  }
}

export function pairedFreqDrift(freqs: FreqSample[], paired: FreqSample[]): number {
  let worst = 0;
  for (const sample of freqs) {
    const partner = paired.find((p) => p.file === sample.file && p.runtime === sample.runtime);
    if (partner)
      worst = Math.max(
        worst,
        drift(sample.runFreq, partner.runFreq),
        drift(sample.postFreq, partner.postFreq)
      );
  }
  return worst;
}

/** Long file probes and short probes for each case have different calibration costs. */
export function cpuCalibration(
  freqs: FreqSample[],
  paired?: FreqSample[],
  files: SavedFile[] = [],
  threshold = CPU_DRIFT_LIMIT
) {
  const result = assessment(
    Math.max(
      0,
      ...Array.from(Map.groupBy(freqs, (s) => s.runtime).values(), (group) =>
        variation(group.flatMap((s) => [s.runFreq, s.postFreq]))
      )
    ),
    paired && pairedFreqDrift(freqs, paired),
    threshold
  );
  for (const profile of profiles(files)) {
    const replay = frameCalibration(profile);
    result.cpuSpeedVaried = Math.max(result.cpuSpeedVaried, replay.cpuSpeedVaried);
    if (replay.pairedDrift !== undefined)
      result.pairedDrift = Math.max(result.pairedDrift ?? 0, replay.pairedDrift);
    result.stable &&= (replay.pairedDrift ?? replay.cpuSpeedVaried) <= threshold;
  }
  return result;
}
