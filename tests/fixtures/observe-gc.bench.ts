import { bench } from '../../src/index.ts';
import { gc } from '../../src/bench/lib/runtime.ts';

const observe = (globalThis as any).__LABS_OBSERVE ?? process.env.LABS_OBSERVE === '1';

bench('arithmetic', { gc: observe }, function* () {
  let value = 1;
  yield () => {
    for (let i = 0; i < 64; i++) value = Math.imul(value ^ (value >>> 13), 1597334677);
    return value;
  };
});

bench('short-lived objects', { gc: observe }, function* () {
  const history = Array.from({ length: 8 });
  let cursor = 0;
  yield () => {
    const values = Array.from({ length: 128 }, (_, i) => ({ x: i, y: i + cursor, z: i * 2 }));
    history[cursor++ % history.length] = values;
    return values;
  };
});

bench('retained objects', { gc: observe }, function* () {
  const history = Array.from({ length: 128 });
  let cursor = 0;
  yield () => {
    const values = Array.from({ length: 1024 }, (_, i) => ({ x: i, y: i + cursor, z: i * 2 }));
    history[cursor++ % history.length] = values;
    return values;
  };
});

bench('forced major GC', { gc: observe }, () => {
  gc();
  return 1;
});
