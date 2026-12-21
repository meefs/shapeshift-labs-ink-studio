// The browser shares Ink Studio's rule ordering, selectors and RGB transforms.
// Surface masks are sampled at authored splat centers. At presentation,
// frame rules share the finished color and sample world masks through depth.
const InkColorStages = (() => {
  const side = 25;
  const lookup = `
vec3 renderStageLut(highp sampler2DArray lut, vec3 color, int layer) {
  const float size = ${side}.0;
  vec3 q = clamp(color, 0.0, 1.0) * (size - 1.0);
  float base = floor(q.b);
  vec2 uv = (q.rg + 0.5) / vec2(size * size, size);
  vec3 a = textureLod(lut, vec3(uv + vec2(base / size, 0.0), float(layer)), 0.0).rgb;
  vec3 b = textureLod(lut, vec3(uv + vec2(min(base + 1.0, size - 1.0) / size, 0.0), float(layer)), 0.0).rgb;
  return mix(a, b, fract(q.b));
}`;
  const surface = `
uniform bool u_stageSurface;
uniform highp sampler2D u_stageRows;
vec4 renderStageRow(int index) {
  return u_stageSurface ? texelFetch(u_stageRows, ivec2(index & 511, index >> 9), 0) : vec4(0.0);
}`;
  const lit =
    lookup +
    `
uniform highp sampler2DArray u_stageLit;
vec3 renderStageLit(vec3 color, float slot) {
  return slot > 0.5 ? renderStageLut(u_stageLit, color, int(slot) - 1) : color;
}`;

  function prepareSurfaces(world, plan, enabled, maximum, ops) {
    const height = Math.ceil(Math.max(world.count, world.capacity || 0, 1) / 512);
    const rows = new Float32Array(512 * height * 4);
    const groups = [],
      ruleIds = new Map(),
      groupsByKey = new Map(),
      materials = new Map(),
      rulesBySet = new Map();
    const materialOn = enabled('material'),
      litOn = enabled('lit');
    const source = world.anim?.base || world.data;
    let used = false;
    for (let i = 0; i < world.count; i++) {
      const rules = plan.at(i),
        offset = 16 * i;
      const paint = materialOn ? rules.material : null;
      const shade = litOn ? rules.lit : null;
      if (!paint && !shade) continue;
      let sample = null;
      if (paint?.some(rule => rule.mask) || shade?.some(rule => rule.mask)) {
        const position = Array.from(source.subarray(offset, offset + 3));
        const n = i * 8;
        const normal = world.pix?.[n] ? [world.pix[n + 3], world.pix[n + 4], world.pix[n + 5]] : undefined;
        sample = { position, worldPosition: position, normal, time: 0 };
      }
      if (paint) {
        const packed = source[offset + 7],
          ref = world.materialAlbedo?.[i];
        const rgb = [packed & 255, (packed >> 8) & 255, (packed >> 16) & 255].map(c => c / 255);
        const key = packed + (ref || 0) * 16777216;
        let cache = materials.get(paint);
        if (!cache) materials.set(paint, (cache = new Map()));
        let value = sample ? null : cache.get(key);
        if (!value) {
          const color = ops.material(paint, rgb, ref ? ref - 1 : undefined, sample);
          value = color.map((c, k) => c - rgb[k]);
          if (!sample) cache.set(key, value);
        }
        rows.set(value, 4 * i);
        used ||= value.some(c => c !== 0);
      }
      if (shade) {
        let slot = rulesBySet.get(shade);
        if (sample || slot === undefined) {
          const weights = shade.map(r => (r.mask ? Math.round(r.mask(sample) * 15) / 15 : 1));
          const key = shade
            .map((r, k) => {
              if (!ruleIds.has(r)) ruleIds.set(r, ruleIds.size);
              return ruleIds.get(r) + '/' + weights[k];
            })
            .join(',');
          if (!groupsByKey.has(key)) {
            const active = shade.flatMap((r, k) =>
              weights[k] && r.weight && r.stackAmount ? [{ ...r, mask: null, weight: r.weight * weights[k] }] : []
            );
            if (active.length && groups.length === maximum)
              throw new RangeError('Too many WebGL lit look combinations');
            groupsByKey.set(key, active.length ? groups.push(active) : 0);
          }
          slot = groupsByKey.get(key);
          if (!sample) rulesBySet.set(shade, slot);
        }
        rows[4 * i + 3] = slot;
        used ||= slot > 0;
      }
    }
    return { rows, height, groups, used };
  }

  function create(gl, program, vs, vao, options = {}) {
    const ops = options.stages ?? (typeof RenderStages === 'undefined' ? null : RenderStages);
    if (!ops) throw new TypeError('Color stages need Studio RenderStages or options.stages');
    const blueNoise =
      options.blueNoise ??
      (typeof KIT === 'undefined' ? undefined : ({ seed }) => KIT.procedural.materials.blueNoise({ seed }));
    const units = { volume: 25, depth: 26, source: 28, lut: 29, swatches: 30, ranks: 31, ...options.units };
    const texture = (kind, filter) => {
      const tex = gl.createTexture();
      gl.bindTexture(kind, tex);
      gl.texParameteri(kind, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(kind, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(kind, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(kind, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };
    const two = gl.TEXTURE_2D,
      array = gl.TEXTURE_2D_ARRAY,
      three = gl.TEXTURE_3D;
    const rows = texture(two, gl.NEAREST);
    const litLut = texture(array, gl.LINEAR),
      frameLut = texture(array, gl.LINEAR);
    const swatches = texture(two, gl.NEAREST),
      ranks = texture(array, gl.NEAREST);
    const volume = texture(three, gl.LINEAR);
    gl.texParameteri(three, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    const input = target(),
      output = target();
    const shader = program(
      vs,
      `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D u_stageSource, u_stageSwatches;
uniform highp sampler2DArray u_stageFrame, u_stageRanks;
uniform highp sampler3D u_stageVolume;
uniform highp sampler2D u_stageWorldDepth;
uniform bool u_frameSpatial, u_stageOrtho, u_blackStable;
uniform int u_frameCount;
uniform vec2 u_frameRules[64];
uniform mat3 u_stageView;
uniform vec3 u_stageEye, u_stageMin, u_stageInvSpan;
uniform vec4 u_stageCamera;
uniform int u_paletteCount;
uniform ivec4 u_paletteInfo[64];
uniform float u_paletteDither[64];
out vec4 o;
${lookup}
vec4 worldLookMasks(ivec2 p, ivec2 size) {
  if (!u_frameSpatial) return vec4(0.0);
  vec2 uv = (vec2(p)+.5)/vec2(size);
  float depth = texture(u_stageWorldDepth,uv).r;
  if (depth >= .999 || depth < 0.0) return vec4(0.0);
  vec2 plane = (uv*2.0-1.0)*u_stageCamera.xy;
  float z = mix(u_stageCamera.z,u_stageCamera.w,depth);
  vec3 at = u_stageEye + u_stageView * vec3(plane*(u_stageOrtho ? 1.0 : z),-z);
  vec3 q = (at-u_stageMin)*u_stageInvSpan;
  if (any(lessThan(q,vec3(0.0))) || any(greaterThan(q,vec3(1.0)))) return vec4(0.0);
  return texture(u_stageVolume,q);
}
vec3 quantizeStage(vec3 color, ivec2 p, int pass) {
  ivec4 info = u_paletteInfo[pass];
  vec3 w = vec3(.30,.55,.15);
  int first = 0, second = 0;
  float a = 1e9, b = 1e9;
  for (int i = 0; i < info.y; i++) {
    vec3 ink = texelFetch(u_stageSwatches,ivec2(i,pass),0).rgb;
    vec3 d = ink-color;
    if (i >= info.x) {
      if (all(lessThanEqual(abs(d),vec3(.5/255.0)))) return ink;
      continue;
    }
    float error = dot(w,d*d);
    if (error < a) { b = a; second = first; a = error; first = i; }
    else if (error < b) { b = error; second = i; }
  }
  vec3 ink = texelFetch(u_stageSwatches,ivec2(first,pass),0).rgb;
  if (u_paletteDither[pass] <= 0.0 || info.x < 2) return ink;
  float rank = texelFetch(u_stageRanks,ivec3(p % info.zw,pass),0).r;
  if (rank >= .5) return ink;
  vec3 other = texelFetch(u_stageSwatches,ivec2(second,pass),0).rgb;
  vec3 delta = other-ink;
  return dot(w*delta,color-ink) >= (.5+(rank-.5)*u_paletteDither[pass])*dot(w*delta,delta) ? other : ink;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 color = texelFetch(u_stageSource,p,0).rgb;
  if (u_blackStable && all(equal(color,vec3(0.0)))) {
    o = vec4(0.0,0.0,0.0,1.0);
    return;
  }
  ivec2 size = textureSize(u_stageSource,0);
  vec4 masks = worldLookMasks(p,size);
  for (int i = 0; i < u_frameCount; i++) {
    vec2 rule = u_frameRules[i];
    float amount = (rule.x < 0.0 ? 1.0 : masks[int(rule.x)])*rule.y;
    if (amount > 0.0) color = mix(color,renderStageLut(u_stageFrame,color,i),amount);
  }
  p.y = size.y-1-p.y;
  for (int i = 0; i < u_paletteCount; i++) color = quantizeStage(color,p,i);
  o = vec4(color,1.0);
}`
    );
    let active = false,
      surfaceOn = false,
      frameRules = [],
      frameCount = 0,
      gradeVolume = null;
    let poolLook,
      reflectionSlot = 0;
    let count = 0,
      width = 0,
      height = 0,
      blackStable = false;
    const frameInfo = new Float32Array(64 * 2);
    const info = new Int32Array(64 * 4),
      dither = new Float32Array(64);

    function target() {
      const tex = texture(two, gl.NEAREST),
        fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, two, tex, 0);
      return { tex, fbo };
    }
    function bind(unit, kind, tex) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(kind, tex);
    }
    function uploadLookup(tex, groups, continuous = false) {
      gl.bindTexture(array, tex);
      if (!groups.length) {
        gl.texImage3D(array, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        return;
      }
      const colors = continuous
        ? new Float32Array(side ** 3 * 4 * groups.length)
        : new Uint8Array(side ** 3 * 4 * groups.length);
      const d = side - 1;
      let at = 0;
      for (const rules of groups)
        for (let g = 0; g < side; g++)
          for (let b = 0; b < side; b++)
            for (let r = 0; r < side; r++) {
              const rgb = ops.apply(rules, [r / d, g / d, b / d], null);
              for (const c of rgb) colors[at++] = continuous ? c : Math.round(Math.max(0, Math.min(1, c)) * 255);
              colors[at++] = continuous ? 1 : 255;
            }
      gl.texImage3D(
        array,
        0,
        continuous ? gl.RGBA16F : gl.RGBA8,
        side * side,
        side,
        groups.length,
        0,
        gl.RGBA,
        continuous ? gl.FLOAT : gl.UNSIGNED_BYTE,
        colors
      );
    }
    function uploadPalettes(palettes) {
      count = palettes.length;
      const w = Math.max(1, ...palettes.map(p => p.width)),
        h = Math.max(1, ...palettes.map(p => p.height));
      const colors = new Uint8Array(48 * Math.max(1, count) * 4),
        tile = new Float32Array(w * h * Math.max(1, count));
      for (const [i, p] of palettes.entries()) {
        info.set([p.count, p.packed.length, p.width, p.height], 4 * i);
        dither[i] = p.amount;
        p.packed.forEach((ink, j) => colors.set([ink >> 16, (ink >> 8) & 255, ink & 255, 255], (i * 48 + j) * 4));
        for (let y = 0; y < p.height; y++) tile.set(p.ranks.subarray(y * p.width, (y + 1) * p.width), (i * h + y) * w);
      }
      gl.bindTexture(two, swatches);
      gl.texImage2D(two, 0, gl.RGBA8, 48, Math.max(1, count), 0, gl.RGBA, gl.UNSIGNED_BYTE, colors);
      gl.bindTexture(array, ranks);
      gl.texImage3D(array, 0, gl.R32F, w, h, Math.max(1, count), 0, gl.RED, gl.FLOAT, tile);
    }
    function uploadFrame(world, rules, enabled, skipMasks) {
      const grade = world.spatialGrade;
      const entries = enabled
        ? (world.look?.renderStages || []).filter(
            rule =>
              rule.stage === 'frame' &&
              !rule.select &&
              (!rule.mask || (!skipMasks && InkSpatialGrade.channel(grade, rule.mask) >= 0))
          )
        : [];
      entries.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      const spatial = entries.some(rule => rule.mask);
      frameRules = spatial
        ? ops.prepare(entries, { palette: world.pal, context: world.surfaceEffects })
        : enabled
          ? (rules || []).filter(rule => !rule.mask)
          : [];
      gradeVolume = spatial ? { min: grade.min, invSpan: grade.max.map((v, i) => 1 / (v - grade.min[i])) } : null;
      frameCount = spatial ? frameRules.length : Number(frameRules.length > 0);
      gl.bindTexture(three, volume);
      gl.texImage3D(
        three,
        0,
        gl.RGBA8,
        ...(spatial ? grade.size : [1, 1, 1]),
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        spatial ? grade.bytes : null
      );
      if (spatial) {
        const groups = frameRules.map((rule, i) => {
          frameInfo.set([InkSpatialGrade.channel(grade, entries[i].mask), rule.weight * rule.stackAmount], i * 2);
          return [{ ...rule, mask: null, weight: 1, stackAmount: 1 }];
        });
        uploadLookup(frameLut, groups, true);
      } else {
        frameInfo.set([-1, 1]);
        uploadLookup(frameLut, frameCount ? [frameRules] : []);
      }
    }
    function upload(world, stage, skipMasks, opticsOn) {
      const plan =
        stage === 'off'
          ? null
          : ops.plan(world, {
              skipMasks,
              blueNoise
            });
      active = Boolean(plan);
      const enabled = name => !stage || stage === name;
      const maximum = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS);
      const data =
        active && (enabled('lit') || enabled('material')) ? prepareSurfaces(world, plan, enabled, maximum, ops) : null;
      surfaceOn = data?.used || false;
      gl.bindTexture(two, rows);
      gl.texImage2D(
        two,
        0,
        gl.RGBA16F,
        surfaceOn ? 512 : 1,
        surfaceOn ? data.height : 1,
        0,
        gl.RGBA,
        gl.FLOAT,
        surfaceOn ? data.rows : null
      );
      const groups = data?.groups || [];
      const pool = world.reflectivePool,
        wet = pool?.transmission;
      const optics =
        pool && opticsOn && !stage && ops.optics(world.look?.optics, { palette: world.pal, roles: world.paletteRoles });
      const transform = wet && optics?.transform?.({ kind: 'medium', medium: wet.medium, mediumKind: 'water' });
      poolLook = wet && {
        tint: transform ? transform(wet.optics.tint) : wet.optics.tint,
        deepTint: transform ? transform(wet.optics.deepTint) : wet.optics.deepTint,
        surface: transform ? transform(wet.optics.surfaceColor) : wet.optics.surfaceColor
      };
      reflectionSlot = 0;
      const reflection =
        pool?.reflection &&
        optics?.matching?.({
          kind: 'medium',
          medium: pool.reflection,
          mediumKind: 'reflection'
        });
      if (reflection?.length) {
        if (groups.length === maximum) throw new RangeError('Too many WebGL lit look combinations');
        reflectionSlot = groups.push(reflection);
      }
      uploadLookup(litLut, groups);
      const global = plan?.at(-1);
      uploadFrame(world, global?.frame, active && enabled('frame'), skipMasks);
      const palettes = enabled('palette')
        ? (global?.palette || []).filter(rule => !rule.mask && rule.weight >= 0.5).map(rule => rule.palette)
        : [];
      uploadPalettes(palettes);
      // Void and fully inked pixels can skip all look and palette sampling
      // when every enabled stage maps exact black back to black.
      const black = [0, 0, 0];
      blackStable =
        frameRules.every(rule => rule.stack.sample(black).every(c => c === 0)) &&
        palettes.every(palette => palette.packed[palette.index(black, 0, 0, false)] === 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.activeTexture(gl.TEXTURE0);
    }
    function bindSurface(u, on) {
      gl.uniform1i(u.u_stageSurface, surfaceOn && on);
      gl.uniform1i(u.u_stageRows, units.source);
      bind(units.source, two, rows);
      if (u.u_stageLit) {
        gl.uniform1i(u.u_stageLit, units.lut);
        bind(units.lut, array, litLut);
      }
      gl.activeTexture(gl.TEXTURE0);
    }
    function bindPoolOptics(u, pool, on) {
      const wet = on && pool?.transmission;
      gl.uniform1i(u.u_poolLinked, Boolean(pool?.linked));
      gl.uniform1f(u.u_poolReflectionLook, on ? reflectionSlot : 0);
      if (wet) {
        gl.uniform2iv(u.u_poolBed, wet.range);
        gl.uniform3fv(u.u_poolTint, poolLook.tint);
        gl.uniform3fv(u.u_poolDeepTint, poolLook.deepTint);
        gl.uniform3fv(u.u_poolExtinction, wet.optics.extinction);
        gl.uniform3fv(u.u_poolSurface, poolLook.surface);
        gl.uniform2fv(u.u_poolDepthRange, wet.optics.depthRange);
      } else {
        gl.uniform2i(u.u_poolBed, 0, 0);
        gl.uniform3f(u.u_poolSurface, 0, 0, 0);
      }
    }
    function resize(w, h) {
      if (w === width && h === height) return;
      width = w;
      height = h;
      for (const t of [input, output]) {
        gl.bindTexture(two, t.tex);
        gl.texImage2D(two, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
    }
    function present(source, outW, outH, destination, camera) {
      const direct = outW === width && outH === height;
      const u = shader.u;
      gl.bindFramebuffer(gl.FRAMEBUFFER, direct ? destination : output.fbo);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.useProgram(shader.p);
      gl.bindVertexArray(vao);
      for (const [name, unit, kind, tex] of [
        ['u_stageSource', units.source, two, source],
        ['u_stageFrame', units.lut, array, frameLut],
        ['u_stageSwatches', units.swatches, two, swatches],
        ['u_stageRanks', units.ranks, array, ranks],
        ['u_stageVolume', units.volume, three, volume],
        ['u_stageWorldDepth', units.depth, two, camera.depth]
      ]) {
        gl.uniform1i(u[name], unit);
        bind(unit, kind, tex);
      }
      gl.uniform1i(u.u_frameCount, frameCount);
      gl.uniform1i(u.u_blackStable, blackStable);
      gl.uniform2fv(u.u_frameRules, frameInfo);
      gl.uniform1i(u.u_frameSpatial, Boolean(gradeVolume));
      if (gradeVolume) {
        const m = camera.view;
        gl.uniformMatrix3fv(u.u_stageView, false, [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]]);
        gl.uniform3fv(u.u_stageEye, camera.eye);
        gl.uniform4fv(u.u_stageCamera, camera.range);
        gl.uniform1i(u.u_stageOrtho, camera.ortho);
        gl.uniform3fv(u.u_stageMin, gradeVolume.min);
        gl.uniform3fv(u.u_stageInvSpan, gradeVolume.invSpan);
      }
      gl.uniform1i(u.u_paletteCount, count);
      gl.uniform4iv(u.u_paletteInfo, info);
      gl.uniform1fv(u.u_paletteDither, dither);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!direct) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, output.fbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, destination);
        gl.blitFramebuffer(0, 0, width, height, 0, 0, outW, outH, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, destination);
      }
      gl.activeTexture(gl.TEXTURE0);
    }
    let released = false;
    function dispose() {
      if (released) return;
      released = true;
      for (const t of [rows, litLut, frameLut, swatches, ranks, volume, input.tex, output.tex]) gl.deleteTexture(t);
      for (const f of [input.fbo, output.fbo]) gl.deleteFramebuffer(f);
    }
    return {
      dispose,
      upload,
      bindSurface,
      bindPoolOptics,
      resize,
      present,
      input,
      trace(point, rgb) {
        return ops.trace(frameRules, rgb, { position: point, worldPosition: point });
      },
      get active() {
        return active;
      },
      get post() {
        return frameCount > 0 || count > 0;
      }
    };
  }
  const gradeWGSL = `// Same 25³ LUT and weighted two-nearest-swatch dither as RenderStages.
// Uniform offsets follow the captured frame stage in compile.mjs.
@group(0) @binding(0) var<uniform> u: array<vec4f,1024>;
@group(0) @binding(1) var tu_stageSource: texture_2d<f32>;
@group(0) @binding(2) var tu_stageSwatches: texture_2d<f32>;
@group(0) @binding(3) var tu_stageFrame: texture_2d_array<f32>;
@group(0) @binding(4) var tu_stageRanks: texture_2d_array<f32>;
@group(0) @binding(5) var tu_stageVolume: texture_3d<f32>;
@group(0) @binding(6) var tu_stageWorldDepth: texture_2d<f32>;
@group(0) @binding(48) var linearSampler: sampler;

fn masks(uv:vec2f)->vec4f {
 if(u[0].x==0.){return vec4f(0);}
 let d=textureSampleLevel(tu_stageWorldDepth,linearSampler,uv,0.).r;
 if(d>=.999||d<0.){return vec4f(0);}
 let cam=u[74];
 let z=mix(cam.z,cam.w,d);
 let plane=(uv*2.-1.)*cam.xy*select(z,1.,u[1].x!=0.);
 let world=u[71].xyz+mat3x3f(u[68].xyz,u[69].xyz,u[70].xyz)*vec3f(plane,-z);
 let q=(world-u[72].xyz)*u[73].xyz;
 if(any(q<vec3f(0))||any(q>vec3f(1))){return vec4f(0);}
 return textureSampleLevel(tu_stageVolume,linearSampler,q,0.);
}
fn lut(c:vec3f,i:i32)->vec3f {
 let q=clamp(c,vec3f(0),vec3f(1))*24.;
 let uv=(q.rg+.5)/vec2f(625,25);
 let slice=floor(q.b);
 let a=textureSampleLevel(tu_stageFrame,linearSampler,uv+vec2f(slice/25.,0.),i,0.);
 let b=textureSampleLevel(tu_stageFrame,linearSampler,uv+vec2f(min(slice+1.,24.)/25.,0.),i,0.);
 return mix(a.rgb,b.rgb,fract(q.b));
}
fn palette(c:vec3f,p:vec2i,n:i32)->vec3f {
 let info=vec4i(u[76+n]);
 let weights=vec3f(.30,.55,.15);
 var a=1e9;var b=1e9;
 var first=vec3f(0);var second=vec3f(0);
 for(var i=0;i<info.y;i++){
  let ink=textureLoad(tu_stageSwatches,vec2i(i,n),0).rgb;
  let d=ink-c;
  if(i>=info.x){
   if(all(abs(d)<=vec3f(.5/255.))){return ink;}
   continue;
  }
  let e=dot(weights,d*d);
  if(e<a){b=a;second=first;a=e;first=ink;}
  else if(e<b){b=e;second=ink;}
 }
 let strength=u[140+n].x;
 if(strength<=0.||info.x<2){return first;}
 let rank=textureLoad(tu_stageRanks,p%info.zw,n,0).r;
 let delta=second-first;
 let choose=dot(weights*delta,c-first)>=(.5+(rank-.5)*strength)*dot(weights*delta,delta);
 return select(first,second,rank<.5&&choose);
}
@fragment fn main(@builtin(position) gl_FragCoord:vec4f)->@location(0) vec4f {
 var gl_FragCoord_1 = gl_FragCoord;
 let p=vec2i(gl_FragCoord_1.xy);
 let size=vec2i(textureDimensions(tu_stageSource));
 var c=textureLoad(tu_stageSource,p,0).rgb;
 if(u[2].x!=0.&&all(c==vec3f(0))){return vec4f(0,0,0,1);}
 let mask=masks(gl_FragCoord_1.xy/vec2f(size));
 for(var i=0;i<i32(u[3].x);i++){
  let rule=u[4+i].xy;
  let amount=select(mask[max(0,i32(rule.x))],1.,rule.x<0.)*rule.y;
  if(amount>0.){c=mix(c,lut(c,i),amount);}
 }
 for(var i=0;i<i32(u[75].x);i++){c=palette(c,vec2i(p.x,size.y-1-p.y),i);}
 return vec4f(c,1.);
}
`;
  return { surface, lit, create, gradeWGSL };
})();
if (typeof module !== 'undefined') module.exports = InkColorStages;
