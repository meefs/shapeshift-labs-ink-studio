const path = require('node:path');
const fs = require('node:fs');
const R = require('./render.js');
const { review } = require('./direction-review.js');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function run(file, directory, { build, pose, view }) {
  const input = path.resolve(file), root = path.dirname(input), plan = read(input);
  if (!plan || typeof plan.scene !== 'string' || !plan.scene.trim() ||
      (plan.seed !== undefined && !Number.isSafeInteger(plan.seed)) ||
      (plan.controls !== undefined && Object.getPrototypeOf(plan.controls ?? []) !== Object.prototype))
    throw new TypeError('Expected a direction review plan with a scene and optional seed and controls');
  const scene = /\.(?:js|json|obj|gltf|glb|inksplats)$/i.test(plan.scene) ? path.resolve(root, plan.scene) : plan.scene;
  const list = typeof plan.views === 'string' && path.resolve(root, plan.views);
  for (const name of ['directions.png', 'directions.json', 'index.html'])
    if ([input, scene, list].includes(path.resolve(directory, name))) throw new Error('Write the review separately from its inputs');
  if (list) plan.views = read(list);
  plan.source = 'Ink Studio · Native splats';
  let world, previous, target;
  return review(directory, plan, ({ angle, size, time, index, motion }) => {
    // A fresh world for the clip permits earlier start times and isolates
    // stateful rigs from the still pose. Do not re-pose for each camera.
    if (!index || motion === 0) {
      world = build(scene, plan.seed, { controls: plan.controls });
      previous = undefined;
    }
    if (!index || motion !== undefined) pose(world, time);
    if (!index) target = Array.from(plan.target ?? world.cam.target);
    const [yaw, pitch] = angle.map(a => a * Math.PI / 180);
    const passes = ['coverage', 'normal', 'depth', 'partId', 'objectId', 'emission'];
    if (motion !== undefined) passes.push('motion');
    const options = view({
      w: size, h: size, px: 1, t: time, transparent: true, passes, ortho: true, lockCamera: true,
      cameraStaging: false, cameraImpulses: false, target, zoom: plan.zoom ?? 1, yaw, pitch,
      captureMotion: motion !== undefined, motionFrom: previous, resetRenderHistory: !motion
    });
    let camera;
    const frame = R.render(world, { ...options, ...R.cameraCapture(options, value => { camera = value; }) });
    const back = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
    if (!camera?.ortho || back.some((x, i) => Math.abs(x - camera.view[i * 4 + 2]) > 1e-5))
      throw new Error('The scene overrides direction ' + (index + 1) + '. Use an unconstrained orbit camera.');
    previous = frame.motionReference;
    return frame;
  });
}

module.exports = { run };
