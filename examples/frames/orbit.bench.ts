import { bench } from '../../src/index.ts';

// Move a target through a field of particles on a fixed schedule.
bench.frames<number>('orbit', { seed: 42, metric: 'work' }, function* ({ random }) {
  const positions = Float32Array.from({ length: 65536 }, () => random() * 2 - 1);
  yield {
    input: ({ progress }) => Math.sin(progress * Math.PI * 2),
    step({ input, delta }) {
      for (let i = 0; i < positions.length; i++) {
        positions[i] += ((input - positions[i]) * delta) / 1000;
      }
    },
  };
  return { snapshot: positions };
});
