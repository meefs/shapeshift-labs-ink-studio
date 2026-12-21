'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const studio = require('..');
const { lightField, lightMap, shadowVolume, contactGrid, paint, splats, edgeAntialias, framePacing } = studio.rendering;

const lamp = { index: 0, x: -1, y: 1, z: 0, radius: 0.38, reach: 4, colour: [1, 0.6, 0.15] };
const wall = { x: 0, u: 0, z: -3, v: 3, r: 0.2, base: 0, top: 2 };
const room = { step: 0.2, sources: [lamp], blockers: [wall] };

function sample(map, x, z) {
  const col = Math.round((x - map.x) / map.step),
    row = Math.round((z - map.z) / map.step);
  const offset = (row * map.width + col) * 4;
  return Array.from(map.pixels.subarray(offset, offset + 4));
}

test('standalone script, CommonJS and ESM profiles match the toolkit without a DOM or a game', async () => {
  assert.equal(studio.load().KIT.rendering, studio.rendering);
  const expected = lightField.bake(room)[0].light;
  for (const [profile, name] of [
    ['lighting', 'InkLightField'],
    ['rendering', 'InkRendering']
  ]) {
    const source = studio.bundle({ profile });
    assert.ok(source.length < 200000, 'Only the standalone modules should be bundled');
    if (profile === 'lighting') assert.doesNotMatch(source, /InkShadowVolume|uniform sampler2D/);
    const classic = vm.runInNewContext(source + '\n;' + name);
    const env = { module: { exports: {} } };
    vm.runInNewContext(studio.bundle({ profile, format: 'commonjs' }), env);
    const es = await import(
      'data:text/javascript;base64,' + Buffer.from(studio.bundle({ profile, format: 'module' })).toString('base64')
    );
    for (const api of [classic, env.module.exports[name], es[name]]) {
      if (profile === 'rendering') assert.deepEqual(Object.keys(api), Object.keys(studio.rendering));
      const solver = profile === 'rendering' ? api.lightField : api;
      assert.deepEqual(Array.from(solver.bake(room)[0].light), Array.from(expected));
    }
  }
  for (const profile of ['bake', 'playback'])
    assert.doesNotMatch(studio.bundle({ profile }), /InkLightField|InkRendering/);
});

test('reciprocal visibility accepts cached work without carrying light across jobs', () => {
  const mask = new Int8Array(256),
    work = new Map();
  for (let z = 0; z < 16; z++) mask[z * 16 + 7] = -1;
  mask[8 * 16 + 4] = 1;
  const dark = lightField.solve(mask, 16, work);
  assert.ok(dark[8 * 16 + 6] > 0);
  assert.equal(dark[8 * 16 + 8], 0);
  mask[8 * 16 + 7] = 0;
  const open = lightField.solve(mask, 16, work);
  assert.ok(open[8 * 16 + 8] > 0);
  assert.equal(dark[8 * 16 + 8], 0);
  assert.equal(work.size, 1);
  assert.deepEqual(open, lightField.solve(mask, 16));
  assert.ok(lightField.solve(mask.fill(0), 16, work).every(v => v === 0));
  assert.throws(() => lightField.solve(new Int8Array(36), 6), /grid/);
});

test('chamfer distances include corners and bank light fades in world units', () => {
  const d = lightField.distances(Int8Array.of(1, 0, 0, 0), 2, 0.5);
  assert.deepEqual(d, Float32Array.of(0, 0.5, 0.5, Math.SQRT1_2));
  const patch = [];
  for (let z = 7; z < 10; z++) for (let x = 6; x < 10; x++) patch.push(z * 17 + x);
  const grid = { n: 17, step: 0.5, patches: [patch] };
  const at = ({ light, ox, oz, size, stride }, x) => light[((8 - oz) / stride) * size + (x - ox) / stride];
  const [lit] = lightField.bank(grid),
    [clear] = lightField.bank({ ...grid, decay: 0 });
  assert.ok(at(lit, 10) > at(lit, 12) && at(lit, 12) > 0);
  assert.ok(at(clear, 12) > at(lit, 12));
  assert.equal(at(lit, 21), 0);
  assert.throws(() => lightField.bank({ ...grid, patches: [[-1]] }), /outside/);
});

test('a wall shadows a source at the same elevation, and lifting the wall frees it', () => {
  const map = lightMap.create({ step: room.step });
  map.install(lightField.bake(room));
  assert.equal(map.mix(), true);
  assert.deepEqual(sample(map, -1, 0), [255, 153, 38, 77]);
  assert.equal(sample(map, 1, 0)[0], 0);
  map.install(lightField.bake({ ...room, blockers: [{ ...wall, base: 4, top: 6 }] }));
  map.mix();
  assert.ok(sample(map, 1, 0)[0] > 90);
  assert.throws(() => lightField.bake({ ...room, step: 0 }), /step/);
  assert.throws(() => lightField.bake({ ...room, sources: [{ ...lamp, reach: 1000 }] }), /reach/);
  assert.throws(() => lightField.bake({ ...room, sources: [{ ...lamp, radius: 0 }] }), /radius/);
  assert.throws(() => lightField.bake({ ...room, sources: [{ ...lamp, x: 1e28 }] }), /bounds/);
  assert.throws(() => lightField.bake({ ...room, blockers: [{ ...wall, base: 9 }] }), /blocker/);
});

test('a long point light reaches all sides of a fine grid without being split into unlit tiles', () => {
  const step = 0.125;
  const fields = lightField.bake({ step, sources: [{ ...lamp, x: 0, reach: 6.6 }] });
  assert.equal(fields.length, 1);
  const map = lightMap.create({ step });
  map.install(fields);
  map.mix();
  for (const [x, z] of [
    [-5, 0],
    [5, 0],
    [0, -5],
    [0, 5]
  ]) {
    assert.ok(sample(map, x, z)[0] > 10);
    assert.equal(sample(map, x, z)[0], sample(map, -x, -z)[0]);
  }
});

test('painted emitters tile past a single cascade and keep different floor levels separate', () => {
  const n = 81,
    ground = new Float32Array(n * n),
    paint = new Uint8Array(n * n);
  for (let x = 0; x < n; x++) paint[40 * n + x] = 2;
  paint[72 * n + 12] = 2;
  ground[72 * n + 12] = 5;
  const painted = {
    n,
    paint,
    ground,
    cell: 0.25,
    materials: [{ material: 2, colour: [0.3, 0.2, 1], reach: 2, rise: 1 }]
  };
  const fields = lightField.bake({ step: 0.125, painted });
  assert.ok(fields.filter(b => b.y === 0).length > 1);
  assert.ok(fields.some(b => b.y === 5));
  const m = lightMap.create({ step: 0.125 });
  m.install(fields);
  m.mix(() => false);
  for (let x = -9; x <= 9; x += 0.125) assert.ok(sample(m, x, 0)[2] >= 254);
  assert.deepEqual(sample(m, -7, 8), [77, 51, 255, 105]);
  assert.equal(sample(m, -6.5, 8)[2], 0);
});

test('light maps recompose independent rectangles and update or release GPU storage once', () => {
  const map = lightMap.create({ step: 0.2, dx: 3, dz: -7 });
  const fields = lightField.bake({ step: 0.2, sources: [lamp, { ...lamp, index: 1, colour: [0, 0.5, 1] }] });
  map.install(fields);
  assert.ok(fields.every(b => !Object.hasOwn(b, 'start')));
  const events = [];
  const device = label => ({
    TEXTURE0: 0,
    activeTexture() {},
    createTexture() {
      return {};
    },
    bindTexture() {},
    texParameteri() {},
    texImage2D() {
      events.push(label + ' allocate');
    },
    texSubImage2D() {
      events.push(label + ' update');
    },
    deleteTexture() {
      events.push(label + ' free');
    }
  });
  const a = device('a'),
    b = device('b');
  assert.throws(() => map.bind(a, 0), /inactive/);
  map.mix();
  const pixels = map.pixels;
  assert.deepEqual(sample(map, -1, 0), [255, 255, 255, 77]);
  map.bind(a, 0);
  map.bind(a, 1);
  map.mix(i => i === 1);
  map.bind(a, 0);
  assert.equal(pixels, map.pixels);
  assert.deepEqual(sample(map, -1, 0), [0, 128, 255, 77]);
  map.bind(b, 0);
  map.bind(b, 0);
  assert.equal(
    map.mix(() => false),
    false
  );
  assert.ok(!map.pixels.some(Boolean));
  assert.throws(() => map.install([{ ...fields[0], width: 9 }]), /rectangle/);
  map.install([]);
  assert.equal(map.pixels, null);
  map.dispose();
  map.dispose();
  assert.deepEqual(events, ['a allocate', 'a update', 'a free', 'b allocate', 'b free']);
});

test('directional shadow bounds cull in light space and coalesce adjacent vertex spans', () => {
  const { envelope, axes, runs, inLight, withinTexel, receiverGLSL } = shadowVolume;
  const bounds = envelope([-1, -1, -1, 91, 1, 1, 1, 19], 0, 8, 4, 0, 6, 0);
  const basis = axes([0, 1, 0]),
    center = [0, 0, 0, 3],
    spans = [97, 99];
  const out = { ...bounds, x: 6, first: 12 };
  assert.ok(inLight({ ...bounds, x: 4 }, center, basis));
  assert.ok(!inLight(out, center, basis));
  const boxes = [bounds, { ...bounds, first: 6 }, out];
  assert.equal(runs(boxes, center, basis, spans), spans);
  assert.deepEqual(spans, [0, 12]);
  assert.deepEqual(
    runs(boxes, center, basis, spans, b => (b === out ? 1 : b.first === 0 ? -1 : 0)),
    [6, 12]
  );
  assert.ok(withinTexel(basis, axes([0.00001, 1, 0]), 512, 0.1));
  assert.ok(!withinTexel(basis, axes([0.2, 1, 0]), 512, 0.1));
  assert.throws(() => axes([0, 0, 0]), /direction/);
  assert.throws(() => envelope([], 0, 0, 3, 0, 0), /range/);
  assert.throws(() => receiverGLSL(-1), /bias/);
  assert.match(receiverGLSL(0), /moonSpace/);
});

test('wrapping contact masks retain all 24 bits, accept negative coordinates and clear stale contacts', () => {
  const grid = contactGrid.create();
  for (let i = 0; i < 12; i++) {
    grid.rows.set([-0.1, 0, 3, 0.4], 4 * i);
    grid.strength[i] = 0.75;
    assert.ok(grid.pin(i, -0.1, 0, 3, 0, 0, 0.2, 0.1, i ? -0.3 : 0.3));
  }
  grid.load[0] = 0.5;
  const cells = grid.finish(12, 12, 4);
  assert.equal(cells[15 * 4 + 1] & cells[1 * 4 + 2], 0xffffff);
  assert.equal(cells[0], 0.75);
  assert.equal(cells[3], 1);
  assert.equal(cells[48], 0.5);
  assert.equal(grid.pin(12, 0, 0, 0, 0, 1, 1, 1, 1), false);
  assert.ok(!grid.finish(0).some(Boolean));
  assert.throws(() => grid.finish(1, 13), /capacity/);
  assert.throws(() => contactGrid.shader('bad-name'), /prefix/);
  const source = contactGrid.shader('feet', 'if(foot.w< -1.) continue;');
  assert.match(source, /float feetShade/);
  assert.match(source, /if\(foot.w< -1.\) continue;/);
  assert.doesNotMatch(source, /inkContact/);
});

test('paint mips round once, preserve all four channels and never cross packed chart boundaries', () => {
  const side = 8,
    pixels = new Uint8Array(side * side * 6);
  for (let row = 0; row < side; row++)
    for (let col = 0; col < side * 1.5; col++) {
      pixels.set(
        col < side ? [row + col, 244, 18, 140] : row < 4 ? [2, 3, 4, 5] : [199, 165, 53, 77],
        4 * (row * 12 + col)
      );
    }
  const small = paint.mip(pixels, side, 4);
  assert.deepEqual([...small.slice(0, 4)], [3, 244, 18, 140]);
  assert.deepEqual([...small.slice(8, 12)], [2, 3, 4, 5]);
  assert.deepEqual([...small.slice(-4)], [199, 165, 53, 77]);
  assert.deepEqual(paint.mip(pixels, side, 1), pixels);
  assert.throws(() => paint.mip(pixels, side, 8), /atlas/);
  assert.throws(() => paint.mip(pixels, side, 0), /atlas/);
});

test('partial splat writes honour the host row width and leave both neighbours alone', () => {
  const writes = [],
    data = new Float32Array(16 * 30);
  const gl = {
    texSubImage2D(target, level, x, y, width, height, format, type, pixels, offset) {
      assert.equal(pixels, data);
      writes.push([x, y, width, height, offset]);
    }
  };
  splats.upload(gl, data, 3, 21, 5);
  assert.deepEqual(writes, [
    [12, 0, 8, 1, 48],
    [0, 1, 20, 3, 80],
    [0, 4, 4, 1, 320]
  ]);
  splats.upload(gl, data, 4, 4, 5);
  assert.equal(writes.length, 3);
  assert.throws(() => splats.upload(gl, data, -1, 1), /range/);
  assert.throws(() => splats.upload(gl, data, 0, 31), /range/);
  assert.throws(() => splats.upload(gl, data, 0, 1, 0), /range/);
});

test('edge pass reallocates on resize, returns null on unsupported targets and owns only its attachments', () => {
  const draws = [],
    frees = [],
    sizes = [];
  let complete = true;
  const gl = {
    FRAMEBUFFER_COMPLETE: 1,
    TEXTURE0: 0,
    activeTexture() {},
    bindTexture() {},
    texParameteri() {},
    framebufferTexture2D() {},
    bindFramebuffer() {},
    viewport() {},
    useProgram() {},
    disable() {},
    bindVertexArray() {},
    createTexture() {
      return 'texture';
    },
    createFramebuffer() {
      return 'buffer';
    },
    texImage2D(t, l, i, w, h) {
      sizes.push([w, h]);
    },
    checkFramebufferStatus() {
      return +complete;
    },
    uniform1i(name, unit) {
      draws.push([name, unit]);
    },
    drawArrays(t, start, count) {
      assert.equal(count, 3);
    },
    deleteTexture(t) {
      frees.push(t);
    },
    deleteFramebuffer(f) {
      frees.push(f);
    }
  };
  const pass = edgeAntialias.create(
    gl,
    (v, f) => {
      assert.equal(f, edgeAntialias.fragment);
      return { p: 'program', u: { u_edgeSource: 'edge' } };
    },
    'vertex',
    {},
    3
  );
  assert.equal(pass.target(0, 1), null);
  assert.equal(pass.target(640, 360), 'buffer');
  pass.present(1280, 720);
  assert.equal(pass.target(640, 360), 'buffer');
  complete = false;
  assert.equal(pass.target(320, 180), null);
  pass.dispose();
  pass.dispose();
  assert.deepEqual(draws, [['edge', 3]]);
  assert.deepEqual(sizes, [
    [640, 360],
    [320, 180]
  ]);
  assert.deepEqual(frees, ['texture', 'buffer']);
});

test('frame budgets ignore isolated stalls, respond to sustained load and recover', () => {
  const levels = [1000, 500],
    p = framePacing.create(levels);
  levels[0] = 0;
  let time = 0;
  const run = (frames, interval) => {
    while (frames-- > 0) p.sample((time += interval), true);
  };
  run(150, 1000 / 60);
  run(1, 90);
  run(100, 1000 / 60);
  assert.equal(p.pixels, 1000);
  run(120, 32);
  assert.equal(p.pixels, 500);
  p.sample((time += 2500), false);
  run(720, 1000 / 60);
  assert.equal(p.pixels, 1000);
  assert.throws(() => framePacing.create([300, 400]), /budgets/);
});

test('spatial colour masks match clamped trilinear sampling and preserve unrelated probes', () => {
  const { spatialGrade } = studio.rendering;
  const volume = { min: [0, 0, 0], max: [2, 2, 2], size: [2, 2, 2] };
  const grade = spatialGrade.bake(volume, { sun: x => x - 0.5, mist: (x, y, z) => (z < 1 ? 2 : -1) });
  assert.equal(spatialGrade.channel(grade, spatialGrade.mask('mist')), 1);
  assert.equal(spatialGrade.channel(grade, { ...spatialGrade.mask('sun'), invert: true }), -1);
  const { probe } = spatialGrade.context(grade, { query: { probe: name => name } }).query;
  assert.deepEqual(probe('spatial-grade', [1, 1, 1]).value, { sun: 0.5, mist: 0.5 });
  assert.deepEqual(probe('spatial-grade', [2, 1, 0]).value, { sun: 1, mist: 1 });
  assert.deepEqual(probe('spatial-grade', [-1, 0, 0]).value, { sun: 0, mist: 0 });
  assert.equal(probe('other', [1, 1, 1]), 'other');
  assert.throws(() => spatialGrade.bake(volume, { red: () => NaN }), /Non-finite/);
});

// Track allocations without requiring GPU drivers in a worker or Node.
function driver() {
  const live = new Set(),
    programs = [],
    uploads = [];
  const gl = {
    TEXTURE0: 0,
    MAX_ARRAY_TEXTURE_LAYERS: 1,
    getParameter() {
      return 64;
    },
    texImage2D(...args) {
      uploads.push(args);
    }
  };
  for (const kind of ['Texture', 'Framebuffer', 'Buffer', 'VertexArray']) {
    gl['create' + kind] = () => {
      const part = { kind };
      live.add(part);
      return part;
    };
    gl['delete' + kind] = part => {
      assert.equal(part.kind, kind);
      assert.ok(live.delete(part));
    };
  }
  for (const method of [
    'activeTexture',
    'bindTexture',
    'texParameteri',
    'texImage3D',
    'generateMipmap',
    'bindFramebuffer',
    'framebufferTexture2D',
    'bindBuffer',
    'bufferData',
    'bindVertexArray',
    'enableVertexAttribArray',
    'vertexAttribPointer',
    'vertexAttribIPointer',
    'vertexAttribDivisor',
    'pixelStorei'
  ])
    gl[method] = () => {};
  const program = (vertex, fragment) => {
    programs.push(fragment);
    return { p: {}, u: {} };
  };
  return { gl, program, live, programs, uploads };
}

test('volume lighting counts solid splats, skips air, and releases its targets without taking the host program', () => {
  const { volumeLighting } = studio.rendering;
  const { gl, program, live, programs } = driver();
  const light = volumeLighting.create(gl, program, 'vertex', {}, { disabled: key => key === 'mist' });
  const data = new Float32Array(3 * 16);
  for (let i = 0; i < 3; i++) data.set([i + 0.5, 0.5, 0.5, 1], i * 16);
  data[27] = volumeLighting.AIR;
  const world = {
    count: 3,
    data,
    light: {
      volume: { min: [0, 0, 0], max: [4, 4, 4], cell: 1, skip: [[2, 3]] },
      mist: { volumes: [{ at: [2, 2, 2], extent: [1, 1, 1] }] }
    }
  };
  light.load(world);
  assert.equal(light.active(world), true);
  assert.equal(light.wants(world), false);
  assert.equal(light.volume.base[0], 96);
  assert.equal(
    light.volume.base.reduce((a, b) => a + b),
    96
  );
  assert.equal(programs.length, 2);
  light.load({ count: 0 });
  assert.equal(light.active(world), false);
  assert.equal(light.volume, null);
  light.dispose();
  light.dispose();
  assert.equal(live.size, 0);
});

test('colour stages use the supplied plan and recover the material deltas for each surface', () => {
  const { gl, program, live, uploads } = driver();
  const rules = [{}];
  const stages = {
    plan: () => ({ at: i => (i < 0 ? {} : { material: rules }) }),
    material: (list, rgb) => {
      assert.equal(list, rules);
      return [rgb[0] - 0.25, rgb[1] + 0.5, rgb[2]];
    }
  };
  const pass = studio.rendering.colorStages.create(gl, program, 'vertex', {}, { stages });
  const world = { count: 1, data: new Float32Array(16), pal: [0xffccaa] };
  world.data[7] = 0xff;
  pass.upload(world, 'material');
  const texture = uploads.find(row => row[3] === 512 && row.at(-1) instanceof Float32Array);
  assert.deepEqual(Array.from(texture.at(-1).subarray(0, 4)), [-0.25, 0.5, 0, 0]);
  assert.equal(pass.active, true);
  assert.equal(pass.post, false);
  pass.upload(world, 'off');
  assert.equal(pass.active, false);
  pass.dispose();
  pass.dispose();
  assert.equal(live.size, 0);
});
