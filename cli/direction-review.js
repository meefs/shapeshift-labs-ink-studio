const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const PNG = require('./png.js');
const { write, json } = require('./asset-files.js');
const { prepare } = require('./direction-plan.js');

const clamp = x => Math.max(0, Math.min(1, x));
const hash = str => crypto.createHash('sha256').update(str).digest('hex');
const embed = png => 'data:image/png;base64,' + png.toString('base64');

function measure(width, alpha, test) {
  let left = width, right = -1, top = width, bottom = -1, count = 0;
  for (let i = 0; i < alpha.length; i++) {
    if (alpha[i] < 8 || (test && !test(i))) continue;
    const x = i % width, y = Math.floor(i / width);
    left = Math.min(x, left);
    top = Math.min(y, top);
    right = Math.max(x, right);
    bottom = Math.max(y, bottom);
    count++;
  }
  return count ? { left, top, right, bottom, count } : null;
}

function focusPoints(selectors, frame) {
  const { w, alpha, passes: p, focus } = frame;
  const points = [];
  for (const { name, object, part } of selectors) {
    const test = object ? i => p.objects?.[p.objectId?.[i]] === object :
      i => p.parts?.[p.partId?.[i]]?.part === part;
    const b = measure(w, alpha, test);
    if (b) points.push({ name, x: (b.left + b.right + 1) / 2, y: (b.top + b.bottom + 1) / 2 });
  }
  for (const point of focus ?? []) {
    const { name, x, y } = point;
    if (typeof name !== 'string' || !name.trim() || name.length > 120 ||
        ![x, y].every(n => Number.isFinite(n) && n >= 0 && n < w) || points.some(p => p.name === name))
      throw new RangeError('Invalid focus point. Use distinct names and visible pixel coordinates.');
    points.push({ name, x, y });
  }
  return points;
}

// Keep the visibility of the native colour pass. A motion sample without
// a correspondence has zero alpha, even where a painted surface is visible.
function layers(frame, index) {
  const { w, h, rgb, alpha, passes: p = {} } = frame, n = w * h;
  const part = p.partId ?? p.objectId;
  const fields = { colour: [rgb, 3], coverage: [p.coverage ?? alpha, 1], depth: [p.depth, 1],
    normal: [p.normal, 3], parts: [part, 1], emission: [p.emission, 3] };
  if (index !== undefined && p.motion) fields.motion = [p.motion, 2];
  if (rgb?.length !== n * 3 || alpha?.length !== n || (p.motion && p.motionValid?.length !== n))
    throw new RangeError('Invalid direction colour, alpha or motion validity size');
  const result = {};
  for (const [key, [data, stride]] of Object.entries(fields)) {
    if (!data) continue;
    if (data.length !== n * stride) throw new RangeError('Invalid ' + key + ' pass size');
    result[key] = new Uint8ClampedArray(n * 4);
  }
  let near = Infinity, far = -Infinity;
  if (p.depth) for (let i = 0; i < n; i++) {
    const z = p.depth[i];
    if (alpha[i] && Number.isFinite(z)) {
      near = Math.min(near, z);
      far = Math.max(far, z);
    }
  }
  const span = far - near || 1;
  for (let i = 0; i < n; i++) {
    const k = i * 4, j = i * 3, opacity = alpha[i];
    const cov = p.coverage ? 255 * clamp(p.coverage[i]) : opacity;
    if (cov) {
      result.coverage[k] = result.coverage[k + 1] = result.coverage[k + 2] = 255;
      result.coverage[k + 3] = cov;
    }
    if (!opacity) continue;
    for (let c = 0; c < 3; c++) result.colour[k + c] = rgb[j + c];
    result.colour[k + 3] = opacity;
    if (p.depth && Number.isFinite(p.depth[i])) {
      result.depth[k] = result.depth[k + 1] = result.depth[k + 2] = 34 + 221 * (far - p.depth[i]) / span;
      result.depth[k + 3] = opacity;
    }
    if (p.normal) {
      for (let c = 0; c < 3; c++) result.normal[k + c] = 127.5 * (1 + p.normal[j + c]);
      result.normal[k + 3] = opacity;
    }
    if (part?.[i]) {
      const code = Math.imul(part[i], 0x9e3779b1);
      for (let c = 0; c < 3; c++) result.parts[k + c] = 62 + ((code >>> (8 * c + 1)) & 0xff) * .75;
      result.parts[k + 3] = opacity;
    }
    if (p.emission) {
      for (let c = 0; c < 3; c++) result.emission[k + c] = 255 * clamp(p.emission[j + c]);
      result.emission[k + 3] = opacity;
    }
    if (result.motion && index > 0 && p.motionValid[i]) {
      const x = p.motion[2 * i], y = p.motion[2 * i + 1];
      result.motion[k] = 128 + 127 * Math.tanh(x * 16 / w);
      result.motion[k + 1] = 128 + 127 * Math.tanh(y * 16 / h);
      result.motion[k + 2] = 100;
      result.motion[k + 3] = opacity;
    }
  }
  return result;
}

function review(directory, plan, render) {
  const report = prepare(plan), { size, frames } = report;
  const sheet = Buffer.alloc(52 * size * size * 4), images = [];
  const wanted = new Set(plan.focus?.map(f => f.name));
  const present = new Set(), channels = new Set();
  const checks = [];
  for (const [i, row] of frames.entries()) {
    const frame = render({ angle: row.angle.slice(), time: row.time, index: i, motion: row.motion, size });
    if (frame.w !== size || frame.h !== size)
      throw new RangeError('Render directions at their native square size');
    const passes = layers(frame, row.motion);
    row.bounds = measure(size, frame.alpha);
    const b = row.bounds;
    if (!b) row.issues.push('No visible pixels');
    else if (!b.left || !b.top || b.right === size - 1 || b.bottom === size - 1) row.issues.push('Touches frame edge');
    row.focus = focusPoints(plan.focus ?? [], frame);
    for (const p of row.focus) present.add(p.name);
    const plate = {};
    for (const [key, buffer] of Object.entries(passes)) {
      if (key === 'motion' && !row.motion) continue;
      const png = PNG.encode(size, size, buffer, 4);
      plate[key] = embed(png);
      channels.add(key);
      if (key === 'colour') row.sha256 = hash(png);
    }
    if (i < 52) {
      const col = i % 13, line = Math.floor(i / 13);
      for (let y = 0; y < size; y++) {
        const offset = (line * size + y) * (size * 13) + col * size;
        sheet.set(passes.colour.subarray(y * size * 4, (y + 1) * size * 4), 4 * offset);
      }
    }
    images.push(plate);
    checks.push(row.sha256);
  }
  report.focus = Array.from(present);
  report.channels = Array.from(channels);
  report.source = plan.source;
  report.issues = [...(report.evidence?.issues ?? [])];
  for (const name of wanted) if (!present.has(name)) report.issues.push('Never visible · ' + name);
  if (plan.motion && new Set(checks.slice(52)).size === 1) report.issues.push('Motion frames are identical.');
  report.flagged = frames.filter(frame => frame.issues.length).length;
  report.ok = !report.flagged && !report.issues.length;
  report.id = hash(JSON.stringify(report));
  const data = JSON.stringify({ report, images }).replaceAll('<', '\\u003c');
  const template = fs.readFileSync(path.join(__dirname, 'direction-review.html'), 'utf8');
  write(path.join(directory, 'directions.png'), PNG.encode(size * 13, size * 4, sheet, 4));
  json(path.join(directory, 'directions.json'), report);
  write(path.join(directory, 'index.html'), template.replace('/*DIRECTION_DATA*/', () => data));
  return report;
}

module.exports = { review, layers };
