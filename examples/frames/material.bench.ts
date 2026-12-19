import { bench } from '../../src/index.ts';

function compile(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
    throw Error(gl.getShaderInfoLog(shader) ?? 'Shader compilation failed');
  return shader;
}

bench
  .frames<[number, number]>('ripple', function* () {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    document.body.append(canvas);
    const gl = canvas.getContext('webgl2');
    if (!gl) throw Error('Run this example in a browser with WebGL 2');
    const program = gl.createProgram()!;
    const vertex = compile(
      gl,
      gl.VERTEX_SHADER,
      `#version 300 es
    out vec2 uv;
    void main(){
      uv=vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
      gl_Position=vec4(uv*2.0-1.0,0.0,1.0);
    }`
    );
    const fragment = compile(
      gl,
      gl.FRAGMENT_SHADER,
      `#version 300 es
    precision highp float;
    in vec2 uv;
    uniform vec2 center;
    out vec4 color;
    void main(){
      float d=distance(uv,center);
      float wave=0.5+0.5*sin(48.0*d);
      color=vec4(0.1,wave,1.0-wave,1.0);
    }`
    );
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw Error(gl.getProgramInfoLog(program) ?? 'Shader link failed');
    gl.useProgram(program);
    const center = gl.getUniformLocation(program, 'center');
    try {
      yield {
        gl,
        step({ input }) {
          gl.uniform2f(center, input[0], input[1]);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          return { drawCalls: 1 };
        },
      };
    } finally {
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      gl.deleteProgram(program);
      canvas.remove();
    }
  })
  .metric('gpu')
  .input((frame) => {
    const angle = (frame * Math.PI) / 90;
    return [0.5 + 0.25 * Math.cos(angle), 0.5 + 0.25 * Math.sin(angle)];
  });
