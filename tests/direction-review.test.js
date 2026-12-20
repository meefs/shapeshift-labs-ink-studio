const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { cameras, prepare, standardViews } = require('../cli/direction-plan.js');
const { review, layers } = require('../cli/direction-review.js');
const example = require('../examples/pose-correctives/directions.json');
const cli = path.resolve(__dirname, '../cli/ink-studio.js');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ink-directions-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('direction review preserves camera order and rejects aliases, hidden duplicates and large sheets', () => {
  const angles = standardViews(), input = { ...example, views: angles };
  assert.equal(prepare(input).first, 4);
  assert.deepEqual(cameras(angles).frames.map(f => f.angle), angles);
  assert.equal(cameras(angles).evidence, null);
  assert.throws(() => cameras(angles.slice(1)), /52 cameras/);
  angles[0] = [360, 9];
  angles[1] = [0, 9];
  assert.throws(() => cameras(angles), /Duplicate camera directions 1 and 2/);
  angles[0] = [-91, 90];
  angles[1] = [55, 90];
  assert.throws(() => cameras(angles), /Duplicate/);
  angles[0] = [0, Infinity];
  assert.throws(() => cameras(angles), /elevation/);
  assert.throws(() => prepare({ ...example, size: 512 }), /4096/);
  assert.throws(() => prepare({ ...example, motion: { times: [.2, 0] } }), /increasing/);
  assert.throws(() => prepare({ ...example, focus: [{ name: 'Eye' }] }), /Focus/);
});

test('contributions are per piece, independent of close-ups, unique hashes and clip frames', () => {
  const proof = { views: 52, parts: [{ id: 'foot', contributing: 52 }, { id: 'beak', contributing: 52 }],
    coverage: standardViews().map((angle, i) => ({ angle, accepted: 3, parts: { foot: 1, beak: 2 },
      paint: String(i).padStart(64, 'a'), grey: String(i).padStart(64, 'b'), registration: .91 })) };
  const plan = { ...example, views: proof };
  const r = prepare(plan);
  assert.deepEqual(r.frames[0].parts, [1, 2]);
  assert.deepEqual(r.frames.flatMap(f => f.issues), []);
  assert.equal(r.frames[52].accepted, undefined);
  assert.deepEqual(r.evidence.issues, []);
  proof.coverage[12].parts.foot = 0;
  proof.parts[1].contributing = 51;
  proof.coverage[12].registration = .1;
  proof.coverage[12].paint = proof.coverage[1].grey;
  const broken = prepare(plan);
  assert.equal(broken.evidence.issues.length, 1);
  assert.deepEqual(broken.frames[12].issues, [
    'Check registration', 'Repeated paint image from view 2', 'No contribution to foot', 'Inconsistent part count'
  ]);
});

test('missing motion has no false colour and the first clip sample has no predecessor', () => {
  const frame = { w: 2, h: 1, rgb: [12,19,74,4,2,1], alpha: [255,128],
    passes: { depth: [8, 9], motion: [3, -1, 2, 1], motionValid: [1, 0] } };
  const row = layers(frame, 1);
  assert.equal(row.motion[7], 0);
  assert.equal(row.motion[3], 255);
  assert(row.motion[0] > 128 && row.motion[1] < 128);
  assert.equal(row.depth[0], 255);
  assert.equal(row.depth[4], 34);
  assert.equal(layers(frame, 0).motion[3], 0);
  assert.equal(layers(frame).motion, undefined);
  assert.throws(() => layers({ ...frame, alpha: [] }), /size/);
});

test('offline notes link to a repeatable review, clipping, empty frames and missing details are surfaced', t => {
  const dir = temp(t);
  const scene = { name: 'Reed </script><img>', size: 32, focus: [{ name: 'Crown', part: 'head' }],
    motion: { times: [0,.1] } };
  const render = ({ index, size }) => {
    const alpha = new Uint8Array(size * size), rgb = new Uint8Array(size * size * 3);
    if (index) alpha[index === 1 ? 0 : 512+16] = 255;
    return { w: size, h: size, alpha, rgb, passes: {} };
  };
  const r = review(dir, scene, render);
  assert.equal(r.flagged, 2);
  assert.equal(r.ok, false);
  assert.deepEqual(r.issues, ['Never visible · Crown', 'Motion frames are identical.']);
  assert.match(r.frames[0].issues[0], /No visible/);
  assert.match(r.frames[1].issues[0], /edge/);
  assert.equal(review(dir, scene, render).id, r.id);
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert(!html.includes(scene.name));
  const data = JSON.parse(html.match(/id="data" type="application\/json">([^<]*)<\/script>/)[1]);
  assert.equal(data.report.name, scene.name);
  assert.match(data.images[1].colour, /^data:image\/png;base64,/);
  assert.equal(data.report.id, r.id);
  assert.doesNotMatch(html, /https?:\/\//);
});

test('shot directions renders a native orbit with tracked details, then starts the motion on a fresh rig', t => {
  const dir = temp(t), plan = path.join(dir, 'input.json');
  const scene = path.resolve(__dirname, '../examples/pose-correctives/switchyard-signaler.js');
  const angles = standardViews();
  fs.writeFileSync(path.join(dir, 'angles.json'), JSON.stringify(angles));
  fs.writeFileSync(plan, JSON.stringify({ ...example, scene, size: 72, views: 'angles.json',
    motion: { angle: [18, 9], times: [0,.4,.7] } }));
  const command = [cli, 'shot', 'directions', plan, '--out', dir];
  const output = execFileSync(process.execPath, command, { encoding: 'utf8' });
  assert.match(output, /52 directions, 3 motion frames/);
  const result = JSON.parse(fs.readFileSync(path.join(dir, 'directions.json')));
  assert.equal(result.frames.length, 55);
  assert.equal(result.frames[52].time, 0);
  assert.equal(result.flagged, 0);
  assert(result.channels.includes('motion'));
  assert(result.focus.includes('Visor'));
  assert.notEqual(result.frames[52].sha256, result.frames[54].sha256);
  const png = fs.readFileSync(path.join(dir, 'directions.png'));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [72 * 13, 72 * 4]);
  assert.deepEqual(result.frames.slice(0,52).map(f => f.angle), angles);
  assert.throws(() => execFileSync(process.execPath, [cli, 'shot', 'directions', path.join(dir, 'directions.json'),
    '--out', dir], { stdio: 'pipe' }));
});
