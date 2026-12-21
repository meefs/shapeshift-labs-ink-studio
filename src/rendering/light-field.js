// Scalar, opaque-cell specialization of Orion Reed's reciprocal HRC.
// https://orionreed.github.io/radiance/reciprocal-hrc/
// Solve the strength of each independently controlled source. A room
// combines its colours after transport. -1 blocks, 0 passes, +1 emits.
const InkLightField = (() => {
  function positive(value, name) {
    if (!Number.isFinite(value) || value <= 0) throw new RangeError(name + ' must be finite and positive');
  }
  const { abs, floor, SQRT2 } = Math;
  function pyramid(n) {
    const levels = [];
    for (let length = 1; length <= n; length *= 2) {
      const slopes = 2 * length + 1,
        stride = slopes * (n + 1);
      const array = () => new Float32Array((stride * n) / length);
      levels.push({
        length,
        stride,
        angle: new Float64Array(slopes),
        east: array(),
        west: array(),
        through: array(),
        right: array(),
        left: array()
      });
    }
    // Integrate angular measure against linear hats in slope space.
    // Divide by the projected chord here and restore it at receivers.
    const top = levels.at(-1).angle,
      step = 1 / (16 * n);
    for (let j = 0; j < 32 * n; j++) {
      const s = (j + 0.5) * step - 1,
        u = n * (1 + s),
        k = floor(u);
      const mass = (2 * step) / ((1 + s * s) * (1 + (SQRT2 - 1) * abs(s)));
      top[k] += mass * (1 + k - u);
      top[k + 1] += mass * (u - k);
    }
    for (let i = levels.length - 1; i > 0; i--) {
      const a = levels[i].angle,
        b = levels[i - 1].angle;
      for (let j = 0; j < b.length; j++) b[j] = a[2 * j] + 0.5 * ((a[2 * j - 1] || 0) + (a[2 * j + 1] || 0));
    }
    return levels;
  }
  // Each segment joins two shorter ones. An odd rise splits equally
  // between the two possible midpoints. On the return pass scatter the
  // derivatives down those very same pairs with those same weights.
  function join(n, child, parent, reverse) {
    const { length, stride, angle } = parent,
      rows = n + 1;
    const { east: e, west: w, through: t, left: l, right: r } = child;
    for (let i = 0; i < n / length; i++) {
      const base = i * stride,
        start = 2 * i * child.stride;
      for (let j = 0; j < angle.length; j++) {
        const share = j % 2 ? 0.5 : 1,
          weight = angle[j] * share;
        const p = base + j * rows;
        for (let a = j >> 1; a <= (j + 1) >> 1; a++) {
          const f = start + a * rows,
            b = start + child.stride + (j - a) * rows;
          // One opaque sentinel row prevents light wrapping round a wall.
          let y = b + ((a - length / 2 + rows) % rows);
          for (let k = p, x = f; k < p + rows; k++, x++) {
            if (reverse) {
              const u = parent.left[k] * share,
                v = parent.right[k] * share;
              l[x] += u;
              r[x] += v * t[y] + weight * w[y];
              l[y] += u * t[x] + weight * e[x];
              r[y] += v;
            } else {
              parent.east[k] += share * (e[y] + t[y] * e[x]);
              parent.west[k] += share * (w[x] + t[x] * w[y]);
              parent.through[k] += share * t[x] * t[y];
            }
            if (++y === b + rows) y = b;
          }
        }
      }
    }
  }
  // At length one a ray consists of two half pixels. The outer trip
  // records what leaves each end. The return trip also collects the
  // light exchanged within the pixel pair.
  function pixels(n, base, mask, out, transpose, reverse) {
    const { east, west, through, left, right, angle } = base,
      rows = n + 1;
    for (let i = 0; i < n; i++)
      for (let j = 0; j < 3; j++) {
        const chord = j === 1 ? 0.25 : 0.25 * SQRT2;
        let k = (3 * i + j) * rows,
          q = (j + rows - 1) % rows;
        for (let p = 0; p <= n; p++, k++) {
          const a = transpose ? i * n + p : p * n + i,
            b = transpose ? i * n + q : q * n + i;
          const x = p === n ? -1 : mask[a],
            y = q === n ? -1 : mask[b];
          if (reverse) {
            if (x === 0) out[a] += chord * (left[k] + (y === 0 ? right[k] : y > 0 ? angle[j] : 0));
            if (y === 0) out[b] += chord * (right[k] + (x === 0 ? left[k] : x > 0 ? angle[j] : 0));
          } else {
            east[k] = +(y > 0 || (y === 0 && x > 0));
            west[k] = +(x > 0 || (x === 0 && y > 0));
            through[k] = +(x === 0 && y === 0);
          }
          if (++q === rows) q = 0;
        }
      }
  }
  function solve(mask, n, work) {
    if (!Number.isInteger(n) || mask.length !== n * n || n < 2 || n > 128 || n & (n - 1))
      throw Error('Invalid light grid');
    // Several lights can use one scratch pyramid in a single job.
    // No buffer survives the job or becomes part of the returned field.
    const cached = work?.get(n),
      levels = cached ?? pyramid(n),
      out = new Float32Array(mask.length);
    if (work && !cached) work.set(n, levels);
    for (const transpose of [false, true]) {
      if (transpose || cached)
        for (const layer of levels) {
          layer.left.fill(0);
          layer.right.fill(0);
          layer.east.fill(0);
          layer.west.fill(0);
          layer.through.fill(0);
        }
      pixels(n, levels[0], mask, out, transpose, false);
      // The root has no incoming light. Its own forward values are unused.
      for (let j = 1; j < levels.length - 1; j++) join(n, levels[j - 1], levels[j], false);
      for (let j = levels.length - 1; j > 0; j--) join(n, levels[j - 1], levels[j], true);
      pixels(n, levels[0], mask, out, transpose, true);
    }
    return out;
  }
  // Two chamfer sweeps, in metres. The angular integral supplies
  // visibility, the distance only limits the reach of the material.
  function distances(mask, size, w) {
    if (!Number.isInteger(size) || size < 2 || mask.length !== size * size)
      throw new RangeError('Invalid distance grid');
    positive(w, 'Cell spacing');
    const distance = new Float32Array(mask.length).fill(Infinity);
    for (let k = 0; k < mask.length; k++) if (mask[k] > 0) distance[k] = 0;
    for (const d of [1, -1]) {
      const start = d > 0 ? 0 : size - 1,
        end = d > 0 ? size : -1;
      for (let z = start; z !== end; z += d)
        for (let x = start; x !== end; x += d) {
          const i = z * size + x,
            j = i - size * d;
          let best = distance[i];
          if (x !== start) best = Math.min(best, distance[i - d] + w);
          if (z !== start) {
            best = Math.min(best, distance[j] + w);
            if (x > 0) best = Math.min(best, distance[j - 1] + SQRT2 * w);
            if (x + 1 < size) best = Math.min(best, distance[j + 1] + SQRT2 * w);
          }
          distance[i] = best;
        }
    }
    return distance;
  }
  // One projection per independently moving surface. Keep leading and
  // trailing banks in the grid even in a narrow or rotated passage.
  function bank({ n, step, patches, blockers = [], reach: range = 6, decay = 0.43 }) {
    positive(step, 'Cell spacing');
    positive(range, 'Shore reach');
    if (!Number.isInteger(n) || n < 1 || !Number.isFinite(decay) || decay < 0)
      throw new RangeError('Invalid bank grid or attenuation');
    if (!Number.isSafeInteger(Math.ceil(range / step))) throw new RangeError('Bank reach exceeds the sample grid');
    const size = 128,
      { min, max, ceil, round } = Math;
    return patches.map(source => {
      let x0 = n,
        z0 = n,
        x1 = 0,
        z1 = 0;
      if (!source.length) throw new RangeError('An emitting patch needs at least one cell');
      for (const k of source) {
        if (!Number.isInteger(k) || k < 0 || k >= n * n) throw new RangeError('Emitting cell outside the grid');
        const x = k % n,
          z = floor(k / n);
        x0 = min(x0, x);
        z0 = min(z0, z);
        x1 = max(x1, x);
        z1 = max(z1, z);
      }
      const reach = ceil(range / step);
      const stride = ceil((max(x1 - x0, z1 - z0) + 2 * reach + 2) / (size - 1));
      const w = stride * step,
        ox = floor((x0 + x1) / 2) - (stride * size) / 2,
        oz = floor((z0 + z1) / 2) - (stride * size) / 2;
      const mask = new Int8Array(size * size);
      for (const k of source) {
        const x = round(((k % n) - ox) / stride),
          z = round((floor(k / n) - oz) / stride);
        mask[z * size + x] = 1;
      }
      // Project a column as a disc, a solid wall or deck as a capsule.
      for (const [ax, az, bx, bz, radius] of blockers) {
        const a = (ax - ox) / stride,
          b = (az - oz) / stride,
          dx = (bx - ax) / stride,
          dz = (bz - az) / stride;
        const r = max(0.54, radius / w),
          d = dx * dx + dz * dz;
        const l = max(0, ceil(a + min(dx, 0) - r)),
          right = min(size - 1, a + max(dx, 0) + r);
        const t = max(0, ceil(b + min(dz, 0) - r)),
          bottom = min(size - 1, b + max(dz, 0) + r);
        for (let z = t; z <= bottom; z++)
          for (let x = l; x <= right; x++) {
            const u = x - a,
              v = z - b,
              s = d ? min(1, max(0, (u * dx + v * dz) / d)) : 0;
            if ((u - dx * s) ** 2 + (v - dz * s) ** 2 <= r * r) mask[z * size + x] = -1;
          }
      }
      // HRC supplies visibility and angular extent. Attenuate the
      // reflected light over distance in world units.
      const field = solve(mask, size),
        distance = distances(mask, size, w);
      const light = new Uint8Array(mask.length);
      for (let i = 0; i < mask.length; i++) {
        const d = distance[i];
        if (d < range)
          light[i] = round(255 * min(1, field[i] / Math.PI) * Math.exp(-decay * d) * min(1, (range - d) / 2));
      }
      return { light, size, ox, oz, stride };
    });
  }

  // Project a room as a set of shallow fields. Each independent emitter
  // returns a rectangle which can be recombined without tracing the room.
  function bake({ step, sources = [], blockers = [], painted }) {
    positive(step, 'Light sampling step');
    const { min, max, ceil, round, hypot } = Math;
    // A capsule from (x,z) to (u,v) only casts into bands it overlaps.
    for (const q of blockers) {
      if (![q.x, q.z, q.u, q.v, q.r, q.base, q.top].every(Number.isFinite) || q.r < 0 || q.base > q.top)
        throw new RangeError('Invalid light blocker');
    }
    const fields = [],
      scratch = new Map();
    // Work in integer light samples centred on the sampling grid, even
    // for a negative grid origin. Every painted tile sees a full reach
    // beyond its border. Crossfade the last four samples with its neighbour
    // to suppress tiny changes in angular resolution at a cascade boundary.
    function project(source, x0, z0, x1, z1, area) {
      const { reach, y, index, colour } = source;
      positive(reach, 'Light reach');
      if (!Number.isFinite(y) || !colour || colour.length !== 3 || !colour.every(v => Number.isFinite(v) && v >= 0))
        throw new TypeError('A light needs a height and RGB colour');
      // A point source needs the entire diameter in one solve. Splitting
      // it at an area-tile boundary can leave a tile without its emitter.
      const pad = ceil(reach / step) + 2,
        blend = area ? 4 : 0,
        extra = area ? pad : 1,
        span = 128 - 2 * extra - blend;
      if (span <= 0 || (!area && 2 * pad - 1 > span))
        throw new RangeError('Light reach too large for the sampling step');
      const a = floor(x0) - pad + 1,
        b = floor(z0) - pad + 1,
        xMax = ceil(x1) + pad,
        zMax = ceil(z1) + pad;
      if (![a, b, xMax, zMax].every(Number.isSafeInteger)) throw new RangeError('Invalid light grid bounds');
      for (let z = b; z < zMax; z += span)
        for (let x = a; x < xMax; x += span) {
          const width = min(span + blend, xMax - x),
            height = min(span + blend, zMax - z);
          let size = 16;
          while (size < max(width, height) + 2 * extra) size *= 2;
          const ox = x - extra,
            oz = z - extra;
          const mask = new Int8Array(size * size);
          const { radius = 0 } = source;
          let count = 0;
          if (area) {
            for (let v = 0; v < size; v++)
              for (let u = 0; u < size; u++) {
                const k = v * size + u;
                mask[k] = area(ox + u, oz + v);
                if (mask[k] === 1) count++;
              }
          } else {
            const cx = source.x / step - ox,
              cz = source.z / step - oz,
              r = max(0.76, radius / step);
            for (let v = max(0, ceil(cz - r)); v <= min(size - 1, cz + r); v++)
              for (let u = max(0, ceil(cx - r)); u <= min(size - 1, cx + r); u++)
                if ((u - cx) ** 2 + (v - cz) ** 2 <= r * r) mask[v * size + u] = 1;
            count = 1;
          }
          if (!count) continue;
          for (const q of blockers) {
            if (q.base > y + 0.42 || q.top < y - 0.72) continue;
            const ax = q.x / step - ox,
              az = q.z / step - oz,
              dx = (q.u - q.x) / step,
              dz = (q.v - q.z) / step;
            const r = max(0.54, q.r / step),
              l = dx * dx + dz * dz;
            const lo = max(0, ceil(ax + min(dx, 0) - r)),
              hi = min(size - 1, ax + max(dx, 0) + r);
            const top = max(0, ceil(az + min(dz, 0) - r)),
              bottom = min(size - 1, az + max(dz, 0) + r);
            if (lo > hi || top > bottom) continue;
            for (let v = top; v <= bottom; v++)
              for (let u = lo; u <= hi; u++) {
                const px = u - ax,
                  pz = v - az,
                  t = l ? min(1, max(0, (dx * px + dz * pz) / l)) : 0;
                if ((px - t * dx) ** 2 + (pz - t * dz) ** 2 <= r * r) mask[v * size + u] = -1;
              }
          }
          const incoming = solve(mask, size, scratch);
          const distance = area && distances(mask, size, step);
          const light = new Uint8Array(width * height);
          let any = false;
          for (let v = 0, j = 0; v < height; v++)
            for (let u = 0; u < width; u++, j++) {
              const k = (v + extra) * size + u + extra;
              if (mask[k] < 0) continue;
              const d = area ? distance[k] : hypot((x + u) * step - source.x, (z + v) * step - source.z);
              if (d >= reach) continue;
              // An unobstructed circular fire subtends about 2r/d. Factor
              // this out before applying the soft falloff of the firelight.
              // Broad rivers retain the angular measure of the entire bank.
              const f = 1 - d / reach;
              let value;
              if (area) {
                value = mask[k] ? 1 : min(1, incoming[k] / Math.PI) * f * f * (1 + 0.7 * (1 - f));
              } else {
                const visibility = mask[k] ? 1 : min(1, incoming[k] * max(1, d / radius) * 0.51);
                value = visibility * f * f * (1 + 1.8 * (1 - f));
              }
              if (area) {
                if (x > a && u < blend) value *= (u + 0.5) / blend;
                if (z > b && v < blend) value *= (v + 0.5) / blend;
                if (u >= span) value *= 1 - (u - span + 0.5) / blend;
                if (v >= span) value *= 1 - (v - span + 0.5) / blend;
              }
              light[j] = round(255 * value);
              if (light[j]) any = true;
            }
          if (any) fields.push({ index, x, z, width, height, colour, y, light });
        }
    }
    for (const source of sources) {
      if (!Number.isFinite(source.x) || !Number.isFinite(source.z))
        throw new TypeError('A source needs finite x and z');
      positive(source.radius, 'Light radius');
      const x = round(source.x / step),
        z = round(source.z / step);
      project(source, x, z, x, z);
    }
    if (painted) {
      const { n, cell, materials, paint, ground } = painted;
      positive(cell, 'Terrain cell spacing');
      if (!Number.isInteger(n) || n < 1 || !(n % 2) || paint?.length !== n * n || ground?.length !== n * n)
        throw new RangeError('Painted surfaces need matching odd square grids');
      const half = (n - 1) / 2,
        scale = cell / step;
      positive(scale, 'Paint spacing in samples');
      for (const s of materials) {
        if (!Number.isFinite(s.rise) || s.rise < 0) throw new RangeError('Invalid surface height tolerance');
        const pools = new Map();
        for (let i = 0; i < paint.length; i++)
          if (paint[i] === s.material) {
            // Floors at different elevations never light one another.
            const y = ground[i],
              level = round(y);
            const x = ((i % n) - half) * scale,
              z = (floor(i / n) - half) * scale;
            let box = pools.get(level);
            if (!box) pools.set(level, (box = { x, z, u: x, v: z, y }));
            else {
              box.x = min(box.x, x);
              box.u = max(box.u, x);
              box.z = min(box.z, z);
              box.v = max(box.v, z);
            }
          }
        for (const [level, box] of pools) {
          const sample = (x, z) => {
            const i = round(x / scale) + half,
              j = round(z / scale) + half;
            if (i < 0 || i >= n || j < 0 || j >= n) return -1;
            const k = i + j * n;
            if (paint[k] === s.material && round(ground[k]) === level) return 1;
            return abs(ground[k] - box.y) > s.rise ? -1 : 0;
          };
          project({ ...s, y: box.y }, box.x, box.z, box.u, box.v, sample);
        }
      }
    }
    return fields;
  }
  return { solve, distances, bank, bake };
})();
if (typeof module !== 'undefined') module.exports = InkLightField;
