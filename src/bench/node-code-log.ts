import { closeSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/** V8 code logs can exceed the maximum length of a JavaScript string. */
export function* codeLogLines(path: string): Generator<string> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new StringDecoder('utf8');
  const fd = openSync(path, 'r');
  try {
    let pending = '';
    let size: number;
    while ((size = readSync(fd, buffer)) > 0) {
      const lines = decoder.write(buffer.subarray(0, size)).split('\n');
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      for (const line of lines) yield line.endsWith('\r') ? line.slice(0, -1) : line;
    }
    pending += decoder.end();
    if (pending) yield pending;
  } finally {
    closeSync(fd);
  }
}
