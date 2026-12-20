# Review a model from 52 directions

Run this example from the repository root.

```sh
node cli/ink-studio.js shot directions examples/pose-correctives/directions.json --out studio/out/signaler
```

Open `index.html` in the output directory. The review runs offline. It holds a single pose for the 52 cameras, then plays a separate clip with a fixed camera. It uses the rig and [art passes](art-passes.md) from the headless renderer.

1. Step with the arrow keys, scrub the slider or click a thumbnail. Play steps through the original camera order or the clip times. A circle marks a flagged view.
2. Follow a named detail or click the left picture to magnify a point. When a selected part goes out of view the detail panel clears. Pin a view to hold the current pass on the right while checking another angle, pass or pose.
3. Change the backdrop to inspect thin silhouettes. Coverage shows opacity. Depth is near-white and remapped per view. Normals are in world coordinates. The part pass identifies visible owners. Emission shows visible light. Motion vectors show displacements between adjacent clip poses, with the first frame and missing matches left clear.
4. Press **F** to mark a frame, add a note and choose **Save review notes** before closing. The download includes automatic flags, manual notes, the exact times and angles and the review identifier. Notes live only in the open page.

The directory also contains a transparent 13 by 4 contact sheet in `directions.png` and a machine-readable `directions.json` with each frame's bounds, focus points, colour PNG hash and findings.

## Plan

Copy the [Signaler example](../examples/pose-correctives/directions.json). Paths resolve from the plan. Give it a display `name` and `scene` path or scene ID. Optional fields are listed below.

| Field | Meaning |
| --- | --- |
| `seed`, `controls` | An integer seed and a scene control object passed to the builder. |
| `size` | Square native pixels per direction. Defaults to 192. Use 32–512, with at most 4,096 pixels down an eight-column working sheet. |
| `time` | Seconds for the still pose, default 0. |
| `target`, `zoom` | Orbit centre in XYZ and a positive scale. Use a smaller zoom if any silhouette touches an edge. |
| `views` | An array of 52 distinct `[azimuth, elevation]` pairs in degrees, a list of objects with `angle`, or the path to such a JSON file or a projection coverage report. Azimuth zero looks from positive Z. Positive elevation looks down. |
| `focus` | Up to 12 named selectors, each with one authored `part` or `object` label. A crop follows the centre of the visible bounds. |
| `motion` | A fixed `angle` and 2–44 strictly increasing `times` in seconds. Omit this field for a static subject. Playback holds adjacent poses for 25–1,500 ms to keep stepping usable. |

The default cameras start with four elevated, low and reverse views followed by four rings of twelve. The report opens near the front without reordering the original evidence. Use the original view list to check a painted production model. The command requires an unconstrained orbit camera. It starts a new copy of the same rig for the clip, including when the clip starts earlier than the still.

The command reports empty views, frame-edge contacts, requested details that never appear and identical motion frames. It exits with status 2 for these findings unless `--report-only` is set. Malformed input, duplicate camera directions and render errors still fail. An attached coverage report must supply 52 rows with accepted sample counts, registration, grey and paint SHA-256 values, and per-piece contributions where applicable. Checks include reused hashes, missing samples, registration below 0.36 and mismatched detail directions. The review reads reported counts. Keep the source audit that verifies the mesh, guides and paintings. A successful visual orbit alone proves no paint contribution.

## Other renderers

`require('./cli/direction-review.js').review(directory, plan, render)` accepts a synchronous adapter. Resolve view files before calling it. The callback receives `{angle, time, index, motion, size}`, where motion is an optional zero-based clip index. Return `{w,h,rgb,alpha}` with square, top-down RGB8 and alpha8 planes, plus optional native `passes` and a list of visible `focus` points in pixel coordinates with `name`, `x` and `y`. Use stable part IDs between frames. Supply `motionValid` whenever supplying `motion`. Omit passes your renderer cannot produce. Set `source` on the plan to describe what was captured. The viewer never modifies the source scene or submits assets for processing.
