# Shared real-time rendering

Use `KIT.rendering` when an application owns its camera, game loop and scene
data. The same tools are available from `require('@shapeshift-labs/ink-studio').rendering`
in Node. Neither entry point opens a graphics context.

After `npm run build`, open [Light through a doorway](../examples/room-light.html)
and move the two lights. Close the door with only one light on to see the
wall occlude it. The counter changes when a lamp moves or the door opens.
A switch reuses the existing results.

## Lighting a room

Coordinates use metres with Y up. A light has an XZ position, height, source
radius, reach and nonnegative RGB multipliers. A vertical blocker projects
to the line segment from `(x, z)` to `(u, v)` with radius `r` and occupies
`[base, top]` in Y. Identical endpoints make a column. Give independently
switchable lights an index.

```js
const { lightField, lightMap } = KIT.rendering;
const step = 0.2;
const room = {
  step,
  sources: [
    { index: 0, x: -1, y: 1, z: 0, radius: 0.38, reach: 4, colour: [1, 0.6, 0.15] },
    { index: 1, x:  1, y: 1, z: 0, radius: 0.38, reach: 4, colour: [0.1, 0.4, 1] }
  ],
  blockers: [{ x: 0, z: -3, u: 0, v: 3, r: 0.2, base: 0, top: 2 }]
};
const fields = lightField.bake(room);
const map = lightMap.create({ step });
map.install(fields);
map.mix();
map.mix(index => index === 0);
```

- `KIT.rendering.lightField.bake` returns independent rectangles containing
  byte intensities. Compute them when sources or obstacles move. A point
  light can reach up to 61 samples. Use larger spacing for a longer throw.
- To illuminate a painted area, pass `painted: { n, cell, paint, ground, materials }`
  in the room. The two row-major arrays describe material IDs and floor heights
  on an odd square grid centred at the origin. Each material supplies
  `{ material, colour, reach, rise }`. Its light crosses height differences
  up to `rise`. The solver tiles large surfaces with an overlap. Keep area
  reach within 59 samples so each tile has room for its neighbours.
- `KIT.rendering.lightMap.create` accepts the same `step` and optional `dx, dz`
  for placement. After `install`, call `mix` once and again when switches change.
  Unindexed fields stay on. The result is false when no light is active.
  A view can reuse another view's fields without modifying them.
- `map.pixels` is RGBA8. RGB carries the accumulated light. Alpha encodes
  a single representative source height as `round((y + 10) * 7)` clamped
  to a byte. Overlapping floors at different elevations can need separate maps.
  Sample `(i, j)` is at `(map.x + i * step, map.z + j * step)` in map space.
- For an active map, `map.bind(gl, unit)` uploads the pixels when the version
  changes. Pair it with `KIT.rendering.lightMap.glsl`, set `u_roomLight` to the
  unit and set `u_lightGrid` to `[map.x + map.dx, map.z + map.dz, 1 / step, map.width]`.
  Set the grid to zeros for a dark view. Call `map.dispose()` when leaving the room.

The underlying solver adapts [Orion Reed's reciprocal HRC](https://orionreed.github.io/radiance/reciprocal-hrc/).
`KIT.rendering.lightField.solve(mask, n, work)` uses a row-major signed grid of
opaque cells (−1), open cells (0) and emitters (1). Use a power-of-two side
between 2 and 128. Supply a `Map` to reuse temporary storage across solves.
`distances(mask, n, step)` measures distance to emitters with two chamfer sweeps.
For light reflected from water, `bank({ n, step, patches, blockers, reach, decay })`
takes a list of arrays of cell indices and optional `[ax, az, bx, bz, radius]`
capsules. Endpoints are grid coordinates, radius and reach are in metres.
Each patch returns its own byte field, origin, stride and side length.

## Small browser and worker bundles

Use the package entry point in a Node build script to emit only the code the
host needs. These profiles take the same `script`, `module` and `commonjs`
formats as the full bundle. Each exports one name.

```js
const studio = require('@shapeshift-labs/ink-studio');
const fs = require('node:fs');
fs.writeFileSync('rendering.mjs', studio.bundle({ profile: 'rendering', format: 'module' }));
fs.writeFileSync('lighting.mjs', studio.bundle({ profile: 'lighting', format: 'module' }));
```

The first module exports `InkRendering` with the same members as
`KIT.rendering`. The worker module exports just `InkLightField`. For example,
a module worker can transfer its computed rectangles to the main thread.

```js
import { InkLightField } from './lighting.mjs';
self.onmessage = ({ data }) => {
  const fields = InkLightField.bake(data);
  self.postMessage(fields, fields.map(field => field.light.buffer));
};
```

## Shadows and splats

| Tool | Host contract |
| --- | --- |
| `KIT.rendering.shadowVolume` | Build an orthonormal basis with `axes([x, y, z])`, with positive Y. `envelope(points, start, end, stride, first, count, pad)` bounds interleaved XYZ vertices. `runs(boxes, [x,y,z,extent], basis, spans, classify)` writes visible first/count pairs in order. A classifier returns −1 to skip, 1 to force inclusion or 0 to test the bounds. Use `withinTexel` against the last rendered basis. The same module provides receiver GLSL and two-layer depth packing in GLSL and WGSL. |
| `KIT.rendering.contactGrid` | `create()` gives a reusable grid. Fill `rows` as X, Y, Z, radius and `strength` per contact. Up to 12 primary contacts and 12 oriented `pin(index, x, y, z, dx, dz, length, width, opacity)` details share a mask. Negative opacity makes a rounded rectangle. Call `finish(count, pinCount, trackedCount)` with up to four tracked contacts first. Set their `load` between 0 and 1. The shader made by `shader(prefix)` uses the returned cells, rows and pins. |
| `KIT.rendering.splats` | `upload(gl, data, first, last, rowWidth)` writes only the half-open splat range into the bound texture. A splat uses 16 floats or four RGBA texels. Width defaults to 512 splats. `ellipse` is the matching GLSL support calculation. |
| `KIT.rendering.paint` | `mip(pixels, side, scale)` box-filters a packed RGBA colour square and two half-side material squares. Both chart sizes must be divisible by scale. `finishGLSL` adds brush-shaped lighting for lacquer, bone, wood and metal. |

## Host graphics passes

Each WebGL 2 pass uses `create(gl, program, vertex, vao, options)`. The host
supplies a full-screen triangle vertex shader and vertex array. Its
`program(vertex, fragment)` returns `{ p, u }` with a linked program and a
dictionary of uniform locations. The host owns both programs and the shared
vertex array. Call each pass's `dispose()` to release its attachments.
The passes set graphics state. Set the next draw's bindings explicitly.

- `KIT.rendering.volumeLighting` supplies vertex, normal and fragment shader
  snippets. `setup(splatProgram)` assigns the samplers. `load(world)` builds a
  bounded 3D occupancy grid from native splat data and `world.light.volume`.
  Call `prepare(world, dataTexture)` before drawing and `begin(uniforms, world, time)`
  to use the lighting cache. It supports rigged casters, area lights, contact
  shadows, lit mist and transparent air layers. The options accept a
  `disabled(part)` callback and texture `units` for volume, normal and air.
- `KIT.rendering.spatialGrade.bake({ min, max, size }, channels)` samples up to four
  named functions into a 3D mask. Use `mask(name)` in frame rules and
  `context(grade, prior)` for the matching trilinear CPU probe.
- `KIT.rendering.colorStages` uploads material corrections, lit and frame colour
  tables, spatial masks and ranked palette swatches. Call `upload(world)` when
  the look changes. `gradeWGSL` matches the WebGL frame pass and its uniform
  layout. The full bundle supplies Studio's render rules automatically.
  Standalone users creating the pass supply `options.stages` from
  `studio.load().RenderStages` or the browser toolkit, and `options.blueNoise`
  for looks using that sampler.
- `KIT.rendering.edgeAntialias` accepts a texture unit number as its fifth
  argument, defaulting to 8. Draw into `target(width, height)` when a framebuffer
  is returned, then call `present(outWidth, outHeight)`. A null target lets
  the host fall back to direct drawing.
- `KIT.rendering.framePacing.create(levels)` takes a descending list of pixel
  budgets. Feed `sample(now, playing)` real animation-frame timestamps in
  milliseconds and read `pixels` when sizing the scene. Keep the interface at
  display resolution.
