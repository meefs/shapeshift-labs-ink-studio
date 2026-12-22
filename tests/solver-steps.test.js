const test = require('node:test');
const assert = require('node:assert/strict');
const { KIT: K } = require('..').load();

test('a short cloth step can sample fewer times without changing the next interval', () => {
  function make(substeps) {
    const pins = [], wind = [], contacts = [];
    const sim = K.xpbd.sim({
      substeps, fixedStep: true, substepPins: true,
      wind(x, y, z, t) { wind.push(t); return [x + t, y * .2, z - 1]; },
      projectBatch(x, p, w, t) { contacts.push(t); }
    });
    sim.point([0, 1, 0]);
    sim.point([1, 1, 0]);
    sim.point([0, 0, 0]);
    sim.link(0, 1, 1e-5);
    sim.link(0, 2, 1e-5);
    sim.link(1, 2, 2e-5);
    sim.face(0, 1, 2);
    sim.pin(0, t => { pins.push(t); return [t, 1, 0]; });
    return { sim, pins, wind, contacts };
  }
  const a = make(5), b = make(3);
  a.sim.step(1 / 120, 1 / 120, 3);
  b.sim.step(1 / 120, 1 / 120);
  assert.deepEqual(a.sim.motion(), b.sim.motion());
  assert.deepEqual(a.pins, [1 / 360, 2 / 360, 1 / 120]);
  a.sim.step(1 / 60, 3 / 120);
  b.sim.step(1 / 60, 3 / 120, 5);
  assert.deepEqual(a.sim.motion(), b.sim.motion());
  assert.equal(a.pins.length, 8);
  assert.deepEqual(a.contacts, a.pins);
  assert.deepEqual(a.wind, a.pins);
  const before = a.sim.motion();
  for (const bad of [0, -1, .5, Infinity, NaN]) assert.throws(() => a.sim.step(1 / 60, 1, bad), /substeps/);
  assert.deepEqual(a.sim.motion(), before);
});

test('soft-body rotations match column-wise shape matching without modifying the seed', () => {
  const { M, V } = K;
  const col = (a, i) => [a[i], a[i + 3], a[i + 6]];
  function reference(a, seed) {
    let r = seed.slice();
    for (let i = 0; i < 4; i++) {
      const axes = [0, 1, 2];
      const dots = axes.map(k => V.dot(col(r, k), col(a, k)));
      const cross = axes.map(k => V.cross(col(r, k), col(a, k)));
      const den = Math.abs(dots[0] + dots[1] + dots[2]) + 1e-9;
      const spin = axes.map(k => (cross[0][k] + cross[1][k] + cross[2][k]) / den);
      const w = V.len(spin);
      if (w < 1e-9) break;
      r = M.mul(M.rot(V.mul(spin, 1 / w), w), r);
    }
    return r;
  }
  for (const Type of [Array, Float32Array, Float64Array]) {
    const seed = Type.from(M.rot([0, 1, 0], .21)), saved = seed.slice();
    for (const a of [M.id(), Array(9).fill(0), [.2, .03, .6, -.1, .38, .3, .24, .26, -.16]]) {
      assert.deepEqual(Array.from(M.turnOf(a, seed, 4)), Array.from(reference(a, seed)));
      assert.deepEqual(seed, saved);
    }
  }
});
