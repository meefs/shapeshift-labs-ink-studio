// A baked world-space mask volume shared by the renderer and the look probe.
const InkSpatialGrade = (() => {
  const field = 'spatial-grade';
  const mask = name => ({ type: 'query', field, path: [name], space: 'world', interpolation: 'linear' });

  function bake({ min, max, size }, channels) {
    const names = Object.keys(channels);
    if (
      names.length < 1 ||
      names.length > 4 ||
      ![min, max, size].every(v => v.length === 3 && v.every(Number.isFinite)) ||
      !size.every((n, i) => Number.isInteger(n) && n > 0 && n <= 64 && max[i] > min[i]) ||
      names.some(name => typeof channels[name] !== 'function')
    )
      throw new RangeError('Expected a bounded grade volume and one to four named samplers');
    const [nx, ny, nz] = size,
      bytes = new Uint8Array(nx * ny * nz * 4);
    const step = size.map((n, i) => (max[i] - min[i]) / n);
    for (let z = 0; z < nz; z++)
      for (let y = 0; y < ny; y++)
        for (let x = 0; x < nx; x++) {
          const px = min[0] + (x + 0.5) * step[0],
            py = min[1] + (y + 0.5) * step[1],
            pz = min[2] + (z + 0.5) * step[2];
          const offset = 4 * (x + nx * (y + ny * z));
          for (let i = 0; i < names.length; i++) {
            const amount = channels[names[i]](px, py, pz);
            if (!Number.isFinite(amount)) throw new RangeError('Non-finite spatial grade sample');
            bytes[offset + i] = Math.round(Math.max(0, Math.min(1, amount)) * 255);
          }
        }
    return { min, max, size, bytes, names };
  }

  function channel(grade, definition) {
    if (
      !grade ||
      definition?.type !== 'query' ||
      definition.field !== field ||
      definition.path?.length !== 1 ||
      definition.space !== 'world' ||
      definition.invert ||
      definition.range !== undefined ||
      definition.interpolation !== 'linear'
    )
      return -1;
    return grade.names.indexOf(definition.path[0]);
  }

  function context(grade, prior) {
    if (!grade) return prior;
    const { min, max, size, bytes, names } = grade;
    const invSpan = min.map((v, k) => 1 / (max[k] - v));
    let last, values;
    return {
      ...prior,
      query: {
        probe(name, point, args) {
          if (name !== field) return prior?.query?.probe(name, point, args) ?? { status: 'absent' };
          if (last && point[0] === last[0] && point[1] === last[1] && point[2] === last[2])
            return { status: 'ok', value: values };
          last = [...point];
          values = Object.fromEntries(names.map(name => [name, 0]));
          const uv = min.map((v, k) => (point[k] - v) * invSpan[k]);
          if (uv.some(v => v < 0 || v > 1)) return { status: 'ok', value: values };
          const axes = uv.map((v, k) => {
            const u = Math.max(0, Math.min(size[k] - 1, v * size[k] - 0.5));
            const lo = Math.floor(u),
              f = u - lo;
            return [
              [lo, 1 - f],
              [Math.min(size[k] - 1, lo + 1), f]
            ];
          });
          for (const [x, wx] of axes[0])
            for (const [y, wy] of axes[1])
              for (const [z, wz] of axes[2]) {
                const offset = 4 * (x + size[0] * (y + size[1] * z)),
                  weight = (wx * wy * wz) / 255;
                for (let i = 0; i < names.length; i++) values[names[i]] += bytes[offset + i] * weight;
              }
          return { status: 'ok', value: values };
        }
      }
    };
  }
  return Object.freeze({ bake, mask, channel, context });
})();
if (typeof module !== 'undefined') module.exports = InkSpatialGrade;
