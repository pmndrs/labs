import { bench } from '../../src/index.ts';

// Move a target through a field of particles on a fixed schedule.
bench
  .frames<number>('orbit', function* ({ random }) {
    const positions = Float32Array.from({ length: 65536 }, () => random() * 2 - 1);
    yield ({ input, delta }) => {
      for (let i = 0; i < positions.length; i++) {
        positions[i] += ((input - positions[i]) * delta) / 1000;
      }
    };
    return { snapshot: positions };
  })
  .seed(42)
  .metric('work')
  .input((frame) => Math.sin((frame * Math.PI) / 60));
