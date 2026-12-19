import { median } from '../../stats.ts';
import type { FrameProfile } from '../frames.ts';

/** Stop on the last callback, loss of visibility, or a stalled animation loop. */
function animationFrames(visit: (stamp: number) => boolean) {
  return new Promise<void>((resolve, reject) => {
    let animation: number;
    let timeout: ReturnType<typeof setTimeout>;
    function stop(error?: unknown) {
      clearTimeout(timeout);
      cancelAnimationFrame(animation);
      document.removeEventListener('visibilitychange', hidden);
      if (arguments.length) reject(error);
      else resolve();
    }
    function hidden() {
      stop(new Error('Frame benchmark lost page visibility'));
    }
    function next() {
      clearTimeout(timeout);
      timeout = setTimeout(() => stop(new Error('No animation callback for 10 seconds')), 10000);
      animation = requestAnimationFrame((stamp) => {
        try {
          if (visit(stamp)) next();
          else stop();
        } catch (error) {
          stop(error);
        }
      });
    }
    if (document.hidden) return hidden();
    document.addEventListener('visibilitychange', hidden);
    next();
  });
}

/** Sample the scheduler before creating the scene. Animation timestamps avoid callback delivery jitter. */
async function idleRate(browser: boolean) {
  const stamps: number[] = [];
  if (browser) {
    await animationFrames((stamp) => stamps.push(stamp) < 22);
  } else {
    for (let i = 0; i < 14; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      stamps.push(performance.now());
    }
  }
  const gaps = stamps.slice(3).map((end, i) => end - stamps[i + 2]);
  let period = median(gaps);
  if (browser) {
    // Median pairwise slopes resist timestamp jitter at either end of the probe.
    const spans: number[] = [];
    for (let start = 2; start < stamps.length; start++) {
      for (let end = start + 1; end < stamps.length; end++) {
        if (stamps[end] - stamps[end - 1] > period * 1.5) break;
        spans.push((stamps[end] - stamps[start]) / (end - start));
      }
    }
    period = median(spans);
  }
  if (!(period > 0)) throw new Error('Could not measure callback cadence');
  return 1000 / period;
}

function unsupportedRate(browser: boolean, hz: number, idleHz: number) {
  const rate = Math.round(idleHz);
  // Allow fractional refresh rates like 59.94 Hz, without admitting a different integer rate.
  const tolerance = Math.min(0.49, idleHz * 0.005);
  if (hz > idleHz + tolerance)
    return `${hz} Hz target exceeds observed ${rate} Hz ${browser ? 'animation callback' : 'timer'} rate`;
  if (browser && Math.abs(Math.round(idleHz / hz) * hz - idleHz) > tolerance)
    return `${hz} Hz requires uneven spacing at ${rate} Hz`;
}

/** Confirm a scheduling limit before refusing an explicit target. */
export async function calibrateFrameRate(browser: boolean, target?: number) {
  const first = await idleRate(browser);
  if (target === undefined || !unsupportedRate(browser, target, first)) return first;
  const second = await idleRate(browser);
  const issue = unsupportedRate(browser, target, second);
  if (issue) throw new RangeError(issue);
  return second;
}

/** Register the fence at submission. Only wait for space when the queue is full. */
export async function runGpuFrames(
  count: number,
  limit: number,
  submit: () => Promise<void>,
  completed?: () => void
) {
  const pending: Promise<void>[] = [];
  let failure: { error: unknown } | undefined;
  try {
    for (let i = 0; i < count; i++) {
      if (pending.length === limit) await pending.shift();
      if (failure) break;
      pending.push(
        submit().then(completed, (error) => {
          failure ??= { error };
        })
      );
    }
  } finally {
    // Drain outstanding work before teardown, including when a later step throws.
    await Promise.all(pending);
  }
  if (failure) throw failure.error;
}

/**
 * Accumulate host time in fixed periods. A late callback runs at most one step.
 * Missed slots stay in the measured gap and never advance the input sequence.
 */
export function runFrameLoop(profile: FrameProfile, idleHz: number | undefined, tick: () => boolean) {
  if (profile.loop === 'uncapped') {
    while (tick()) {}
    return;
  }

  if (profile.native) return animationFrames(tick);

  // Align the target once to the measured display period, including fractional refresh rates.
  const refresh = profile.loop === 'raf' ? 1000 / idleHz! : 0;
  const period = refresh ? Math.round(idleHz! / profile.hz) * refresh : 1000 / profile.hz;
  let accumulated = period;
  let previous: number | undefined;
  function advance(stamp: number) {
    const elapsed = stamp - (previous ?? stamp);
    previous = stamp;
    accumulated += elapsed;
    // Allow a quarter refresh of jitter. An early step borrows from the next period.
    const due = Math.floor((accumulated + Math.min(refresh, elapsed) / 4) / period);
    if (due < 1) return true;
    accumulated -= due * period;
    return tick();
  }
  if (refresh) return animationFrames(advance);

  return new Promise<void>((resolve, reject) => {
    function next() {
      try {
        const stamp = performance.now();
        if (!advance(stamp)) return resolve();
        const spent = performance.now() - stamp;
        const remaining = period - ((accumulated + spent) % period);
        setTimeout(next, Math.ceil(remaining));
      } catch (error) {
        reject(error);
      }
    }
    next();
  });
}
