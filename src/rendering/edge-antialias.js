const InkEdgeAntialias = (() => {
  // GPU version of Ink Studio's image.antialias Sobel reconstruction.
  const fragment = `#version 300 es
precision highp float;
uniform sampler2D u_edgeSource;
out vec4 color;

vec3 pixel(ivec2 p, ivec2 limit) {
  return texelFetch(u_edgeSource, clamp(p, ivec2(0), limit), 0).rgb;
}
float spread(vec3 a, vec3 b) {
  vec3 d = a - b;
  return max(d.r, max(d.g, d.b));
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 size = textureSize(u_edgeSource, 0), limit = size - 1;
  vec3 center = pixel(p, limit);
  color = vec4(center, 1.);
  vec3 n = pixel(p + ivec2(0, 1), limit);
  vec3 s = pixel(p + ivec2(0, -1), limit);
  vec3 e = pixel(p + ivec2(1, 0), limit);
  vec3 w = pixel(p + ivec2(-1, 0), limit);
  vec3 hi = max(center, max(max(n, s), max(e, w)));
  vec3 lo = min(center, min(min(n, s), min(e, w)));
  float contrast = spread(hi, lo);
  if (contrast < .045) return;

  vec3 nw = pixel(p + ivec2(-1, 1), limit), ne = pixel(p + ivec2(1, 1), limit);
  vec3 sw = pixel(p + ivec2(-1, -1), limit), se = pixel(p + ivec2(1, -1), limit);
  vec3 gx = ne + 2. * e + se - nw - 2. * w - sw;
  vec3 gy = nw + 2. * n + ne - sw - 2. * s - se;
  vec3 magnitude = gx * gx + gy * gy;
  int channel = magnitude.r > magnitude.g ? 0 : 1;
  if (magnitude.b > magnitude[channel]) channel = 2;
  vec2 normal = vec2(gx[channel], gy[channel]);
  float strength = length(normal);
  if (strength < .15) return;
  vec2 axis = abs(normal);
  float diagonal = min(axis.x, axis.y) / max(axis.x, axis.y);
  float weight = .83 * diagonal * smoothstep(.045, .15, contrast);
  if (weight < .025) return;

  vec2 uv = gl_FragCoord.xy / vec2(size);
  vec2 offset = normal * (.88 / strength) / vec2(size);
  vec3 across = .5 * (texture(u_edgeSource, uv - offset).rgb + texture(u_edgeSource, uv + offset).rgb);
  color.rgb = mix(center, across, weight);
}`;

  function create(gl, program, vertex, vao, unit = 8) {
    let shader,
      texture,
      framebuffer,
      width = 0,
      height = 0,
      complete = false;
    if (!Number.isInteger(unit) || unit < 0) throw new RangeError('Expected a texture unit index');

    function target(w, h) {
      if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) return null;
      if (!framebuffer) {
        shader = program(vertex, fragment);
        framebuffer = gl.createFramebuffer();
        texture = gl.createTexture();
      }
      if (w !== width || h !== height) {
        width = w;
        height = h;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.activeTexture(gl.TEXTURE0);
      }
      return complete ? framebuffer : null;
    }

    function present(w, h) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(shader.p);
      gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(shader.u.u_edgeSource, unit);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.activeTexture(gl.TEXTURE0);
    }
    // The host owns the program and vertex array.
    function dispose() {
      if (texture) gl.deleteTexture(texture);
      if (framebuffer) gl.deleteFramebuffer(framebuffer);
      texture = framebuffer = shader = null;
      width = height = 0;
      complete = false;
    }
    return { target, present, dispose };
  }
  return { create, fragment };
})();
if (typeof module !== 'undefined') module.exports = InkEdgeAntialias;
