// A camera list is a view recipe. A contribution report is separate evidence
// about the artwork. Rendering a recipe alone never certifies the paint.
const degrees = Math.PI / 180;

function standardViews() {
  const out = [[0, 75], [155, 28], [17, -35], [180, 9]];
  for (const [pitch, offset] of [[5, 8], [32, 0], [-38, 6], [62, 14]])
    for (let az = 0; az < 360; az += 30) out.push([az + offset, pitch]);
  return out;
}

function direction(angle) {
  if (!Array.isArray(angle) || angle.length !== 2 || !angle.every(Number.isFinite) ||
      Math.abs(angle[0]) > 3600 || Math.abs(angle[1]) > 90)
    throw new RangeError('Expected [azimuth, elevation] in degrees with elevation between -90 and 90');
  const [a, e] = angle.map(x => x * degrees);
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)]
    .map(x => Math.round(x * 1e6)).join(',');
}

const label = x => typeof x === 'string' && x.trim() && x.length <= 120;
const positive = x => Number.isSafeInteger(x) && x > 0;

function cameras(views = standardViews()) {
  const proof = !Array.isArray(views) && Array.isArray(views?.coverage) ? views : null;
  const entries = proof?.coverage ?? views;
  if (!Array.isArray(entries) || entries.length !== 52)
    throw new RangeError('Direction review requires exactly 52 cameras');
  const seen = new Map(), frames = entries.map((entry, index) => {
    const angle = Array.isArray(entry) ? entry : entry?.angle;
    const key = direction(angle);
    if (seen.has(key)) throw new Error('Duplicate camera directions ' + seen.get(key) + ' and ' + (index + 1));
    seen.set(key, index + 1);
    return { angle: angle.slice(), issues: [] };
  });
  if (!proof) return { frames, evidence: null };
  const parts = proof.parts?.map?.(part => part?.id);
  if (proof.views !== 52 || (proof.parts !== undefined && (!Array.isArray(parts) || !parts.length ||
      !parts.every(label) || new Set(parts).size !== parts.length)))
    throw new TypeError('Invalid coverage report header or part names');
  const issues = [];
  if (parts ? proof.parts.some(part => part.contributing !== 52) : proof.contributing !== 52)
    issues.push('The report does not claim 52 contributions for every piece.');
  const hashes = new Map();
  for (const [i, row] of entries.entries()) {
    const frame = frames[i];
    frame.accepted = row.accepted;
    frame.registration = row.registration;
    if (!positive(row.accepted)) frame.issues.push('No accepted samples');
    if (!Number.isFinite(row.registration) || row.registration < .36 || row.registration > 1)
      frame.issues.push('Check registration');
    for (const role of ['paint', 'grey']) {
      const stamp = row[role];
      if (typeof stamp !== 'string' || !/^[a-f0-9]{64}$/.test(stamp)) frame.issues.push('Missing ' + role + ' hash');
      else if (hashes.has(stamp)) frame.issues.push('Repeated ' + role + ' image from view ' + (hashes.get(stamp) + 1));
      else hashes.set(stamp, i);
    }
    if (parts) {
      let total = 0;
      frame.parts = parts.map(id => {
        const n = row.parts?.[id];
        if (!positive(n)) frame.issues.push('No contribution to ' + id);
        else total += n;
        return positive(n) ? n : 0;
      });
      if (total !== row.accepted) frame.issues.push('Inconsistent part count');
    }
    if (proof.detail) {
      const detail = proof.detail.coverage?.[i];
      if (!positive(detail?.accepted) || direction(detail.angle) !== direction(frame.angle))
        frame.issues.push('Missing or mismatched detail view');
    }
  }
  if (proof.detail && (proof.detail.contributing !== 52 || proof.detail.coverage?.length !== 52))
    issues.push('Incomplete detail coverage.');
  return { frames, evidence: { group: proof.group, parts, model: proof.model, issues } };
}

function prepare(plan) {
  if (!plan || !label(plan.name)) throw new TypeError('Give the direction review a name');
  const { size = 192, time = 0, motion, focus = [], target, zoom = 1 } = plan;
  if (!Number.isFinite(time) || time < 0 || !Number.isFinite(zoom) || zoom <= 0 ||
      (target !== undefined && (!Array.isArray(target) || target.length !== 3 || !target.every(Number.isFinite))))
    throw new RangeError('Check pose time, zoom and target XYZ');
  if (!Array.isArray(focus) || focus.length > 12 || !focus.every(f => label(f?.name) &&
      (label(f.object) && f.part === undefined || label(f.part) && f.object === undefined)) ||
      new Set(focus.map(f => f.name)).size !== focus.length)
    throw new TypeError('Focus areas need distinct names and one object or part label each');
  const { frames, evidence } = cameras(plan.views);
  // Start near the face without sorting or renumbering the source sheet.
  const distances = frames.map(({ angle: [a,e] }) => Math.hypot((a % 360 + 360 + 170) % 360 - 180, e - 9));
  const first = distances.indexOf(Math.min(...distances));
  for (const frame of frames) frame.time = time;
  if (motion !== undefined) {
    const times = motion?.times;
    if (!Array.isArray(times) || times.length < 2 || times.length > 44 ||
        !times.every((t, i) => Number.isFinite(t) && t >= 0 && (!i || t > times[i - 1])))
      throw new RangeError('Supply 2 to 44 increasing motion times in seconds');
    const angle = motion.angle ?? frames[0].angle;
    direction(angle);
    for (const [index, t] of times.entries())
      frames.push({ angle: angle.slice(), time: t, motion: index, issues: [] });
  }
  if (!Number.isInteger(size) || size < 32 || size > 512 || size * Math.ceil(frames.length / 8) > 4096)
    throw new RangeError('Use 32 to 512 pixels and keep each sheet within 4096 pixels');
  return { version: 1, name: plan.name, size, first, frames, evidence };
}

module.exports = { standardViews, direction, cameras, prepare };
