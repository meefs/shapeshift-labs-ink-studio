// Splat lighting, volume shadows, lit mist and transparent particles.
// Occupancy comes from the world's static splats and the current rig pose.
// A rolling cache spreads the contact and area-light traces across frames.
const InkVolumeLighting = (() => {
  const AIR = 131072,
    SCATTER = 262144;
  const BAYER =
    'const float LBAYER[16] = float[16](0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);';
  const volume = `
uniform highp sampler3D u_vol; uniform vec3 u_volMin, u_volInv; uniform vec4 u_volK;   // a cell's size, whether there is a grid, how dark a full cell is
float volAt(vec3 p) { vec3 q = (p - u_volMin) * u_volInv; if (any(lessThan(q, vec3(0.0))) || any(greaterThan(q, vec3(1.0)))) return 0.0; return textureLod(u_vol, q, 0.0).r; }
// how much of the line from a to b is clear. Empty stretches are crossed in strides (a coarser copy of the grid says where
// they are); only near something is the line walked a cell at a time
float volVisible(vec3 a, vec3 b, float jit) {
  vec3 d = b - a; float len = length(d); if (len < 1e-4) return 1.0; d /= len; float v = u_volK.x, t = v * (0.6 + jit), T = 1.0;
  for (int i = 0; i < 72; i++) { if (t >= len || T < 0.04) break; vec3 q = (a + d * t - u_volMin) * u_volInv;
    if (any(lessThan(q, vec3(0.0))) || any(greaterThan(q, vec3(1.0)))) { t += 2.5 * v; continue; }
    if (textureLod(u_vol, q, 2.0).r <= 0.0) { t += 2.5 * v; continue; }
    T *= 1.0 - smoothstep(0.16, 0.5, textureLod(u_vol, q, 0.0).r * u_volK.z); t += v; }   // (the grid is soft at its edges: a cell that is only brushed is not in the way)
  return T < 0.04 ? 0.0 : T; }`;
  // The disc's shortest axis, oriented toward a stable reference direction.
  const normal = `
vec3 dabNormal(mat3 cov, vec3 toward) {
  vec3 hint = dot(toward, toward) > 1e-12 ? normalize(toward) : vec3(0.0,1.0,0.0);
  float t = cov[0][0] + cov[1][1] + cov[2][2];
  mat3 A = mat3(t) - cov; A = A * A;
  vec3 n = A * (A * hint);
  float l = length(n);
  return l > 1e-20 ? n / l : hint;
}`;
  // ---- what the splat shader is given (declared before its main)
  const vertex = `
uniform highp sampler2D u_lightCache; uniform float u_lightCacheOn;   // a pixel a dab: how closed in it is, how much of the first light it sees, and of the second
uniform ivec4 u_shadowRange;   // which dabs the lights' shadows fall on (two runs)
uniform vec4 u_scatter;   // dabs let go on the air: how long a round takes, how far up, how far out
uniform vec4 u_strandShade;   // strands with two sides: where the light is when no lamp is carried, and whether
uniform vec4 u_contact; uniform ivec4 u_contactRange;   // reach, strength, steps, on; and which dabs receive (two runs)
uniform int u_airPass; uniform vec4 u_lampShape[8];     // each carried light: its radius, how much of a shadow it throws, and how far round it nothing counts as in the way (its own fuel)
uniform int u_ldn[48];                                  // for each palette colour, the next darker one of its own family
flat out float v_dn; flat out vec4 v_dark; flat out float v_steps;
`;
  // ---- what is worked out for a dab and kept: one pixel of the cache
  const BAKE_FS = `#version 300 es
precision highp float; precision highp int;
uniform highp sampler2D u_data, u_normals; uniform bool u_normalsOn; uniform int u_count;
uniform vec4 u_contact; uniform ivec4 u_contactRange, u_shadowRange; uniform vec4 u_lamp[2], u_lampShape[2]; uniform int u_lampN;
${volume}
out vec4 o;
${normal}
float volContact(vec3 pos, vec3 n, float reach) {
  vec3 t1 = normalize(cross(n, abs(n.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0))), t2 = cross(n, t1); float v = u_volK.x, near = max(1.7 * v, reach * 0.3), occ = 0.0;
  occ += 0.8 * volAt(pos + n * near) + 0.4 * volAt(pos + n * max(reach * 0.7, near + v));
  for (int i = 0; i < 4; i++) { vec3 d = normalize(n * 0.55 + (i == 0 ? t1 : i == 1 ? -t1 : i == 2 ? t2 : -t2));
    occ += 0.62 * volAt(pos + d * max(1.9 * v, reach * 0.42)) + 0.3 * volAt(pos + d * max(reach * 0.9, 3.0 * v)); }
  return clamp(occ / 2.4, 0.0, 1.0); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy); int index = p.y * 512 + p.x; o = vec4(0.0, 1.0, 1.0, 1.0); if (index >= u_count) return;
  vec4 t0 = texelFetch(u_data, ivec2(p.x * 4, p.y), 0), t1 = texelFetch(u_data, ivec2(p.x * 4 + 1, p.y), 0), t2 = texelFetch(u_data, ivec2(p.x * 4 + 2, p.y), 0);
  vec3 pos = t0.xyz, n = u_normalsOn ? texelFetch(u_normals, p, 0).xyz * 2.0 - 1.0 : vec3(0.0);
  n = dot(n, n) > 0.25 ? normalize(n) : dabNormal(mat3(t1.x, t1.y, t1.z, t1.y, t2.x, t2.y, t1.z, t2.y, t2.z), vec3(0.03, 1.0, 0.02));
  bool inC = u_contact.w > 0.5 && ((index >= u_contactRange.x && index < u_contactRange.y) || (index >= u_contactRange.z && index < u_contactRange.w));
  bool inS = (index >= u_shadowRange.x && index < u_shadowRange.y) || (index >= u_shadowRange.z && index < u_shadowRange.w);
  vec3 q = (pos - u_volMin) * u_volInv;
  if (inC && all(greaterThan(q, vec3(0.0))) && all(lessThan(q, vec3(1.0)))) o.r = volContact(pos, n, u_contact.x);
  if (inS) for (int i = 0; i < 2; i++) { if (i >= u_lampN || u_lampShape[i].y <= 0.0) continue; vec4 Lq = u_lamp[i]; vec3 from = pos + n * (2.2 * u_volK.x), dv = Lq.xyz - from; float len = length(dv); if (len >= Lq.w) continue;
    vec3 side = normalize(vec3(-dv.z, 0.0, dv.x) + vec3(1e-5, 0.0, 0.0)) * (0.7 * u_lampShape[i].x); float keep = max(0.0, 1.0 - u_lampShape[i].z / max(len, 1e-3));
    float vis = 0.5 * (volVisible(from, from + (dv + side) * keep, 0.25) + volVisible(from, from + (dv - side) * keep, 0.75)); if (i == 0) o.g = vis; else o.b = vis; }
}`;
  // ---- and its fragment shader
  const fragment = `
uniform int u_airPass; uniform highp sampler2D u_airDepth; uniform int u_fdn[64];
flat in float v_dn; flat in vec4 v_dark; flat in float v_steps;
${BAYER}
float lightBayer() { ivec2 p = ivec2(gl_FragCoord.xy); return (LBAYER[(p.x & 3) + ((p.y & 3) << 2)] + 0.5) / 16.0; }
`;

  function create(gl, program, POST_VS, emptyVao, { disabled: off = () => false, units = {} } = {}) {
    const { volume: UNIT_VOL = 17, air: UNIT_AIR = 19, normal: UNIT_NORMAL = 18 } = units;
    // ---- the last pass: mist lit by the lamps, then the air, over the finished picture
    const COMPOSITE_FS = `#version 300 es
precision highp float; precision highp int;
uniform sampler2D u_base, u_air, u_airAux, u_depth;
uniform vec3 u_pal[64], u_out[64], u_outl[64]; uniform int u_n; uniform float u_grade;
uniform vec4 u_airK;   // on, levels, the most it may cover, how lit before it takes the lit colours
uniform float u_airMode;   // 0: each pixel is the air's own colour or what is behind it, by a screen pattern (more of it, more pixels); 1: mixed
uniform mat4 u_gview; uniform vec3 u_geye; uniform vec4 u_gcam; uniform float u_gortho, u_time;
uniform vec4 u_mistC[4], u_mistE[4]; uniform int u_mistN; uniform vec4 u_mistB, u_mistK;   // each mist: middle and thickness, half-sizes and how fine its drift; the ball they lie in; steps, levels, how much it dims, gain
uniform vec4 u_mlamp[4]; uniform vec3 u_mlampC[4]; uniform int u_mlampN;
${volume}
${BAYER}
out vec4 o;
float mhash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
float mnoise(vec3 p) { vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(mhash(i), mhash(i + vec3(1.0, 0.0, 0.0)), f.x), mix(mhash(i + vec3(0.0, 1.0, 0.0)), mhash(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(mhash(i + vec3(0.0, 0.0, 1.0)), mhash(i + vec3(1.0, 0.0, 1.0)), f.x), mix(mhash(i + vec3(0.0, 1.0, 1.0)), mhash(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z); }
float mistAt(vec3 p) { float d = 0.0;
  for (int i = 0; i < 4; i++) { if (i >= u_mistN) break; vec3 q = (p - u_mistC[i].xyz) / u_mistE[i].xyz; float r = dot(q, q); if (r >= 1.0) continue;
    float f = 1.0 - r; d += u_mistC[i].w * f * f * (0.45 + 1.1 * mnoise(p * u_mistE[i].w + vec3(u_time * 0.11, -u_time * 0.06, u_time * 0.08))); }
  return d; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy); vec3 c = texelFetch(u_base, p, 0).rgb; float th = (LBAYER[(p.x & 3) + ((p.y & 3) << 2)] + 0.5) / 16.0;
  if (u_mistN > 0 && u_mlampN > 0) {
    vec2 res = vec2(textureSize(u_base, 0)), ndc = (vec2(p) + 0.5) / res * 2.0 - 1.0; float dn = texelFetch(u_depth, p, 0).r;
    vec3 rv = u_gortho > 0.5 ? vec3(0.0, 0.0, -1.0) : normalize(vec3(ndc.x * u_gcam.x, ndc.y * u_gcam.y, -1.0)), dir = transpose(mat3(u_gview)) * rv;
    vec3 ge = u_gortho > 0.5 ? u_geye + transpose(mat3(u_gview)) * vec3(ndc.x * u_gcam.x, ndc.y * u_gcam.y, 0.0) : u_geye;
    float tmax = dn >= 0.999 ? 1e4 : (u_gcam.z + min(dn, 1.0) * (u_gcam.w - u_gcam.z)) / max(-rv.z, 0.05);
    vec3 oc = ge - u_mistB.xyz; float bq = dot(oc, dir), disc = bq * bq - dot(oc, oc) + u_mistB.w * u_mistB.w;
    if (disc > 0.0) { float sq = sqrt(disc), t0 = max(-bq - sq, 0.0), t1 = min(-bq + sq, tmax);
      if (t1 > t0) { int steps = int(u_mistK.x); float dt = (t1 - t0) / float(steps), T = 1.0; vec3 sc = vec3(0.0);
        for (int i = 0; i < 32; i++) { if (i >= steps) break; vec3 P = ge + dir * (t0 + (float(i) + th) * dt); float dens = mistAt(P); if (dens <= 0.0) continue;
          vec3 L = vec3(0.0);
          for (int k = 0; k < 4; k++) { if (k >= u_mlampN) break; vec3 dl = u_mlamp[k].xyz - P; float d = length(dl); if (d >= u_mlamp[k].w) continue; float fa = 1.0 - d / u_mlamp[k].w;
            float vis = u_volK.y > 0.5 ? volVisible(P, u_mlamp[k].xyz, th) : 1.0; L += u_mlampC[k] * (fa * fa / (0.35 + 0.65 * d)) * vis; }
          sc += T * L * dens * dt; T *= exp(-dens * dt * u_mistK.z); }
        float lum = dot(sc, vec3(0.3, 0.55, 0.15));
        if (lum > 0.0) { float a = min(lum * u_mistK.w, 1.5), q = u_mistK.y > 0.0 ? floor(a * u_mistK.y + 0.5 + (th - 0.5) * 0.6) / u_mistK.y : a; c = c * mix(1.0, T, 0.8) + sc / lum * q; }
        else c *= mix(1.0, T, 0.8); } } }
  if (u_airK.x > 0.5) { vec4 a = texelFetch(u_air, p, 0);
    if (a.a > 0.004) { vec3 col = a.rgb / a.a, best = u_pal[0]; float bd = 1e9; int bi = 0;
      for (int i = 0; i < 64; i++) { if (i >= u_n) break; vec3 df = col - u_pal[i]; float d = dot(df * df, vec3(0.30, 0.55, 0.15)); if (d < bd) { bd = d; best = u_pal[i]; bi = i; } }
      vec4 aux = texelFetch(u_airAux, p, 0); bool lit = aux.b / max(aux.a, 1e-4) > u_airK.w + (th - 0.5) * 0.3;
      vec3 g = u_grade > 0.5 ? (lit ? u_outl[bi] : u_out[bi]) : best;
      float al = min(u_airK.z, a.a), q = u_airK.y > 0.0 ? floor(al * u_airK.y + 0.5) / u_airK.y : al;
      if (u_airMode > 0.5) c = mix(c, g, min(q, u_airK.z)); else if (q > th) c = g; } }
  o = vec4(c, 1.0);
}`;
    const composite = program(POST_VS, COMPOSITE_FS),
      bake = program(POST_VS, BAKE_FS);
    const tex2d = () => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
      for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE);
      return t;
    };
    gl.activeTexture(gl.TEXTURE0 + UNIT_AIR);
    const dummy = tex2d();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    const airTex = tex2d(),
      airAux = tex2d(),
      baseTex = tex2d(),
      airFbo = gl.createFramebuffer(),
      baseFbo = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, dummy);
    let size = [0, 0];
    function resize(w, h) {
      if (size[0] === w && size[1] === h) return;
      size = [w, h];
      gl.activeTexture(gl.TEXTURE0 + UNIT_AIR);
      for (const t of [airTex, airAux, baseTex]) {
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      gl.bindTexture(gl.TEXTURE_2D, dummy);
      gl.bindFramebuffer(gl.FRAMEBUFFER, airFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, airTex, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, airAux, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, baseFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, baseTex, 0);
      gl.activeTexture(gl.TEXTURE0);
    }
    // ---- the grid
    const volTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + UNIT_VOL);
    gl.bindTexture(gl.TEXTURE_3D, volTex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R])
      gl.texParameteri(gl.TEXTURE_3D, k, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, 4, 4, 4, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(64));
    gl.generateMipmap(gl.TEXTURE_3D);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.activeTexture(gl.TEXTURE0);
    const quad = gl.createBuffer(),
      airVao = gl.createVertexArray(),
      airBuf = gl.createBuffer();
    gl.bindVertexArray(airVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, airBuf);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 1, gl.INT, 0, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.bindVertexArray(null);

    let W = null,
      L = null,
      vol = null,
      air = null,
      tick = 0,
      ldnFor = null,
      ldn = null,
      fdn = null,
      normalsOn = false;
    gl.activeTexture(gl.TEXTURE0 + UNIT_NORMAL);
    const normalTex = tex2d();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    const cacheTex = tex2d(),
      cacheFbo = gl.createFramebuffer();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 255, 255, 255]));
    gl.activeTexture(gl.TEXTURE0);
    let cache = null; // (the cache: its rows, which of them hold receivers, and where the round of making them again has got to)
    const inRuns = (runs, i) => {
      for (const [a, b] of runs) if (i >= a && i < b) return true;
      return false;
    };
    // each solid dab that casts, counted into its cell (and, when it is wider than a cell, into the cells beside it along its length)
    function deposit(g, d, o, x, y, z) {
      const { nx, ny, nz, min, inv, cell } = vol,
        gx = (x - min[0]) * inv,
        gy = (y - min[1]) * inv,
        gz = (z - min[2]) * inv;
      const put = (ax, ay, az) => {
        const i = Math.floor(ax),
          j = Math.floor(ay),
          k = Math.floor(az);
        if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) return;
        const q = i + nx * (j + ny * k),
          v = g[q] + 96;
        g[q] = v > 255 ? 255 : v;
      };
      put(gx, gy, gz);
      const sx = Math.sqrt(Math.max(0, d[o + 4])),
        sy = Math.sqrt(Math.max(0, d[o + 8])),
        sz = Math.sqrt(Math.max(0, d[o + 10])),
        r = Math.max(sx, sy, sz);
      if (r > 0.8 * cell) {
        const n = Math.min(3, Math.ceil(r / cell)),
          cxy = d[o + 5],
          cxz = d[o + 6],
          cyz = d[o + 9]; // (along the dab's longest axis, roughly: the column of its covariance that is largest)
        let ux = d[o + 4],
          uy = cxy,
          uz = cxz;
        if (sy >= sx && sy >= sz) {
          ux = cxy;
          uy = d[o + 8];
          uz = cyz;
        } else if (sz >= sx && sz >= sy) {
          ux = cxz;
          uy = cyz;
          uz = d[o + 10];
        }
        const ul = Math.hypot(ux, uy, uz) || 1;
        for (let s = 1; s <= n; s++) {
          const f = ((s / n) * r * 1.2 * inv) / ul;
          put(gx + ux * f, gy + uy * f, gz + uz * f);
          put(gx - ux * f, gy - uy * f, gz - uz * f);
        }
      }
    }
    function load(world) {
      W = world;
      L = (world && world.light) || null;
      vol = null;
      air = null;
      tick = 0;
      normalsOn = false;
      cache = null;
      if (!L) return;
      const NM = world.renderMetadata && world.renderMetadata.normals;
      if (NM && NM.length >= world.count * 3) {
        const rows = Math.ceil(world.count / 512),
          buf = new Uint8Array(rows * 512 * 4);
        for (let i = 0; i < world.count; i++) {
          buf[i * 4] = 127.5 + 127.5 * NM[i * 3];
          buf[i * 4 + 1] = 127.5 + 127.5 * NM[i * 3 + 1];
          buf[i * 4 + 2] = 127.5 + 127.5 * NM[i * 3 + 2];
          if (!NM[i * 3] && !NM[i * 3 + 1] && !NM[i * 3 + 2]) buf[i * 4] = buf[i * 4 + 1] = buf[i * 4 + 2] = 128;
        }
        gl.activeTexture(gl.TEXTURE0 + UNIT_NORMAL);
        gl.bindTexture(gl.TEXTURE_2D, normalTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 512, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        gl.activeTexture(gl.TEXTURE0);
        normalsOn = true;
      }
      if (L.volume) {
        const V = L.volume,
          cell = V.cell || 0.07,
          min = V.min,
          max = V.max,
          dim = k => Math.max(4, Math.min(256, Math.ceil((max[k] - min[k]) / cell / 4) * 4)),
          nx = dim(0),
          ny = dim(1),
          nz = dim(2),
          d = world.data;
        vol = {
          nx,
          ny,
          nz,
          cell,
          inv: 1 / cell,
          min,
          size: [nx * cell, ny * cell, nz * cell],
          base: new Uint8Array(nx * ny * nz),
          live: null,
          moving: [],
          box: null,
          dark: V.dark === undefined ? 1.6 : V.dark
        };
        const cast = V.cast || [[0, world.count]],
          skip = V.skip || [];
        for (let i = 0; i < world.count; i++) {
          const o = i * 16,
            kraw = d[o + 11],
            flags = Math.floor(kraw / 16),
            kind = kraw - flags * 16;
          if (
            d[o + 3] < 1 ||
            flags & 3 ||
            Math.floor(kraw / AIR) & 1 ||
            d[o + 1] < -30 ||
            !inRuns(cast, i) ||
            inRuns(skip, i)
          )
            continue;
          if (kind === 12 || kind === 13) {
            vol.moving.push(i);
            continue;
          }
          deposit(vol.base, d, o, d[o], d[o + 1], d[o + 2]);
        }
        vol.live = vol.base.slice();
        if (vol.moving.length) {
          let b = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9];
          for (const i of vol.moving)
            for (let k = 0; k < 3; k++) {
              const v = (d[i * 16 + k] - min[k]) / cell;
              b[k] = Math.min(b[k], v);
              b[k + 3] = Math.max(b[k + 3], v);
            }
          const pad = Math.ceil((V.sway || 0.5) / cell),
            n3 = [nx, ny, nz];
          vol.box = [0, 1, 2]
            .map(k => Math.max(0, Math.floor(b[k]) - pad))
            .concat([0, 1, 2].map(k => Math.min(n3[k], Math.ceil(b[k + 3]) + pad + 1)));
        }
        gl.activeTexture(gl.TEXTURE0 + UNIT_VOL);
        gl.bindTexture(gl.TEXTURE_3D, volTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, nx, ny, nz, 0, gl.RED, gl.UNSIGNED_BYTE, vol.base);
        gl.generateMipmap(gl.TEXTURE_3D);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        gl.activeTexture(gl.TEXTURE0);
        if (vol.moving.length) pose(true);
        const runs = [].concat(
          L.contact && !off('contact') ? L.contact.receive || [[0, world.count]] : [],
          L.shadows === false || off('shadows') ? [] : (L.shadows && L.shadows.receive) || [[0, world.count]]
        );
        if (runs.length) {
          const rows = Math.ceil(world.count / 512),
            r0 = Math.min(...runs.map(r => r[0])) >> 9,
            r1 = Math.min(rows, (Math.max(...runs.map(r => r[1])) + 511) >> 9);
          cache = { rows, r0, r1, at: r0, fresh: false };
          gl.activeTexture(gl.TEXTURE0 + UNIT_NORMAL);
          gl.bindTexture(gl.TEXTURE_2D, cacheTex);
          const init = new Uint8Array(512 * rows * 4);
          for (let i = 0; i < init.length; i += 4) {
            init[i + 1] = init[i + 2] = init[i + 3] = 255;
          }
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 512, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, init);
          gl.bindFramebuffer(gl.FRAMEBUFFER, cacheFbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cacheTex, 0);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.activeTexture(gl.TEXTURE0);
        }
      }
      if (L.air) {
        const runs = L.air.runs || [L.air.range],
          ids = [];
        for (const [a, b] of runs) for (let i = a; i < b; i++) ids.push(i);
        air = {
          ids: Int32Array.from(ids),
          order: new Int32Array(ids.length),
          depth: new Float32Array(ids.length),
          n: 0
        };
        gl.bindBuffer(gl.ARRAY_BUFFER, airBuf);
        gl.bufferData(gl.ARRAY_BUFFER, air.order, gl.DYNAMIC_DRAW);
      }
    }
    // what a bone carries is counted where the bone has it now: the cells round the moving things are made again from the still ones
    function pose(force) {
      const an = W.anim,
        bm = an && an.bones;
      if (!vol || !vol.box || (!bm && !force)) return;
      const { nx, ny, base, live, box, min, inv } = vol,
        [x0, y0, z0, x1, y1, z1] = box,
        d = W.data,
        bw = x1 - x0,
        bh = y1 - y0,
        bd = z1 - z0;
      for (let k = z0; k < z1; k++)
        for (let j = y0; j < y1; j++) {
          const q = x0 + nx * (j + ny * k);
          live.set(base.subarray(q, q + bw), q);
        }
      for (const i of vol.moving) {
        const o = i * 16;
        let x = d[o],
          y = d[o + 1],
          z = d[o + 2];
        if (bm) {
          const k = d[o + 12] * 12;
          let px = bm[k] * x + bm[k + 1] * y + bm[k + 2] * z + bm[k + 9],
            py = bm[k + 3] * x + bm[k + 4] * y + bm[k + 5] * z + bm[k + 10],
            pz = bm[k + 6] * x + bm[k + 7] * y + bm[k + 8] * z + bm[k + 11];
          const w = d[o + 14];
          if (w > 0) {
            const q = d[o + 13] * 12;
            px += (bm[q] * x + bm[q + 1] * y + bm[q + 2] * z + bm[q + 9] - px) * w;
            py += (bm[q + 3] * x + bm[q + 4] * y + bm[q + 5] * z + bm[q + 10] - py) * w;
            pz += (bm[q + 6] * x + bm[q + 7] * y + bm[q + 8] * z + bm[q + 11] - pz) * w;
          }
          x = px;
          y = py;
          z = pz;
        }
        deposit(live, d, o, x, y, z);
      }
      const sub = new Uint8Array(bw * bh * bd);
      let n = 0;
      for (let k = z0; k < z1; k++)
        for (let j = y0; j < y1; j++) {
          const q = x0 + nx * (j + ny * k);
          sub.set(live.subarray(q, q + bw), n);
          n += bw;
        }
      gl.activeTexture(gl.TEXTURE0 + UNIT_VOL);
      gl.bindTexture(gl.TEXTURE_3D, volTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage3D(gl.TEXTURE_3D, 0, x0, y0, z0, bw, bh, bd, gl.RED, gl.UNSIGNED_BYTE, sub);
      gl.generateMipmap(gl.TEXTURE_3D);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.activeTexture(gl.TEXTURE0);
    }
    // the next darker colour of the same family, for each palette colour (as the carried lights have the next lighter)
    function darker(pal) {
      if (ldnFor === pal) return;
      ldnFor = pal;
      const P = pal.slice(0, 64).map(h => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255]),
        lum = c => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
      const hue = c => {
        const mx = Math.max(c[0], c[1], c[2]),
          mn = Math.min(c[0], c[1], c[2]),
          dd = mx - mn;
        return dd < 0.04
          ? -1
          : (mx === c[0]
              ? ((c[1] - c[2]) / dd + 6) % 6
              : mx === c[1]
                ? (c[2] - c[0]) / dd + 2
                : (c[0] - c[1]) / dd + 4) * 60;
      };
      fdn = new Int32Array(64);
      P.forEach((c, i) => {
        let best = i,
          bs = 1e9;
        const hi = hue(c);
        P.forEach((q, j) => {
          const dl = lum(c) - lum(q);
          if (j === 0 || dl < 0.03) return;
          const hj = hue(q),
            dh = hi < 0 || hj < 0 ? (hi < 0 && hj < 0 ? 0 : 99) : Math.abs(((hj - hi + 540) % 360) - 180);
          if (dh > 40) return;
          const sc = dl + dh / 300;
          if (sc < bs) {
            bs = sc;
            best = j;
          }
        });
        fdn[i] = best;
      });
      for (let i = P.length; i < 64; i++) fdn[i] = i;
      ldn = fdn.slice(0, 48);
    }

    const active = world => !!(world && world.light) && world === W,
      airOn = () => !!(air && air.ids.length) && !off('air');
    // once, when the splat shader is made: its samplers are given units of their own
    function setup(splat) {
      gl.useProgram(splat.p);
      gl.uniform1i(splat.u.u_airDepth, UNIT_AIR);
      gl.uniform1i(splat.u.u_lightCache, UNIT_AIR);
      gl.uniform1f(splat.u.u_lightCacheOn, 0);
      gl.uniform1i(splat.u.u_airPass, 0);
      gl.uniform4f(splat.u.u_contact, 0, 0, 0, 0);
    }
    const lampsOf = world => (world.dynamic && world.dynamic.lamps) || (world.anim && world.anim.lamps) || [];
    const shapesOf = world => {
      const out = new Float32Array(32),
        an = world.anim || {},
        ls = an.lampShapes || world.light.lampShapes || [];
      for (let i = 0; i < 8; i++) {
        const sh = ls[i];
        out[i * 4] = sh ? sh[0] : 0.2;
        out[i * 4 + 1] = off('shadows') || world.light.shadows === false ? 0 : sh ? sh[1] : 1;
        out[i * 4 + 2] = sh && sh[2] !== undefined ? sh[2] : 0.3;
      }
      return out;
    };
    // before the picture: the grid as it stands now (what a bone carries, a few times a second), and a part of the cache made again
    function prepare(world, dataTex) {
      if ((world.light || null) !== L || world !== W) load(world);
      if (!L || !vol) return;
      const every = L.volume.every || 6;
      if (vol.box && tick % every === 0) pose(false);
      tick++;
      if (!cache) return;
      const u = bake.u,
        span = cache.r1 - cache.r0,
        band = cache.fresh ? Math.max(1, Math.ceil(span / (L.refresh || 6))) : span,
        y0 = cache.at,
        y1 = Math.min(cache.r1, y0 + band);
      gl.bindFramebuffer(gl.FRAMEBUFFER, cacheFbo);
      gl.viewport(0, 0, 512, cache.rows);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, y0, 512, y1 - y0);
      gl.useProgram(bake.p);
      gl.activeTexture(gl.TEXTURE0 + UNIT_NORMAL);
      gl.bindTexture(gl.TEXTURE_2D, normalTex);
      gl.uniform1i(u.u_normals, UNIT_NORMAL);
      gl.uniform1i(u.u_normalsOn, normalsOn ? 1 : 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, dataTex);
      gl.uniform1i(u.u_data, 0);
      gl.uniform1i(u.u_vol, UNIT_VOL);
      gl.uniform1i(u.u_count, world.count);
      gl.uniform3fv(u.u_volMin, vol.min);
      gl.uniform3f(u.u_volInv, 1 / vol.size[0], 1 / vol.size[1], 1 / vol.size[2]);
      gl.uniform4f(u.u_volK, vol.cell, 1, vol.dark, 0);
      const C = off('contact') ? null : L.contact,
        cr = (C && C.receive) || [[0, world.count]],
        sr = (L.shadows && L.shadows.receive) || [[0, world.count]];
      gl.uniform4f(u.u_contact, C ? C.reach || 0.36 : 0, 0, 0, C ? 1 : 0);
      gl.uniform4i(u.u_contactRange, cr[0][0], cr[0][1], cr[1] ? cr[1][0] : 0, cr[1] ? cr[1][1] : 0);
      gl.uniform4i(u.u_shadowRange, sr[0][0], sr[0][1], sr[1] ? sr[1][0] : 0, sr[1] ? sr[1][1] : 0);
      const lamps = lampsOf(world),
        n = Math.min(2, lamps.length),
        lb = new Float32Array(8);
      for (let i = 0; i < n; i++) lb.set(lamps[i].slice(0, 4), i * 4);
      gl.uniform4fv(u.u_lamp, lb);
      gl.uniform4fv(u.u_lampShape, shapesOf(world).subarray(0, 8));
      gl.uniform1i(u.u_lampN, n);
      gl.bindVertexArray(emptyVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.SCISSOR_TEST);
      cache.at = y1 >= cache.r1 ? cache.r0 : y1;
      cache.fresh = true;
    }
    // as the picture is drawn: what the dabs are to do with what was kept for them
    function begin(u, world, time) {
      gl.activeTexture(gl.TEXTURE0 + UNIT_AIR);
      gl.bindTexture(gl.TEXTURE_2D, dummy);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(u.u_airPass, 0);
      {
        const sc = world.anim && world.anim.scatter;
        gl.uniform4f(u.u_scatter, sc ? sc[0] : 0, sc ? sc[1] : 0, sc ? sc[2] : 0, 0);
      }
      const LL = world.light === L || (!world.light && !L) ? L : null,
        ss = LL && LL.strands;
      gl.uniform4f(
        u.u_strandShade,
        ss && ss.sun ? ss.sun[0] : -0.4,
        ss && ss.sun ? ss.sun[1] : 0.8,
        ss && ss.sun ? ss.sun[2] : 0.4,
        ss && ss.shade !== false ? 1 : 0
      );
      if (LL) {
        darker(world.pal);
        gl.uniform1iv(u.u_ldn, ldn);
        gl.uniform1iv(u.u_fdn, fdn);
      }
      const on = !!(LL && vol && cache);
      gl.uniform1i(u.u_lightCache, on ? UNIT_NORMAL : UNIT_AIR);
      gl.uniform1f(u.u_lightCacheOn, on ? 1 : 0);
      if (!on) {
        gl.uniform4f(u.u_contact, 0, 0, 0, 0);
        return;
      }
      gl.activeTexture(gl.TEXTURE0 + UNIT_NORMAL);
      gl.bindTexture(gl.TEXTURE_2D, cacheTex);
      gl.activeTexture(gl.TEXTURE0);
      const C = off('contact') ? null : LL.contact;
      if (C) {
        const r = C.receive || [[0, world.count]];
        gl.uniform4f(u.u_contact, C.reach || 0.36, C.strength === undefined ? 0.48 : C.strength, C.steps || 3, 1);
        gl.uniform4i(u.u_contactRange, r[0][0], r[0][1], r[1] ? r[1][0] : 0, r[1] ? r[1][1] : 0);
      } else gl.uniform4f(u.u_contact, 0, 0, 0, 0);
      {
        const r = (LL.shadows && LL.shadows.receive) || [[0, world.count]];
        gl.uniform4i(u.u_shadowRange, r[0][0], r[0][1], r[1] ? r[1][0] : 0, r[1] ? r[1][1] : 0);
      }
      gl.uniform4fv(u.u_lampShape, shapesOf(world));
    }
    // the air, by itself: farthest first, behind whatever solid thing is nearer
    function drawAir(splat, view, dataTex, depthTex, w, h) {
      if (!airOn()) return false;
      resize(w, h);
      const d = W.data,
        ids = air.ids,
        m2 = view[2],
        m6 = view[6],
        m10 = view[10],
        m14 = view[14];
      let n = 0;
      for (let j = 0; j < ids.length; j++) {
        const o = ids[j] * 16;
        if (d[o + 3] <= 0 || d[o + 1] < -30) continue;
        air.depth[n] = m2 * d[o] + m6 * d[o + 1] + m10 * d[o + 2] + m14;
        air.order[n++] = ids[j];
      }
      if (n > 1) {
        const idx = new Uint32Array(n);
        for (let j = 0; j < n; j++) idx[j] = j;
        const dep = air.depth;
        idx.sort((a, b) => dep[a] - dep[b]);
        const out = new Int32Array(n);
        for (let j = 0; j < n; j++) out[j] = air.order[idx[j]];
        air.order.set(out);
      }
      air.n = n;
      gl.bindFramebuffer(gl.FRAMEBUFFER, airFbo);
      gl.viewport(0, 0, w, h);
      gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
      gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0]);
      if (!n) return true;
      gl.useProgram(splat.p);
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.activeTexture(gl.TEXTURE0 + UNIT_AIR);
      gl.bindTexture(gl.TEXTURE_2D, depthTex);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, dataTex);
      gl.uniform1i(splat.u.u_airPass, 1);
      gl.uniform1i(splat.u.u_pointDraw, 0);
      gl.uniform2f(splat.u.u_viewport, w, h);
      gl.bindVertexArray(airVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, airBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, air.order, 0, n);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
      gl.uniform1i(splat.u.u_airPass, 0);
      gl.activeTexture(gl.TEXTURE0 + UNIT_AIR);
      gl.bindTexture(gl.TEXTURE_2D, dummy);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindVertexArray(null);
      return true;
    }
    const mistOn = world => {
      const m = !off('mist') && world && world.light && ((world.anim && world.anim.mist) || world.light.mist);
      return !!(m && m.volumes && m.volumes.length);
    };
    // whether the finished picture is to come here first (there is air, or lit mist, to lay over it)
    const wants = world => active(world) && (airOn() || mistOn(world));
    function input(w, h) {
      resize(w, h);
      return baseFbo;
    }
    function finish(out, world, cam, depthTex, grade, lit, time) {
      const u = composite.u,
        w = size[0],
        h = size[1];
      gl.bindFramebuffer(gl.FRAMEBUFFER, out);
      gl.viewport(0, 0, w, h);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(composite.p);
      gl.activeTexture(gl.TEXTURE5);
      gl.bindTexture(gl.TEXTURE_2D, baseTex);
      gl.uniform1i(u.u_base, 5);
      gl.activeTexture(gl.TEXTURE6);
      gl.bindTexture(gl.TEXTURE_2D, airAux);
      gl.uniform1i(u.u_airAux, 6);
      gl.activeTexture(gl.TEXTURE0 + UNIT_AIR);
      gl.bindTexture(gl.TEXTURE_2D, airTex);
      gl.uniform1i(u.u_air, UNIT_AIR);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, depthTex);
      gl.uniform1i(u.u_depth, 2);
      gl.uniform1i(u.u_vol, UNIT_VOL);
      const pal = new Float32Array(192),
        n = Math.min(64, world.pal.length);
      for (let i = 0; i < n; i++) {
        const c = world.pal[i];
        pal[i * 3] = ((c >> 16) & 255) / 255;
        pal[i * 3 + 1] = ((c >> 8) & 255) / 255;
        pal[i * 3 + 2] = (c & 255) / 255;
      }
      gl.uniform3fv(u.u_pal, pal);
      gl.uniform1i(u.u_n, n);
      gl.uniform1f(u.u_grade, grade ? 1 : 0);
      if (grade) {
        gl.uniform3fv(u.u_out, grade);
        gl.uniform3fv(u.u_outl, lit || grade);
      }
      const A = world.light.air;
      gl.uniform1f(u.u_airMode, A && A.mode === 'blend' ? 1 : 0);
      gl.uniform4f(
        u.u_airK,
        airOn() ? 1 : 0,
        A && A.levels !== undefined ? A.levels : 6,
        A && A.most !== undefined ? A.most : 0.9,
        A && A.lit !== undefined ? A.lit : 0.3
      );
      gl.uniformMatrix4fv(u.u_gview, false, cam.view);
      gl.uniform3fv(u.u_geye, cam.eye);
      gl.uniform4fv(u.u_gcam, cam.range);
      gl.uniform1f(u.u_gortho, cam.ortho ? 1 : 0);
      gl.uniform1f(u.u_time, time);
      if (vol) {
        gl.uniform3fv(u.u_volMin, vol.min);
        gl.uniform3f(u.u_volInv, 1 / vol.size[0], 1 / vol.size[1], 1 / vol.size[2]);
        gl.uniform4f(u.u_volK, vol.cell, 1, vol.dark, 0);
      } else gl.uniform4f(u.u_volK, 0.07, 0, 1, 0);
      const M = mistOn(world) ? (world.anim && world.anim.mist) || world.light.mist : null;
      if (M) {
        const nv = Math.min(4, M.volumes.length),
          mc = new Float32Array(16),
          me = new Float32Array(16);
        let b = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9];
        for (let i = 0; i < nv; i++) {
          const v = M.volumes[i];
          mc.set([v.at[0], v.at[1], v.at[2], v.density === undefined ? 0.3 : v.density], i * 4);
          me.set([v.extent[0], v.extent[1], v.extent[2], v.grain === undefined ? 0.7 : v.grain], i * 4);
          for (let k = 0; k < 3; k++) {
            b[k] = Math.min(b[k], v.at[k] - v.extent[k]);
            b[k + 3] = Math.max(b[k + 3], v.at[k] + v.extent[k]);
          }
        }
        gl.uniform4fv(u.u_mistC, mc);
        gl.uniform4fv(u.u_mistE, me);
        gl.uniform1i(u.u_mistN, nv);
        gl.uniform4f(
          u.u_mistB,
          (b[0] + b[3]) / 2,
          (b[1] + b[4]) / 2,
          (b[2] + b[5]) / 2,
          0.5 * Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2])
        );
        gl.uniform4f(
          u.u_mistK,
          Math.max(4, Math.min(32, M.steps || 14)),
          M.levels === undefined ? 5 : M.levels,
          M.dim === undefined ? 0.25 : M.dim,
          M.gain === undefined ? 1 : M.gain
        );
        const lamps = (world.anim && world.anim.lamps) || [],
          ml = new Float32Array(16),
          mcol = new Float32Array(12),
          cols = M.colors || [];
        let nl = 0;
        for (let i = 0; i < lamps.length && nl < 4; i++) {
          const c = cols[i];
          if (c === null) continue;
          const lm = lamps[i],
            k = lm[4] * (M.lampGain === undefined ? 1 : M.lampGain),
            col = c || [1, 0.62, 0.25];
          ml.set([lm[0], lm[1], lm[2], lm[3] * (M.reach || 1)], nl * 4);
          mcol.set([col[0] * k, col[1] * k, col[2] * k], nl * 3);
          nl++;
        }
        gl.uniform4fv(u.u_mlamp, ml);
        gl.uniform3fv(u.u_mlampC, mcol);
        gl.uniform1i(u.u_mlampN, nl);
      } else {
        gl.uniform1i(u.u_mistN, 0);
        gl.uniform1i(u.u_mlampN, 0);
      }
      gl.bindVertexArray(emptyVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.activeTexture(gl.TEXTURE0);
    }
    // Compiled programs and the full-screen vertex array belong to the host.
    let released = false;
    function dispose() {
      if (released) return;
      released = true;
      W = L = vol = air = cache = ldnFor = ldn = fdn = null;
      for (const t of [dummy, airTex, airAux, baseTex, volTex, normalTex, cacheTex]) gl.deleteTexture(t);
      for (const f of [airFbo, baseFbo, cacheFbo]) gl.deleteFramebuffer(f);
      gl.deleteBuffer(quad);
      gl.deleteBuffer(airBuf);
      gl.deleteVertexArray(airVao);
    }
    return {
      dispose,
      setup,
      load,
      prepare,
      begin,
      drawAir,
      wants,
      input,
      finish,
      active,
      get volume() {
        return vol;
      }
    };
  }
  return { AIR, SCATTER, vertex, fragment, normal, create };
})();
if (typeof module !== 'undefined') module.exports = InkVolumeLighting;
