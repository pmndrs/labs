import { bench, group } from '../../src/index.ts';

bench('sum', function* () {
  let s = 0;
  yield () => {
    s = 0;
    for (let i = 0; i < 1000; i++) s += i;
    return s;
  };
  return { snapshot: s };
});

group('blocked', () => {
  bench('concat', () => {
    let s = '';
    for (let i = 0; i < 50; i++) s += i;
    return s;
  });
});
