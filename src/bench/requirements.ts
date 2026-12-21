import { hostWindow, runtime } from './env.ts';

export type Requirement = 'node' | 'bun' | 'browser' | 'webgl2' | 'webgpu';

/** Only missing capabilities may skip a case. Setup and rendering errors still fail it. */
export class Unavailable extends Error {}

export async function checkRequirements(needs: Requirement[], timed: boolean) {
  for (const need of needs) {
    switch (need) {
      case 'node':
      case 'bun':
        if (runtime() !== need) throw new Unavailable('Requires ' + need);
        break;
      case 'browser':
        if (!hostWindow) throw new Unavailable('Requires a browser');
        break;
      case 'webgl2': {
        const gl = hostWindow?.document.createElement('canvas').getContext('webgl2');
        if (!gl) throw new Unavailable('WebGL 2 is unavailable');
        const supported = !timed || gl.getExtension('EXT_disjoint_timer_query_webgl2');
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        if (!supported)
          throw new Unavailable('WebGL 2 GPU timing requires EXT_disjoint_timer_query_webgl2');
        break;
      }
      case 'webgpu': {
        const adapter = await globalThis.navigator?.gpu?.requestAdapter();
        if (!adapter) throw new Unavailable('WebGPU is unavailable');
        if (timed && !adapter.features.has('timestamp-query'))
          throw new Unavailable('WebGPU timing requires timestamp-query');
        break;
      }
      default:
        throw new TypeError('Unknown benchmark requirement: ' + need);
    }
  }
}
