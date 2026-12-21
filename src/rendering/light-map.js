// Compose transport rectangles into one RGBA8 map. RGB is the accumulated
// illumination and alpha stores a quantized source height for the receiver.
// The bake can be shared by several views without mutating its rectangles.
const InkLightMap = (() => {
  const { min, max, round } = Math;
  function create({ step, dx = 0, dz = 0 }) {
    if (!Number.isFinite(step) || step <= 0 || !Number.isFinite(dx) || !Number.isFinite(dz))
      throw new RangeError('Invalid light map transform');
    const map = { step, dx, dz, version: 0, active: false, pixels: null, install, mix, dispose };
    let fields = [],
      texture,
      context,
      uploaded,
      texWidth,
      texHeight;
    function install(list) {
      if (!list.length) {
        fields = [];
        map.pixels = null;
        map.active = false;
        map.version++;
        return;
      }
      let x0 = Infinity,
        z0 = Infinity,
        x1 = -Infinity,
        z1 = -Infinity;
      for (const b of list) {
        if (
          ![b.x, b.z, b.width, b.height].every(Number.isSafeInteger) ||
          b.width < 1 ||
          b.height < 1 ||
          b.light?.length !== b.width * b.height ||
          !Number.isFinite(b.y) ||
          b.colour?.length !== 3 ||
          !b.colour.every(v => Number.isFinite(v) && v >= 0)
        )
          throw new RangeError('Invalid light rectangle');
        x0 = min(x0, b.x);
        z0 = min(z0, b.z);
        x1 = max(x1, b.x + b.width);
        z1 = max(z1, b.z + b.height);
      }
      if (!Number.isSafeInteger(x1 - x0) || !Number.isSafeInteger(z1 - z0) || x1 - x0 <= 0 || z1 - z0 <= 0)
        throw new RangeError('Invalid light map extents');
      map.x = x0 * step;
      map.z = z0 * step;
      map.width = x1 - x0;
      map.height = z1 - z0;
      if (map.pixels?.length !== 4 * map.width * map.height) map.pixels = new Uint8Array(4 * map.width * map.height);
      fields = list.map(b => ({ ...b, start: b.x - x0 + (b.z - z0) * map.width }));
      map.active = false;
    }
    function mix(enabled) {
      if (!fields.length) return false;
      const { pixels, width } = map;
      pixels.fill(0);
      let active = false;
      for (const b of fields) {
        if (b.index != null && enabled && !enabled(b.index)) continue;
        active = true;
        const [r, g, blue] = b.colour,
          level = max(0, min(255, round((b.y + 10) * 7)));
        for (let v = 0, j = 0; v < b.height; v++)
          for (let u = 0, i = (b.start + v * width) * 4; u < b.width; u++, j++, i += 4) {
            const e = b.light[j];
            if (e >= max(pixels[i], pixels[i + 1], pixels[i + 2])) pixels[i + 3] = level;
            pixels[i] = min(255, pixels[i] + round(e * r));
            pixels[i + 1] = min(255, pixels[i + 1] + round(e * g));
            pixels[i + 2] = min(255, pixels[i + 2] + round(e * blue));
          }
      }
      map.version++;
      map.active = active;
      return active;
    }
    // A switch changes pixels without reallocating the backing texture.
    map.bind = (gl, unit) => {
      if (!map.pixels || !map.active) throw new Error('Cannot bind an inactive light map');
      gl.activeTexture(gl.TEXTURE0 + unit);
      if (context !== gl) {
        if (texture) context.deleteTexture(texture);
        context = gl;
        texture = null;
      }
      if (!texture) {
        texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.LINEAR);
        for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, p, gl.CLAMP_TO_EDGE);
        uploaded = -1;
        texWidth = texHeight = 0;
      } else gl.bindTexture(gl.TEXTURE_2D, texture);
      if (uploaded !== map.version) {
        if (texWidth !== map.width || texHeight !== map.height) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, map.width, map.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, map.pixels);
          texWidth = map.width;
          texHeight = map.height;
        } else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, map.width, map.height, gl.RGBA, gl.UNSIGNED_BYTE, map.pixels);
        uploaded = map.version;
      }
    };
    function dispose() {
      if (texture) context.deleteTexture(texture);
      context = texture = null;
      fields = [];
      map.pixels = null;
      map.active = false;
    }
    return map;
  }
  // World-space sampling. SPILL_MAP lets a host reuse a larger atlas.
  const glsl = `
uniform vec4 u_lightGrid;
#ifdef SPILL_MAP
uniform float u_lightRows;
#define SPILL_ROWS u_lightRows
#else
uniform sampler2D u_roomLight;
#define SPILL_MAP u_roomLight
#define SPILL_ROWS dim.y
#endif
vec3 pageLight(vec3 p,vec3 n,float time){
  vec2 uv=(p.xz+.168*n.xz-u_lightGrid.xy)*u_lightGrid.z+.5;
  vec2 dim=vec2(textureSize(SPILL_MAP,0));
  if(min(uv.x,uv.y)<.5||uv.x>u_lightGrid.w-.5||uv.y>SPILL_ROWS-.5)return vec3(0.);
  uv.x+=dim.x-u_lightGrid.w;
  vec4 field=textureLod(SPILL_MAP,uv/dim,0.);
  // Alpha stores the height of the dominant emitter. Cool the top
  // of a raised walk sooner than its sides and vaulted underside.
  float h=p.y-(field.a*(255./7.)-10.);
  float lift=1.-smoothstep(.32,2.84,abs(h));
  lift*=1.-smoothstep(.48,1.83,h)*clamp(n.y,0.,1.);
  float heat=max(0.,field.r-max(field.b,field.g));
  float flutter=1.+heat*(.063*sin(time*6.53+p.x)+.037*sin(time*9.72-p.z));
  return field.rgb*(lift*flutter)*(.89+.11*max(0.,n.y));
}
vec3 reflectPageLight(vec3 base,vec3 light,float strength){
  float value=max(0.,dot(base,vec3(.25,.59,.16)));
  vec3 grain=(.31+.77*value)*max(vec3(0.),1.-base);
  return base+grain*light*strength;
}
`;
  return { create, glsl };
})();
if (typeof module !== 'undefined') module.exports = InkLightMap;
