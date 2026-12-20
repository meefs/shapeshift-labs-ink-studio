#!/usr/bin/env node
// ink-studio: look at, measure and check a diorama without opening a browser.   ink-studio help
// Run inside a project that has an ink-studio.config.js ({ load: () => its built module, out, snaps }), or alone, where it shows the library's own demos.
const fs = require('fs'),
  path = require('path'),
  R = require('./render.js'),
  PNG = require('./png.js'),
  ArtDirection = require('../src/art-direction.js');
const CWD = process.cwd();
let cfg = {};
try {
  if (process.env.INK_STUDIO_PORTABLE_SHOT !== '1') cfg = require(path.join(CWD, 'ink-studio.config.js'));
} catch (e) {
  if (e.code !== 'MODULE_NOT_FOUND' || !/ink-studio\.config/.test(e.message)) throw e;
}
const OUT = path.resolve(CWD, cfg.out || 'studio/out'),
  SNAPS = path.resolve(CWD, cfg.snaps || 'studio/snaps');
const argv = process.argv.slice(2),
  cmd = argv[0] || 'help',
  pos = [],
  opt = {};
const switches = cmd === 'catalog' ? ['all', 'json', 'full'] : cmd === 'help' || cmd === 'effect-recipe' || cmd === 'physical-reference' || cmd === 'color-management' ? ['json'] :
  cmd === 'tasks' ? ['resume', 'progress', 'wait'] :
  cmd === 'materialx' ? ['strict'] :
  cmd === 'modeling-benchmark' ? ['repairs-complete'] : cmd === 'mesh-topology' ? ['from-camera', 'detach-edge', 'coincident', 'replay'] : cmd === 'tileset' ? ['brush', 'clear', 'accept-external', 'snap-grid', 'paint-flip-x', 'paint-flip-y', 'brush-size'] : [];
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2),
      v = argv[i + 1];
    if (switches.includes(k) || v === undefined || v.startsWith('--')) opt[k] = true;
    else {
      opt[k] = v;
      i++;
    }
  } else pos.push(a);
}
const Shot = require('./shot-recipes.js');
const Stage = require('./scene-stage.js');
let shot, shotReplay, shotRender;
const outputFile = name => opt.out ? path.resolve(opt.out) : path.join(OUT,name);
const num = (k, d) => (opt[k] === undefined ? d : +opt[k]),
  list = (k, d) => (opt[k] === undefined ? d : String(opt[k]).split(',').map(Number));
let A = null;
const importedAssets = new Map();
const packedSplatFile = file => /\.inksplats$/i.test(file);
const gaussianFile = file => /\.(ply|spz|gsz)$/i.test(file);
const gaussianScenes = new Map();
const gaussianGltfScenes = new Map();
const sceneAssetParts = new Map();
const resolvedStages = new Map();
const sceneryFile = file => /\.inkscenery$/i.test(file);
const sceneryScenes = new Map();
const lib = () => A || (A = cfg.load ? cfg.load() : require('../index.js').load());
// a diorama by its id, or a file in lab/ that exports (kit) => ({ id, name, seed, build })
/* a mesh file is a diorama too: fitted to --size, coloured from its own materials, baked and looked at like the rest */
function meshScene(file) {
  const kit = lib(),
    K = kit.KIT,
    raw = require('../index.js').readMesh(path.resolve(file));
  return {
    id: path.basename(file).replace(/\W+/g, '-'),
    name: path.basename(file),
    seed: 1,
    build(seed) {
      const size = num('size', 6);
      const asset = importedAssets.get(path.resolve(file));
      if (asset) {
        const world = K.authoring.assetSurfaces.world(asset, {
          size, res: num('res', size / 70), turn: num('spin', 0), up: opt.up,
          hues: num('hues', 10), shades: num('shades', 5), geometry: opt.geometry,
          cells: num('cells', 64), thick: opt.thick === undefined ? undefined : +opt.thick,
          resolution: opt.resolution === undefined ? undefined : +opt.resolution
        });
        return world;
      }
      const mesh = K.mesh.fit(raw, { size, up: opt.up, turn: num('spin', 0) }),
        look = K.mesh.look(mesh, { hues: num('hues', 6), shades: num('shades', 4) }),
        B = kit.makeBuilder(seed, look.pal),
        S = K.sculpt(kit.makeSculpt(B));
      const sol = S.mesh(mesh, look, {
        res: num('res', size / 70),
        cells: num('cells', 64),
        thick: opt.thick === undefined ? undefined : +opt.thick
      });
      S.bake();
      const b = K.mesh.box(mesh);
      return B.finish({
        cam: { target: [0, (b.lo[1] + b.hi[1]) / 2, 0], dist: size * 2.6, pitch: 0.2, yaw: 0.5, sway: 0.3 },
        detail: 14,
        palName: 'Mesh',
        dither: 0.25,
        radius: size * 1.2,
        mesh: Object.assign(K.mesh.info(raw), { hues: look.ramps.length, sheet: sol.field.open, cell: sol.field.h })
      });
    }
  };
}
function stageScene(file, raw) {
  if (raw?.format !== Stage.format) return raw;
  const input = path.resolve(file);
  if (!resolvedStages.has(input)) resolvedStages.set(input,
    Stage.resolve(input, lib().KIT, { options: opt, onFile: shot?.dependency }).scene);
  return resolvedStages.get(input);
}
/* a diorama written as data (see lab/data-shrine.json). --style puts it in another style; meshes it names are looked for beside the file */
function dataScene(file, override, { installedPacks = false, refreshTilesets = true } = {}) {
  const K = lib().KIT, Assets = require('./asset-references.js'),
    raw = override ?? JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')),
    source = Assets.visual(K.authoring.assetReferences, stageScene(file, raw), 'scene', file, shot?.dependency);
  if (source?.format === K.curveSplats.format)
    return { id: source.id, name: source.name ?? source.id, seed: source.seed, build: seed => K.curveSplats.world({
      ...source, seed: seed ?? source.seed
    }) };
  const bundles = K.authoring.projectBundles,
    project = bundles && source?.format === bundles.format ? bundles.open(source, { digest: Assets.hash }) : undefined,
    spec = project ? project.scene() : { ...source },
    dir = path.dirname(path.resolve(file));
  if (!project && spec.dataInputs !== undefined)
    spec.dataInputs = require('./data-inputs.js').embed(K.dataInputs, spec.dataInputs, file, shot?.dependency);
  if (opt.style) spec.style = opt.style;
  const area = areaLightsOption();
  if (Array.isArray(area)) spec.finish = { ...spec.finish, areaLights:area };
  const shotLights = shotLightingOption();
  if (shotLights !== undefined && shotLights !== true) spec.finish = { ...spec.finish, shotLighting:shotLights };
  if (opt['shadow-art'] !== undefined)
    spec.finish = { ...spec.finish, look: { ...K.diorama.sceneLook(spec), shadowArt: shadowArtOption() } };
  if (!installedPacks && opt['asset-pack'] !== undefined)
    spec.assetPacks = require('./asset-pack.js').install(K.authoring.assetPacks, spec.assetPacks, opt['asset-pack']);
  const preset = opt['environment-preset'];
  if (preset !== undefined) {
    if (typeof preset !== 'string') die('--environment-preset expects a pack/preset ID or off');
    spec.environmentPreset = preset === 'off' ? false : preset;
  }
  let assets = {}, prefabs, expanded, problems, resolveSpriteAtlas, customProperties;
  try {
    if (project) {
      const bindings = project.resolve(spec);
      ({ assets, prefabs, resolveSpriteAtlas, customProperties } = bindings.env);
      problems = bindings.problems;
    } else if (spec.prefabLibrary !== undefined) {
      if (typeof spec.prefabLibrary !== 'string' || !spec.prefabLibrary.length) throw new TypeError('Expected a prefabLibrary file path');
      const library = path.resolve(dir, spec.prefabLibrary);
      prefabs = JSON.parse(fs.readFileSync(library, 'utf8'));
      for (const definition of Object.values(prefabs ?? {})) {
        for (const solid of K.diorama.solids({ solids: Object.values(definition?.solids ?? {}) })) {
          if (solid.kind === 'mesh' && typeof solid.asset === 'string')
            solid.asset = path.resolve(path.dirname(library), solid.asset);
        }
      }
    }
    if (!project) {
      if (typeof spec.customProperties==='string' && spec.customProperties.trim()) {
        const file = path.resolve(dir,spec.customProperties);
        shot?.dependency(file);
        customProperties = JSON.parse(fs.readFileSync(file,'utf8'));
      }
      expanded = K.authoring.scenePrefabs.expand(spec, { prefabs,customProperties }).spec;
      expanded = K.authoring.sculptGuides.expand(expanded).scene;
    }
  } catch (error) {
    die(error.message);
  }
  for (const s of K.diorama.solids(expanded))
    if (s.kind === 'mesh' && typeof s.asset === 'string' && !assets[s.asset]) {
      const f = ['', '.obj', '.glb', '.gltf']
        .map(e => path.resolve(dir, s.asset + e))
        .find(q => fs.existsSync(q) && fs.statSync(q).isFile());
      if (f) assets[s.asset] = require('../index.js').readMesh(f);
    }
  const assetPartImports = sceneAssetParts.get(path.resolve(file));
  problems ??= K.diorama.check(spec, { assets, prefabs, assetPartImports,customProperties });
  if (problems.length) console.error(K.diorama.report(problems));
  if (problems.some(p => p.level === 'error'))
    die('not built: ' + problems.filter(p => p.level === 'error').length + ' mistake(s) in ' + file);
  const cacheDirectory = opt['asset-cache'];
  if (cacheDirectory !== undefined && (typeof cacheDirectory !== 'string' || !cacheDirectory.length))
    die('--asset-cache expects a directory');
  const bakeCache = cacheDirectory && require('./bake-cache.js').open(path.resolve(cacheDirectory), require('../index.js'), K.authoring.bakeCache);
  const env={assets,prefabs,bakeCache,resolveSpriteAtlas,assetPartImports,customProperties};
  let rendering = spec;
  if (refreshTilesets && !project && source === raw && raw.format === undefined &&
      Object.values(spec.tilesetSources ?? {}).some(link=>link.refresh === 'on-load')) {
    const editor = K.authoring.sceneEditor.create(spec,{env,historyLimit:0});
    const reports = require('./tileset-source-links.js').refresh(editor,file,lib(),filename=>shot?.dependency(filename));
    for (const report of reports) {
      if (report.status === 'current') continue;
      const detail = report.applied ? 'refreshed in memory' :
        'used embedded image ('+(report.blockers[0]?.reason ?? 'revision needs review')+')';
      console.error('Tileset '+report.tileset+': '+detail);
    }
    rendering = editor.snapshot();
  }
  const descriptor=K.diorama.scene(rendering,env);
  const atlases=new Map();
  return { ...descriptor, project: project?.metadata, lookPreviewPacks:spec.assetPacks,
    ...(source === raw && source.format === undefined && { openEditor: options => K.authoring.sceneEditor.create(spec,{ ...options,env }) }),
    build(seed, options = {}) {
    const parameterTime = opt['parameter-time'] ?? (Number.isFinite(Number(opt.t)) ? opt.t : 0);
    const world=descriptor.build(seed, { ...options, parameterInputs: { time: Number(parameterTime), ...options.parameterInputs } });
    if (Array.isArray(world.spriteAtlases)) world.spriteAtlases=world.spriteAtlases.map(placement=>{
      if (typeof placement?.atlas!=='string') return placement;
      const file=path.resolve(dir,placement.atlas);
      if (!atlases.has(file)) atlases.set(file,require('./sprite-atlas.js').readSpriteAtlas(file));
      return K.sprite.placeAtlas({ ...placement, atlas:atlases.get(file) });
    });
    return world;
  } };
}
function openUVEditor(file) {
  const descriptor = scene(file,{refreshTilesets:false});
  if (!descriptor.openEditor) throw new TypeError('UV authoring needs a plain editable scene');
  return descriptor.openEditor();
}

function scene(id, options) {
  if (!id) die('which diorama? try: ink-studio scenes');
  if (id.startsWith('@')) {
    const file = opt['asset-registry'];
    if (typeof file !== 'string' || !file.trim()) die('Pass --asset-registry with a locked registry for a versioned scene');
    const api = lib().KIT.authoring.assetReferences, assets = require('./asset-references.js');
    const selection = assets.open(api, path.resolve(file), { onFile: shot?.dependency })
      .resolve(assets.referenceArgument(api, id), 'scene');
    id = selection.filename;
    return dataScene(id, assets.parse(selection.bytes));
  }
  if (opt['environment-preset'] !== undefined && !id.endsWith('.json'))
    die('--environment-preset selects a preset for a JSON diorama');
  if (gaussianFile(id) || packedSplatFile(id)) {
    const descriptor = gaussianScenes.get(id);
    if (!descriptor) throw new Error('Gaussian input is supported by render, turn, sheet, clip, atlas and snap');
    return descriptor;
  }
  if (sceneryFile(id)) {
    const descriptor = sceneryScenes.get(id);
    if (!descriptor) throw new Error('Scenery packs are supported by render, turn, sheet, clip, snap and surface-pixel');
    return descriptor;
  }
  if (/\.(obj|gltf|glb)$/i.test(id)) return gaussianGltfScenes.get(id) ?? meshScene(id);
  if (id.endsWith('.json')) return dataScene(id,undefined,options);
  if (id.endsWith('.js')) return require(path.resolve(id))(lib());
  const s = lib().SCENES.find(q => q.id === id);
  if (!s) die('no diorama called "' + id + '"');
  return s;
}
const paintDirectory = id => path.resolve(CWD, opt.dir || path.join(cfg.paint || 'studio/paint', id));
const readPaint = file => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
function build(id, seedOverride, { paint = true, retainSdf = false, retainReferenceSdf = false,
  parameterInputs, controls: suppliedControls, retained } = {}) {
  if (opt.focus) {
    const f = list('focus'); // uneven detail: x,y,z then near, far, coarse
    globalThis.INK_FOCUS = { p: [f[0] || 0, f[1] || 0, f[2] || 0], near: f[3], far: f[4], coarse: f[5] };
  }
  if (opt.follow)
    globalThis.INK_FOLLOW =
      opt.follow === true
        ? {}
        : { stretch: +String(opt.follow).split(',')[0], broad: +String(opt.follow).split(',')[1] || undefined };
  if (opt.bounce) globalThis.INK_BOUNCE = true; // bounce light: every dab is also lit by the lit things round it
  if (opt.fine) globalThis.INK_FINE = true; // inked detail: dabs are baked with a tile of the surface under them
  const sampling = opt['adaptive-sampling'];
  if (sampling !== undefined) {
    if (sampling === 'on' || sampling === true) globalThis.INK_ADAPTIVE_SAMPLING = true;
    else if (sampling === 'off') globalThis.INK_ADAPTIVE_SAMPLING = false;
    else globalThis.INK_ADAPTIVE_SAMPLING = JSON.parse(fs.readFileSync(path.resolve(sampling), 'utf8'));
    require('../src/sculpt-sampling.js').prepare(globalThis.INK_ADAPTIVE_SAMPLING);
  }
  if (opt['sdf-assist'] !== undefined) globalThis.INK_RETAIN_RENDER_SDF = Boolean(sdfAssistOption());
  const s = retained === undefined ? scene(id) : dataScene(id,retained);
  // Load paint by scene ID so rendering the same file from another path finds its decals.
  const decalFile = path.join(paintDirectory(s.id), 'decals.json');
  shot?.dependency(decalFile);
  const savedPaint = !s.project && paint && (fs.existsSync(decalFile) ? readPaint(decalFile) : globalThis.INK_PAINT?.[s.id]);
  globalThis.INK_DECAL_NEXT = savedPaint?.layers !== undefined || Array.isArray(savedPaint) ?
    savedPaint : savedPaint?.decals ?? null;
  const t0 = Date.now();
  const controls = suppliedControls ?? (opt.params ? JSON.parse(String(opt.params)) : undefined);
  const snapshot = opt.authoring ? JSON.parse(fs.readFileSync(path.resolve(opt.authoring), 'utf8')) : undefined;
  const importedInputs = snapshot?.format === 'ink-studio/scene-simulation-inputs' ||
    snapshot?.format === 'ink-studio/scene-replay' && snapshot.simulationInputs !== undefined;
  if (importedInputs && (snapshot.scene !== s.id || snapshot.version !== 1 || !Number.isSafeInteger(snapshot.seed)))
    die('Simulation inputs need the original scene and a valid seed');
  const inputs = importedInputs ? lib().KIT.simulationInputs.tracks(snapshot.simulationInputs) : undefined;
  const seed = seedOverride ?? (opt.seed === undefined ? snapshot?.seed ?? s.seed : +opt.seed);
  shot?.seed(seed);
  const assemble = () => {
    const built = s.build(seed, { controls, snapshot, ...(inputs && { simulationInputs: inputs }),
      ...(parameterInputs && { parameterInputs }) });
    return (s.animate && s.animate(built, seed)) || built;
  };
  const probeOverride = bounceProbesOption();
  retainSdf ||= Boolean(probeOverride?.geometry?.sdfs?.length && (!probeOverride.format || probeOverride.dynamic));
  const previousSdf = globalThis.INK_RETAIN_RENDER_SDF;
  const previousReferenceSdf = globalThis.INK_RETAIN_REFERENCE_SDF;
  let w;
  try {
    if (retainSdf) globalThis.INK_RETAIN_RENDER_SDF = true;
    if (retainReferenceSdf) globalThis.INK_RETAIN_REFERENCE_SDF = true;
    w = liveSunOption() ? require('./look-preview.js').withAlbedo(assemble) : assemble();
  } finally {
    if (retainSdf) globalThis.INK_RETAIN_RENDER_SDF = previousSdf;
    if (retainReferenceSdf) globalThis.INK_RETAIN_REFERENCE_SDF = previousReferenceSdf;
  }
  if (inputs) {
    const actual = w.simulationInputs && lib().KIT.simulationInputs.tracks(w.simulationInputs);
    if (!actual || Object.entries(inputs).some(([id, track]) => JSON.stringify(actual[id]) !== JSON.stringify(track)))
      die('The scene did not restore the supplied simulation input tracks');
  }
  if (w.simulationInputs) w.simulationInputSeed = seed;
  if (w.sandbox && !w.anim) lib().KIT.sandbox.attach(w); // and one whose stuff is a sandbox gets its grid going
  if (w.pix && lib().KIT.pixel)
    ((w.pixTex = lib().KIT.pixel.evaluators(w)),
      (w.pixCell = lib().KIT.pixel.CELL),
      (w.pixView = lib().KIT.pixel.VIEW),
      (w.pixUnfold = lib().KIT.pixel.unfold),
      (w.pixAnchors = lib().KIT.pixel.anchors)); // (colour per pixel: its patterns, to be called for each pixel; where edge sprites stand)
  w.buildMs = Date.now() - t0;
  w.id = s.id;
  if (opt['pose-correctives']!==undefined) {
    const editor=lib().KIT.poseCorrectives.forWorld(w), source=opt['pose-correctives'];
    if (source==='off') editor?.set([]);
    else {
      if (typeof source!=='string' || !editor) die('--pose-correctives needs a patch JSON file and a puppet rig');
      const file=path.resolve(source);
      shot?.dependency(file);
      const asset=JSON.parse(fs.readFileSync(file,'utf8'));
      editor.set(Array.isArray(asset) ? asset : [asset]);
    }
  }
  if (opt['view-poses']!==undefined) {
    const editor=lib().KIT.viewPoses.forWorld(w), source=opt['view-poses'];
    if (source==='off') editor?.set(null);
    else {
      if (typeof source!=='string' || !editor) die('--view-poses needs an asset JSON file and a puppet rig');
      const file=path.resolve(source);
      shot?.dependency(file);
      editor.set(JSON.parse(fs.readFileSync(file,'utf8')));
    }
  }
  if (s.lookPreviewPacks !== undefined) w.lookPreviewPacks = s.lookPreviewPacks;
  w.name = s.name;
  w.clock = 0;
  if (w.anim?.trackAtmosphere && opt['atmosphere-emitters'] !== undefined)
    w.anim.trackAtmosphere(lib().KIT.atmosphere.emitters.settings(w.atmosphereEmitters, atmosphereEmittersOption()));
  if (w.anim?.motionSettings) w.anim.motionDirection = ArtDirection.prepare(w.look?.artDirection,artDirectionOption());
  if (w.anim?.usesSceneWind) w.anim.motionEnvironment = {
    ...skyOptions(), windField: windFieldOption(), sceneExposure: sceneExposureOption(),
    weatherBinding: weatherOption(), weatherFronts: onOffOption('weather-fronts'), weatherTracks: onOffOption('weather-tracks'),
    skyTransitions: skyTransitionsOption()
  };
  if (w.anim && w.anim.stateful) w.anim.update(0, 0);
  for (const note of w.warnings || []) console.error('warning: ' + s.id + ': ' + note);
  return w;
}
/* --poke 2:0.2,1.4,0.9 taps the diorama at 2 seconds, along the line from the camera to that point (several: 2:x,y,z;5:x,y,z) */
const POKES = String(opt.poke || '')
  .split(';')
  .filter(Boolean)
  .map(q => {
    const m = q.split(':');
    return { t: +m[0], p: m[1].split(',').map(Number) };
  });
function tap(w, t0, t1) {
  for (const k of POKES) {
    if (!(k.t > t0 && k.t <= t1) || !w.anim.poke) continue;
    const c = w.cam,
      cp = Math.cos(c.pitch),
      eye = [
        c.target[0] + c.dist * cp * Math.sin(c.yaw),
        c.target[1] + c.dist * Math.sin(c.pitch),
        c.target[2] + c.dist * cp * Math.cos(c.yaw)
      ],
      d = k.p.map((v, i) => v - eye[i]),
      l = Math.hypot(d[0], d[1], d[2]);
    w.anim.poke(
      eye,
      d.map(v => v / l)
    );
  }
}
function pose(w, t) {
  if (!w.anim) return;
  return require('./diarama-pose.js').pose(w, t, { kit: lib(), artDirection: artDirectionOption(), tap });
}
const artPixelSize = cmd === 'compare' || cmd === 'review' ? undefined : num('px', undefined);
if (artPixelSize !== undefined && (!Number.isSafeInteger(artPixelSize) || artPixelSize < 1))
  die('--px needs a positive integer');
let horizonOverride, silhouetteOverride, artDirectionOverride, stableOverride, lutOverride, stackOverride, effectPalettesOverride, constraintsOverride, skyOverride, skyProfiles, skyTransitionsOverride, celestialOverride, cloudOverride, weatherOverride, precipitationOverride, rainImpactOverride, windFieldOverride, lightningOverride, sceneExposureOverride, shapedAtmosphereOverride, volumeCutoutsOverride, splatFieldsOverride, atmosphereEmittersOverride, inputSpriteAtlas;
function skyProfileOverrides(value) {
  if (typeof value !== 'string') die('--sky-profile expects track=profile pairs');
  const pairs = value.split(',').map(entry => entry.split('=').map(part => part.trim()));
  if (pairs.some(pair => pair.length !== 2 || pair.some(name => !name)) ||
      new Set(pairs.map(([id]) => id)).size !== pairs.length) die('--sky-profile expects distinct track=profile pairs');
  return Object.fromEntries(pairs);
}
function skyTransitionsOption() {
  const value = opt['sky-transitions'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (typeof value !== 'string') die('--sky-transitions needs a JSON array file or off');
  return skyTransitionsOverride ??= JSON.parse(fs.readFileSync(path.resolve(value),'utf8'));
}
let shutterOverride;
function shutterOption() {
  const value = opt.shutter;
  if (value === undefined) return;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  return shutterOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}
let inspectionOverride, shadowArtOverride, compositeOverride, cutawayOverride, renderGraphOverride, afterimagesOverride, reconstructionOverride, passQualityOverride;
function passQualityOption() {
  const value = opt['pass-quality'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (typeof value !== 'string') die('--pass-quality needs a JSON file or off');
  return passQualityOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}
let jointPriorityOverride;
function jointPriorityOption(){
  const value=opt['joint-priority'];
  if(value===undefined)return;
  if(value==='off')return false;
  if(typeof value!=='string')die('--joint-priority needs a JSON file or off');
  return jointPriorityOverride??=JSON.parse(fs.readFileSync(path.resolve(value),'utf8'));
}
function shadowArtOption() {
  const value = opt['shadow-art'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (typeof value !== 'string') die('--shadow-art needs a JSON file or off');
  return shadowArtOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

let relightOverride;
function relightingOption() {
  const value = opt.relighting;
  if (value === undefined) return;
  if (value === 'off') return false;
  if (value === 'on' || value === true) return true;
  return relightOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

function liveSunOption() {
  const value = opt['live-sun'];
  if (value === 'off') return false;
  if (value !== undefined && value !== true && value !== 'on') die('--live-sun expects on or off');
  if (opt['sun-shadows'] !== undefined && !['off', 'on', true].includes(opt['sun-shadows']))
    die('--sun-shadows expects on or off');
  const overrides = {
    ...(opt['sun-direction'] !== undefined && { direction: list('sun-direction') }),
    ...(opt['sun-ambient'] !== undefined && { ambient: num('sun-ambient') }),
    ...(opt['sun-intensity'] !== undefined && { intensity: num('sun-intensity') }),
    ...(opt['shadow-map-size'] !== undefined && { mapSize: num('shadow-map-size') }),
    ...(opt['shadow-bias'] !== undefined && { bias: num('shadow-bias') }),
    ...(opt['sun-shadows'] !== undefined && { shadows: opt['sun-shadows'] !== 'off' })
  };
  for (const [flag,key] of [['shadow-strand-spans','maxSpans'],['shadow-strand-layers','maxLayers']]) {
    if (opt[flag]!==undefined) (overrides.strandShadows ??= {})[key]=opt[flag]===true ? NaN : num(flag);
  }
  for (const [flag, key] of [['sky-bounce', 'skyBounce'], ['ground-bounce', 'groundBounce']]) {
    const choice = opt[flag], strength = opt[flag + '-intensity'];
    if (choice === undefined && strength === undefined) continue;
    if (choice === 'off') overrides[key] = false;
    else {
      if (choice !== undefined && typeof choice !== 'string') die('--' + flag + ' expects a color, preset name or off');
      overrides[key] = { ...(choice !== undefined && { color: choice }),
        ...(strength !== undefined && { intensity: strength === true ? NaN : num(flag + '-intensity') }) };
    }
  }
  if (value || Object.keys(overrides).length) return overrides;
}

function aerialOption() {
  const value = opt['aerial-perspective'];
  if (value === 'off') return false;
  if (value !== undefined && value !== 'on' && value !== true) die('--aerial-perspective expects on or off');
  const pairs = [['aerial-start', 'start'], ['aerial-density', 'density'], ['aerial-contrast', 'contrast']];
  const supplied = pairs.filter(([flag]) => opt[flag] !== undefined);
  if (!value && !supplied.length) return undefined;
  return Object.fromEntries(supplied.map(([flag, setting]) => [setting, opt[flag] === true ? NaN : num(flag)]));
}

function cloudShadowOption() {
  const value = opt['cloud-shadows'];
  if (value === 'off') return false;
  if (value !== undefined && value !== 'on' && value !== true) die('--cloud-shadows expects on or off');
  const pairs = [['cloud-shadow-strength', 'strength'], ['cloud-shadow-softness', 'softness']];
  const supplied = pairs.filter(([flag]) => opt[flag] !== undefined);
  if (!value && !supplied.length) return undefined;
  return Object.fromEntries(supplied.map(([flag, setting]) => [setting, opt[flag] === true ? NaN : num(flag)]));
}

function weatherOption() {
  const value = opt['weather-binding'];
  if (value === undefined) return undefined;
  if (value === false || value === 'off') return false;
  if (value === true || value === 'on') return true;
  return weatherOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

function windFieldOption() {
  const value = opt['wind-field'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  return windFieldOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

function sceneExposureOption() {
  const value = opt['scene-exposure'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  return sceneExposureOverride ??= require('../src/scene-exposure.js').compile(
    JSON.parse(fs.readFileSync(path.resolve(value), 'utf8')));
}

function celestialOption() {
  const value = opt['celestial-tracks'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === 'on' || value === true) return true;
  return celestialOverride ??= require('../src/celestial-tracks.js').compile(JSON.parse(fs.readFileSync(path.resolve(value), 'utf8')));
}

function effectPalettesOption() {
  const value = opt['effect-palettes'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === 'on' || value === true) return true;
  return effectPalettesOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

function atmosphereEmittersOption() {
  const value = opt['atmosphere-emitters'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === 'on' || value === true) return true;
  return atmosphereEmittersOverride ??= require('../index.js').load().KIT.atmosphere.emitters.compile(
    JSON.parse(fs.readFileSync(path.resolve(value), 'utf8')));
}

function splatFieldsOption() {
  const value = opt['splat-fields'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === 'on' || value === true) return true;
  return splatFieldsOverride ??= lib().KIT.splatFields.compile(JSON.parse(fs.readFileSync(path.resolve(value), 'utf8')));
}

function spriteAtlasOption() {
  const value=opt['sprite-atlas'];
  const clip=opt['sprite-clip'];
  if (clip!==undefined && (typeof clip!=='string' || typeof value!=='string' || ['on','off'].includes(value)))
    die('--sprite-clip needs a clip ID and an atlas file passed with --sprite-atlas');
  if (value===undefined) return undefined;
  if (value==='off') return false;
  if (value==='on' || value===true) return true;
  if (!inputSpriteAtlas) {
    const edits=opt['sprite-cels'];
    if (edits!==undefined&&typeof edits!=='string') die('--sprite-cels needs a JSON path or off');
    const atlas=require('./sprite-atlas.js').readSpriteAtlas(path.resolve(value),
      { cels: edits==='off'?false:edits&&path.resolve(edits) });
    inputSpriteAtlas=[lib().KIT.sprite.placeAtlas({
      atlas,at:opt['sprite-at']?list('sprite-at'):[0,0,0],scale:num('sprite-scale',1),
      playback:clip===undefined?opt['sprite-playback']:{clip,mode:opt['sprite-playback']}
    })];
  }
  return inputSpriteAtlas;
}

function volumeCutoutsOption() {
  const value=opt['volume-cutouts'];
  if (value===undefined) return undefined;
  if (value==='off') return false;
  if (value==='on' || value===true) return true;
  return volumeCutoutsOverride ??= require('../src/volume-cutouts.js').compile(
    JSON.parse(fs.readFileSync(path.resolve(value), 'utf8')));
}

function shapedAtmosphereOption() {
  const value=opt['shaped-atmosphere'];
  if (value===undefined) return undefined;
  if (value==='off') return false;
  if (value==='on' || value===true) return true;
  return shapedAtmosphereOverride ??= require('../src/scene-optics.js').shapedVolumes(
    JSON.parse(fs.readFileSync(path.resolve(value), 'utf8')));
}

let depthBandsOverride;
function depthBandsOption() {
  const value=opt['atmosphere-depth-bands'];
  if (value===undefined) return undefined;
  if (value==='off') return false;
  if (value==='on' || value===true) return true;
  return depthBandsOverride ??= JSON.parse(fs.readFileSync(path.resolve(value),'utf8'));
}

function cloudFieldOption() {
  const value = opt['cloud-field'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  const clouds = require('../src/cloud-field.js');
  return cloudOverride ??= clouds.compile(clouds.recipes.includes(value) ? value :
    JSON.parse(fs.readFileSync(path.resolve(value), 'utf8')));
}

function lightningOption() {
  const value = opt.lightning;
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  return lightningOverride ??= require('../src/lightning.js').compile(
    JSON.parse(fs.readFileSync(path.resolve(value), 'utf8')));
}

function precipitationOption() {
  const value = opt['world-precipitation'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  return precipitationOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

function rainImpactOption() {
  const value = opt['rain-impacts'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  return rainImpactOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

function onOffOption(flag) {
  const value = opt[flag];
  if (value === undefined) return undefined;
  if (value === true || value === 'on') return true;
  if (value === 'off') return false;
  die('--' + flag + ' expects on or off');
}

function horizonOption() {
  const value = opt['horizon-bands'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  return horizonOverride ??= require('./horizon-bands.js').readHorizonBands(value, shot?.dependency);
}

function silhouetteOption() {
  const value = opt['silhouette-protection'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  return silhouetteOverride ??= JSON.parse(fs.readFileSync(path.resolve(value),'utf8'));
}

let focusTrackOverride;
function focusTrackOption() {
  const value = opt['focus-track'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (typeof value !== 'string') die('--focus-track expects a JSON file or off');
  return focusTrackOverride ??= JSON.parse(fs.readFileSync(path.resolve(value),'utf8'));
}

function artDirectionOption() {
  const value = opt['art-direction'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (value === 'on' || value === true) return true;
  if (/\.json$/i.test(value)) return artDirectionOverride ??= JSON.parse(fs.readFileSync(path.resolve(value),'utf8'));
  return value;
}

function stabilityOption() {
  const value = opt.stable;
  if (value === 'off') return false;
  const snap = onOffOption('snap');
  if (value === undefined && snap === undefined && opt['dither-space'] === undefined &&
      opt['dither-spacing'] === undefined && opt['dither-origin'] === undefined && opt.resolve === undefined) return;
  const fromFile = value !== undefined && value !== true && value !== 'on';
  const base = fromFile ? (stableOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'))) :
    value === 'on' || value === true ? {snap:true} : {};
  if (!base || typeof base !== 'object' || Array.isArray(base)) throw new TypeError('Stable settings file needs an object');
  return {
    ...base,
    ...(snap !== undefined && {snap}),
    ...(opt['dither-space'] !== undefined && {dither:opt['dither-space']}),
    ...(opt['dither-spacing'] !== undefined && {spacing:num('dither-spacing')}),
    ...(opt['dither-origin'] !== undefined && {origin:list('dither-origin')}),
    ...(opt.resolve !== undefined && {resolve:opt.resolve})
  };
}

function clipCamera(world) {
  if (opt['camera-pan'] === undefined && opt['camera-orbit'] === undefined) return null;
  const shift = list('camera-pan',[0,0,0]), start = list('target',world.cam.target);
  const yaw = num('yaw',world.cam.yaw), degrees = num('camera-orbit',0);
  if (opt['camera-orbit'] === true || ![shift,start].every(v=>v.length===3 && v.every(Number.isFinite)) ||
      !Number.isFinite(yaw) || !Number.isFinite(degrees))
    throw new TypeError('Use --camera-pan x,y,z and --camera-orbit degrees');
  return phase => ({
    target: start.map((n,i)=>n+shift[i]*phase),
    yaw: yaw+phase*degrees*Math.PI/180
  });
}

function skyOptions() {
  const options = {
    skyEnvironment: opt['sky-environment'] === 'off' ? false : opt['sky-environment'] === undefined ? undefined :
      (skyOverride ??= require('../src/sky-environment.js').compile(
        JSON.parse(fs.readFileSync(path.resolve(opt['sky-environment']), 'utf8')))),
    skyTime: num('sky-time'),
    skyProfiles: opt['sky-profile'] === undefined ? undefined : (skyProfiles ??= skyProfileOverrides(opt['sky-profile']))
  };
  shot?.profiles(options.skyProfiles);
  return options;
}

let stableDetailOverride;
function stableDetailOption() {
  const value = opt['stable-detail'];
  if (value === undefined) return undefined;
  if (value === true || value === 'on') return true;
  if (value === 'off') return false;
  return stableDetailOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

let stagingOverride;
function cameraOptions() {
  const cameraShot = opt['camera-shot'];
  const cameraOffset = opt['camera-orbit-offset'];
  let cameraOrbitOffset;
  if (cameraOffset !== undefined) {
    const degrees = list('camera-orbit-offset');
    if (typeof cameraOffset !== 'string' || cameraOffset.split(',').some(part => !part.trim()) ||
        degrees.length !== 2 || !degrees.every(Number.isFinite)) die('--camera-orbit-offset needs yaw,pitch in degrees');
    cameraOrbitOffset = degrees.map(n => n * Math.PI / 180);
  }
  if (cameraShot !== undefined && !lib().KIT.world.data.id(cameraShot)) die('--camera-shot needs a shot ID');
  const staging = opt['camera-staging'];
  if (staging !== undefined && typeof staging !== 'string') die('--camera-staging needs a JSON file, on or off');
  const cameraStaging = staging === 'off' ? false : staging === 'on' ? true : staging === undefined ? undefined :
    (stagingOverride ??= JSON.parse(fs.readFileSync(path.resolve(staging), 'utf8')));
  if (opt['focal-length'] === true || opt['sensor-height'] === true) die('Lens options need a value in millimeters');
  const composition=opt.composition===undefined?undefined:String(opt.composition).split(',').map(Number);
  if(composition!==undefined) {try{lib().CameraLens.composition(composition);}catch(error){die('--composition needs two normalized numbers, e.g. 0.33,0.5');}}
  return { cameraImpulseTime:num('camera-impulse-time'), fov:num('fov'), focusDistance:num('focus-distance'), composition, cameraShot, cameraOrbitOffset, ortho: onOffOption('ortho'), cameraStaging, cameraGuides: onOffOption('camera-guides'),
    focalLength: num('focal-length'), sensorHeight: num('sensor-height'), depthOfField: onOffOption('depth-of-field') };
}

let sdfAssistOverride;
function sdfAssistOption() {
  const value = opt['sdf-assist'];
  if (value === undefined) return undefined;
  if (value === true || value === 'on') return true;
  if (value === 'off') return false;
  if (value === 'posed') return {posed:true};
  return sdfAssistOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

const renderAssetOverrides=new Map();
function renderAssetOption(flag) {
  const value=opt[flag];
  if (value===undefined) return undefined;
  if (value==='off') return false;
  if (typeof value!=='string') die('--'+flag+' needs a JSON file or off');
  const file=path.resolve(value);
  if (!renderAssetOverrides.has(file)) {
    shot?.dependency(file);
    renderAssetOverrides.set(file,JSON.parse(fs.readFileSync(file,'utf8')));
  }
  return renderAssetOverrides.get(file);
}

let colorClustersOverride;
function colorClustersOption() {
  const value = opt['color-clusters'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (typeof value !== 'string') die('--color-clusters needs a JSON file or off');
  return colorClustersOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}
let protectedPixelsOverride;
function protectedPixelsOption() {
  const value = opt['protected-pixels'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (value === 'on' || value === true) return true;
  return protectedPixelsOverride ??= JSON.parse(fs.readFileSync(path.resolve(value),'utf8'));
}
let surfaceHistoryOverride;
function surfaceHistoryOption() {
  const value = opt['surface-history'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (value === 'on' || value === true) return true;
  return surfaceHistoryOverride ??= JSON.parse(fs.readFileSync(path.resolve(value),'utf8'));
}
let coverageFilterOverride;
function coverageFilterOption() {
  const value = opt['coverage-filter'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (value === 'on' || value === true) return true;
  return coverageFilterOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}
let edgeFilterOverride;
function edgeFilterOption() {
  const value = opt['edge-filter'];
  if (value === undefined) return undefined;
  if (value === true || value === 'on') return true;
  if (value === 'off') return false;
  return edgeFilterOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

let curveWidthOverride;
function curveWidthOption() {
  const value = opt['curve-width'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (typeof value !== 'string') die('--curve-width needs a JSON file or off');
  return curveWidthOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

function curveSubdivisionOption() {
  const value = opt['curve-subdivision'];
  if (value === undefined) return;
  if (value === 'on') return true;
  if (value === 'off') return false;
  const pixels = Number(value);
  if (typeof value !== 'string' || !Number.isFinite(pixels) || pixels <= 0 || pixels > 4)
    die('--curve-subdivision needs on, off, or an art-pixel budget in (0, 4]');
  return { pixels };
}

let curveQualityOverride;
function curveQualityOption() {
  const value = opt['curve-quality'];
  if (value === undefined) return;
  if (value === 'off') return false;
  if (typeof value !== 'string') die('--curve-quality needs a JSON file or off');
  return curveQualityOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

let selectiveTransparencyOverride;
function selectiveTransparencyOption() {
  const value=opt['transparency-settings'];
  if(value===undefined)return undefined;
  if(typeof value!=='string')die('--transparency-settings needs a JSON filename');
  return selectiveTransparencyOverride ??= JSON.parse(fs.readFileSync(path.resolve(value),'utf8'));
}

let translucentSilhouettesOverride;
function translucentSilhouettesOption() {
  const value = opt['translucent-silhouettes'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (typeof value !== 'string') die('--translucent-silhouettes needs a JSON file or off');
  return translucentSilhouettesOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

let motionalCoverageOverride;
function motionalCoverageOption() {
  const value = opt['motional-coverage'];
  if (value === undefined) return undefined;
  if (value === true || value === 'on') return true;
  if (value === 'off') return false;
  if (typeof value !== 'string') die('--motional-coverage needs on, off or a JSON file');
  return motionalCoverageOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

let inkOverride;
function inkOption() {
  const value = opt.ink;
  if (value === undefined) return undefined;
  if (value === true || value === 'on') return true;
  if (value === 'off') return false;
  return inkOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

let inkShotOverride;
function inkShotOption() {
  const value = opt['ink-shot'];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') die('--ink-shot needs a JSON file');
  return inkShotOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

function cutawayOption() {
  if (opt.cutaway === 'off') return false;
  if (opt.cutaway === undefined) return undefined;
  if (typeof opt.cutaway !== 'string') die('--cutaway needs a JSON file or off');
  return cutawayOverride ??= JSON.parse(fs.readFileSync(path.resolve(opt.cutaway), 'utf8'));
}

function compositeOption() {
  if (opt.composite === 'off') return false;
  if (opt.composite === undefined) return undefined;
  if (typeof opt.composite !== 'string') die('--composite needs a JSON file or off');
  return compositeOverride ??= JSON.parse(fs.readFileSync(path.resolve(opt.composite), 'utf8'));
}

let contactShadowsOverride;
function contactShadowsOption() {
  const value = opt['contact-shadows'];
  if (value === undefined) return undefined;
  if (value === true || value === 'on') return true;
  if (value === 'off') return false;
  return contactShadowsOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
}

let areaLightsOverride;
function areaLightsOption() {
  const value = opt['area-lights'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  areaLightsOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
  if (!Array.isArray(areaLightsOverride)) die('--area-lights settings file needs an emitter array');
  return areaLightsOverride;
}

let shotLightingOverride;
function shotLightingOption() {
  const value = opt['shot-lighting'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  shotLightingOverride ??= JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
  require('../src/shot-lighting.js').prepare(shotLightingOverride);
  return shotLightingOverride;
}

let bounceProbesOverride;
function bounceProbesOption() {
  const value = opt['bounce-probes'];
  if (value === undefined) return undefined;
  if (value === 'off') return false;
  if (value === true || value === 'on') return true;
  const file = path.resolve(value);
  shot?.dependency(file);
  return bounceProbesOverride ??= JSON.parse(fs.readFileSync(file, 'utf8'));
}

let artRulesOverride;
function artRulesOption() {
  if (artRulesOverride) return artRulesOverride;
  const document = renderAssetOption('art-rules');
  if (!document) return document;
  const report = require('./pixel-art.js').artRulesReport(document,{ frame:opt['art-frame'],shot:opt['art-shot'] });
  if (!report.definition) die('--art-rules needs a version 2 pixel document with artRules');
  return artRulesOverride = report.scene;
}

const view = extra =>
  Object.assign(
    {
      yaw: opt.yaw === undefined ? undefined : +opt.yaw,
      pitch: opt.pitch === undefined ? undefined : +opt.pitch,
      zoom: num('zoom', 1),
      target: opt.target ? list('target') : undefined,
      w: num('w', 900),
      h: num('h', 620),
      px: artPixelSize,
      stable: stabilityOption(),
      stableDetail: stableDetailOption(),
      edgeFilter: edgeFilterOption(),
      assetArtRules: artRulesOption(),
      coverageFilter: coverageFilterOption(),
      surfaceHistory: surfaceHistoryOption(),
      protectedPixels: protectedPixelsOption(),
      motionalCoverage: motionalCoverageOption(),
      colorClusters: colorClustersOption(),
      boundaryCels: onOffOption('boundary-cels') === false ? false : undefined,
      artDirection: artDirectionOption(),
      silhouetteProtection: silhouetteOption(),
      focusTrack: focusTrackOption(),
      horizonBands: horizonOption(),
      effectPalettes: effectPalettesOption(),
      artEffects: opt.effects === 'off' ? false : opt.effects,
      emissiveFinishes: onOffOption('emissive-finishes') === false ? false : undefined,
      shoreFoam: onOffOption('shore-foam') === false ? false : undefined,
      highlightCels: onOffOption('highlight-cels') === false ? false : undefined,
      ink: inkOption(),
      inkShot: inkShotOption(),
      tone: opt.tone === 'off' ? false : opt.tone,
      paletteRemap: opt['palette-remap'] === 'off' ? false : undefined,
      colorCurves: opt['color-curves'] === 'off' ? false : undefined,
      colorLut: opt.lut === undefined ? undefined : (lutOverride ??= require('./lut.js').override(opt.lut)),
      colorStack: opt['color-stack'] === undefined ? undefined :
        (stackOverride ??= require('./color-stack.js').override(opt['color-stack'])),
      paletteConstraints: opt['palette-constraints'] === undefined ? undefined :
        (constraintsOverride ??= require('./palette-constraints.js').override(opt['palette-constraints'])),
      coverageAware: opt['coverage-aware'] === undefined ? undefined : opt['coverage-aware'] !== 'off',
      lookMasks: opt['look-masks'] === 'off' ? false : undefined,
      ignoreLookGrade: opt.look === 'off',
      strictContract: onOffOption('strict-contract'),
      stepAnimation: onOffOption('step-animation'),
      shutter: shutterOption(),
      raw: opt.raw ? true : undefined,
      paintCorrections: opt['paint-corrections'] !== 'off',
      colored: !!opt.colored,
      splatOrder: opt['splat-order'],
      selectiveTransparency: selectiveTransparencyOption(),
      splatCoverage: opt['splat-coverage'],
      translucentSilhouettes: translucentSilhouettesOption(),
      gaussianFilter: opt['gaussian-footprint'] === undefined && opt['gaussian-projection'] === undefined &&
          opt['gaussian-variance'] === undefined ? undefined : {
        footprint: opt['gaussian-footprint'], projection: opt['gaussian-projection'],
        variance: num('gaussian-variance', opt['gaussian-footprint'] === 'pixel-area' ? 0 : .3)
      },
      splatFootprints: onOffOption('splat-footprints'),
      curveSplats: onOffOption('curve-splats'),
      curveMode: opt['curve-mode'],
      curveLod: onOffOption('curve-lod'),
      curveSubdivision: curveSubdivisionOption(),
      curveWidth: curveWidthOption(),
      curveQuality: curveQualityOption(),
      paletteSampling: onOffOption('palette-sampling'),
      brushwork: onOffOption('brushwork'),
      shadowBandPaint: onOffOption('shadow-band-paint'),
      diffuseRamps: onOffOption('diffuse-ramps'),
      shadeNormals: onOffOption('shade-normals'),
      renderGrid: opt['render-grid'] === 'off' ? false : opt['render-grid'] === undefined ? undefined :
        { mode: opt['render-grid'], size: num('grid-size', 8), angle: num('grid-angle', 0),
          aspect: num('grid-aspect', 1), gap: num('grid-gap', 0), origin: list('grid-origin', [0, 0]) },
      sdfAssist: sdfAssistOption(),
      multiprojection: renderAssetOption('multiprojection'),
      tracedLighting: renderAssetOption('traced-lighting'),
      splatFit: renderAssetOption('splat-fit'),
      scanPaint: renderAssetOption('scan-paint'),
      shotCorrections: renderAssetOption('shot-corrections'),
      stableTransparency: opt['stable-transparency'] === 'blend' ? { mode: 'blend' } : onOffOption('stable-transparency'),
      fragmentBudget: num('fragment-budget'),
      inspection: opt.inspection === 'off' ? false : opt.inspection === undefined ? undefined :
        (inspectionOverride ??= JSON.parse(fs.readFileSync(path.resolve(opt.inspection), 'utf8'))),
      inspectionFocus: opt['inspection-focus'],
      composite: compositeOption(),
      cutaway: cutawayOption(),
      renderGraph: opt['render-graph'] === 'off' ? false : opt['render-graph'] === undefined ? undefined :
        (renderGraphOverride ??= JSON.parse(fs.readFileSync(path.resolve(opt['render-graph']), 'utf8'))),
      reconstruction: opt.reconstruction === 'off' ? false : opt.reconstruction === undefined ? undefined :
        (reconstructionOverride ??= JSON.parse(fs.readFileSync(path.resolve(opt.reconstruction), 'utf8'))),
      afterimages: opt.afterimages === 'off' ? false : opt.afterimages === undefined ? undefined :
        (afterimagesOverride ??= JSON.parse(fs.readFileSync(path.resolve(opt.afterimages), 'utf8'))),
      fine: !!opt.fine,
      clean: !!opt.clean,
      ...cameraOptions(),
      surface: opt.surface === 'off' ? false : undefined,
      pbrMaterials: renderAssetOption('pbr-materials'),
      pbrShadows: onOffOption('pbr-shadows'),
      pbrSpecularSampling: onOffOption('pbr-specular-sampling'),
      facingColors: onOffOption('facing-colors'),
      directionalColors: onOffOption('directional-colors'),
      water: opt.water === 'off' ? false : undefined,
      reflections: opt.reflections === 'off' ? false : undefined,
      reflectionDetail: onOffOption('reflection-detail'),
      passQuality: passQualityOption(),
      jointPriority: jointPriorityOption(),
      reflectionProbes: onOffOption('reflection-probes'),
      reflectionProxies: onOffOption('reflection-proxies'),
      transmission: onOffOption('transmission'),
      surfaceDetailKits: onOffOption('surface-detail-kits'),
      skyReflections: opt['sky-reflections'],
      ...skyOptions(),
      celestialTracks: celestialOption(),
      cloudField: cloudFieldOption(),
      cloudRepresentation: opt['cloud-representation'],
      cloudSelfShadows: onOffOption('cloud-self-shadows'),
      cloudShadows: cloudShadowOption(),
      weatherBinding: weatherOption(),
      retainedWeather: onOffOption('retained-weather'),
      weatherFronts: onOffOption('weather-fronts'),
      weatherTracks: onOffOption('weather-tracks'),
      windField: windFieldOption(),
      lightning: lightningOption(),
      sceneExposure: sceneExposureOption(),
      precipitation: precipitationOption(),
      rainImpacts: rainImpactOption(),
      skyTransitions: skyTransitionsOption(),
      liveSun: liveSunOption(),
      areaLights: areaLightsOption(),
      cutoutShadows: onOffOption('cutout-shadows'),
      shadowShells: onOffOption('shadow-shells'),
      shotLighting: shotLightingOption(),
      bounceProbes: bounceProbesOption(),
      dynamicBounce: onOffOption('dynamic-bounce'),
      relighting: relightingOption(),
      shadowArt: shadowArtOption(),
      contactShadows: contactShadowsOption(),
      atmosphere: opt.atmosphere === 'off' ? false : undefined,
      shapedAtmosphere: shapedAtmosphereOption(),
      atmosphereDepthBands: depthBandsOption(),
      volumeCutouts: volumeCutoutsOption(),
      splatFields: splatFieldsOption(),
      atmosphereEmitters: atmosphereEmittersOption(),
      spriteAtlases: spriteAtlasOption(),
      scalePreviews: onOffOption('scale-previews'),
      reliefLOD: opt['relief-lod']==='off' ? false : opt['relief-lod'],
      reliefApproval: renderAssetOption('relief-approval'),
      spriteAtlasMode: opt['sprite-atlas-mode'],
      impostorBlend:require('../src/atlas-sprites.js').viewBlend(opt['impostor-blend']),
      meshes: onOffOption('meshes'),
      brickMeshes: onOffOption('brick-meshes'),
      splatDepthProxies: onOffOption('splat-depth-proxies'),
      surfaceDecals: onOffOption('surface-decals'),
      semanticMipmaps: onOffOption('semantic-mipmaps'),
      scanAppearance: num('scan-appearance'),
      scanDaylight: onOffOption('scan-daylight'),
      simulationMaterialLayers:onOffOption('simulation-material-layers'),
      splatProxyTolerance: num('splat-proxy-tolerance'),
      spriteReconstruction: opt['sprite-reconstruction'],
      protectedLOD: renderAssetOption('protected-lod'),
      aerialPerspective: aerialOption(),
      volumeLocalLights: onOffOption('volume-local-lights'),
      volumeLocalShadows: onOffOption('volume-local-shadows'),
      volumeQuality: opt['volume-scale'] || opt['volume-steps'] || opt['volume-jitter'] ||
        opt['volume-reconstruction'] || opt['volume-composition'] || opt['volume-stochastic'] !== undefined ||
        opt['volume-stochastic-history'] !== undefined ? {
        ...(opt['volume-scale'] && { scale: num('volume-scale') }),
        ...(opt['volume-steps'] && { steps: num('volume-steps') }),
        ...(opt['volume-jitter'] && { jitter: opt['volume-jitter'] }),
        ...(opt['volume-reconstruction'] && { reconstruction: opt['volume-reconstruction'] }),
        ...(opt['volume-composition'] && { composition:opt['volume-composition'] }),
        ...(opt['volume-stochastic'] !== undefined && { stochastic: num('volume-stochastic') }),
        ...(opt['volume-stochastic-history'] !== undefined && { stochasticHistory: num('volume-stochastic-history') })
      } : undefined,
      edges: opt.edges === 'off' ? false : undefined
    },
    extra,
    shotRender
  );
const save = (name, img, alpha) => {
  const f = outputFile(name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  PNG.write(f, img.w, img.h, img.rgb, alpha);
  console.log('wrote', f, img.w + 'x' + img.h);
  return f;
};
const asciiFrame = (image, world) => lib().KIT.ascii.draw(image, {
  set: opt.text === true ? 'ascii' : opt.text,
  g: num('tg', 2),
  px: opt.px1 ? 1 : image.px,
  colour: opt.tcolour || 'scene',
  pal: image.palette || world.pal
});
const displayFrame = (image, world) => opt.text ? asciiFrame(image, world) : R.upscale(image, opt.px1 ? 1 : image.px);
function buildPreview(id = pos[0], options) {
  const Preview = require('./look-preview.js');
  const assemble = () => build(id, undefined, options);
  const world = opt.look !== undefined && opt.look !== 'off' ? Preview.withAlbedo(assemble) : assemble();
  return Preview.override(world, opt, lib());
}
const previewPasses = () => require('./look-preview.js').preview(opt);
function outputFinish() {
  const paletteFile = opt['output-palette'], gradeFile = opt['output-grade'];
  if (paletteFile === undefined && gradeFile === undefined) return image => image;
  if (opt.text || [paletteFile, gradeFile].some(file => file !== undefined && typeof file !== 'string'))
    die('Use --output-grade stack.json and --output-palette policy.json on raster renders or clips');
  const palette = paletteFile && require('./sequence-palette.js').prepareOutputPalette(JSON.parse(fs.readFileSync(path.resolve(paletteFile), 'utf8')));
  const grade = gradeFile && require('./output-grade.js').prepareOutputGrade(require('./color-stack.js').override(gradeFile));
  return image => {
    const graded = grade ? grade.apply(image) : image;
    return palette ? palette(graded) : graded;
  };
}
const reviewSidecars = diagnostics => [...(diagnostics?.suffixes ?? []), ...(opt.text ? ['.txt'] : [])];
const textSidecar = file => file.replace(/\.(?:a?png)$/i, '') + '.txt';
function sceneEmbedConfig() {
  if (opt['embed-config'] === undefined) return;
  if (typeof opt['embed-config'] !== 'string') throw new TypeError('--embed-config needs a JSON filename');
  return JSON.parse(fs.readFileSync(path.resolve(opt['embed-config']), 'utf8'));
}
function sequenceHistory() {
  return R.sequenceHistory(lib().KIT);
}
function priorArtReference(world, time, capture) {
  const previous = num('previous');
  if (!Number.isFinite(time) || opt.t === true) die('--t needs a time in seconds');
  if (previous === undefined) return;
  if (opt.previous === true || !Number.isFinite(previous) || previous >= time)
    die('--previous needs a time earlier than --t');
  pose(world, previous);
  return R.render(world, view({ t: previous, ...capture })).motionReference;
}
function feedbackReplay(world, start, frame) {
  const api = lib().KIT.renderGraph;
  const graph = frame.renderGraph ?? world.look?.renderGraph;
  const definition = graph?.snapshot?.() ?? graph;
  const cuts = opt['feedback-cuts'];
  if (opt['feedback-fps'] === undefined && cuts === undefined &&
      !definition?.passes?.some(pass => ['feedback', 'frameAge', 'motionSmear', 'frameBank'].includes(pass.type))) return null;
  if (opt['feedback-fps'] === true) die('--feedback-fps needs a rate in (0, 240]');
  if (cuts !== undefined && (typeof cuts !== 'string' && typeof cuts !== 'number' ||
      String(cuts).split(',').some(cut => !cut.trim())))
    die('--feedback-cuts needs a comma-separated list of scene times');
  return api.replay({ fps: num('feedback-fps', 24), start: Math.min(0, start),
    cuts: cuts === undefined ? [] : String(cuts).split(',').map(Number) });
}

const times = () =>
  opt.t !== undefined
    ? list('t')
    : (n =>
        Array.from(
          { length: n },
          (_, i) => +(num('from', 0) + ((num('to', 6) - num('from', 0)) * i) / Math.max(1, n - 1)).toFixed(3)
        ))(num('n', 12));
function die(m) {
  console.error(m);
  process.exit(1);
}
const worldCLI = () => require('./world.js')({kit:lib(),build,pose,dataScene,opt,renderOptions:view,sequenceHistory,inkOption,inkShotOption,atmosphereEmittersOption,depthBandsOption,effectPalettesOption,stabilityOption,artDirectionOption,silhouetteOption,horizonOption,skyTransitionsOption,
  weatherTracksOption:() => onOffOption('weather-tracks'),skyOptions,cameraOptions,compositeOption,colorClustersOption,shot,shotReplay,shotRender});
const worldCommands = new Set(['inspect','probe','trace','field','data-inputs','scene','sim']);
const CMD = {
  async 'show-bridge'() {
    const dmxHost = opt['dmx-host'], protocol = opt['dmx-protocol'] ?? 'artnet', oscHost = opt['osc-host'];
    if (pos.length || !Object.keys(opt).every(name => [
      'port', 'osc-in', 'input-host', 'art-timecode-in', 'dmx-host', 'dmx-protocol', 'dmx-port', 'universe', 'osc-host', 'osc-port'
    ].includes(name)) || Object.values(opt).some(value => value === true))
      die('Usage: ink-studio show-bridge [--port 8181] [--dmx-host IP] [--dmx-protocol artnet|sacn]');
    const bridge = await require('./show-bridge.js').createShowBridge({
      port: num('port', 8181), oscInput: num('osc-in', 9002), inputHost: opt['input-host'],
      artTimecodeInput: num('art-timecode-in'),
      dmx: dmxHost && { host: dmxHost, protocol, universe: num('universe', protocol === 'artnet' ? 0 : 1), port: num('dmx-port') },
      oscOutput: oscHost && { host: oscHost, port: num('osc-port', 9000) }
    });
    console.log('Ink Show Control ' + bridge.url);
    console.log('OSC input UDP ' + bridge.oscPort + (bridge.artTimecodePort ? ' · ArtTimeCode UDP ' + bridge.artTimecodePort : ''));
    if (dmxHost) console.log('Stage output configured and disarmed');
    const stop = () => { void bridge.close().catch(error => { console.error(error.message); process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  },
  help() {
    const lines = [
        'ink-studio <command> <diorama id | lab/file.js> [options]',
        '',
        '  help [--json]   list commands and shared options',
        '  paint mix|ramp|table|swatches <file.json> [--out file.json]   mix pigments or bake colors',
        '  hierarchy <graph.json> [--node id] [--parent id|world] [--out file.json]   inspect or reparent live scene nodes',
        '  curve <family-or-splines.json> [--spline ID] [--station n] [--distance n] [--text INK] [--out file.json]   sample a curve',
        '  cable-route plan <cable.json> --graph <scene-graph.json> [--out route.json] [--strict on]   fit and check a socket cable',
        '  cable-route review <scene> <views.json> --out directory [--strict on]   measure visible cable gaps on approved native grids',
        '  curve topology inspect <splines.json> [--out file.json]   describe retained control points, segments and attachments',
        '  curve topology edit <splines.json> <operations.json> [--out file.json] [--report file.json]   preview and commit spline edits',
        '  curve bend <splines.json> <bend.json> --at seconds [--out file.json] [--report file.json]   pose a retained spline and its attachments',
        '  surface inspect <patch.json> [--out file.json]   report rational surface knots, trims and revision',
        '  surface edit <patch.json> <request.json> [--out file.json] [--report file.json]   edit rational controls and trim loops',
        '  surface sample <patch.json> <uv-pairs.json> [--out file.json]   query positions, derivatives and trim membership',
        '  surface mesh <patch.json> [--resolution N] [--out file.json] [--report file.json]   tessellate a trimmed rational surface',
        '  attributes init <geometry.json> <request.json> [--out file.json]   initialize a named attribute asset for a geometry domain',
        '  attributes inspect <asset.json> [selection.json] [--out file.json]   report attribute ranges, labels and selected values',
        '  attributes edit <asset.json> <request.json> [--out file.json] [--report file.json]   edit typed values or channel metadata by name and ID',
        '  volume inspect <volume.json> [--out file.json]   report sparse field ranges, bounds and storage',
        '  volume sample <volume.json> <request.json> [--out file.json]   sample named fields at world positions',
        '  volume pack <dense.json> [--max-cells N] [--out file.json] [--report file.json]   pack dense field buffers as sparse bricks',
        '  volume combine <left.json> <right.json> <request.json> [--out file.json] [--report file.json]   combine aligned fields over active sites',
        '  volume resample <volume.json> <request.json> [--out file.json] [--report file.json]   regrid selected fields within a cell budget',
        '  volume export <volume.json> <request.json> [--out file.json] [--report file.json]   export sparse, dense, slice or isosurface data',
        '  terrain-set inspect <recipe.json> [--out file.json]   report terrain inputs, route controls and revision',
        '  terrain-set edit <recipe.json> <request.json> [--out recipe.json] [--report file.json]   edit routes, masks and instance replacements',
        '  terrain-set bake <recipe.json> --out directory   stitch and erode tiles, build populations, and publish chunk receipts',
        '  terrain-set stream <manifest.json> <views.json> [--out file.json]   load verified chunks under a byte budget and select instance LODs',
        '  ornament <pattern.json> [--format pigment|relief|tiles] [--out file]   export a wallpaper or frieze pattern',
        '  palette plot <plot.json> [--space rgb|oklab] [--orbit degrees] [--format png|data]   render a palette in 3D',
        '  palette extract <reference.png> [--size 32] [--alpha visible|opaque|all] [--out report.json]',
        '  palette usage <scene> [--select JSON] [--rare-pixels 3] [--rare-share .001] [--out report.json]',
        '  palette pairs <palette.json> [--sort distance|lightness] [--limit 12] [--scale 16] [--out directory]',
        '  palette ramp-review [ramp.json] [--scene scene --role name] [--pixels JSON] [--out report.json]',
        '  palette distributions <reference.png> [--scene scene | --render frame.png] [--out directory]',
        '  palette error <scene> [--threshold .06] [--heatmap-max .20] [--region-limit 20] [--out directory]',
        '  palette inspect <scene> --at x,y [--out report.json]   explain the palette choice at one art pixel',
        '  effect-recipe search [words] [--input kind-or-id] [--renderer webgl2,headless] [--json]  find runnable effect recipes',
        '  effect-recipe open <id|file.json> [--out example.json]  copy an editable recipe',
        '  effect-recipe render <id|file.json> [--inputs edits.json] [--sample index] --out frame.png  export a recipe frame',
        '  effect-recipe check [id|file.json] [--chrome executable] [--out report.json]  compare WebGL preview with PNG export',
        '  effect impacts <scene> [--t seconds] [--out report.json]   read particle impacts and receiver materials',
        '  effect transfers <scene> [--t seconds] [--out report.json]   read material pickup and deposit events',
        '  effect inspect <scene> --at x,y [--t seconds] [--out report.json]   trace a rendered pixel to its material response and contact',
        '  palette fit <fit.json> [--format png|data] [--tile]   fit two approved swatches and preview at native size',
        '  palette dither-review <fit.json> [--out directory]   compare approved pairs and flag strong texture',
        '  palette shimmer <scene> [--from 0 --to 3 --fps 12] [--camera-pan x,y,z --camera-orbit degrees] [--include-view] [--animate] [--out directory]',
        '  palette readability <scene> [--select JSON | --plan file.json] [--directions N --times t1,t2] [--out directory]',
        '  palette darks <scene> [--plan file.json] [--directions N --times t1,t2] [--out directory]',
        '  palette weather <scene> [--plan file.json | --select JSON --times t1,t2] [--out directory]',
        '  palette stages <scene> [--select JSON] [--allowed JSON] [--out directory]   review paint, lighting, grade and resolve',
        '  palette compare <scene|checkpoint> <palettes.json> [--out directory]   apply alternatives to one captured shot',
        '  palette sequence <plan.json> [--out directory]   allocate one pinned palette across multiple shots',
        '  palette cvd-repair <scene> <plan.json> [--out directory]   repair weak subject/background swatches',
        '  render/clip output: --output-palette policy.json   resolve the final raster to a shared palette',
        '  render/clip output: --output-grade stack.json   grade the final raster before output palette resolve',
        '  palette save-look <approved.json> [--pack pack.json] [--out pack.json]   save approved palette findings as a look',
        '  palette check <scene> <plan.json> [--out directory]   export a PNG board and check palette assertions',
        '  palette chart <chart.json> [--type chart] [--format png|data]   export an indexed swatch, bar or pair chart',
        '  palette lighting <source-or-draft.json> [--approve] [--out file.json]   suggest or save named lighting ramps',
        '  palette field <field.json> [--t seconds] [--w width --h height] [--format png|data]   render a palette field or report grayscale bands',
        '  palette <recipe.json> [--t seconds] [--out palette.json]   sample palette recipes, paths and animation',
        '  inspect <scene|run>         discover fields, actions, ports and entities',
        '  environment inspect <scene|run> --at x,y,z [--t seconds] [--out report.json]   explain sky and local weather',
        '  environment aesthetics <pack-or-bundle.json> [query] [--json]   discover named aesthetics',
        '  probe <scene|run> --field name [--at x,y,z | --entity id] [--explain]  sample world state',
        '  probe <scene|run> --field world/spatial-batch --spec queries.json   proximity, occupancy and sockets',
        '  inspect|validate|probe <scene|run> --select JSON   inspect, check, or sample a look target',
        '  probe <scene|run> --field look/sample [--select JSON | --entity ID] [--at x,y,z]   explain a baked splat',
        '  trace <scene|run> <name>    trace a route, signal or other exposed query',
        '    trace <scene|run> world/cause [--args JSON | --beat ID]   follow recorded decisions, inputs and events',
        '  beat <beat-id> <report.json|watch.ndjson> [...] [--out file.json]   find the same event across inspection reports',
        '    sim render <run|checkpoint|world> --event-effects <sheet.json> --out frame.png   render committed visual effects',
        '    sim render <run|checkpoint|world> --consequences on|off   show or hide authored persistent visual consequences',
        '    sim render <run|checkpoint> --beat ID --out frame.png   render the recorded event tick',
        '  field <scene|run> <name> --spec file.json [--explain]  export a line, grid or time series',
        '  authoring inspect <scene> [--authoring snapshot.json] [--part id]   inspect retained parts',
        '  authoring preview <scene> <edits.json> [--authoring snapshot.json] [--image preview.png]   stage and validate edits',
        '  authoring apply <scene> <edits.json> [--authoring snapshot.json] --out snapshot.json   save validated edits',
        '  authoring suggest-breakable <scene> --at x,y,z [--radius 1] [--voxel .1] [--ids]   suggest a connected breakable part',
        '  --params JSON --parameter-time SEC   supply shared controls and choose the material bake time for a diorama',
        '  --asset-cache DIR   reuse diorama bake data across CLI invocations',
        '  scene inspect-entities <source> [--place ID]   list promotable objects in a committed frame',
        '  scene promote-entities <source> <selection.json> [--into scene.json] [--place ID] --out new.json   retain editable objects',
        '  scene apply|stamp|remix|capture|upgrade|sync-prefab|history|promote <world> ...  edit or derive a world manifest',
        '    scene upgrade <world|checkpoint> <instance> --to PREFAB [--migration FILE] [--dry-run]',
        '    scene sync-prefab <release.json> <world ...> --out NEW_DIRECTORY | --dry-run',
        '    scene apply <scene> <edits.json> --dry-run   preview edited paths and look targets',
        '  sim run|resume|fork|reset|replay|verify|scrub|take|diff|sweep|render ...  run or compare fixed-tick simulations',
        '    sim live <world|checkpoint|run> --ticks N [--queries queries.json --policy access.json --record run.json]',
        '    sim view <world|checkpoint|run> --policy access.json --view ID [--ticks N --out view.json]   export a scoped frame',
        '    sim fork-compare <world|checkpoint|run> <plan.json> --out directory   capture and compare two verified story branches',
        '    sim search-staging <world|checkpoint|run> <plan.json> --out directory   find and save shortest staging replays',
        '    sim seed-matrix <world> <plan.json> [--out report.json]   compare story outcomes, waiting, blockers, and casts across seeds',
        '    sim run|resume <world|checkpoint|run> [--start-story document/story] [--until-stage document/story/stage]',
        '      [--until-outcome document/story/outcome] [--until-condition condition.json] [--ticks N]   stop at a story breakpoint',
        '    sim run|resume|fork|replay <file> --watch-story document/story[,document/story...]|all   stream story values as NDJSON',
        '      [--watch-values stage,evidence,roles,blockers,choices,changes] [--watch-out file.ndjson]',
        '    sim plan <world|model|checkpoint|recording>  inspect rates, signal crossings, feedback, baked inputs and resource estimates',
        '    sim model validate|inspect|compile <model.json>  check, describe, or lower a versioned simulation model',
        '  solver-network inspect <network.json> [--out report.json]   inspect reusable stages, typed ports and execution order',
        '  solver-network compile <network.json> [--out model.json]   lower authored stages to a native simulation model',
        '  solver-network run <run.json> [--out directory]   checkpoint frame branches and capture fields, particles and contacts',
        '  fracture prepare <plan.json> [--out preparation.json]   fit feature-guided cells, hierarchy and seam constraints',
        '  fracture compile <plan.json> [--out world.json]   compile a portable native failure scene',
        '  fracture run <plan.json> [--out directory]   replay progressive failure and save native handoffs and checkpoints',
        '  material-lab presets [--out presets.json]   list native elastic, grain and constraint profiles',
        '  material-lab compile <plan.json> [--out world.json]   compose soft bodies, grains and contact surfaces',
        '  material-lab run <plan.json> [--out directory]   record nonlinear strain, material pair impulses and work',
        '  liquid3d compile <plan.json> [--out world.json]   lower a volume liquid and spectral ocean to a native world',
        '  liquid3d run <plan.json> [--out directory]   simulate collider-driven 3D flow, spray and foam',
        '  liquid3d surface|ocean|density|particles|secondary <world|checkpoint|recording> [--out file]   extract a native frame',
        '  atmosphere3d compile <plan.json> [--out world.json]   lower a sparse combustion or cloud stage to a native world',
        '  atmosphere3d bake <plan.json> --out directory   cache combustion, condensation and sparse detail frames',
        '  atmosphere3d playback <cache.json> [--tick N|--time S --level base|detail --blend hold|linear --out volume.json]   replay cached fields',
        '  atmosphere3d verify <cache.json> [--out report.json]   verify cache blocks, solver playback and up-resolution',
        '  atmosphere3d refine <volume.json> <settings.json> [--out volume.json --report report.json]   up-res a native atmosphere frame',
        '    sim run|resume|fork <file> [--branch ID]   name the branch in committed events',
        '    sim run <world> --workers N [--profile]   advance eligible systems in deterministic Node worker partitions',
        '    sim run <world> --record file.json [--observations plan.json]   retain reproducible execution evidence',
        '    sim verify <run|fixture|story-run-bundle> [--workers N]   replay and check the recorded evidence',
        '    sim fixture <world|checkpoint|run> --out fixture.json [--from N --ticks N --actions file.json]',
        '      [--event KIND --event-where JSON | --fault] [--minimize]   package a portable replay and event trace',
        '    sim block-play <model> --samples N [--resume checkpoint --checkpoint file]   sample and checkpoint a fast kernel',
        '    sim mass-properties <plan.json> [--asset-pack pack.json --out report.json]   measure physical shape and material properties',
        '    sim remap <plan.json> [--out report.json]   conservatively transfer extensive state across discretizations',
        '    sim discretize <plan.json> [--out compiled.json]   compile solver cells, face geometry, and boundary regions',
        '    sim domain <domain.json> [--world world.json --section tube/index]   assemble or trace sectioned tubes at named sockets',
        '    sim reduce <plan.json> [--out asset.json]   bake reduced geometry, response taps, or resonant modes',
        '    sim integrate <plan.json> [--out trace.json]   integrate creator-authored state and locate substep events',
        '    sim grid-ops <plan.json> [--out report.json]   apply finite-volume operators to a compiled grid, chart, or mesh',
        '    sim diagnose <plan.json> [--out report.json --fail-on warning|error]   locate stability and conservation issues',
        '    sim measure <run.json> [--out report.json]   named simulation measurements and CI assertions',
        '    sim review <recipe.json> --out directory [--require-match]   matched audio, traces, plots, cutaways and first divergence',
        '    sim budget <plan.json> [--out report.json --require-budget]   measure simulation and story performance against limits',
        '    sim reference [experiment] [--suite suite.json --out report.json]   run the shipped physics benchmarks',
        '    sim sensors <run.json> [--out report.json --wav microphones.wav]   record calibrated virtual sensors',
        '    sim physical-audio <run.json> [--out report.json --stems directory]   route simulation signals into aligned WAV stems',
        '    sim sound-controls <run.json|controls.json> [--out controls.json] [--at seconds | --sample index]   map and inspect sound automation',
        '    sim controller <run.json> [--out trace.json]   replay target following, hysteresis, or PID',
        '    sim fit-targets <plan.json> [--out report.json --require-tolerance]   fit bounded controls to measured targets',
        '    sim fit-parameters <run.json> [--out report.json --require-tolerance]   fit native runs to weighted reference data',
        '    sim input-compile <plan.json> [--out score.json]   compile text, IPA, MIDI, recordings, and cues',
        '    sim input-edit <score.json> <edits.json> [--out score.json]   edit events and rebuild curves',
        '    sim input-export <score.json> [bindings.json] --kind recording|events|gesture   use editable input scores',
        '    sim gesture-score <score.json> [--t seconds | --tick N | --from-tick N --to-tick N --every N]   sample authored and limited targets',
        '    sim boundaries <asset.json> [--t seconds --dt seconds]   inspect reusable boundary and source laws',
        '    sim solve <plan.json> [--out report.json --require-convergence]   solve dense, tridiagonal, sparse, or bracketed scalar systems',
        '    sim network <run.json> [--out trace.json]   simulate a lumped effort/flow network and its sources',
        '    sim waves <run.json> [--out trace.json --wav audition.wav]   render distributed or delay-line pressure and flow',
        '    sim excite <run.json> [--out trace.json --wav force.wav]   render contact impulses, slip, and excitation forces',
        '    sim resonator bake <plan.json> | render <run.json> [--out file.json --wav sound.wav]   bake or audition single or coupled resonant modes',
        '    sim sections <plan.json> [--out report.json]   measure mesh, SDF, or contour sections along a path',
        '    sim model-changes <plan> [--samples N --resume file --checkpoint file]   play prepared parameter ramps and topology swaps',
        '    sim block-check <model> <plan> [--candidate trace.json] [--trace-out file.json]   compare sample block partitions',
        '    --trace-steps [N]   retain actual solver inputs and state for debugging',
        '    sim diff <run|world> [<run|world>] --first [--from N] [--ticks N]   locate the first divergence',
        '    sim run <world> --checkpoint file.json --checkpoint-store DIR   reuse snapshot blocks across checkpoints and runs',
        '    sim scrub <world|checkpoint|run> --ticks N,N [--checkpoint FILE]   seek in the given order',
        '    sim take <world|checkpoint|run> --from N --ticks N --entity ID [--part ID] --out take.json',
        '      --tracks FILE selects capture channels and --every N sets the sampling stride',
        '    sim regions <world|run> --stream ID [--regions IDs | --near X,Y,Z --radius N] [--since snapshot.json]',
        '    sim regions-apply <snapshot.json> <update.json>   reconstruct a scoped snapshot',
        '    sim dependencies <scene|run|driver.js> [--ticks N] [--actions file] [--out report.json]   report spatial rebuilds',
        '    sim sweep <world|run> <cases.json>   use look cases to compare one fixed simulation snapshot',
        '    sim sweep <world|checkpoint|run> <observations.json>   sample scheduled observations across seeds and settings',
        '  compare <scene|run> --looks cases.json [--out sheet.png]   compare look variants on the same view',
        '  compare <scene> --curve-modes --w 160 --h 96 [--t 0 | --from 0 --to 3 --fps 12] [--out directory]',
        '    --comparison side-by-side|swipe|difference   compose exactly two look cases into one image',
        '    --divider 0.5 --swipe-axis x|y --difference-channel luminance|red|green|blue --difference-gain 3',
        '  look inspect <scene|run|look-file> [--renderer headless|webgl]   list bindings, dependencies and targets',
        '  look sample <look-file> [--look pack/look] [--colors JSON | --chart] [--out file.json|chart.png]',
        '  look bake <look-file> [--format auto|palette|lut] [--swatches file] [--size N] [--out bundle.json]',
        '  look parity [--chrome path] [--hardware] [--strict] [--out report.json]   check CPU and WebGL look fixtures',
        '  look profile [--renderer headless|webgl|both] [--frames N] [--warmup N] [--splats N] [--w N --h N]',
        '    [--batch N] [--chrome path] [--hardware] [--out report.json]   benchmark look setup and frame time',
        '  look import <file> [--out pack.json] [--id pack/look]   import a LUT or palette as a versioned look',
        '  look export <file> [--out file | --format json|cube|gpl|pal|hex]   convert or sample a look',
        '    --look pack/look --params JSON --size N --swatches palette-file --report report.json --exact',
        '  lut import <file.cube|file.json> [--out file.json]  load a 3D color table as native JSON',
        '    --input-space space --output-space space --input-range min,max --output-range min,max',
        '    --input-out-of-range preserve|clamp|error --output-out-of-range preserve|clamp|error --domain-policy clamp|error|extrapolate',
        '',
        '  shape capture <recipe.js|shape.json> [--out dir] [--yaw degrees,...] [--pitch degrees] export editable silhouettes',
        '  shape capture <recipe.js|shape.json> --views plan.json [--out dir] [--cell size] export approved perspective silhouettes',
        '  shape fit <capture-dir> [--out shape.json] [--growth voxels] [--review dir] fit a shared voxel proxy',
        '',
        '  scenes                      list every diorama',
        '  show-bridge [--port 8181] [--osc-in 9002]   open live audio, timecode, stage and projection control',
        '    --dmx-host IP --dmx-protocol artnet|sacn --universe N   configure a physical lighting destination',
        '  catalog [words] [--full] [--json] [--all]   search features or the complete public reference',
        '  stats <id>                  splat counts, colours used, size, cost per frame, warnings',
        '  render <id> [--t 1.5]       one PNG rendered on the CPU',
        '  bounce-probes bake <scene> [--bounce-probes settings.json] --out probes.json',
        '  bounce-probes sample <scene> --at x,y,z --normal x,y,z [--bounce-probes probes.json]',
        '  bounce-probes review <scene> --out directory [--from 0 --to 3 --fps 12 --w 184 --h 112]',
        '  traced-lighting <scene> --out asset.json [--plan settings.json --t 0 --samples 32 --bounces 2]',
        '  splat-fit <scene> --plan approvals.json --out asset.json',
        '  gaussian-train capture <scene> <plan.json> --out directory   capture registered RGBA views',
        '  gaussian-train train <dataset.json> --out directory   fit and evaluate a Gaussian cloud',
        '  cloud-materials recover <cloud.ply|cloud.spz> [--plan plan.json] --out directory   recover editable material channels',
        '  cloud-materials override <material.json> <patch.json> --out directory   compose source-bound edits',
        '  cloud-materials render <material.json> <view.json> --out image.png   relight, restore capture or inspect channels',
        '  cloud-materials inspect <material.json> [--row N]   report recovery and override evidence',
        '  splat-groups <scene> --plan groups.json --out fit.json [--base fit.json --report report.json]',
        '  splat-attributes inspect <scene> --out attributes.json   capture stable typed splat attributes',
        '  splat-attributes plan <scene> <plan.json> --out directory   select, clean, transfer and deform splats',
        '  splat-attributes export <scene> <plan directory> --out cloud.inksplats   export a materialized native cloud',
        '  splat-attributes verify <scene> <plan directory> <cloud.inksplats> --views views.json --out directory   check render and export parity',
        '  stream-splats index <manifest.json> [--cell-size n --voxels n,...,0]   assign stable addresses to packed rows',
        '  stream-splats inspect <manifest.json> [--chunk id --start N --limit N --out catalog.json]   inspect groups, levels and row addresses',
        '  stream-splats edit <manifest.json> <patch.json> [--previous previous.json --out report.json]   edit only affected cells',
        '  stream-splats review <manifest.json> <views.json> [--previous previous.json] --out directory   export and measure streamed views',
        '  splat-redistribute <scene> --plan operations.json --out fit.json --report review.json [--base fit.json]',
        '  render/clip --shot-corrections file.json|off   load or bypass native shot corrections',
        '  render or clip --multiprojection plan.json   use local projection for named mesh surfaces',
        '  path-ink <scene> --plan look.json --out frame.png [--t 0 | --from 0 --to 2 --fps 12]',
        '  sdf-reference <scene> --out directory [--t 0,1.2 --w 192 --h 120 --samples 32 --bounces 3]',
        '  color-management <plan.json> --out directory [--json]',
        '  physical-reference <plan.json> --out directory [--quality studio --samples 32 --bounces 4 --batch 16 --denoise gentle --resume accumulation.bin]',
        '  hybrid-cage <scene.js> --plan file.json [--out directory --w pixels --h pixels --raw]   preview a shared mesh, strand, and splat deformation',
        '  sculpt-detail <scene> --plan file.json [--out directory --object id --t 1.2]   review and reproject sculpt relief',
        '  sculpt-contribution list <scene.json> --solid id   list retained contributions in order',
        '  sculpt-contribution inspect <scene.json> --solid id --id contribution   compare with the contribution muted',
        '  sculpt-contribution edit <scene.json> <edit.json> --out scene.json   edit one contribution and report dependencies',
        '  assembly-review inspect <scene.json> <review.json>   list visibility, locks and reveal scope',
        '  assembly-review render <scene.json> <review.json> --out image.png   render an independent review',
        '  assembly-review check <scene.json> <review.json> <candidate.json>   check a draft against frozen items',
        '  assembly-stretch plan <scene.json> <stretch.json> [--preview scene.json]   check a stretch from two picks',
        '  assembly-stretch apply <scene.json> <stretch.json> --out scene.json   carry a connected assembly through the stretch',
        '  sculpt-split plan <scene.json> <split.json>   report a complementary sculpt split',
        '  sculpt-split apply <scene.json> <split.json> --out scene.json   save separate sculpt pieces',
        '  sculpt-stamp place <scene.json> <stamp.json> <placement.json> --out scene.json   add and carve one compound stamp',
        '  sculpt-guide plan <scene.json> <operation.json>   preview mirrored or radial copies',
        '  sculpt-guide apply <scene.json> <operation.json> --out scene.json   retain a guided stroke or stamp',
        '  sculpt-guide update <scene.json> <edit.json> --out scene.json   revise an existing guided operation',
        '  sculpt-guide inspect <scene.json>   report generated copies and placements',
        '  painting-3d plan <scene.json> <placement.json>   validate attachment slots and mark contacts',
        '  painting-3d apply <scene.json> <placement.json> --out scene.json   retain a 3D painting',
        '  painting-3d update <scene.json> <edit.json> --out scene.json   edit marks, profiles, erasers, boil, order or placement',
        '  painting-3d inspect <scene.json>   report marks and resolved attachments',
        '  painting-3d extract <scene.json> --id painting --out painting.json   export a reusable painting',
        '  painting-cels init <scene.json> --id painting --out clip.json [--fps 12 --playback loop]   start with an editable 3D painting',
        '  painting-cels inspect <clip.json>   list cel IDs, mark IDs, and holds',
        '  painting-cels edit <scene.json> <clip.json> <edit.json> --out clip.json   insert, retime, or edit retained cels',
        '  painting-cels sample <scene.json> <clip.json> --out scene.json [--frame cel-1 | --at seconds]   write one editable cel into the scene',
        '  painting-cels preview <scene.json> <clip.json> --out directory [--frame cel-1 | --at seconds] [--view view.json]   render neighboring poses in one camera',
        '  painting-cels export <scene.json> <clip.json> --out directory [--view view.json]   render held exposures and animated PNG',
        '  painting-flow sample <scene.json> <plan.json> [--at seconds] --out scene.json   advect retained marks through a painted field',
        '  painting-flow bake <scene.json> <plan.json> [--from seconds --fps 12 --frames 24 --playback once] --out clip.json   bake editable flow poses into cels',
        '  paint-effects apply <scene.json> <track.json> --out scene.json   add a shared paint effects track',
        '  paint-effects inspect <scene.json> [--at seconds] [--point x,y,z]   sample cue windows and mask influence',
        '  paint-effects erase <scene.json> <clip id> <brush.json> --out scene.json   edit local effect erasure',
        '  paint-effects sample <scene.json> --at seconds --out scene.json   hold the effect track at one pose',
        '  paint-effects bake <scene.json> --out directory [--from seconds --fps n --frames n --w n --h n --raw --ortho --flipbook]   export frames and an optional animated PNG',
        '  paint-throb apply <scene.json> <plan.json> --out scene.json   retain independent paint pulses and embed WAV envelopes',
        '  paint-throb inspect <scene.json> [--at seconds] [--pulse id]   sample paint pulse drivers and channel multipliers',
        '  paint-evaporation apply <scene.json> <plan.json> [--at seconds] --out scene.json   bake a painted region into a particle layer',
        '  paint-evaporation inspect <scene.json> [--at seconds] [--layer id]   report stored source, color, emission and release times',
        '  painting-wave apply <scene.json> <plan.json> --out scene.json   retain a painted sway on marks or geometry',
        '  painting-wave inspect <scene.json> [--at seconds]   inspect sampled direction, stiffness, phase and offset',
        '  painting-wave sample <scene.json> --at seconds --out scene.json   hold the selected wave pose',
        '  paint-survival review <scene.json> <plan.json> --out directory   compare painted fallbacks across native grids and angles',
        '  paint-survival apply <scene.json> <plan.json> <review.json> --case angle/resolution --out scene.json   accept one reviewed paint variant',
        '  sculpt-spray plan <scene.json> <brush.json>   capture receivers for a volumetric paint brush',
        '  sculpt-spray apply <scene.json> <brush.json> --out scene.json   retain a shaped surface tint',
        '  sculpt-spray inspect <scene.json>   show retained volumes and receiver coverage',
        '  sculpt-snap plan <scene.json> <stroke.json>   preview a surface or root stroke snap',
        '  sculpt-snap apply <scene.json> <stroke.json> --out scene.json   write a retained snapped stroke',
        '  sculpt-snap inspect <scene.json> --target solid --id stroke   sample the live attachment',
        '  sculpt-sweep add <scene.json> <sweep.json> [--target solid] --out scene.json   add a retained shaped sweep',
        '  sculpt-sweep cut <scene.json> <sweep.json> --target solid --out scene.json   carve a retained sweep into a solid',
        '  sculpt-sweep update <scene.json> <edit.json> [--target solid] --out scene.json   revise a saved sweep',
        '  sculpt-sweep inspect <scene.json> --id sweep [--target solid]   report retained poses and sampling',
        '  sculpt-masks <scene> [--plan file.json --out directory --object id --t 1.2]   apply and review retained sculpt masks',
        '  sdf-shape-review <scene> [--out directory --object id --profile file.json --t 1.2 --fail-on-flags]   compare direct and remeshed SDF views',
        '  pose-correctives capture <scene> --plan sculpt.json --t 1 --out correction.json',
        '  pose-correctives review <scene> --out directory [--from 0 --to 2.4 --fps 10]',
        '  render/clip/atlas --pose-correctives patch.json|off   load or bypass puppet corrective sculpts',
        '  render/clip/atlas --view-poses asset.json|off   load or bypass view-sector pose corrections',
        '  render/clip --volume-scale 3 --volume-reconstruction object|depth|lighting   choose a coarse fog reconstruction',
        '  render/clip --volume-stochastic 4 --volume-stochastic-history 12   trial sparse scattering in one static fog field',
        '  protected-lod-review <scene> --plan file.json [--out directory] [--fail-on-hold]   verify protected details at approved distances and poses',
        '  render-suite [--scene gatehouse|signal-coil|night] [--profile file.json] [--out directory]   compare matched art-grid renders',
        '  relief-review <scene> --plan file.json [--out directory]   compare geometry, normal relief and texel paint on matched art grids',
        '  relief-review approve <report.json> --choices file.json --out approval.json   save the reviewed tier per asset and camera range',
        '  modeling-benchmark prepare --out directory   package four pinned modeling tasks',
        '  modeling-benchmark start <suite> <task> --participant id --kind person|agent|script --workflow id --tool-revision revision --out directory   start a matched attempt',
        '  modeling-benchmark repair <run> --target id --note text   record a manual repair',
        '  modeling-benchmark finish <run> [edited.json] [--repairs-complete]   measure the submitted revision and save native review views',
        '  modeling-benchmark blind <run...> --out directory [--seats 3]   prepare anonymous 1× review ballots',
        '  modeling-benchmark score <review-key.json> <ballots-directory> --out scores.json   collect blind scores',
        '  modeling-benchmark compare <plan.json> [--scores scores.json] --out comparison.json   compare paired attempts on the same starting revisions',
        '  canvas-grid-check [<plan.json>] [--chrome executable] [--hardware] [--out directory] [--fail-on-flags]',
        '    Check pixel widths and slow pans in the browser at several viewport sizes and device pixel ratios.',
        '  fog-reconstruction review <scene> --out directory [--subject object-id --volume-scale 4 --from 0 --to 2.4 --fps 10]',
        '  render/clip --dynamic-bounce off   reuse the baked probes without sampling moving sources',
        '  render <id> --palette-constraints <file.json|off>   override target palettes and dither settings',
        '  render <id> --coverage-aware on|off   grade target contributions before compositing',
        '  render <id> --look-masks off   bypass masked look bindings',
        '  render, clip, transition-review, sim render: --recipe <shot.json>   save reproducible review inputs',
        '  shot replay <shot-or-bundle.json> --out <image.png> [--root project | --shot ID]   verify the saved render',
        '  shot approve <scene> [--plan plan.json] --out report.json [--frame N] [--report-only]',
        '  shot grade-match <plan.json> [--out directory]   match chroma from shared objects',
        '  shot reframe <plan.json> [--out directory]       track safe crops across delivery formats',
        '  shot match-cut <plan.json> [--out directory]      rank and play shape matches across shot handles',
        '  shot silhouette-repair <plan.json> [--out dir]   find merged characters and test small camera offsets',
        '  shot light-approve <plan.json> [--out dir]         fit one light rig across native art grids',
        '  shot directions <plan.json> [--out dir] [--report-only]   inspect 52 views, detail and motion',
        '  shot light-paint <scene> --shot-lighting rig.json --out targets.html [--t seconds] [--w W --h H]',
        '  shot light-fit <scene> --shot-lighting rig.json --targets targets.json --out folder [--evaluations N] [--interactive]',
        '  render <scene.json> --asset-pack <pack-or-bundle.json> [--environment-preset pack/preset]   install and select a reusable look',
        '  ramps <id> [--n 12]         the ramps it is shaded on, and which only get darker without turning; a turning one is offered from the same palette',
        '  values <id> [--t 1.5]       the value check: the picture sorted into dark, middle and light, and whether it reads in three tones',
        '  sheet <id> [--from 0 --to 6 --n 12 | --t 0,1,2]   the same view at several moments, on one sheet',
        '  turn <id> [--n 8] [--t 0]   the diorama from all round, on one sheet',
        '  clip <id> [--from 0 --to 6 --fps 12]   animated PNG (also --text, --feedback-fps 24, --feedback-cuts 2.5,4)',
        '    --camera-pan x,y,z --camera-orbit degrees --px 1   review slow camera motion at native art resolution',
        '    --camera-orbit-offset yaw,pitch                  offset the authored orbit in degrees',
        '  clip <scene> --pixel-boundaries settings.json --px 1 --w N --h N --out shot.png',
        '  reel <manifest.json> [--out reel.html] [--clean]   export selected captures as an offline reel',
        '  ghost <id> [--t 2 --spacing 0.12 --n 2 | --ghosts 1.6,1.8]   one moment with those either side laid faintly over it',
        '  acts                        the ready clips, reactions, easings and cues, by name',
        '  motion <id> [--from 0 --to 12]   numbers about how it moves: speed, jumps, what goes underground',
        '  render <file.ply|.spz> --raw   render a Gaussian splat cloud without palette quantization',
        '     --gaussian-footprint legacy|compensated|pixel-area --gaussian-projection affine|ray|auto --gaussian-variance 0.3',
        '  mesh <file.obj|.gltf|.glb>  import and inspect as splats (--uv requires textured GLB stamps, --uv off uses geometry)',
        '  mesh-topology inspect|triangulate <mesh.json> [--out file.json]   inspect authored connectivity or derive triangles',
        '  mesh-topology sections inspect|compile <source.json> [--out file.json]   inspect retained sections or build editable mesh topology',
        '  mesh-topology sections edit <source.json> <request.json> [--mesh mesh.json] [--out source.json] [--out-mesh mesh.json] [--out-patch patch.json] [--report file.json]   rebuild named sections',
        '  mesh-topology edit <mesh.json> <patch.json> [--out file.json] [--report map.json]   edit polygon topology with an optional correspondence receipt',
        '  mesh-topology select <mesh-or-scene.json> <query.json> [--object id] [--from selection.json] [--view settings.json | --visibility capture.json] [--out file.json]   select authored components',
        '  mesh-topology plane <scene.json> [--origin X,Y,Z] [--right X,Y,Z] [--up X,Y,Z] [--grid N|U,V] [--from-camera] [--yaw R] [--pitch R] [--at seconds] [--camera-shot ID] [--lock x|y|z|off] [--out file.json]   set or camera-pick the shared construction plane',
        '  mesh-topology plane <scene.json> [--grid N|U,V | --grid-preset texel|brick|module] [--grid-tileset ID] [--module-size N|U,V] [--rounding nearest|floor|ceiling] [--out file.json]   set construction grid increments and snapping mode',
        '  mesh-topology plane <scene.json> --edge-object ID --edge ID --tilt DEGREES [--edge-from VERTEX] [--edge-at T] [--reference-up X,Y,Z] [--grid N|U,V] [--out file.json]   hinge the working plane on an authored edge',
        '  mesh-topology plane <scene.json> (--tilt DEGREES | --detach-edge) [--out file.json]   adjust or detach the retained edge anchor',
        '  mesh-topology plane <scene.json> --snap-origin vertex --object ID --vertex ID [--detach-edge] [--out file.json]   snap the working origin to a scene vertex',
        '  mesh-topology plane <scene.json> --snap-origin instance --instance ID [--instance-kind prefab|asset-part] [--anchor ID] [--detach-edge] [--out file.json]   snap the working origin to an instance frame',
        '  mesh-topology plane <scene.json> --snap-origin object-point --point-id ID [--object ID | --instance ID] [--detach-edge] [--out file.json]   snap the working origin to a named point',
        '  mesh-topology plane <scene.json> --snap-origin bounds|average --object ID --selection selection.json [--detach-edge] [--out file.json]   snap the working origin to a selected center',
        '  mesh-topology move <mesh-or-scene.json> [--object id] [--part id] --vertex id --by X,Y,Z [--space local|world|plane|camera] [--view file] [--align plane|grid] [--coincident [--coincident-distance N]] [--expect revision] [--out file.json]   move a vertex and optionally its coincident copies',
        '  mesh-topology pivot <mesh-or-scene.json> [request.json] [--object id] [--part id] [--selection file] [--out file.json]   place an independent transform pivot',
        '  mesh-topology transform <mesh-or-scene.json> <request.json> [--object id] [--selection file] [--view file | --pivot file] [--out file] [--report file]   transform, mirror, snap, push or randomize mesh components',
        '  mesh-topology transform <mesh-or-scene.json> <random-receipt.json> --replay [--object id] [--out file] [--report file]   replay recorded positions on the source revision',
        '  mesh-topology health <mesh-or-scene.json> [settings.json] [--object id] [--out report.json]   locate local topology and geometry problems',
        '  mesh-topology overlaps <mesh-or-scene.json> [settings.json] [--object id] [--part id] [--out report.json | --selection-out faces.json]   review same-facing coincident polygons',
        '  mesh-topology custom-properties <scene.json> <request.json> [--preview directory] [--view settings.json] [--out scene.json]   inspect and edit typed project, prefab and instance properties',
        '  mesh-topology scene-layer <scene.json> <request.json> [--selection instances.json] [--preview directory] [--view settings.json] [--out scene.json]   organize placed prefabs, inspect bounds, and set layer origins',
        '  mesh-topology construction-light <scene.json> <request.json> [--preview directory] [--view settings.json] [--out scene.json]   place and aim a light on construction anchors',
        '  mesh-topology billboard-prefab <scene.json> <request.json> [--selection instances.json] [--preview directory] [--view settings.json] [--out scene.json]   make selected prefab modules face the camera',
        '  mesh-topology mirror-prefab <scene.json> <request.json> [--preview directory] [--view settings.json] [--out scene.json]   link or commit a mirrored visual prefab placement',
        '  mesh-topology reparent-prefab <scene.json> <request.json> [--preview directory] [--view settings.json] [--out scene.json]   change a visual prefab parent and hold world placement',
        '  mesh-topology combine-prefab <scene.json> <request.json> [--selection instances.json] [--preview directory] [--view settings.json] [--out scene.json]   combine linked placements into a reusable prefab',
        '  mesh-topology array-prefab <scene.json> <request.json> [--preview directory] [--view settings.json] [--out scene.json]   duplicate a linked prefab on a retained XYZ array',
        '  mesh-topology replace-prefab <scene.json> <request.json> [--selection instances.json] [--preview directory] [--view settings.json] [--out scene.json]   replace selected visual prefab placements and review carried anchors and overrides',
        '  mesh-topology variant-prefab <scene.json> <request.json> [--preview directory] [--view settings.json] [--out scene.json]   fork a linked prefab or detach one instance into editable members',
        '  mesh-topology edit-prefab <scene.json> <request.json> [--preview directory] [--view settings.json] [--out scene.json [--library-out library.json]]   review a visual prefab source edit across its instances',
        '  mesh-topology isolate-prefab <scene.json> <request.json> [--preview image.png] [--view settings.json] [--out scene.json]   limit prefab instance edits to active faces',
        '  mesh-topology repair <mesh-or-scene.json> <request.json> [--object id] [--out file] [--report file]   preview or apply weld, dissolve, winding, flip-diagonal, split-quad, join-triangles, merge-tiles and straighten-quad edits',
        '  mesh-topology cut <mesh-or-scene.json> <request.json> [--object id] [--out file] [--report file] [--pieces dir]   preview or apply plane and knife cuts',
        '  mesh-topology face-region <mesh-or-scene.json> <request.json> [--object id] [--out file] [--report file]   preview or apply face- or vertex-normal extrusion, inset and thickening',
        '  mesh-topology edge-edit <mesh-or-scene.json> <request.json> [--object id] [--out file] [--report file]   preview or apply open edge extrusion, picked face splits, subdivision, loop insertion, slides, bridges and grid fills',
        '  mesh-topology retopology <mesh-or-scene.json> <request.json> [--object id] [--surface file] [--view file] [--preview dir] [--out file] [--report file]   snap guided quad patches and stitch an authored rim',
        '  mesh-topology remesh-import <mesh.obj|gltf|glb|json> [settings.json] [--out directory]   repair imported triangles and form feature-aware quads',
        '  mesh-topology limit-surface <mesh.json> <samples.json> [--out report.json]   sample a quad subdivision limit surface',
        '  mesh-topology boolean <mesh-or-scene.json> <request.json> [--object id] [--operand mesh.json] [--view file] [--preview dir] [--out file] [--report file]   solve and compare mesh or SDF Booleans',
        '  mesh-topology bevel <mesh-or-scene.json> <request.json> [--object id] [--view file] [--preview dir] [--out file] [--report file]   preview or apply an edge bevel with native-grid protection',
        '  mesh-topology tint <mesh-or-scene.json> <request.json> [--object id] [--part id] [--selection file] [--view file --preview dir] [--expect receipt.json] [--out file]   paint, sample, erase, or set mesh tint blend behavior',
        '  mesh-topology tint-remap <scene.json> <request.json> [--view file --preview dir] [--expect receipt.json] [--out file]   find, replace, and inspect shared tint across a scene',
        '  mesh-topology shading <mesh-or-scene.json> [request.json] [--object id] [--view file] [--preview dir] [--subdivision level] [--out file] [--report file]   inspect or edit smoothing groups, corner normals, hard edges and subdivision creases',
        '  mesh-topology shape-keys <mesh-or-scene.json> [request.json] [--object id] [--view file --preview dir] [--out file] [--report file]   edit the rest model or capture a named pose correction',
        '  mesh-topology skin <mesh-or-scene.json> [request.json] [--object id] [--view file] [--preview dir] [--out file] [--report file]   inspect, paint, mirror and preview named joint weights',
        '  mesh-topology modifiers inspect|set|update|apply <mesh-or-scene.json> [stack-or-edit.json] [--object id] [--through id] [--targets file] [--diagnostics] [--view file] [--preview dir] [--out file] [--report file]   inspect or edit a retained mesh modifier stack',
        '  mesh-topology correspond <before.json> <after.json> [--lineage links.json] [--projection settings.json] [--match-ids on|off] [--out map.json]   map stable and projected elements',
        '  mesh-topology transfer-attachments <before.json> <replacement.json> <map.json> [--attachments file] [--settings file] [--view file] [--preview dir] [--out bundle.json] [--report file]   transfer skin weights and attachment frames with rest and pose checks',
        '  mesh-topology transfer-materials <before.json> <replacement.json> <map.json> [--materials file] [--settings file] [--out mesh.json] [--out-materials file] [--report file] [--partial on]   transfer registered paint and corner data',
        '  mesh-uv inspect|simplify <mesh> [--uv-set n | --channel id] --out <directory|mesh.json>   inspect UV maps or reduce with seam locks',
        '  mesh-uv prepare <mesh-or-scene.json> <request.json> [--object id] [--out file] [--layout-out file] [--report file]   propose seams, repair charts and pack native UV tiles',
        '  mesh-uv validate-batch <batch.json> [--out file]   validate texel density, distortion and overlap across assets',
        '  mesh-uv import <mesh> --out topology.json [--id id] [--uv-set n] [--join-coincident on|off]   retain triangle corner UVs for editing',
        '  mesh-uv layout <mesh-or-scene.json> [--object id] [--uv-set n | --channel id] [--atlas width,height] [--out file]   inspect normalized UVs and source texels on faces and seam sides',
        '  mesh-uv guide <mesh-or-scene.json> <request.json> [--object id] [--uv-set n | --channel id] --out directory   draw chart and face outlines, solid fills, and checker fills into an editable pixel document and PNG',
        '  mesh-uv select <mesh-or-scene.json> <query.json> [--object id] [--view file] [--preview dir] [--out file] [--topology-out file] [--topology-domain match|faces|edges|vertices]   cross-select from atlas UVs, source texels, model pixels, or saved mesh components',
        '  mesh-uv edit <mesh-or-scene.json> <request.json> [--object id] [--selection file] [--view file] [--preview dir] [--out file] [--report file]   flatten, scale, orient, normalize, snap or nudge UVs, set pivots, edit seams, unwrap connected faces, project from an approved view, pack connected charts, or budget texels',
        '  scenery pack <scene.js> --out asset.inkscenery   pack indexed meshes and textures from a scenery hook',
        '  scenery inspect <asset.inkscenery>   decode the pack and report its transfer sizes',
        '  export-glb <scene.js|.json|.obj|.gltf|.glb> --out model.glb   write UV-mapped geometry with materials, skins and clips',
        '    --bake-dir <folder> [--paint-views <plan.json> | --capture-paint <cameras.json>]   export registered UV material maps',
        '    --geometry-masks [settings.json|off]   bake slope, cavity, exposure and thickness into the registered atlas',
        '    --cage-bake <plan.json>   project a detailed mesh, signed field or scan proxy onto registered receiver UVs',
        '  material-bake inspect <plan.json>   preview registered page targets and automatic cage bounds',
        '  material-bake run <plan.json> --out directory   bake registered material pages across parts and levels of detail',
        '  material-bake preset <review|compact|indexed> [--out file.json]   export a reusable native bake preset',
        '    --rebake-from <material-bake.json> [--chart-edits <plan.json>] [--rebake-report <file.json>]   update selected or changed UV charts',
        '  interchange <asset.gltf|.glb|.json> --out <file>    round-trip glTF or PNG-backed raster assets',
        '  materialx inspect|validate <file.mtlx> [--material name --color-settings file.json --python path]',
        '  materialx import <file.mtlx> --out directory [--material name --color-settings file.json --strict --python path]',
        '  materialx export <graph.json> --output name --out file.mtlx [--strict --python path]',
        '  materialx migration <file.mdl|file.mi|file.iray>',
        '  scene-resource inspect|validate <scene> [--python path --blender path]',
        '  scene-resource convert <scene> --out <file> [--materialx look.mtlx --python path --blender path]',
        '  bake-job inspect|run|serve|preset <job.json> [--out directory --preset preset.json --port 0]',
        '  bake-job batch <batch.json> --out directory   bake and cache a budgeted tiled batch',
        '    --manifest <revision.json>   attach an Ink asset revision to tagged glTF data',
        '  hybrid-ownership inspect <scene.json> [--out file.json]   list authored channels and derived outputs',
        '  hybrid-ownership route <scene.json> <object> <part> <channel>   resolve the authored edit destination',
        '  hybrid-ownership plan <scene.json> <revisions.json> [--previous report.json] [--out report.json]   plan dependent rebuilds',
        '  asset-part manifest <asset.gltf|.glb> [--out revision.json]   show stable asset IDs',
        '  tileset import <image.png> [--tile-width N --tile-height N] [--padding-x N --padding-y N] [--offset-x N --offset-y N] --scene <scene.json> --id <tileset-id> --out <new-scene.json>   register a shared tileset image',
        '  tileset create --width <texels> --height <texels> [--background <color>] [--tile-width N --tile-height N] [--padding-x N --padding-y N] [--offset-x N --offset-y N] --scene <scene.json> --id <tileset-id> --out <new-scene.json>   register a blank tileset',
        '  tileset dependencies --scene <scene.json> [--id <tileset-id>]   list face, clip, and prefab dependencies',
        '  tileset link <image.png> --scene <scene.json> --id <tileset-id> [--refresh manual|on-load] [--expect sha256] [--accept-external] [--out <new-scene.json>]   link a source PNG and preview incoming paint',
        '  tileset reload --scene <scene.json> --id <tileset-id> [--expect sha256] [--accept-external] [--out <new-scene.json>]   preview or accept a changed linked image',
        '  tileset clone --scene <scene.json> --id <tileset-id> --new-id <tileset-id> [--out <new-scene.json>]   clone a tileset revision',
        '  tileset replace <image.png> --scene <scene.json> --id <tileset-id> [--out <new-scene.json>]   replace the image behind a stable tileset ID',
        '  tileset combine --scene <scene.json> --ids <id,id,...> --new-id <tileset-id> [--axis x|y] [--out <new-scene.json>]   combine sheets into a new atlas',
        '  tileset deduplicate --scene <scene.json> --id <duplicate-id> --keep-id <retained-id> [--out <new-scene.json>]   consolidate identical tilesets and redirect their references',
        '  tileset remove --scene <scene.json> --id <tileset-id> [--out <new-scene.json>]   remove an unreferenced tileset',
        '  tileset stamp --scene <scene.json> --object <mesh-id> --face <face-id> (--selection <selection.json> | --id <tileset-id> --x N --y N --width N --height N) [--plane U,V [--snap-grid] | --origin X,Y,Z --right X,Y,Z --up X,Y,Z] [--part ID] [--material ID] [--texels-per-unit N] [--brush-scale N] [--paint-rotate 0|90|180|270] [--paint-flip-x] [--paint-flip-y] [--out <new-scene.json>]   stamp one painted tile as a new editable mesh face',
        '  tileset grow --scene <scene.json> --object <mesh-id> --edge <edge-id> --face <new-id> (--selection <pick.json> | --id <tileset-id> --x N --y N --width N --height N) [--angle degrees] [--sizing proportional|brush | --depth N] [--part ID] [--material ID] [--out <new-scene.json>]   extend a painted quad from a retained boundary edge',
        '  tileset face <request.json> --scene <scene.json> [--vertices-file <selection.json>] [--selection <pick.json>] [--out <new-scene.json>]   form a painted triangle or quad from existing vertices',
        '  tileset block <request.json> --scene <scene.json> [--selection <pick.json>] [--out <new-scene.json>]   add or subtract a tiled volume from the grid or a face',
        '  tileset primitive <request.json> --scene <scene.json> [--selection <pick.json>] [--out <new-scene.json>]   stamp or revise a painted box, wedge, cylinder, cone, or sphere',
        '  tileset collection create <request.json> --scene <scene.json> [--out <collection.json>]   save weighted tile variants',
        '  tileset collection inspect <collection.json> --scene <scene.json>   validate picks and show relative probabilities',
        '  tileset collection sample <collection.json> --scene <scene.json> --seed N --key <key> [--out <pick.json>]   select a reproducible tile variant',
        '  tileset collection play <collection.json> --scene <scene.json> [--step N] [--seed N] [--out <pick.json>]   resolve one step of an authored sequence',
        '  tileset select <query.json> --scene <scene.json> [--from <selection.json>] [--view <view.json> | --visibility <capture.json>] [--out <report.json> | --topology-out <selection.json>]   query independent tile, edge, vertex, or instance domains',
        '  tileset select-atlas <pick.json> --scene <scene.json> --object <mesh-id> [--part <part-id>] [--mode match|inside|touch] [--out <selection.json>]   select faces by pigment UV coverage of a tileset rectangle',
        '  tileset eyedrop --scene <scene.json> --object <mesh-id> --face <face-id> [--part ID] [--brush-size] [--out <pick.json>]   recover a reusable painted face pick for stamp --selection',
        '  tileset reskin --scene <scene.json> --object <mesh-id> --face <face-id> --mode crop|tileset|relative (--selection <pick.json> | --id <tileset-id>) [--part ID] [--column N --row N] [--out <new-scene.json>]   change the paint on an existing mesh face',
        '  tileset object-points <request.json> --scene <scene.json> [--out <new-scene.json>]   inspect or edit named mesh and prefab points',
        '  tileset stamp-prefab <request.json> --scene <scene.json> [--out <new-scene.json>]   stamp linked prefab placements on the construction plane',
        '  tileset promote-prefab <request.json> --scene <scene.json> [--selection faces.json] [--out new-scene.json]   promote selected tile faces into a linked visual prefab',
        '  tileset coverage-review <review.json> --scene <scene.json> --out <directory>   inspect opaque, cutout, and blended coverage across native camera samples',
        '  tileset decal <decal.json> --scene <scene.json> [--image art.png] [--view view.json --preview dir] [--expect receipt.json] [--out <new-scene.json>]   place a decal on a named mesh face and review depth conflicts',
        '  tileset wrap <request.json> --scene <scene.json> [--expect receipt.json] [--out <new-scene.json>]   clamp, repeat, or mirror an atlas crop on one face',
        '  tileset material inspect --scene <scene.json> --id <tileset-id>   show saved material settings and active faces',
        '  tileset material export --scene <scene.json> --id <tileset-id> --out <preset.json>   save a reusable tileset material preset',
        '  tileset material set <settings.json> --scene <scene.json> --id <tileset-id> [--expect receipt.json] [--out <new-scene.json>]   preview or apply settings to a shared tileset',
        '  tileset palette inspect --scene <scene.json> --id <tileset-id>   show named swatches, usage, and exact duplicates',
        '  tileset palette export --scene <scene.json> --id <tileset-id> --out <palette.json|gpl|pal|hex>   export ordered colors and supported names',
        '  tileset palette import <palette.json|gpl|pal|hex> --scene <scene.json> --id <tileset-id> [--expect receipt.json] [--out <new-scene.json>]   reuse a named palette on a tileset',
        '  tileset palette edit <request.json> --scene <scene.json> --id <tileset-id> [--expect receipt.json] [--out <new-scene.json>]   reorder swatches or consolidate reviewed duplicates',
        '  tileset paint open <request.json> --scene <scene.json> [--selection <pick.json>] --out directory   open a crop or sheet in the native pixel editor with optional reference overlays',
        '  tileset paint write <binding.json> <edited.json> --scene <scene.json> [--out <new-scene.json>]   preview or write edited pixels back to their registered tileset',
        '  tileset paint face <request.json> --scene <scene.json> [--selection mask.json] [--preview directory] [--expect receipt.json] [--out <new-scene.json>]   paint, sample, or transform atlas pixels on a visible face',
        '  tileset gutters <request.json> --scene <scene.json> [--out <new-scene.json>]   copy exterior gutter pixels for tile rectangles or UV islands without moving UVs',
        '  tileset bleed-review <request.json> --scene <scene.json> --out directory   compare an inset and painted gutters over matched native camera samples',
        '  tileset assign <request.json> --scene <scene.json> [--preview dir] [--view view.json] [--out <new-scene.json>]   fit selected UVs to a tile or sheet, or preserve texel scale with an optional clamp',
        '  tileset stroke <stroke.json> --scene <scene.json> [--collection <collection.json>] [--out <new-scene.json>]   draw or erase an interval-sampled run of painted faces',
        '  tileset rectangle <request.json> --scene <scene.json> [--collection <collection.json>] [--out <new-scene.json>]   fill or erase an inclusive rectangle of construction grid cells',
        '  tileset brush-run <request.json> --scene <scene.json> [--brush-file <brush.json>] [--out <new-scene.json>]   stamp a saved multi-tile brush with edge or anchor alignment and overlap control',
        '  tileset place --scene <scene.json> --object <mesh-id> --face <face-id> (--selection <selection.json> | --id <tileset-id> --x N --y N --width N --height N) [--plane U,V [--snap-grid] | --origin X,Y,Z --right X,Y,Z --up X,Y,Z] [--part ID] [--material ID] [--texels-per-unit N] [--brush-scale N] [--paint-rotate 0|90|180|270] [--paint-flip-x] [--paint-flip-y] [--out <new-scene.json>]   place one painted tile as an editable mesh face',
        '  tileset extract --scene <scene.json> (--selection <selection.json> | --id <tileset-id> --x N --y N --width N --height N) --new-id <tileset-id> --out <new-scene.json>   register an exact crop as a new tileset',
        '  tileset repack <atlas.png> --tile-width N --tile-height N --margin-left N --margin-top N --margin-right N --margin-bottom N --gutter-x N --gutter-y N --out <compact.png> [--report <layout.json>]   remove atlas margins and gutters',
        '  tileset resize --scene <scene.json> --id <tileset-id> --width N --height N [--anchor <anchor>] [--tile-width N --tile-height N] [--out <revised.json>]   change canvas size and preview face references',
        '  tileset resample --scene <scene.json> --id <tileset-id> --width N --height N [--tile-width N --tile-height N] [--out <revised.json>]   resample image pixels and preview face references',
        '  tileset swap --scene <scene.json> --id <tileset-id> --a X,Y,W,H --b X,Y,W,H [--out <revised.json>]   swap atlas texels and remap their face UVs together',
        '  tileset grid --scene <scene.json> [--id <tileset-id>] [--tile-width N --tile-height N | --clear] [--out <new-scene.json>] [--padding-x N --padding-y N] [--offset-x N --offset-y N]   inspect or edit shared or per-sheet tile grids',
        '  tileset world-scale --scene <scene.json> [--texels-per-unit N | --clear] [--out <new-scene.json>]   inspect or set tileset texels per world unit',
        '  tileset pick --scene <scene.json> --id <tileset-id> [--x N --y N --width N --height N] [--out file.html|file.json]   pick an exact texel rectangle',
        '  tileset pick --scene <scene.json> --id <tileset-id> (--brush | --tile-width N --tile-height N) --x N --y N --width N --height N [--padding-x N --padding-y N] [--offset-x N --offset-y N] [--brush-scale N] [--paint-rotate 0|90|180|270] [--paint-flip-x] [--paint-flip-y] [--out brush.json]   pick a tile brush',
        '  tileset brush-size <brush.json> --scene <scene.json> [--brush-scale N --out <new-brush.json>]   measure a tile brush in world units or save a new scale',
        '  tileset brush-uv <brush.json> --scene <scene.json> [--inset-top N] [--inset-bottom N] [--inset-left N] [--inset-right N] [--column N --row N] [--object ID --face ID] [--out file.json]   inspect or inset brush sampling and edit a retained face',
        '  tileset brush-preview <brush.json> --scene <scene.json> --out <preview.png>   render a tile brush on its native grid',
        '  asset-part preview <scene.json> <instance> <asset.gltf|.glb> [--expect N] [--out report.json]   check a replacement',
        '  asset-part replace <scene.json> <instance> <asset.gltf|.glb> [--expect N] --out <next-scene.json>   save one part revision',
        '                              [--res 0.08 --texture-size 1024 --triangles 16000 --duration 4 --fps 30]',
        '  scan-mesh <depth.png|depth.json> --image aligned.png --out prop.glb   recover an opaque mesh with residual splats',
        '  scan-fuse <manifest.json> --out prop.glb   fuse registered views and export an editable proxy and evidence',
        '             [--diffuse map.png --normal map.png --roughness value|map.png --capture-layer]  export relightable scan maps',
        '  render <scan.glb> [--scan-paint fit.json --scan-appearance 0..1 --scan-daylight off]  paint and relight registered scans',
        '  depth <map.png|map.json> [--image aligned.png --out-dir folder]  import a depth map as splats, a mesh and an SDF',
        '                              [--size 6 --cells 64 --res 0.09 --hues 6 --shades 4 --up z --spin 0.5 --thick 0.1]; a mesh file also works wherever an id does',
        '  validate <scene|look-file> [--renderer headless|webgl]   check scene content and look bindings',
        '                              a .json diorama also works wherever an id does; --style slate|moss|ember puts it in another style',
        '  perf <id> [--secs 5 --fps 60 --json]   animation time and planned texture upload size',
        '  selftest                    every lab module checked in numbers, and the lab dioramas run for a while',
        '  snap <id|all> [--t 0,2]     keep reference pictures',
        '  check [id ...]              draw again and compare with the reference pictures',
        '  render <id> [--text ascii|symbols|braille|blocks --tg 2 --tcolour scene|ink|mono]  drawn as text, with the characters as <id>.txt',
        '  compare <id> <ref.png> [--px 2 --colours 32]  a diorama beside a reference at true pixel size, both measured',
        '  paint export <id> [--layer name] [view options]  capture a view and the surface under each pixel',
        '  paint absorb <id> [--layer name] [--png file] [--paint-mask file]  pin the painted pixels to the surface',
        '  paint layers|tune|clear <id> [--layer name]  list, adjust or clear corrections',
        '  paint cause <id> <recipe.json> [--events <run.json>] [--replace]   bake geometry or committed events into paint layers',
        '    layer controls: --angle degrees --feather degrees --opacity fraction --region JSON|file|off',
        '  pixel-art capture <scene> --out view.json [--view-id id] [--w n --h n --t seconds] [--at x,y]   save the camera and native source passes',
        '  pixel-art trace <scene> --subject object-id --out directory   save a native underdrawing and its source view',
        '  pixel-art directions open <atlas> --out document.json   open directional tiles as editable frames',
        '  pixel-art directions review <document.json> [--anchor id] [--out report.json] [--review review.html]   compare adjacent views',
        '  pixel-art directions export <document.json> --out atlas.json [--base registered-atlas.json]   export approved views',
        '  pixel-art directions uv-clips <atlas> --settings bindings.json --out clips.json   bind approved atlas views as mesh UV clips',
        '  pixel-art export <document.json|layers.json> --preset preset.json --out directory   run a saved asset export preset',
        '  pixel-art slices inspect <document.json> [--frame id] [--out report.json]   inspect slice keys and registration',
        '  pixel-art slices export <document.json> --slice id [--frame id] --out slice.png [--metadata registration.json]   export a native slice',
        '  pixel-art tilemap inspect <document.json> [--at x,y] [--out report.json]   inspect cell references',
        '  pixel-art tilemap draw <document.json> --out map.png [--t seconds]   render the native tilemap',
        '  pixel-art tilemap neighbors <document.json> --at x,y [--t seconds] [--out report.json] [--image preview.png]   review actual neighbors and seams',
        '  pixel-art palette export <document.json> --out palette.json',
        '  pixel-art palette extract <image.png|document.json> --out palette.json [--size 32] [--alpha visible|opaque|all]',
        '  pixel-art palette import <document.json> <palette.json> --out revised.json',
        '    edit operations: palette swatch, palette remap-indices, or raster replace-swatch in a saved selection',
        '  pixel-art import <image.png> --out document.json   open indexed or RGBA PNG as editable pixels',
        '  pixel-art import <sheet.json> [--sheet sheet.png] --out document.json   restore Aseprite frames, tags and slices',
        '  pixel-art import <sprite.aseprite> --out document.json   import binary layers and print compatibility report',
        '  pixel-art aseprite-tiles <document.json> --layer id --frame id --out tiles.json   extract an editable tilemap',
        '  pixel-art upgrade <design.json> --out <document.json>   open a legacy drawing as editable cels',
        '  pixel-art validate <design.json>           validate the versioned document and each frame',
        '  pixel-art timeline <design.json>           list frame timing and layer-by-frame cels',
        '  pixel-art targets <design.json> --destination id --scene <bound scene>   list stable scene targets',
        '    --query splats.json [--source-view view.json] [--limit N]   pick splats by footprint, contribution, part, material or rest bounds',
        '  pixel-art preview <design.json> <edit.json> [--scene <bound scene>] [--limit n] [--splat-diagnostics] [--exact [--shot-hit-frame n] [--out report.json]]   dry run a proposed edit',
        '  pixel-art paint export <design.json> --destination id --scene scene.json --out directory [--frame id]   export chart paint and binding data',
        '  pixel-art paint preview <design.json> <binding.json> <edited.png> --scene scene.json [--out report.json] [--review review.html] [--limit N]   review the source diff',
        '  pixel-art paint apply <design.json> <binding.json> <edited.png> --scene scene.json --approval digest --out scene.json   commit the approved diff',
        '  pixel-art splat-diagnostics <scene> [--before fit.json] [--splat-fit fit.json] [--rect x,y,w,h] [--at x,y] [--out report.json]',
        '  pixel-art canvas <design.json> --out canvas.html [--frame id] [--scene scene.json | --source-view view.json] [--binding id] [--destination ids] [--at x,y]   inspect the cursor and optional pinned scene pixel',
        '  pixel-art sample <design.json> --at x,y [--mode composite|layer|source]   sample art or a bound material channel',
        '  pixel-art select <design.json> <query.json> [--frame id] [--layer id|--cel id] [--scene path|--source-view view.json] [--target-revision sha256]   resolve and verify native selections',
        '  pixel-art copy <design.json> --selection id [--frame id] --layer id|--cel id   print a pixel clipboard',
        '  pixel-art brush <design.json> --selection id|--rect x,y,w,h --out brush.json   capture a portable indexed brush',
        '    dynamics options: --stabilization ms --pressure light,full --velocity pxPerSecond,slow,fast',
        '  pixel-art snap <design.json> --at x,y [--frame id] [--radius pixels]   resolve document guides',
        '  pixel-art motion <design.json> [--plan plan.json] [--layer id] [--out report.json] [--review review.html]   check native animation samples',
        '  pixel-art motion <scene> --views plan.json [--subject object] [--w n --h n] [--out report.json] [--review review.html]   check authored views',
        '  pixel-art feature-rebind <document.json> <plan.json> [--scene source --replacement scene] [--graph hierarchy.json --decals paint.json] --out bundle.json [--report review.json]',
        '  pixel-art track <document.json> --selection id --binding id --views plan.json [--out report.json] [--review review.html]   track a bound selection',
        '  pixel-art correct <document.json> <plan.json> [--out report.json] [--review review.html] [--apply artifact.json] [--patch edit.json] [--approval digest]   apply approved edits to cels, rest charts, or shot keys',
        '  pixel-art reprobe <document.json> --binding id --before view.json [--after view.json] --selection id|--rect x,y,w,h [--out report.json] [--invalidate checked.json]   check edited source bindings',
        '  pixel-art multiview <document.json> <plan.json> [--out report.json] [--patch edit.json] [--review review.html]   combine approved view marks on a bound surface',
        '  pixel-art paint-lighting <scene> [--subject object [--part name]] [--steps N] [--ranges .75,1,1.5] [--out directory]   compare paint, finish and lighting',
        '  pixel-art rules <design.json> [--frame id] [--layer id] [--art-shot id] [--out report.json]   inspect asset art rules and scene settings',
        '  pixel-art lint <design.json> [--frame id] [--art-shot id] [--layer id|--cel id] [--kind issue] [--finding id] [--out report.json]   locate craft findings',
        '  pixel-art draw <design.json> [--frame id] [--layer id] [--color-mode auto|indexed|rgba]   export editable paint',
        '  pixel-art inspect <design.json> --at x,y [--frame id] [--scene scene.json | --source-view view.json] [--binding id] [--destination ids] [--references] [--out report.json]   show pixel contributors',
        '  pixel-art edit <design.json> [--frame id]   work on a native indexed frame',
        '  pixel-art edit <design.json> <edit.json> --out result.json   write an edit and print its receipt',
        '  pixel-art stack export <document.json> --out deck.json   open in the layer Workshop',
        '  pixel-art stack import <deck.json> --out document.json',
        '    art-rules destination: set or remove versioned art rule profiles and scopes',
        '    protection destination: set or remove named pixel locks across frames',
        '    layers destination: add, update, reorder, set-cel, remove, merge-down, flatten-group, and flatten',
        '    raster cleanup tool: stair, fragment, outline, and cluster within a selection',
        '    adjustments destination: curves, hue-saturation, gradient, replace, dither, and outline by scope',
        '    canvas destination: crop, trim, pad, resize, or resample all frames',
        '  pixel-art replay <design.json> <receipt.json> --out result.json   verify and reproduce an edit with the same options',
        '            --scene <bound scene> for native edits; --shot-hit-frame <index> to sample skipped shot hits',
        '  pixel-art session init <directory> <design.json> [--scene scene.json]   start a persistent edit session',
        '  pixel-art texels init <directory> <source.json>   open a persistent object texel edit session',
        '  pixel-art texels run <directory> <command.json> [--out file]   select, protect, brush, preview, undo or redo object texels',
        '  pixel-art texels watch <directory> <views.json> [--out directory]   track a cluster across native views',
        '  pixel-art texels status <directory> [--out file]   inspect the saved object texel edits',
        '  pixel-art schema [--out schema.json]   publish command schemas, examples, destination inputs and evidence',
        '  pixel-art session run <directory> <command.json> [--scene scene.json | --source-view view.json] [--out result.json]   run SDK commands, batches, recipes and review exports',
        '  pixel-art session <apply|draw|mask|recolor|transform> <directory> <patch.json>   stage or apply a guarded edit',
        '  pixel-art session <status|begin|preview|commit|cancel|undo|redo|validate|inspect|sample|select|snap|brush|copy|timeline|targets> <directory>',
        '  pixel-art session export <directory> [--artifact document|scene|layer-deck|stamp|png|shot-corrections|splat-fit|scan-paint] --out file',
        '  pixel-art session export <directory> --artifact preset --preset preset.json --out directory',
        '  lint <id ...> [--map]              pixel-art lint: orphans, doubles, jaggies, banding, pillow shading, noise, colours',
        '  review <id> [--ref pic --px 2]     a sheet of fixed shots (four sides, top, low, far, near, close), beside the last one',
        '  tasks plan <plan.json>   validate native artifact tasks and show dependency order',
        '  tasks run <plan.json> --out directory [--resume --budget limits.json --progress]   execute and cache native artifact tasks',
        '  tasks serve <plan.json> --out directory [--port N --host IP --budget limits.json --tls-cert CERT --tls-key KEY]   host an approved task recipe',
        '  tasks manifest <worker-url>   show the registered recipe, declared assets and limits',
        '  tasks submit <worker-url> <plan.json> [--budget limits.json --wait]   queue a task job',
        '  tasks status|cancel <worker-url> <job-id>   inspect progress and receipts or cancel a job',
        '  tasks fetch <worker-url> <job-id> <task-id> <artifact-id> --out path   download and verify an artifact',
        '  sweep <scene> <plan.json> --out directory   render still and clip contact sheets across settings and seeds',
        '  sweep pin <report-or-directory> <run-id|sample-id|tile> --out pin.json   save one exact case',
        '  sweep compare <report> <left> <right> --out directory   export matched view differences',
        '  sweep rank <report> --out ranking.json   order candidates by approval results',
        '  sweep apply <pin.json> --out controls.json [--scene]   write selected scene controls',
        '  sweep replay <pin.json> --out directory   render the saved case',
        '  sweep nearby <pin.json> <offsets.json> --out directory   vary numeric settings around the saved case',
        '  variants <id> --seeds 3,7,12 [--group silhouette|openness|wear --motion]  render a ranked seed contact sheet',
        '  atlas <id> [--directions 8 --pitches 0,0.7 --w 96 --h 96 --fps 12 --maps depth,normal,emission,silhouette]',
        '    --adaptive-views [--min-directions 4 --view-probes 64 --view-error .045 --view-protect JSON --view-review]',
        '           [--clips plan.json] bake named sprite clips from one seekable source',
        '             [--cutout-mipmaps coverage|average --alpha-cutoff 0.5] [--impostor-blend depth-reprojected]  export a transparent sprite atlas',
        '  camera-review <scene> --from 0 --to 2 --frames 5 --w 160 --h 96   export-sized frames and framing checks',
        '  silhouette-review <scene> --directions 8 --w 96 --h 96   paired export-size views and edge contrast',
        '  transition-review <scene> [--plan file.json] --w 160 --h 90 [--out sheet.png]',
        '  reference-clip <plan.json> --out directory [--beat ID | --at seconds] [--mode side-by-side|swipe|difference] [--sheet]',
        ...require('./effect-clip-command.js').usage.map(command=>'  '+command.replace('ink-studio ','')),
        '    compare native frames around midnight, weather beats, or cuts [--scale N --fail-on-flags]',
        '  pose-review <id> [--directions 8 --w 96 --h 96]  review named poses at sprite resolution',
        '  character-rig templates   list reusable character components',
        '  character-rig assemble <plan.json> [--out rig.json]   place and join character components',
        '  character-rig inspect <rig.json> [--pose pose.json --out report.json]   inspect joints and constraints',
        '  character-rig solve <rig.json> <targets.json> [--out pose.json --require-solved]   solve whole-body IK',
        '  character-rig bind <rig.json> <bind-plan.json> --out binding.json   bind meshes, splats and proxies to one rig',
        '  character-rig preview <rig.json> <binding.json> <pose.json> [--view view.json] --out directory   render and capture a bound pose',
        '  character-motion catalog <rig.json> <motion.json> [--out index.json]   list clips, controls and resolved contact windows',
        '  character-motion sample <rig.json> <motion.json> <clip> [--at seconds --out pose.json --free --require-solved]   mix clips and solve contacts',
        '  character-motion edit <rig.json> <motion.json> <edits.json> --out motion.json   edit keys, saved rig controls or layer erasers',
        '  character-motion retarget <rig.json> <motion.json> <clip> <target-rig.json> <plan.json> --out motion.json [--report report.json --require-solved]   bake editable controls with transferred contacts',
        '  skinned-crowd bake <plan.json> --out take.json [--require-contacts]   bake skinned agents, tissue, terrain contact and ragdoll poses',
        '  skinned-crowd sample <plan.json> <take.json> [--frame N --out frame.json]   export the visible posed surfaces and diagnostics',
        '  skinned-crowd preview <plan.json> <take.json> --out frame.png [--frame N]   render a saved headless crowd frame',
        '  channels discover <plan.json> [--out index.json]   discover animation, audio and simulation channels',
        '  channels filter <plan.json> <stage> [--out trace.json]   filter a named channel',
        '  channels blend <plan.json> <stage> [--out trace.json]   combine aligned channels',
        '  channels resample <plan.json> <stage> [--out trace.json]   change a channel clock',
        '  channels route <plan.json> [--out controls.json]   publish named frame controls',
        '  channels run <plan.json> [--out report.json]   publish comparable traces, routes and source clocks',
        '  motion-review <id> [--finding kind-or-id] [--out report.json]  inspect motion findings and focused playback ranges',
        '  clip-sequence <id> [--handoff 0] [--out report.json]  inspect clip instances, retimed cues, and handoffs',
        '  animation-graph <graph.json> [--at seconds] [--inputs file.json] [--out report.json]  inspect poses and event responses',
        '  data-inputs <scene or catalog> [dataset] [--sample JSON --t seconds --rows --out report.json]  inspect typed source data',
        '  randomness <recipe.json> [--samples 16 --out report.json]  inspect named authoring streams and distributions',
        '  math-fields <field.json> [--point x,y,z --time n --integrate seconds --out report.json]  inspect procedural math fields',
        '  flow-map new [--size width,height] [--bounds minU,minV,maxU,maxV] [--out map.json]  create an empty flow map',
        '  flow-map paint <map.json> <stroke.json> [--out painted.json]  paint velocity into a map',
        '  flow-map inspect <map.json> --at u,v [--out report.json]  read the sampled velocity and native cell',
        '  flow-map editor [map.json] --out editor.html  open an offline brush editor and solver previews',
        '  splat-footprints <shape|profile.json> [--rotation n --stretch x,y --softness n --point x,y --preview file.png --out report.json]  inspect native splat silhouettes',
        '  render-grid <hex|triangle|diamond|settings.json> [--size 8 --point x,y --bounds x,y,w,h --out report.json]  inspect tessellating cells',
        '  pixel-lighting <scene.json> --out frame.png [--frame lighting.json]  render an indexed 2D lighting scene',
        '  render-graph <graph.json> [--w 900 --h 620 --out report.json]  inspect effect resolution and memory/work budgets',
        '  music audition <recipe.json> --out directory   compare audiovisual phrase variations',
        '  music arrange <arrangement.json> [--out plan.json]   compile motifs and roles into a score',
        '  music analyze <arrangement.json> [options.json]   inspect repetition, phrasing and rendered dynamics',
        '  music suggest <arrangement.json> [options.json]   propose editable and auditionable changes',
        '  music phrase <options.json>   generate a two- or four-bar melodic phrase',
        '  music production <mode> <recipe.json> [config.json]   arrange, mix, audition and render adaptive music',
        '  music production cue-map <recipe.json> [map.json]   apply or inspect a cue-wide arrangement map',
        '  music production voice-lead <recipe.json> <settings.json>   search inner lines around locked outer tracks',
        '  music production search-locked <recipe.json> <brief.json> --out DIR [--render]   search scoped arrangement edits',
        '  music production keep-locked <search.json> <selection.json> --out recipe.json   keep an editable locked take',
        '  music production compose-piece [brief.json] --out DIR [--render]   create competing 90–120 second scores',
        '  music production search <recipe.json> <brief.json>   shortlist distinct cue, phrase and note revisions',
        '  music production pocket <recipe.json> <brief.json>   compare written rhythm and microtiming independently',
        '  music production inspect-instrument <patch.json>   validate modular voice routing and modulation',
        '  music production instrument-library   list instruments, ranges and gestures',
        '  music production instrument-pack NAME [settings.json] --out DIR   export a stock instrument and its WAVs',
        '  music production play-kit <instrument.json> <performance.json> --out DIR   play a portable pad kit',
        '  music production drop-gestures --out DIR   capture, comp and audition played drop gestures',
        '  music production drop-studies [dnb|dubstep|rave] --out DIR   print editable dance drop studies and drum auditions',
        '  music production instrument-benchmark suite.json --clap-host host.json --out DIR   compare instruments on the same performance and mix',
        '  music production instrument-presets   list ready-to-play phrase-aware patches',
        '  music production sound-library   list the recorded native sound packs',
        '  music production sound-pack ID --out DIR   export patches, WAVs, provenance and a mix rack',
        '  music production groove <recipe.json> [mapping.json]   transfer performance timing, accents and gates',
        '  music mix render recipe.json [--focus-track file.json|off] --out directory   render routed audio, inserts, automation and taps',
        '  music mix audition recipe.json --strip ID --insert ID --out directory   print a matched insert comparison and difference',
        '  music mix meter input.wav [--out report.json]   measure loudness, true peak and mono compatibility',
        '  music mix translate <plan.json> --out directory   audition measured devices and check bass-dependent cues',
        '  music mix monitor input.wav --mode mono|small-speaker|stereo --out directory   audition the mix',
        '  music rack list|describe [rack]   discover built-in racks or inspect a definition',
        '  music rack state rack [settings.json] --out state.json   save recalled macro automation',
        '  music rack render|audition rack recipe.json --out directory   render a rack or compare with bypass',
        '  music rack plugin-info|plugin-state alias [settings.json] --clap-host manifest.json   inspect or save CLAP state',
        '  '+require('./music-sound-recipe.js').usage+'   render reproducible one-shot audio',
        '  '+require('./music-sound-recipe.js').mutationUsage+'   generate a bounded family of one-shots',
        '  '+require('./music-sound-recipe.js').replayUsage+'   rebuild a kept sound audition',
        ...require('./room-impulse-capture.js').usage.map(line=>'  '+line),
        ...require('./output-latency.js').usage.map(line => '  ' + line),
        '  '+require('./world-sound-pack.js').usage,
        '  '+require('./world-sound-pack.js').auditionUsage,
        '  music instrument analyze|audition|build recipe.json --out path   turn a take bank into labeled playable zones',
        '  music instrument discover|keep-discovery file.json [selection.json] --out dir',
        '  music instrument workshop|audition-workshop|keep-workshop file.json [settings.json] --out dir',
        '  music instrument align-session|analyze-session|build-session recipe.json [settings.json] --out dir',
        '  music instrument audition-session|audition-session-takes recipe.json [settings.json] --out dir',
        '  music instrument fit|audition-fit recipe.json --out dir   fit and audition editable instruments from a recording',
        '  music deliver recipe.json --out directory [--strict]   print BWF stems, M&E, loops, cue sheet and editorial timeline',
        '  music separate <recording.wav> [settings.json] --out directory   split into editable harmonic and percussive tracks',
        '  music repair <audio-source> settings.json --out output   render before, repaired and removed dialogue',
        '  music post from-story <handoff.json> --out project.json   open the editable dialogue and printed roles together',
        '  music post <relink|room|repair|review> <input> <settings.json> --out directory',
        '  music post export <project.json> [settings.json] --out directory   write a REAPER project and exact Ink sources',
        '  music post import <handoff-directory> <reaper-return.json> --out directory   apply addressed edits and verify stems',
        '  music editorial spot-foley recipe.json --out project.json   spot paired Foley takes from committed world contacts',
        '  music editorial inspect|render project.json --out output   spot and print editorial audio',
        '  music editorial edit|reconform project.json changes.json --out output   revise or preview a new cut',
        '  music groove extract <recipe.json> [--out groove.json]   measure a WAV or MIDI performance',
        '  music groove inspect <score.json> [focus.json] [--json]   show written, played, trigger and audible timing',
        '  music groove edit <score.json> <edits.json> --out edited.json   trim a sample or adjust a phrase gap',
        '  music groove audition <score.json> <edits.json> --out directory   print matched mixes and timing tables',
        '  music motif plan recipe.json --out plan.json   plan four musical roles for a single recording',
        '  music motif audition recipe.json [settings.json] --out directory   compare roles over one score window',
        '  music motif keep|render recipe.json selection.json --out directory   replay or keep an editable sample role',
        '  music timbre analyze|project|match <recipe.json> [settings.json]   derive or compare recording gestures',
        '  music timbre evolve recipe.json [settings.json] --out directory   hand off one measured sound across playable instruments',
        '  music timbre audition|arrange <recipe.json> [settings.json] --out directory   play or keep a timbre orchestration',
        '  music timbre palette <coastal|metal-breath|broken-beat> --out directory   export playable patches and PCM',
        '  music critique foreground <recipe.json> <settings.json> --out directory   compare arrangement-aware mix moves',
        '  music critique diagnose cue.json request.json --out clips   compare a masking or groove hypothesis',
        '  music critique listener-pack|listener-run|listener-score file.json [responses.json] --out path',
        '  music critique inspect <recipe.json> <request.json> --out directory   listen to and measure an addressed passage',
        '  music critique compare <recipe.json> <edits.json> --out directory   audition exact repairs against the original',
        '  music critique apply <recipe.json> <comparison.json> <decision.json> --out directory   keep the chosen edit and reason',
        '  music critique plan <recipe.json> <brief.json>   measure a passage and propose editable comparisons',
        '  music critique listen <recipe.json> <plan.json> [settings.json] --out directory   export a blind listening pack',
        '  music critique prioritize <recipe.json> <questions.json> --out directory   pick consequential blind pairs',
        '  music critique archive-ballot <memory-directory> <review-key.json> <ballot.json>   retain a judgment and its audio',
        '  music critique keep <recipe.json> <review-key.json> <decision.json> --out directory   keep a voted edit and reason',
        '  music critique remember <memory-directory> <reference.json>   archive a contextual blind decision',
        '  music critique recall <memory-directory> <query.json>   recall matching blind choices and reasons',
        '  music critique tag <source.wav> <settings.json> --out directory   keep a tagged listening excerpt',
        '  music critique find <index.json> [query.json]   find listening clips and past decisions by intent',
        '  music live replay <timeline.json> <route.json> --out directory   render live engine audio and explanations',
        '  music rehearsal capture <world.run.json> <settings.json>   capture exact world music and cue events',
        '  music rehearsal compare <timeline.json> <trace|route|world-run.json> --out directory [--capture settings.json]',
        '  music rehearsal capture-score <timeline.json> <settings.json>   capture standalone clock updates',
        '  music rehearsal run <timeline.json> <suite.json> --out directory   audit and audition the same recorded traces',
        '  music rehearsal regression <timeline.json> <routes.json> --out directory [--assert version]',
        '  music rehearsal keep <timeline.json> <revision.json> [trace.json] --out recipe.json   save a timeline variant',
        '  music session compose <session.json> <brief.json> --out directory',
        '  music session audition-phrase <session.json> <settings.json> --out directory',
        '  music session arrange-performance <session.json> <brief.json> --out directory',
        '  music session listening-round|listening-evidence <session.json> <request.json> --out directory',
        '  music session keep-listening-repair <session.json> <pick.json> --out directory',
        '  music session record-round|keep-round <review-key.json> <ballot-or-pick.json> --out directory',
        '  music session performance-ballot <session.json> <brief.json> --out directory',
        '  music session record-ballot <review-key.json> <ballot.json> --out directory',
        '  music session inspect|trace|edit|render|preview recipe.json [settings.json] --out output   comp and audition score and audio takes',
        '  music session handoff recipe.json --out directory [--clap-host manifest.json]   export a DAW project, MIDI and stems',
        '  music session play recipe.json [settings.json] [--port N] [--out kept.json]   play, record and comp takes in the live desk',
        '  music session jam recipe.json [bank.json] [--port N] [--out arrangement.json]   launch clips and capture a pass',
        '  music session compare recipe.json comparison.json --out clips',
        '  music session experiment|keep-experiment session.json settings.json --out dir',
        '  music session stream recipe.json   keep a warm session for JSON-line edits and auditions',
        '  music atmosphere plan recipe.json --out plan.json   arrange beds, calls and recurring gestures',
        '  music atmosphere render recipe.json [plan.json] --out directory   mix an editable plan and print atmosphere stems',
        '  music atmosphere audition recipe.json comparison.json --out directory   compare density and level over one score',
        '  music jam branch jam.json branches.json --out branched.json   fork or sweep playback treatments',
        '  music jam inspect jam.json   list branch ancestry, playback speeds and rack states',
        '  music jam render|audition|keep library jam.json settings.json --out directory   play, compare or print a passage',
        '  music jam recover library sample-id --out directory   open a print’s editable source',
        '  music gestures <ingest|generate|search|audition|keep> <library> <recipe or query>   build and audition a searchable gesture bank',
        '  music gestures inspect <library> [session]   inspect sessions, takes and aligned recordings',
        '  music samples <add|search|get> <library> [recipe or ID]   capture and find reusable samples',
        '  music samples <slice|edit|render|audition> <library> <ID or project> [settings.json]   edit sample audio',
        '  music samples warp <library> <ID or project> settings.json --out directory   warp or repitch sample audio',
        '  music samples kit <library> kit.json performance.json --out directory   play a sample kit and export its stems',
        '  music samples print <library> recipe.json --out directory   print dry and/or wet graph taps as reusable samples',
        '  music pads program pattern.json [settings.json] --out performance.json   resolve a pad pattern',
        '  music pads compose score.json --out performance.json [--report trace.json]   compose recorded slices',
        '  music pads capture recording.json routes.json --out performance.json   capture timestamped pad pulses',
        '  music pads edit performance.json edits.json --out revised.json   edit captured hits by ID',
        '  music soundfont <file.sf2> <preset.json> --out directory   sample a SoundFont preset with FluidSynth',
        '  music revise <plan.json> <edits.json> [--out revised.json]   revise unpinned parts and bindings',
        '  music reference <plan.json> --part ID --section ID [--out motif.json]   recover an audition idea',
        '  patch help   edit, wire, inspect and run typed audiovisual patches from the CLI',
        '  story validate|describe|preview <file.json> [story-id]   validate or inspect versioned story definitions',
        '  story help   list story commands',
        '  story describe <file.json> [story-id] --inventory      list role schemas and required interfaces',
        '  story preview <file.json> [story-id] [--format json|text|dot] [--out file] [--strict]   export potential story routes',
        '  story instantiate <template.json|story-pack-bundle> <instance.json> [--template ID]',
        '  sim preflight <world.json> [--strict]   check world bindings and story routes before stepping',
        '  sim scheduler <world|checkpoint|run> [--ticks N] [--incident document/story]   explain incident eligibility and commitments',
        '  sim why|why-not <world|checkpoint|run> document/story [--offer | --role ID | --actor system/agent | --stage [ID] | --outcome ID]',
        '    [--spec casting.json] [--ticks N] [--trace]   explain an offer, actor, stage, or ending',
        '    sim run|preflight <world.json> --storyteller ID   select an authored incident profile',
        '  story catalog <story.json> [story.json ...]   discover authored incidents',
        '  story events <recording|fixture|story-run-bundle> [--format json|markdown|timeline|events|envelopes]',
        '  story cues <recording|fixture|envelopes|story-run-bundle> <plan.json> [--format sheet|timeline] [--out file]',
        '  story timeline <recording|fixture|envelopes|story-run-bundle> [--story id/name] [--from-tick N --to-tick N]',
        '    [--plan markers.json] [--out timeline.json]   export editable scene markers',
        '  '+require('./story-effects.js').usage,
        '  '+require('./story-audio.js').usage,
        '  '+require('./directional-captions.js').usage,
        '  '+require('./story-audition.js').usage,
        '  '+require('./story-editorial.js').usage,
        '  '+require('./story-presentation.js').usage,
        '  story performance <recording|fixture|events|cue-sheet> <plan.json> --out directory [--asset-registry catalog.json]',
        '  story shots <recording> [--timeline file --story id/name --from-tick N --to-tick N --limit N --out plan.json]',
        '  story shots-review <recording> <plan.json> --out directory [--all --w N --h N]',
        '  sim cast <world|checkpoint|run> --spec casting.json   explain who qualifies for a story role',
        ...require('./patch-cli.js').usage.split('\n').map(line => '  ' + line.replace(/^ink-studio /, '')),
        '  graph nodes [--json]   list registered graph operations and their ports',
        '  graph describe <op> [--json | --example]   show schema, units, limits and a runnable example',
        '  graph material <project-or-material.json> [--id ID] [--base settings.json] [--output-usages maps.json] [--metadata metadata.json] [--out material.json]   open or save an editable material graph',
        '  graph material-info <material.json> [--audience workspace|publication]   show authored metadata and thumbnail information',
        '  graph material-presets <material.json> [--instance ID]   inspect named presets and instance changes',
        '  graph material-presets <material.json> <request-or-package.json> [--out material.json]   edit, apply or import presets',
        '  graph material-presets <material.json> --export presets.json [--presets ID,ID]   export a portable preset package',
        '  graph material-parameters <material.json> [--instance ID] [--inputs values.json]   inspect exposed parameters',
        '  graph material-parameters <material.json> <request.json> [--out material.json]   batch expose, set or reset parameters',
        '  graph material-bitmap <material.json> <id|request.json> [--out material.json]   inspect or edit a bitmap resource',
        '  graph material-vector <material.json> <id|request.json> [--out material.json]   inspect or edit an SVG resource',
        '  graph material-font <material.json> <id|request.json> [--out material.json]   inspect or edit TrueType resources',
        '  graph texture-info <texture> [--page N | --channels R,G,B,A]   reopen and validate a material texture or layered PSD',
        '  graph material-visibility <material.json> [--inputs values.json] [--instance ID] [--scope GROUP/PATH]   show inspector visibility and expression diagnostics',
        '  graph material-library [registry.json] [--audience library|workspace|publication] [--query TEXT] [--tag TAG] [--offset N] [--limit N] [--out directory]',
        '  graph subgraph <material.json> <request.json> [--out material.json]   inspect or edit reusable material instances',
        '  graph publish-subgraph <material.json> --out group.json [--revision N]   publish a reusable definition',
        '    graph execution commands accept --instance ID for material graph files',
        '    use --base-context context.json to supply material inheritance providers',
        '  graph validate|plan <project.json> [--inputs values.json]   validate and describe a headless graph',
        '    graph plan --memory   estimate peak raster buffers before execution',
        '  graph dependencies <project.json> [--json]   list direct and nested group files and pins',
        '  graph impact <group.json> [--root folder] [--json]   find consumers of a shared group',
        '  graph snapshot <project.json> [--inputs values.json] [--seed N] [--at T]   capture graph bindings and asset hashes',
        '  graph diff <before.json> <after.json> [--json]   explain node, port and named output changes',
        '  graph lighting-room <project.json> <plan.json> --out directory   review a material under HDRI and reusable camera rigs',
        '  graph displacement-preview <project.json> <plan.json> --out directory   compare flat, parallax and tessellated graph height',
        '  graph material-preview <project.json> <plan.json> --out directory   link a native material carrier to its UV maps',
        '  graph validate-material <project.json> [--output NAME | --node PATH --port NAME] [--channel NAME] [--profile profile.json] [--out directory]',
        '  graph inspect <project.json> [--output NAME | --node PATH --port NAME | --map ID [--component r|g|b|a]] [--out directory]',
        '  graph geometry <project.json> [--inputs values.json --at seconds --seed N --capture NODE[:PORT],... --out directory]   inspect typed geometry and node work',
        '  graph evaluate <project.json> [--inputs values.json --at seconds --seed N --capture NODE[:PORT],... --out directory]   evaluate in software and record texture and port work',
        '  graph run <project.json> [--inputs values.json --at seconds --seed N --out directory]',
        '    run, inspect, batch, clip, session: --workers N   schedule eligible branches on 1–8 workers',
        '    run, inspect, batch, clip: --cache DIR [--cache-bytes N --cache-entries N]   reuse graph artifacts on disk',
        '  graph clip <project.json> --output NAME --from FRAME --to FRAME --out directory',
        '    [--fps N|N/D --warmup FRAMES --cuts FRAME,FRAME --format frames|apng|both|sample --clock file.json --render-options file.json]',
        '    --format sample [--capture-options file.json]   retain a reusable visual span with aligned planes',
        '    --controls routes.json [--controls-input NAME]   replay named controls at the exact frame rate',
        '  graph batch <project.json> <cases-or-sweep.json> [--out directory]   run named cases or a Cartesian sweep',
        '    --resume --out directory   keep verified cases and retry failures',
        '    --progress ndjson   stream case and batch records',
        '  graph capture <request.json> [--adapters host.cjs --out file]   capture or send via a registered host adapter',
        '  graph inspect-pxc <project.pxc> [--out info.json]   inspect a Pixel Composer container',
        '  graph import-pxc <project.pxc> --out graph.json [--translate | --adapters host.cjs --using ID]   import saved art or translate editable nodes',
        '  graph verify-pxc <project.pxc> <references.json> [--out report.json]   compare editable branches to source PNG frames',
        '  graph session <project.json> [--protocol ndjson --out directory]   serve requests using a warm graph',
        '  material-controls <material.json> [--palette colors.json --out report.json]  inspect shared material controls',
        '  light-emitters <lights.json> [--at seconds --out report.json]  inspect shaped lights and cookies',
        '  typography <type.json> [--font font.ttf --at seconds --out report.json]  inspect glyph layout and animation',
        '  camera-impulses <motion.json> [--at seconds --eye x,y,z --yaw radians --pitch radians --out report.json]  inspect camera motion',
        '  camera-rig <scene or world> [--at seconds --camera-shot ID --out report.json]  sample a shot and its clearance',
        '  take sample <take.json> --frame N [--iteration N --resume checkpoint.json --checkpoint file.json --out report.json]',
        '  take map <clock-map.json> [--format report|timeline] [--out file.json]   map events and dialogue words through an exact editorial cut',
        '  take render-av <recipe.json> --out directory   publish synchronized picture controls, PNGs and WAV',
        '  take mouth-cels <recipe.json> --out directory   align a voice read and review native-grid mouth holds',
        '  take audition-handoff <recipe.json> --out directory   audition sound leads and delays against fixed picture',
        '  take blind-review <brief.json> --out directory   assign one of three matched audiovisual review excerpts',
        '  take blind-review-score <review-key.json> <ballots-directory> --out directory   compare action, cause and impact by version',
        '  take approve-audio <plan.json> --out report.json   check decoded audio for timing, true peak and loop seams',
        '  take approve-video <plan.json> --out directory   check decoded video for palette, accent and flicker damage',
        '  take review-flashes <plan.json> --out directory   trace composited and decoded flashes and verify a reduced-flicker preview',
        '  take check-sync <recipe.json> [--out report.json] [--fail-on-flags]   compare visible contact and rendered attack',
        '  scene-pose capture <scene.json> <edits-or-scene.json> --at seconds --out poses.json   capture only changed timeline properties',
        '    [--sequence poses.json --id name --duration seconds --hold seconds --blend ease]',
        '  scene-pose apply <scene.json> <poses.json> --out scene.json   overlay sparse pose ranges onto the timeline',
        '  scene-record capture <scene.json> <plan.json> [--input changes.ndjson] --out take.json   capture timed scene manipulation',
        '  scene-record apply <scene.json> <take.json> --out scene.json   overdub a take or punch selected timeline channels',
        '  timeline <scene> [--at seconds] [--from seconds --to seconds] [--out report.json]  sample tracks and export cues',
        '  authored-contacts <id> [--at seconds] [--out report.json]  inspect contact ranges and socket transfer timing',
        '  motion-fx <id> [--at seconds] [--out report.json]  inspect keyed FX layers and sampled effect output',
        '  cloth-review <id> [--pose seconds] [--through seconds] [--bake take.json] [--compact]  preview a cloth pose and optionally bake it',
        '  wardrobe bake <plan.json> --out take.json [--cache directory]   sew and simulate garment layers for deterministic replay',
        '  wardrobe sample <plan.json> <take.json> [--frame N --out frame.json]   export panels, groom paths and articulated feather meshes',
        '  wardrobe preview <plan.json> <take.json> --out frame.png [--frame N --view view.json]   render a saved wardrobe frame',
        '  animation-timeline <id> [--state context.json] [--stage block|spline|polish] [--at seconds] [--part name]',
        '    [--loop start,end|off] [--finding kind-or-id|off] [--direction index] [--fix accept|mute|enable|remove]',
        '    [--preview directory] [--frames count --w width --h height] [--before] [--out report.json]',
        '  retarget <source> <target> [--clip name|--motion clip.json] [--profile name|file.json]',
        '    [--source-map file.json --target-map file.json] [--travel scaled|unscaled|in-place] [--fps rate]',
        '    [--bake clip.json] [--preview directory] [--at seconds|--frames count] [--direction index] [--out report.json]',
        '  retarget --profiles  show built-in role templates',
        '  passes <id> [--channels opaque-surface,part-motion,strands] [--previous seconds]   save art-pixel render passes',
        '  inspect-gltf <asset.gltf|asset.glb> [--scene N] [--ray ox,oy,oz,dx,dy,dz] [--out inspection.json]   list Gaussian and mesh parts',
        '  surface-pixel <id> --at x,y [--t seconds]   inspect the opaque native art-pixel owner',
        '  strand-pixel <id> --at x,y [--t seconds] [--previous seconds]   inspect visible strand hits on the native art grid',
        '  strand-review <id> --w 160 --h 96 [--curve-quality file.json] [--from 0 --to 3 --camera-orbit 20] [--out directory]',
        '  export-deep <id> [--t 0,1,2] [--layers 16] [--reflection id] --out file.exr|directory   export native deep OpenEXR',
        '  deep-shot inspect <plate.exr> [--pixel x,y --out receipt.json]   inspect native deep samples',
        '  deep-shot run <plan.json> --out directory   align, edit and composite a deep shot sequence',
        '  deep-shot operators   list native deep effect operators and their parameters',
        '  export-layers <id> [--t 0,1,2 | --from 0 --to 2 --n 3] [--part-motion on] [--compositing file.json] [--out directory]   export RGBA and compositing layers',
        '  export-scene <scene|world|take> --out directory [--formats still,loop,replay,embed]',
        '    --audio soundtrack.json [--mux CODEC --adapters host.cjs]   export aligned WAV stems and optional video',
        '    --loop-join   inspect the actual frame join and excluded endpoint on a clip or scene export',
        '    export.json includes WebGL compatibility across sampled frames',
        '    --w width --h height --still-scale 2 --t seconds --from 0 --to 2 --fps 12 --embed-config file.json',
        '  scene-replay <recording.json> --out output.png [--at seconds]   save a frame from a replay',
        '  scene-replay <recording.json> --embed --out embed.html [--embed-config file.json]   package a replay for the web',
        '  scene-stage resolve <stage.json> --out bundle.json [--root directory]   compose layers into a native project',
        '  scene-stage explain <stage.json> [--at /path --out report.json]   trace active layers and resolved values',
        '    Stage inputs accept --stage-selection <name>, --stage-variants <id=choice,...> and --stage-payloads <id=on|off,...>',
        '  project pack <scene|take|experiment|story-pack|story-run.json> --out <bundle.json> [--root directory --revision N]',
        '    [--asset-pack file --paint file --attachments file]',
        '  project inspect <bundle.json>   show the bundle version, entry path and retained files',
        ...require('./agent-project.js').usages.map(line => '  ' + line),
        '  assets lock <draft.json> --out catalog.json | assets validate <catalog.json> | assets resolve <catalog.json> <ID> <revision>',
        '  render @namespace/scene@revision --asset-registry catalog.json   render a pinned scene',
        '  project unpack <bundle.json> --out new-directory   extract a portable project',
        '  project verify <experiment-or-story-bundle.json> [--out report.json --compare-engine]',
        '  curve-subdivision-review [--out directory --chrome executable --hardware]  compare dense and adaptive finite spans',
        '  curve-bake <scene> [--object name --part part --normals on --out directory]  bake curve cards and depth ribbons',
        '  curve-bake-review [--out directory --chrome executable --hardware]  compare native curves, ribbons, and rebuilt cards',
        '  strand-lod-review [--out directory --chrome executable --hardware --motion]  compare individual strands, groups and cards',
        '  strand-shadow-review [--out directory --motion]  compare full and budgeted strand shadows and layered transmission',
        '  surface-growth-review [--out directory --chrome executable --hardware --motion]  review surface-grown strands through skinning and edits',
        '  finite-curve-review [--out directory --chrome executable --hardware --orbit]  compare interactive GPU curves with the headless renderer',
        '  hybrid-depth-review [--out directory --chrome executable --hardware]  capture matched hybrid-depth views and controls',
        '  environment-parity [--fixture observatory --out directory --chrome executable]  compare matched CLI and WebGL environment frames',
        '  passes <id> --channels environment --px1   export sky, fog transmittance, precipitation, reflections and foreground coverage',
        '  render|sheet|clip <id> or sim render <file> --passes environment   write environment passes beside the export',
        '  render|sheet|clip <id> --look pack/look|file.json|off [--passes target,mask,materialId]',
        '    --look-select JSON --look-params JSON --look-strength N   override an asset binding for the preview',
        '  shimmer <id> [--mode orbit|zoom|pan|still --frames 24]  how many pixels flicker over a move, and a GIF of it',
        '  crisp <id ...|all> [--t 2 --map]   how crisp at its own pixel size: stray pixels, specks, flat area, finest frequencies,',
        '                              against the pixel-art references (--map: where the stray pixels and drawn edges are)',
        '',
        'any command that plays a diorama takes --poke 2:x,y,z (tap it at 2 seconds, toward that point; several with ;)',
        'sun options: --live-sun on|off --sun-direction x,y,z --sun-ambient n --sun-intensity n --shadow-map-size n --shadow-bias n --sun-shadows off --shadow-strand-spans n --shadow-strand-layers n',
        'shadow art: --shadow-art file.json|off for baked JSON scenes and live sun',
        'color clusters: --color-clusters file.json|off for material-specific cluster size, grain and protection',
        'pass quality: --pass-quality file.json|off for background, particles and secondary reflections',
        'shot lighting: --shot-lighting on|off|file.json   scope lights, channel ramps and spill',
        'reflection detail: --reflection-detail on|off   compare the authored core, streaks and distance clusters',
        'selective transparency: --splat-order selective --transparency-settings file.json --transparency-report file.json',
        'reflection proxies: --reflection-proxies on|off and render --reflection-report file.json',
        'brushwork: --brushwork on|off   compare surface-aligned paint at export size',
        'shadow bands: --shadow-band-paint on|off   compare painted lighting thresholds',
        'diffuse ramps: --diffuse-ramps on|off   compare authored diffuse ramps',
        'shade normals: --shade-normals on|off   compare authored diffuse normals',
        'detail-preserving relighting: --relighting on|off|file.json --sky-time seconds',
        'bounce options: --sky-bounce color|preset|off --ground-bounce color|preset|off --sky-bounce-intensity n --ground-bounce-intensity n',
        'cloud options: --cloud-field cirrus|coastal-stratus|cumulus|storm-front|file.json|off --cloud-representation auto|card|impostor|volume|off --cloud-self-shadows on|off --cloud-shadows on|off --cloud-shadow-strength 0..1 --cloud-shadow-softness units',
        'translucent silhouette options: --translucent-silhouettes file.json|off',
        'curve splats: render or clip a curve-splat-scene JSON with --curve-mode splats|curves. --curve-splats off shows the legacy carriers.',
        '    --curve-width file.json|off   art-pixel width rules for curve materials',
        '    --curve-subdivision on|off|pixels   refine finite spans for the target art grid',
        '    --curve-lod on|off   authored curve distance simplification and aggregation',
        'motional pixel coverage: --motional-coverage on|off|file.json',
        'celestial options: --celestial-tracks on|off|file.json',
        'sky options: --sky-environment file.json|off --sky-time seconds --sky-profile track=profile --sky-transitions file.json|off --sky-reflections scene|material',
        'weather options: --weather-binding on|off|file.json --retained-weather on|off --weather-fronts on|off --weather-tracks on|off --world-precipitation on|off|file.json --rain-impacts on|off|file.json',
        'wind options: --wind-field on|off|file.json',
        'lightning options: --lightning on|off|file.json',
        'exposure options: --scene-exposure on|off|file.json',
        'aerial options: --aerial-perspective on|off --aerial-start units --aerial-density per-unit --aerial-contrast 0..1',
        'view options: --directional-uv-report report.json (render) --surface off (no finish layers) --pbr-materials file.json|off --pbr-shadows on|off --pbr-specular-sampling on|off --facing-colors off --directional-colors off --water off --reflections off --reflection-probes off --transmission off --surface-detail-kits off --atmosphere off --edges off (no edge sprites) --yaw --pitch --zoom 2 --target x,y,z --w 900 --h 620 --px 2 (screen pixels per art pixel) --px1 (native art pixels) --tone stipple|off --raw (no palette) --colored (smooth body-colored contours) --fine (inked detail: colours looked up per pixel) --bounce (bounce light baked in) --focus x,y,z[,near,far,coarse] (uneven detail) --follow [stretch,broad] (dabs along the form) --adaptive-sampling on|off|file.json --clean (remove lone pixels) --camera-shot id --ortho [on|off] (override authored projection) --cols 4 --out file.png --seed n',
        'socket emitter options: --atmosphere-emitters on|off|file.json',
        'animated splat options: --splat-fields on|off|file.json',
        'sprite options: --sprite-atlas on|off|atlas.json --sprite-at x,y,z --sprite-scale n --sprite-atlas-mode card|impostor|scenery --sprite-reconstruction auto|geometry|sprite --impostor-blend nearest|depth-reprojected --protected-lod guard.json|off',
        '                --sprite-cels edits.json|off --sprite-playback once|loop',
        'shaped fog options: --shaped-atmosphere on|off|file.json --volume-cutouts on|off|file.json',
        'atmosphere bands: --atmosphere-depth-bands on|off|file.json',
        'shoreline options: --shore-foam on|off',
        'lighting options: --highlight-cels on|off --cutout-shadows on|off --shadow-shells on|off --volume-local-lights on|off --volume-local-shadows on|off',
        'silhouette protection: --silhouette-protection on|off|file.json',
        'joint load priorities: --joint-priority file.json|off',
        'shared focus track: --focus-track file.json|off',
        'layered horizon: --horizon-bands on|off|file.json',
        'staging: --fov radians | --focal-length mm [--sensor-height mm] --focus-distance units --composition u,v --camera-staging on|off|file.json --camera-guides [on|off] --depth-of-field [on|off]',
        'art direction: --art-direction on|off|painted-pixel|storm-silhouette|soft-dawn|file.json',
        'shared rendering: --strict-contract [on|off] --step-animation [on|off]',
        '  render <id> --compatibility-report [on|off]   save WebGL compatibility beside the preview',
        '  clip <id> --compatibility-report [on|off]   save WebGL compatibility across the previewed frames',
        'effect palette options: --effect-palettes on|off|file.json',
        'asset art rules: --art-rules design.json [--art-frame id] [--art-shot id]',
        'art options: --palette-remap off --color-curves off --lut <file.cube|file.json|off> --color-stack <file.json|off> --ink on|off|file.json --ink-shot file.json --effects off --emissive-finishes off --stable on|off|file.json --stable-detail on|off|file.json --coverage-filter on|off|file.json --surface-history on|off|file.json --protected-pixels on|off|file.json --edge-filter on|off|file.json --contact-shadows on|off|file.json --area-lights on|off|file.json --bounce-probes on|off|file.json --snap on|off --dither-space screen|world|object|view --dither-spacing n --dither-origin x,y,z --resolve native|coverage|clusters --splat-order center|surface|selective --transparency-settings file.json --splat-coverage legacy|continuous|soft --splat-footprints on|off --palette-sampling off --semantic-mipmaps off --simulation-material-layers off --relief-lod auto|geometry|normal|painted|off --render-grid hex|triangle|diamond|off --grid-size 8 --grid-angle 0 --grid-aspect 1 --grid-gap 0 --grid-origin x,y --sdf-assist on|posed|off|file.json --traced-lighting file.json|off --splat-fit file.json|off --surface-decals off --stable-transparency on|off|blend --fragment-budget N --inspection file.json|off --inspection-focus id --composite file.json|off --cutaway file.json|off --render-graph file.json|off --shutter on|off|file.json --afterimages file.json|off --reconstruction file.json|off --volume-scale 2 --volume-steps 8 --volume-jitter off|blue-noise|spatiotemporal'
    ];
    if (opt.json) {
      const commands = [...Object.keys(CMD), ...worldCommands].sort();
      console.log(JSON.stringify({ commands, lines }, null, 2));
    } else console.log(lines.join('\n'));
  },
  hierarchy() {
    return require('./hierarchy.js')(pos,opt,lib());
  },
  'cable-route'() {
    return require('./cable-route.js').command(pos,opt,lib(),build);
  },
  curve() {
    return require('./curve.js')(pos, opt, lib());
  },
  surface() {
    return require('./geometry-authoring.js').surface(pos, opt, lib().KIT.procedural.rationalSurface);
  },
  'terrain-set'() {
    return require('./terrain-set.js')(pos, opt, lib());
  },
  volume() {
    return require('./sparse-volume.js')(pos, opt, lib());
  },
  attributes() {
    return require('./geometry-authoring.js').attributes(pos, opt, lib().KIT.procedural.attributeAuthoring);
  },
  ornament() {
    return require('./ornament.js')(pos, opt, lib(), outputFile);
  },
  palette() {
    if (pos[0] === 'cvd-repair') {
      if (pos.length !== 3 || ['w', 'h', 't', 'out'].some(key => opt[key] === true) || artPixelSize !== undefined && artPixelSize !== 1)
        die('Use palette cvd-repair <scene> <plan.json> [--out directory] at native art size');
      const directory = outputFile('color-vision-palette-repair');
      const report = require('./color-vision-repair-command.js').run(pos[2], directory, { build: () => buildPreview(pos[1]), pose,
        view: defaults => view({ w: num('w', defaults.w), h: num('h', defaults.h), t: num('t', defaults.t), transparent: onOffOption('transparent') }) });
      console.log(report.status + ':', report.weakBefore, '→', report.weakAfter, 'weak pairs. Wrote', directory);
      return;
    }
    if (pos[0] === 'sequence') {
      if (pos.length !== 2 || Object.keys(opt).some(key => key !== 'out') || opt.out === true)
        die('Use palette sequence <plan.json> [--out directory]');
      const directory = outputFile('sequence-palette');
      const report = require('./sequence-palette-command.js').run(pos[1], directory, { build, pose });
      console.log(report.palette.length + ' shared swatches across ' + report.shots.length + ' shots. Wrote', directory);
      return;
    }
    if (pos[0] === 'plot') return require('./palette-plot.js')(pos.slice(1), opt, lib(), outputFile);
    if (pos[0] === 'fit') return require('./palette-fit.js').fit(pos.slice(1), opt, lib(), outputFile);
    if (pos[0] === 'dither-review') return require('./palette-fit.js').review(pos.slice(1),opt,lib(),outputFile);
    if (pos[0] === 'check') {
      if (pos.length!==3 || ['out','w','h','px','cols','t'].some(key=>opt[key]===true))
        die('Use palette check <scene> <plan.json> [--w N --h N --px N --cols N] [--out directory]');
      const [,scene,source]=pos;
      const plan=JSON.parse(fs.readFileSync(path.resolve(source),'utf8'));
      const directory=outputFile('palette-checks'), files={board:'board.png',report:'report.json'};
      const inputs=[scene,source].map(name=>fs.statSync(path.resolve(name),{throwIfNoEntry:false})).filter(Boolean);
      for (const name of Object.values(files)) {
        const existing=fs.statSync(path.join(directory,name),{throwIfNoEntry:false});
        if (existing && inputs.some(input=>input.dev===existing.dev && input.ino===existing.ino))
          die('Choose palette check outputs separate from the scene and plan');
      }
      const {image,report}=require('./palette-checks.js').checkPaletteShot(buildPreview(scene),{
        plan,pose,view:view({t:num('t',0),transparent:onOffOption('transparent')}),
        width:num('w',160),height:num('h',96),columns:num('cols')
      });
      fs.mkdirSync(directory,{recursive:true});
      PNG.write(path.join(directory,files.board),image.w,image.h,image.rgb);
      fs.writeFileSync(path.join(directory,files.report),JSON.stringify({...report,files},null,2)+'\n');
      console.log(report.summary.passed,'checks passed,',report.summary.failed,'failed. Wrote',directory);
      for (const check of report.checks) if (!check.passed)
        console.error(check.id + ' failed in ' + check.failed + ' of ' + check.evaluations + ' samples');
      if (!report.passed) process.exitCode=2;
      return;
    }
    if (pos[0] === 'save-look') {
      if (pos.length !== 2 || Object.entries(opt).some(([key,value])=>!['pack','out'].includes(key) || typeof value !== 'string'))
        die('Use palette save-look <approved.json> [--pack pack.json] [--out pack.json]');
      const source = path.resolve(pos[1]), inputs = [];
      function read(file) {
        inputs.push(fs.statSync(file));
        return JSON.parse(fs.readFileSync(file,'utf8'));
      }
      const approved = read(source);
      for (const [field,key] of [['palette','reference'],['ramp','review'],['ramp','approved'],['dither','review']])
        if (typeof approved?.[field]?.[key] === 'string')
          approved[field][key] = read(path.resolve(path.dirname(source),approved[field][key]));
      const pack = opt.pack === undefined ? undefined : JSON.parse(fs.readFileSync(path.resolve(opt.pack),'utf8'));
      const result = lib().KIT.authoring.assetPacks.savePaletteLook(approved,pack);
      const output = opt.out && outputFile('palette-look.json');
      const existing = output && fs.statSync(output,{throwIfNoEntry:false});
      if (existing && inputs.some(input=>input.dev===existing.dev && input.ino===existing.ino))
        die('Write the pack separately from the approval and analysis reports');
      return require('./look.js').write([JSON.stringify(result,null,2)+'\n'],output);
    }
    if (pos[0] === 'compare') {
      if (pos.length !== 3 || ['out','t','cols','threshold','heatmap-max','region-limit'].some(key=>opt[key]===true))
        die('Use palette compare <scene|checkpoint> <palettes.json> [--out directory]');
      const [,scene,plan] = pos;
      const palettes = JSON.parse(fs.readFileSync(path.resolve(plan),'utf8'));
      const requested = num('t',0);
      if (!Number.isFinite(requested)) die('Palette comparison time must be finite');
      const snapshot = worldCLI().lookSnapshot(scene);
      const world = snapshot ? require('./look-preview.js').override(snapshot,opt,lib()) : buildPreview(scene);
      const t = snapshot?.lookSnapshot?.time ?? requested;
      if (!snapshot) pose(world,t);
      const {reference,alternatives,report,image} = require('./palette-compare.js').compareShotPalettes(world,view({
        w:num('w',280),h:num('h',160),t,transparent:onOffOption('transparent'),palettes,columns:num('cols',3),
        threshold:num('threshold'),heatmapMax:num('heatmap-max'),regionLimit:num('region-limit')
      }));
      const directory = outputFile('palette-comparison');
      const files = {'comparison.png':image,'reference.png':reference};
      for (const [i,{id,image,heatmap}] of alternatives.entries()) {
        const prefix = String(i+1).padStart(2,'0')+'-'+id;
        const artwork = prefix+'.png', error = prefix+'-error.png';
        files[artwork] = image;
        files[error] = heatmap;
        report.alternatives[i].files = {artwork,error};
      }
      report.files = {comparison:'comparison.png',reference:'reference.png'};
      const inputs = [scene,plan].map(file=>fs.statSync(path.resolve(file),{throwIfNoEntry:false})).filter(Boolean);
      for (const name of [...Object.keys(files),'comparison.json']) {
        const existing = fs.statSync(path.join(directory,name),{throwIfNoEntry:false});
        if (existing && inputs.some(input=>input.dev===existing.dev && input.ino===existing.ino))
          die('Choose palette comparison outputs separate from the inputs');
      }
      fs.mkdirSync(directory,{recursive:true});
      for (const [name,{w,h,rgb,alpha}] of Object.entries(files)) PNG.write(path.join(directory,name),w,h,rgb,alpha);
      fs.writeFileSync(path.join(directory,'comparison.json'),JSON.stringify(report,null,2)+'\n');
      console.log('wrote matched palette comparison to',directory);
      return;
    }
    if (pos[0] === 'stages') {
      if (pos.length!==2 || ['select','allowed','hue-threshold','min-chroma','limit','t','out'].some(key=>opt[key]===true))
        die('Use palette stages <scene> [--select JSON] [--allowed JSON] [--out directory]');
      const t=num('t',0);
      if (!Number.isFinite(t)) die('Palette stage time must be finite');
      const world=buildPreview(pos[1]);
      pose(world,t);
      const {rasters,report,image}=require('./palette-stages.js').reviewPaletteStages(world,view({
        w:num('w',240),h:num('h',150),t,transparent:onOffOption('transparent'),
        select:opt.select===undefined ? undefined : JSON.parse(opt.select),
        allowed:opt.allowed===undefined ? undefined : JSON.parse(opt.allowed),
        hueThreshold:num('hue-threshold',22),minChroma:num('min-chroma',.025),limit:num('limit',12)
      }));
      const directory=outputFile('palette-stages'), files={comparison:'comparison.png',report:'stages.json'};
      for (const [name,frame] of Object.entries(rasters)) if (frame) files[name]=name+'.png';
      const input=fs.statSync(path.resolve(pos[1]),{throwIfNoEntry:false});
      for (const name of Object.values(files)) {
        const existing=fs.statSync(path.join(directory,name),{throwIfNoEntry:false});
        if (existing && input && existing.dev===input.dev && existing.ino===input.ino)
          die('Choose stage output files separate from the scene');
      }
      fs.mkdirSync(directory,{recursive:true});
      for (const [key,frame] of Object.entries({...rasters,comparison:image})) {
        if (frame) PNG.write(path.join(directory,files[key]),frame.w,frame.h,frame.rgb,frame.alpha);
      }
      fs.writeFileSync(path.join(directory,files.report),JSON.stringify({...report,files},null,2)+'\n');
      console.log('wrote render-stage palette review to',directory);
      return;
    }
    if (['readability','weather','darks'].includes(pos[0])) {
      const weather=pos[0]==='weather', darks=pos[0]==='darks';
      if (pos.length!==2 || ['plan','select','directions','pitches','t','times','w','h','cols','out']
        .some(key=>opt[key]===true) || darks && opt.select!==undefined)
        die('Use palette '+pos[0]+' <scene> '+(darks ? '[--plan file.json]' : '[--select JSON | --plan file.json]')+
          ' [--directions N --times t1,t2] [--out directory]');
      const world=buildPreview(pos[1]), settings=view({t:num('t',0),transparent:onOffOption('transparent')});
      const authored=weather ? world.paletteWeatherReview : darks ? world.shadowReadability : world.readabilityReview;
      const source=opt.plan===undefined ? authored??{} : JSON.parse(fs.readFileSync(path.resolve(opt.plan),'utf8'));
      if (!source || Object.getPrototypeOf(source)!==Object.prototype) die('Review plan needs a JSON object');
      const plan={...source};
      if (opt.select!==undefined) plan.subjects=[{id:'Subject',select:JSON.parse(opt.select)}];
      if (opt.times!==undefined) {
        plan.states=list('times').map(time=>({id:time+' s',time}));
        if (weather && !plan.states.some(state=>state.id===plan.baseline)) delete plan.baseline;
      }
      if (opt.directions!==undefined || opt.pitches!==undefined) {
        const angles=require('./sprite-atlas.js').exportViews(world,{directions:num('directions',8),yaw:settings.yaw,
          pitch:settings.pitch,pitches:opt.pitches===undefined ? undefined : list('pitches')});
        plan.views=angles.map(({yaw,pitch},i)=>({id:'View '+(i+1),yaw,pitch}));
      }
      const run=weather ? require('./palette-weather.js').reviewPaletteWeather :
        darks ? require('./shadow-readability.js').reviewShadowReadability : require('./readability-review.js').reviewSubjectReadability;
      const {image,report}=run(world,{
        plan,view:settings,pose,width:num('w',160),height:num('h',96),columns:num('cols')
      });
      const directory=outputFile(weather ? 'palette-weather' : darks ? 'shadow-readability' : 'readability-review');
      const files={comparison:'comparison.png',report:'review.json'};
      const sources=[pos[1],opt.plan].filter(Boolean).map(name=>fs.statSync(path.resolve(name),{throwIfNoEntry:false}));
      for (const name of Object.values(files)) {
        const file=fs.statSync(path.join(directory,name),{throwIfNoEntry:false});
        if (file && sources.some(source=>source && source.dev===file.dev && source.ino===file.ino))
          die('Choose review output files separate from the scene and plan');
      }
      fs.mkdirSync(directory,{recursive:true});
      PNG.write(path.join(directory,files.comparison),image.w,image.h,image.rgb);
      fs.writeFileSync(path.join(directory,files.report),JSON.stringify({...report,files},null,2)+'\n');
      console.log('wrote',weather ? 'palette weather review to' : darks ? 'shadow readability review to' : 'subject readability review to',directory);
      return;
    }
    if (pos[0] === 'shimmer') {
      if (pos.length!==2 || ['from','to','fps','out','window','min-delta','min-coverage','w','h']
        .some(key=>opt[key]===true) || ['animate','include-view'].some(key=>opt[key]!==undefined&&opt[key]!==true))
        die('Use palette shimmer <scene> [--from 0 --to 3 --fps 12] [--include-view] [--animate] [--out directory]');
      const world=buildPreview(pos[1]), fps=num('fps',12), directory=outputFile('palette-shimmer');
      const playback=opt.animate && [];
      const {image,report}=require('./palette-shimmer.js').reviewPaletteShimmer(world,{
        from:num('from',0),to:num('to',3),fps,window:num('window',3),minDelta:num('min-delta',.025),
        minCoverage:num('min-coverage',.8),width:num('w',160),height:num('h',96),
        includeView:opt['include-view']===true,
        view:view({transparent:onOffOption('transparent')}),pose,camera:clipCamera(world)??undefined,
        onFrame:playback ? frame=>playback.push(PNG.packFrame(frame)) : undefined
      });
      const files={comparison:'comparison.png',...(playback && {playback:'playback.png'})};
      fs.mkdirSync(directory,{recursive:true});
      PNG.write(path.join(directory,files.comparison),image.w,image.h,image.rgb);
      if (playback) fs.writeFileSync(path.join(directory,files.playback),PNG.encodeAnimation(playback,fps));
      fs.writeFileSync(path.join(directory,'review.json'),JSON.stringify({...report,files},null,2)+'\n');
      console.log('wrote palette shimmer review to',directory);
      return;
    }
    if (pos[0] === 'chart') return require('./palette-chart.js')(pos.slice(1), opt, lib(), outputFile);
    if (pos[0] === 'pairs') return require('./palette-pairs.js')(pos.slice(1),opt,lib(),outputFile);
    if (pos[0] === 'inspect') {
      if (pos.length !== 2 || typeof opt.at !== 'string' || !/^\d+\s*,\s*\d+$/.test(opt.at) ||
          ['t','out'].some(key=>opt[key] === true))
        die('Use palette inspect <scene> --at x,y [--out report.json]');
      const t = num('t',0);
      if (!Number.isFinite(t)) die('Palette pixel inspection time must be finite');
      const world = buildPreview(pos[1]);
      pose(world,t);
      const report = require('./palette-pixel.js').inspectPalettePixel(world,
        view({t,at:list('at'),transparent:onOffOption('transparent')}));
      const json = JSON.stringify(report,null,2)+'\n';
      if (!opt.out) return process.stdout.write(json);
      const file = outputFile('palette-pixel.json');
      if (file === path.resolve(pos[1])) die('Choose a report path separate from the scene');
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,json);
      return;
    }
    if (pos[0] === 'error') {
      if (pos.length !== 2 || ['threshold','heatmap-max','region-limit','t','out'].some(key=>opt[key] === true))
        die('Use palette error <scene> [--threshold .06] [--heatmap-max .20] [--region-limit 20] [--out directory]');
      const t = num('t',0);
      if (!Number.isFinite(t)) die('Palette error review time must be finite');
      const world = buildPreview(pos[1]);
      pose(world,t);
      const result = require('./palette-error.js').reviewQuantizationError(world,view({ t,
        transparent:onOffOption('transparent'), threshold:num('threshold',.06),
        heatmapMax:num('heatmap-max',.20),regionLimit:num('region-limit',20) }));
      const directory = outputFile('palette-error');
      const files = Object.fromEntries(['graded','resolved','heatmap'].map(key=>[key,key+'.png']));
      fs.mkdirSync(directory,{recursive:true});
      for (const [key,name] of Object.entries(files)) {
        const {w,h,rgb,alpha} = result[key];
        PNG.write(path.join(directory,name),w,h,rgb,alpha);
      }
      fs.writeFileSync(path.join(directory,'error.json'),JSON.stringify({...result.report,files},null,2)+'\n');
      console.log('wrote palette error review to',directory);
      return;
    }
    if (pos[0] === 'distributions') {
      const scene=opt.scene, render=opt.render;
      if (pos.length!==2 || Boolean(scene)===Boolean(render) ||
          ['scene','render','settings','bins','alpha','out','t'].some(key=>opt[key]===true))
        die('Use palette distributions <reference.png> [--scene scene | --render frame.png] [--out directory]');
      const source=path.resolve(pos[1]), directory=outputFile('palette-distributions');
      const files={report:path.join(directory,'distributions.json'),preview:path.join(directory,'comparison.png')};
      const inputs=[source,render ?? scene].map(name=>fs.statSync(path.resolve(name),{bigint:true,throwIfNoEntry:false}));
      for (const file of Object.values(files)) {
        const prior=fs.statSync(file,{bigint:true,throwIfNoEntry:false});
        if (prior && inputs.some(input=>input && input.dev===prior.dev && input.ino===prior.ino))
          die('Choose output files separate from the reference and render inputs');
      }
      const settings=opt.settings===undefined ? {} : JSON.parse(fs.readFileSync(path.resolve(opt.settings),'utf8'));
      if (!settings || typeof settings!=='object' || Array.isArray(settings)) die('Palette distribution settings need a JSON object');
      const analysis={...settings,...(opt.bins!==undefined && {bins:num('bins')}),...(opt.alpha!==undefined && {alpha:opt.alpha})};
      let frame=render, shot;
      if (scene) {
        const t=num('t',0);
        if (!Number.isFinite(t)) die('Palette distribution time must be finite');
        const world=buildPreview(scene);
        pose(world,t);
        frame=R.render(world,view({t,transparent:onOffOption('transparent')}));
        shot={scene:world.id ?? scene,time:t,pixelSize:frame.px};
      }
      const {report,image}=require('./palette-distributions.js').comparePaletteDistributions(source,frame,analysis);
      if (shot) report.studio.shot=shot;
      report.preview={file:'comparison.png',width:image.w,height:image.h};
      fs.mkdirSync(directory,{recursive:true});
      PNG.write(files.preview,image.w,image.h,image.rgb);
      fs.writeFileSync(files.report,JSON.stringify(report,null,2)+'\n');
      console.log('wrote',files.preview,'and',files.report);
      return;
    }
    if (pos[0] === 'ramp-review') {
      const scene = opt.scene, role = opt.role;
      if (pos.length>2 || (!pos[1] && (!scene || !role)) || (role && (!scene || pos[1])) ||
          (opt.pixels !== undefined && !scene) ||
          ['scene','role','pixels','positions','direction','max-deviation','max-gap','reversal-tolerance','out','t']
            .some(key=>opt[key]===true))
        die('Use palette ramp-review [ramp.json] [--scene scene --role name] [--pixels JSON] [--out report.json]');
      const source = pos[1] && path.resolve(pos[1]);
      const input = source ? JSON.parse(fs.readFileSync(source,'utf8')) : {};
      const definition = Array.isArray(input) ? {stops:input} : input;
      const settings = { ...definition, ...(opt.positions !== undefined && {positions:JSON.parse(opt.positions)}),
        ...(opt.direction !== undefined && {direction:opt.direction}),
        ...(opt['max-deviation'] !== undefined && {maxDeviation:num('max-deviation')}),
        ...(opt['max-gap'] !== undefined && {maxGap:num('max-gap')}),
        ...(opt['reversal-tolerance'] !== undefined && {reversalTolerance:num('reversal-tolerance')}) };
      let report;
      if (scene) {
        const t = num('t',0);
        if (!Number.isFinite(t)) die('Ramp review time must be finite');
        const world = buildPreview(scene);
        pose(world,t);
        const pixels = opt.pixels === undefined ? undefined : JSON.parse(opt.pixels);
        report = require('./ramp-review.js').reviewRampShot(world,view({ ...settings,role,pixels,t,
          transparent:onOffOption('transparent') }));
      } else report = lib().KIT.palette.reviewRamp(settings);
      const json = JSON.stringify(report,null,2)+'\n';
      if (!opt.out) return process.stdout.write(json);
      const file = outputFile('ramp-review.json');
      if (file === source || scene && file === path.resolve(scene)) die('Choose an output separate from the ramp and scene inputs');
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,json);
      return;
    }
    if (pos[0] === 'usage') {
      if (pos.length !== 2 || ['select','rare-pixels','rare-share','t','out'].some(key=>opt[key] === true))
        die('Use palette usage <scene> [--select JSON] [--rare-pixels 3] [--rare-share .001] [--out report.json]');
      const t = num('t',0);
      if (!Number.isFinite(t)) die('Palette usage time must be finite');
      const select = opt.select === undefined ? undefined : JSON.parse(opt.select);
      const world = buildPreview(pos[1]);
      pose(world,t);
      const report = require('./palette-usage.js').paletteUsage(world,view({t,select,transparent:onOffOption('transparent'),
        rarePixels:num('rare-pixels',3),rareShare:num('rare-share',.001)}));
      const json = JSON.stringify(report,null,2)+'\n';
      if (!opt.out) return process.stdout.write(json);
      const file = outputFile('palette-usage.json');
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,json);
      return;
    }
    if (pos[0] === 'extract') {
      if (pos.length !== 2 || Object.entries(opt).some(([key,value])=>!['size','alpha','out'].includes(key) || value === true))
        die('Use palette extract <reference.png> [--size 32] [--alpha visible|opaque|all] [--out report.json]');
      const source = path.resolve(pos[1]);
      const report = require('../index.js').readReferencePalette(source,{size:num('size',32),alpha:opt.alpha});
      const json = JSON.stringify(report,null,2)+'\n';
      if (!opt.out) return process.stdout.write(json);
      const file = outputFile('reference-palette.json');
      const input = fs.statSync(source), output = fs.statSync(file,{throwIfNoEntry:false});
      if (output && input.dev === output.dev && input.ino === output.ino)
        die('Write the palette report to a separate file from the reference image');
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,json);
      return;
    }
    if (pos[0] === 'lighting') {
      if (pos.length !== 2 || (opt.approve !== undefined && opt.approve !== true) || opt.out === true)
        die('Use palette lighting <source-or-draft.json> [--approve] [--out file.json]');
      const input = JSON.parse(fs.readFileSync(path.resolve(pos[1]), 'utf8'));
      const api = lib().KIT.palette.lightingRamps;
      const data = opt.approve ? api.approve(input) : api.suggest(input);
      const json = JSON.stringify(data,null,2)+'\n';
      if (!opt.out) return process.stdout.write(json);
      const file = outputFile(opt.approve ? 'lighting-roles.json' : 'lighting-draft.json');
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,json);
      return;
    }
    if (pos[0] === 'field') {
      if (pos.length !== 2 || ['t', 'w', 'h', 'saturation', 'view', 'out', 'format'].some(key => opt[key] === true))
        die('Use palette field <field.json> [--t seconds] [--saturation 0–1] [--view nearest|error|boundary] [--format png|data] [--w width --h height --out file]');
      const input = JSON.parse(fs.readFileSync(path.resolve(pos[1]), 'utf8'));
      if (!input || Array.isArray(input) || typeof input !== 'object') die('A palette field needs a JSON object');
      const { type = 'hue-brightness', ...definition } = input;
      const ramp = ['spectrum','primary','grayscale'].includes(type);
      const chroma = ['complementary','desaturation'].includes(type);
      if (!ramp && !chroma && !['hue-brightness','polar','coverage'].includes(type))
        die('Palette field type must be hue-brightness, polar, coverage, complementary, desaturation, spectrum, primary or grayscale');
      if (opt.view !== undefined) {
        if (type !== 'coverage') die('--view applies to coverage fields');
        definition.view = opt.view;
      }
      if (opt.saturation !== undefined) definition.saturation = num('saturation');
      const polar = type === 'polar', api = lib().KIT.palette;
      const compile = type === 'hue-brightness' ? api.hueBrightness : api[type];
      const field = ramp ? api.ramp({type,...definition}) : chroma ? api.chromaField({type,...definition}) : compile(definition);
      const time = num('t',0);
      if (!Number.isFinite(time)) die('Palette field time must be finite');
      const current = field.frame?.(time) ?? field;
      const format = opt.format ?? 'png', width = num('w', polar ? 128 : 192);
      if (format === 'data' && type === 'grayscale') {
        const json = JSON.stringify(current.report(width),null,2)+'\n';
        if (!opt.out) { process.stdout.write(json); return; }
        const file = outputFile('grayscale-ramp.json');
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,json);
        return;
      }
      if (format !== 'png') die('Palette fields use PNG, or data for a grayscale report');
      const image = current.raster(width, num('h', polar ? 128 : ramp ? 32 : 96));
      const name = ramp ? type+'-ramp' : chroma ? type+'-field' : polar ? 'polar-colour' : type === 'coverage' ? 'palette-coverage' : 'hue-brightness';
      save(name+'.png',image,image.alpha);
      return;
    }
    if (!pos[0]) die('palette needs a recipe, path or animation JSON file');
    const definition = JSON.parse(fs.readFileSync(path.resolve(pos[0]), 'utf8'));
    const api = lib().KIT.palette, time = num('t', 0);
    if (!Number.isFinite(time)) die('palette time must be finite');
    const result = definition.keys ? api.animate(definition).sample(time) :
      definition.anchors ? api.recipe(definition) : api.path(definition);
    const report = { palette: result.palette ?? result.hex, rgb: result.rgb,
      ...(result.roles && { roles: result.roles, ramps: result.ramps }),
      ...(result.time !== undefined && { time: result.time, phase: result.phase }) };
    const json = JSON.stringify(report, null, 2) + '\n';
    if (opt.out) { const file = path.resolve(opt.out); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, json); }
    else process.stdout.write(json);
  },
  authoring() {
    if (pos[0] === 'suggest-breakable') {
      if (pos.length !== 2 || typeof opt.at !== 'string' || opt.at.split(',').some(value => !value.trim()))
        throw new Error('Usage: ink-studio authoring suggest-breakable <scene> --at x,y,z [--radius 1] [--voxel .1] [--ids]');
      const { ids, ...suggestion } = lib().KIT.authoring.breakables.suggest(build(pos[1]), {
        at: list('at'), radius: num('radius'), voxel: num('voxel')
      });
      process.stdout.write(JSON.stringify({ ...suggestion, samples: ids.length, ...(opt.ids && { ids }) }, null, 2) + '\n');
      return;
    }
    return require('./authoring.js')(pos, opt, {
      scene,
      render(world) {
        const shot = R.render(world, view({ t: 0 }));
        const image = R.upscale(shot, opt.px1 ? 1 : shot.px);
        return PNG.encode(image.w, image.h, image.rgb);
      }
    });
  },
  'bounce-probes'() {
    const [action,id] = pos;
    if (action === 'review' && id && pos.length === 2 && typeof opt.out === 'string') {
      const directory = outputFile('bounce-probes-review');
      const names = ['baked.png', 'live.png', 'review.json', 'index.html'];
      const inputs = [id, opt['bounce-probes']].filter(value => typeof value === 'string').map(file => path.resolve(file));
      if (names.some(name => inputs.includes(path.join(directory, name)))) die('Write the review separately from its inputs');
      const report = require('./bounce-probes-review.js').review(buildPreview(id), directory, {
        pose, view, width: num('w', 184), height: num('h', 112), from: num('from', 0), to: num('to', 3), fps: num('fps', 12)
      });
      console.log('Compared', report.samples.length, 'native frames. Wrote', directory);
      return;
    }
    if (action === 'sample' && id && pos.length === 2) {
      const world=buildPreview(id), time=num('t',0);
      const sky=world.skyEnvironment && lib().KIT.skyEnvironment.compile(world.skyEnvironment).frame(time).sky;
      const sun=require('./live-sun.js').prepare(world.liveSun, liveSunOption(), time);
      const sample=require('./bounce-probes.js').createBounceProbeSampler(world,{
        bounceProbes:bounceProbesOption(),shotLighting:shotLightingOption(),time,sky,sun
      });
      return console.log(JSON.stringify(sample(list('at'),list('normal')),null,2));
    }
    if (action !== 'bake' || !id) die('Use bounce-probes bake, sample or review. See ink-studio help.');
    const world=build(id), override=bounceProbesOption();
    const data=lib().KIT.bounceProbes.bake(world,override===true ? world.bounceProbes : override ?? world.bounceProbes);
    if (!data?.probes.length) die('Bounce probe baking needs at least one authored probe');
    const file=outputFile(world.id+'-bounce-probes.json');
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify(data,null,2)+'\n');
    console.log('baked',data.probes.length,'bounce probes to',file);
  },
  'traced-lighting'() {
    if (pos.length!==1 || typeof opt.out!=='string' || opt.plan!==undefined && typeof opt.plan!=='string')
      die('Use traced-lighting <scene> --out asset.json [--plan settings.json --t 0]');
    const file=outputFile('traced-lighting.json'), plan=opt.plan && path.resolve(opt.plan);
    if (file===path.resolve(pos[0]) || file===plan) die('Write traced lighting separately from its inputs');
    const {bake}=require('./traced-lighting.js'), settings=plan ? JSON.parse(fs.readFileSync(plan,'utf8')) : {};
    const t=num('t',0);
    if (!Number.isFinite(t) || t<0 || t>3600) die('Traced lighting needs a valid scene time');
    const world=buildPreview(pos[0],{retainReferenceSdf:true});
    pose(world,t);
    const options=view({ w:96,h:64,t,px:1,renderGraph:false,renderGrid:false,inspection:false,
      composite:false,tracedLighting:false,splatFit:false,sdfAssist:false });
    let camera;
    R.render(world,{...options,...R.cameraCapture(options,value=>{camera=value;})});
    const asset=bake(world,options,camera,{...settings,samples:num('samples',settings.samples),
      bounces:num('bounces',settings.bounces),spacing:num('spacing',settings.spacing)});
    require('./asset-files.js').json(file,asset);
    console.log('Baked',asset.stats.litSites,'traced lighting sites to',file);
  },
  'splat-redistribute'() {
    if (pos.length!==1 || [opt.out,opt.plan,opt.report].some(value=>typeof value!=='string') ||
        opt.base!==undefined && typeof opt.base!=='string')
      die('Use splat-redistribute <scene> --plan operations.json --out fit.json --report review.json [--base fit.json]');
    const file=outputFile('redistributed-fit.json'), reportFile=path.resolve(opt.report), plan=path.resolve(opt.plan);
    const baseFile=opt.base===undefined ? undefined : path.resolve(opt.base);
    const inputs=[path.resolve(pos[0]),plan,baseFile];
    if (inputs.includes(file) || inputs.includes(reportFile) || file===reportFile)
      die('Write redistribution outputs separately from each other and from the inputs');
    const json=input=>JSON.parse(fs.readFileSync(input,'utf8'));
    const {target,operations,review}=json(plan);
    const {asset,report}=require('../index.js').planSplatRedistribution(buildPreview(pos[0],{retainSdf:true}),
      {target,operations,review,...(baseFile && {base:json(baseFile)})});
    const files=require('./asset-files.js');
    files.json(reportFile,report);
    if (!asset) {
      console.error('Redistribution failed its review. See',reportFile);
      process.exitCode=2;
      return;
    }
    files.json(file,asset);
    console.log('Wrote',report.operations.length,'reviewed splat topology operations to',file);
  },
  'stream-splats'() {
    return require('./stream-splats.js').command(pos,opt,lib().KIT);
  },
  'splat-attributes'() {
    return require('./splat-attributes-command.js').command(pos,opt,lib().KIT,buildPreview);
  },
  'splat-groups'() {
    if (pos.length!==1 || typeof opt.out!=='string' || typeof opt.plan!=='string' ||
        opt.base!==undefined && typeof opt.base!=='string' || opt.report!==undefined && typeof opt.report!=='string')
      die('Use splat-groups <scene> --plan groups.json --out fit.json [--base fit.json --report report.json]');
    const file=outputFile('splat-groups.json'), plan=path.resolve(opt.plan);
    const reportFile=opt.report===undefined ? undefined : path.resolve(opt.report);
    const baseFile=opt.base===undefined ? undefined : path.resolve(opt.base);
    const protectedPaths=[path.resolve(pos[0]),plan,baseFile];
    if (protectedPaths.includes(file) || reportFile && (protectedPaths.includes(reportFile) || reportFile===file))
      die('Write splat group outputs separately from inputs and each other');
    const json=input=>JSON.parse(fs.readFileSync(input,'utf8'));
    const {target,groups}=json(plan);
    const {asset,report}=require('../index.js').planSplatGroups(buildPreview(pos[0]),
      {target,groups,...(baseFile && {base:json(baseFile)})});
    const files=require('./asset-files.js');
    files.json(file,asset);
    if (reportFile) files.json(reportFile,report);
    console.log('Wrote',report.groups.length,'splat groups affecting',report.changedRows,'rows to',file);
  },
  'splat-fit'() {
    if (pos.length!==1 || typeof opt.out!=='string' || typeof opt.plan!=='string')
      die('Use splat-fit <scene> --plan approvals.json --out asset.json');
    const file=outputFile('splat-fit.json'), plan=path.resolve(opt.plan);
    if (file===path.resolve(pos[0]) || file===plan) die('Write splat fit separately from its inputs');
    const {views,...settings}=JSON.parse(fs.readFileSync(plan,'utf8'));
    if (!Array.isArray(views) || !views.length) die('Splat fit needs approval views');
    const inputPath=name=>{
      if (typeof name!=='string') throw new TypeError('Splat fit reference must name a file');
      const input=path.resolve(path.dirname(plan),name);
      if (input===file) die('Write splat fit separately from its reference images');
      return input;
    };
    const load=image=>require('./png.js').raster(inputPath(image));
    const loadDepth=name=>{
      const input=inputPath(name), count=settings.width*settings.height;
      if (!Number.isSafeInteger(count) || count<64 || count>512**2 || fs.statSync(input).size!==count*4)
        throw new RangeError('Splat fit depth needs a native-grid depth.f32le file');
      const bytes=fs.readFileSync(input);
      return Float32Array.from({length:count},(_,i)=>bytes.readFloatLE(i*4));
    };
    const asset=require('./splat-fit.js').fit(buildPreview(pos[0],{retainSdf:true}),{...settings,pose,view,
      views:views.map(entry=>({...entry,reference:load(entry.reference),mask:entry.mask && load(entry.mask),
        ...(entry.depth!==undefined && {depth:loadDepth(entry.depth)}),
        ...Object.fromEntries(['normal','pigment','pins'].filter(key=>entry[key]!==undefined).map(key=>[key,load(entry[key])]))}))});
    require('./asset-files.js').json(file,asset);
    const {resized,omitted,reshaped,repainted,validation}=asset.report;
    console.log('Resized',resized,'and omitted',omitted,'splats.',
      ...(reshaped!==undefined ? ['Reshaped',reshaped,'and repainted',repainted,'splats.'] : []),'Wrote',file);
    if (validation) console.log(validation.passed?'Passed':'Regressed on',validation.views,'held-out view(s).');
  },
  'path-ink'() {
    if (pos.length!==1 || typeof opt.out!=='string' || !/\.png$/i.test(opt.out) ||
        opt.plan!==undefined && typeof opt.plan!=='string' || artPixelSize!==undefined && artPixelSize!==1)
      die('Use path-ink <scene> [--plan look.json] --out frame.png [--t 0 | --from 0 --to 2 --fps 12]');
    const sequence=opt.to!==undefined || opt.from!==undefined || opt.fps!==undefined;
    const from=num(sequence?'from':'t',0), fps=num('fps',12), to=num('to',from+1);
    if (!Number.isFinite(from) || from<0 || from>3600 ||
        (sequence && (opt.t!==undefined || !Number.isFinite(to) || to<=from || to>3600 ||
        !Number.isFinite(fps) || fps<1 || fps>60)))
      die('Path ink needs a finite still time or a forward clip range at 1–60 FPS');
    const n=sequence ? Math.max(2,Math.round((to-from)*fps)) : 1;
    const file=outputFile('path-ink.png'), plan=opt.plan && path.resolve(opt.plan);
    const reportFile=file.replace(/\.png$/i,'')+'.path-ink.json';
    if ([file,reportFile].some(destination=>destination===path.resolve(pos[0]) || destination===plan))
      die('Write path ink outputs separately from their inputs');
    const api=require('./path-ink-render.js');
    const settings=api.settings({width:num('w',176),height:num('h',128),samples:num('samples',32),
      bounces:num('bounces',1),steps:num('steps',144),epsilon:num('epsilon',.001),seed:num('trace-seed',1),
      exposure:num('reference-exposure',1)},n);
    const world=buildPreview(pos[0],{retainReferenceSdf:true}), camera=clipCamera(world);
    const pathInk=plan ? JSON.parse(fs.readFileSync(plan,'utf8')) : world.look?.pathInk;
    if (!pathInk) die('Path ink needs a scene look or --plan');
    const finish=outputFinish(), frames=[], report=[];
    for (let i=0;i<n;i++) {
      const t=from+(sequence ? i/fps : 0);
      pose(world,t);
      const frame=api.renderPathInk(world,view({t,...camera?.(sequence ? i/(n-1) : 0),pathInk}),settings);
      report.push({time:t,...frame.stats});
      frames.push(finish(frame));
    }
    if (sequence) {
      fs.mkdirSync(path.dirname(file),{recursive:true});
      PNG.animate(file,frames,fps);
    } else require('./asset-files.js').write(file,PNG.encode(settings.width,settings.height,frames[0].rgb));
    require('./asset-files.js').json(reportFile,{format:'ink-studio/path-ink',version:1,settings,
      ...(sequence && {fps}),frames:report});
    console.log('Wrote',n,'path ink frame(s) to',file);
  },
  'color-management'() {
    if (pos.length!==1 || typeof opt.out!=='string' || Object.keys(opt).some(key=>!['out','json'].includes(key)))
      die('Use color-management <plan.json> --out directory [--json]');
    const result=require('./color-management-review.js').writeColorReview(pos[0],{directory:outputFile('color-management'),toolkit:lib()});
    console.log(opt.json?JSON.stringify(result,null,2):'Wrote '+result.views.length+' managed views to '+result.file);
  },
  async 'physical-reference'() {
    const flags={w:'width',h:'height',samples:'samples',bounces:'bounces',batch:'batch',seed:'seed',exposure:'exposure'};
    const names=['out','quality','denoise','resume',...Object.keys(flags)];
    if(pos.length!==1||typeof opt.out!=='string'||Object.entries(opt).some(([key,value])=>
      key==='json'?value!==true:!names.includes(key)||typeof value!=='string'||!value.trim()))
      die('Use physical-reference <plan.json> --out directory [--quality draft|studio|final --samples n --bounces n --batch n --denoise off|gentle|strong --resume file]');
    const choices=Object.fromEntries(Object.entries(flags).filter(([key])=>opt[key]!==undefined)
      .map(([key,name])=>[name,num(key)]));
    for(const key of ['quality','denoise','resume']) if(opt[key]!==undefined) choices[key]=opt[key];
    const result=await require('./physical-reference.js').writePhysicalReference(pos[0],
      {...choices,directory:outputFile('physical-reference'),toolkit:lib()});
    if(opt.json) console.log(JSON.stringify(result));
    else console.log('Traced',result.totalSamples,'samples per pixel. Wrote',result.file);
  },
  'sdf-reference'() {
    if (pos.length !== 1 || typeof opt.out !== 'string' ||
        opt.t !== undefined && (typeof opt.t !== 'string' || opt.t.split(',').some(value=>!value.trim())))
      die('Use sdf-reference <scene> --out directory [--t 0,1.2 --w 192 --h 120 --samples 32 --bounces 3]');
    if (artPixelSize !== undefined && artPixelSize !== 1) die('SDF reference renders at native art resolution');
    const directory = outputFile('sdf-reference');
    const relative = path.relative(directory,path.resolve(pos[0]));
    if (/^(?:index\.html|review\.json|frame-\d\d-[a-z]+\.png)$/.test(relative))
      die('Write the SDF reference separately from its inputs');
    const api = require('./sdf-reference-review.js');
    const settings = api.settingsFor({ width:num('w',192),height:num('h',120),times:list('t',[0]),
      samples:num('samples',32),bounces:num('bounces',3),epsilon:num('epsilon',.001),steps:num('steps',160),
      seed:num('trace-seed',1),exposure:num('reference-exposure',1) });
    const report = api.review(buildPreview(pos[0],{ retainReferenceSdf:true }),directory,{ ...settings,pose,view });
    console.log('Traced',report.frames.length,'native reference frames. Wrote',directory);
  },
  'hybrid-cage'() {
    if (pos.length !== 1 || typeof opt.plan !== 'string' || opt.out !== undefined && typeof opt.out !== 'string')
      die('Use hybrid-cage <scene.js> --plan file.json [--out directory --w pixels --h pixels --raw]');
    const file = path.resolve(opt.plan), directory = outputFile('hybrid-cage-review');
    if (file === path.join(directory, 'review.json')) die('Write the cage review separately from its input plan');
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    const report = require('./hybrid-cage-review.js').run(buildPreview(pos[0]), plan, directory,
      { kit: lib(), width: num('w', 256), height: num('h', 144), raw: !!opt.raw });
    console.log(report.poses.filter(pose => pose.ready).length, 'of', report.poses.length,
      'poses passed cage review. Wrote', directory);
  },
  'sculpt-detail'() {
    if (pos.length!==1 || typeof opt.plan!=='string' || opt.t===true ||
        opt.out!==undefined && typeof opt.out!=='string' || opt.object!==undefined && typeof opt.object!=='string')
      die('Use sculpt-detail <scene> --plan file.json [--out directory --object id --t seconds]');
    const directory=outputFile('sculpt-detail-review'), time=num('t',0);
    if (!Number.isFinite(time) || time<0 || time>3600) die('Sculpt detail review time must be 0–3600 seconds');
    const file=path.resolve(opt.plan), plan=JSON.parse(fs.readFileSync(file,'utf8'));
    const world=buildPreview(pos[0]);
    pose(world,time);
    const report=require('./sculpt-detail.js').run(world,plan,directory,{kit:lib(),time,objectId:opt.object,inputs:[pos[0],file]});
    console.log(report.object,'·',report.counts.applied,'eligible chart samples ·',report.changedSamples,'updated lattice samples. Wrote',directory);
  },
  'sculpt-contribution'() {
    return require('./sculpt-contribution.js')(pos, opt, file => {
      const descriptor = dataScene(file, undefined, { refreshTilesets: false });
      if (!descriptor.openEditor) throw new TypeError('Sculpt contribution edits need a plain editable JSON scene');
      return descriptor.openEditor();
    });
  },
  'assembly-review'() {
    return require('./assembly-review.js').command(pos, opt, file => {
      const descriptor = dataScene(file, undefined, { refreshTilesets: false });
      if (descriptor.project) return require('../index.js').createSceneEditor(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (!descriptor.openEditor) throw new TypeError('Assembly reviews need an editable JSON scene');
      return descriptor.openEditor();
    }, () => view({ w: num('w', 320), h: num('h', 240), t: num('t', 0) }));
  },
  'assembly-stretch'() {
    return require('./assembly-stretch.js')(pos, opt, file => {
      const descriptor = dataScene(file, undefined, { refreshTilesets: false });
      if (!descriptor.openEditor) throw new TypeError('Assembly stretches need a plain editable JSON scene');
      return descriptor.openEditor();
    });
  },
  'sculpt-split'() {
    return require('./sculpt-split.js')(pos, opt, file => {
      const descriptor = dataScene(file, undefined, { refreshTilesets: false });
      if (!descriptor.openEditor) throw new TypeError('Sculpt splits need a plain editable JSON scene');
      return descriptor.openEditor();
    });
  },
  'sculpt-stamp'() {
    return require('./sculpt-stamp.js')(pos, opt, lib().KIT.authoring.sculptStamps,
      (file, source) => dataScene(file, source, { refreshTilesets: false }));
  },
  'sculpt-guide'() {
    return require('./sculpt-guide.js')(pos, opt, lib().KIT,
      (file, source) => dataScene(file, source, { refreshTilesets: false }));
  },
  'painting-3d'() {
    return require('./painting-3d.js')(pos, opt, file => {
      const descriptor = dataScene(file, undefined, { refreshTilesets: false });
      if (!descriptor.openEditor) throw new TypeError('3D painting placement needs a plain editable JSON scene');
      return descriptor.openEditor();
    });
  },
  'painting-cels'() {
    return require('./painting-cels.js')(pos, opt, lib(),
      (file, source) => dataScene(file, source, { refreshTilesets: false }));
  },
  'painting-flow'() {
    return require('./painting-flow.js')(pos, opt, lib(), file => {
      const descriptor = dataScene(file, undefined, { refreshTilesets: false });
      if (!descriptor.openEditor) throw new TypeError('Paint flow needs a plain editable JSON scene');
      return descriptor.openEditor({ historyLimit: 0 });
    });
  },
  'paint-effects'() {
    return require('./paint-effects.js')(pos,opt,lib(),
      (file,source)=>dataScene(file,source,{refreshTilesets:false}));
  },
  'paint-throb'() {
    return require('./paint-throb.js')(pos,opt,lib(),
      (file,source)=>dataScene(file,source,{refreshTilesets:false}));
  },
  'paint-evaporation'() {
    return require('./paint-evaporation.js')(pos,opt,lib(),
      (file,source)=>dataScene(file,source,{refreshTilesets:false}));
  },
  'painting-wave'() {
    return require('./painting-wave.js')(pos, opt, lib(),
      (file, source) => dataScene(file, source, { refreshTilesets: false }));
  },
  'paint-survival'() {
    return require('./paint-survival.js')(pos, opt, lib(),
      (file, source) => dataScene(file, source, { refreshTilesets: false }));
  },
  'sculpt-spray'() {
    return require('./sculpt-spray.js')(pos, opt, file => {
      const descriptor = dataScene(file, undefined, { refreshTilesets: false });
      if (!descriptor.openEditor) throw new TypeError('Volume spray needs a plain editable JSON scene');
      return descriptor.openEditor();
    });
  },
  'sculpt-snap'() {
    return require('./sculpt-snap.js')(pos, opt, file => {
      const descriptor = dataScene(file, undefined, { refreshTilesets: false });
      if (!descriptor.openEditor) throw new TypeError('Sculpt snaps need a plain editable JSON scene');
      return descriptor.openEditor();
    });
  },
  'sculpt-sweep'() {
    return require('./sculpt-sweep.js')(pos, opt, lib(), file => {
      if (!file.endsWith('.json')) throw new TypeError('Sculpt sweeps need a plain editable JSON scene');
      const descriptor = dataScene(file, undefined, { refreshTilesets: false });
      if (!descriptor.openEditor) throw new TypeError('Sculpt sweeps need a plain editable JSON scene');
      return descriptor.openEditor();
    });
  },
  'sculpt-masks'() {
    if (pos.length!==1 || opt.out!==undefined && typeof opt.out!=='string' ||
        opt.plan!==undefined && typeof opt.plan!=='string' || opt.t===true)
      die('Use sculpt-masks <scene> [--plan file.json --out directory --object id --t seconds]');
    const directory=outputFile('sculpt-mask-review'), time=num('t',0);
    if (!Number.isFinite(time) || time<0 || time>3600) die('Sculpt mask review time must be 0–3600 seconds');
    const plan=opt.plan===undefined ? {format:'ink-studio/sculpt-mask-plan',version:1} :
      JSON.parse(fs.readFileSync(path.resolve(opt.plan),'utf8'));
    const world=buildPreview(pos[0]);
    pose(world,time);
    const report=require('./sculpt-masks.js').run(world,plan,directory,{
      time,objectId:opt.object,kit:lib(),inputs:[pos[0],opt.plan].filter(Boolean)
    });
    console.log(report.object,'·',report.frames.length,'native views. Wrote',directory);
  },
  'sdf-shape-review'() {
    if (pos.length!==1 || opt.out!==undefined && typeof opt.out!=='string' ||
        opt.profile!==undefined && typeof opt.profile!=='string' || opt.t===true || opt.w===true || opt.h===true)
      die('Use sdf-shape-review <scene> [--out directory --object id --profile file.json --t seconds]');
    if (artPixelSize!==undefined && artPixelSize!==1) die('SDF shape review measures the native art grid');
    const directory=outputFile('sdf-shape-review');
    for (const input of [pos[0],opt.profile].filter(Boolean)) {
      const relative=path.relative(directory,path.resolve(input));
      if (['comparison.png','report.json'].includes(relative)) die('Write the SDF shape review separately from its inputs');
    }
    const profile=opt.profile===undefined ? {} : JSON.parse(fs.readFileSync(path.resolve(opt.profile),'utf8'));
    if (!profile || Object.getPrototypeOf(profile)!==Object.prototype || Object.hasOwn(profile,'kit'))
      die('SDF shape review profile expects a JSON object');
    const time=num('t',profile.time ?? 0);
    if (!Number.isFinite(time) || time<0 || time>3600) die('SDF shape review time must be 0–3600 seconds');
    const world=buildPreview(pos[0]);
    pose(world,time);
    const report=require('./sdf-shape-review.js').reviewSdfShape(world,directory,{
      ...profile,w:num('w',profile.w),h:num('h',profile.h),time,objectId:opt.object ?? profile.objectId,kit:lib()
    });
    console.log(report.object,'revision',report.revision,'·',report.views.length,'matched views ·',report.flags.length,'limit flags');
    console.log('Wrote',directory);
    if (opt['fail-on-flags'] && report.flags.length) process.exitCode=2;
  },
  'pose-correctives'() {
    const [action,id]=pos;
    if (pos.length!==2 || !['capture','review'].includes(action) || typeof opt.out!=='string')
      die('Use pose-correctives capture <scene> --plan sculpt.json --out correction.json or pose-correctives review <scene> --out directory');
    const world=buildPreview(id), editor=lib().KIT.poseCorrectives.forWorld(world);
    if (!editor || world.anim?.stateful) die('Pose corrective authoring needs a seekable puppet rig');
    if (action==='capture') {
      if (typeof opt.plan!=='string') die('Pose corrective capture needs --plan sculpt.json');
      const time=num('t',0), file=outputFile('pose-corrective.json'), plan=path.resolve(opt.plan);
      if (!Number.isFinite(time) || time<0) die('Pose corrective capture needs a finite nonnegative time');
      if (file===plan || file===path.resolve(id)) die('Write the corrective separately from the sculpt plan and scene');
      pose(world,time);
      const asset=editor.capture(JSON.parse(fs.readFileSync(plan,'utf8')));
      require('./asset-files.js').json(file,{...asset,sourceTime:time});
      console.log('Captured',asset.rows.length,'corrective splats. Wrote',file);
      return;
    }
    if (artPixelSize!==undefined && artPixelSize!==1) die('Pose corrective review captures native art pixels');
    const directory=outputFile('pose-corrective-review');
    const report=require('./pose-corrective-review.js').review(world,editor,directory,
      { pose,view,width:num('w',140),height:num('h',112),from:num('from',0),to:num('to',2.4),fps:num('fps',10) });
    console.log('Compared',report.samples.length,'corrective poses. Wrote',directory);
  },
  'fog-reconstruction'() {
    const [action,id]=pos;
    if (action!=='review' || !id || pos.length!==2 || typeof opt.out!=='string' ||
        opt.subject!==undefined && (typeof opt.subject!=='string' || !opt.subject.trim()))
      die('Use fog-reconstruction review <scene> --out directory [--subject object-id --volume-scale 4]');
    if (artPixelSize!==undefined && artPixelSize!==1) die('Fog review captures native art pixels');
    const directory=outputFile('fog-reconstruction-review');
    if (['depth.png','object.png','native.png','review.json','index.html']
      .some(name=>path.resolve(id)===path.join(directory,name))) die('Write the fog review separately from its input');
    const world=buildPreview(id);
    const report=require('./fog-reconstruction-review.js').review(world,directory,{
      pose,view,width:num('w',192),height:num('h',112),from:num('from',0),to:num('to',2.4),
      fps:num('fps',10),scale:num('volume-scale',world.volumeQuality?.scale>1 ? world.volumeQuality.scale : 4),subject:opt.subject,
      reconstruction:opt['volume-reconstruction']==='lighting'||opt['volume-reconstruction']===undefined&&world.volumeQuality?.reconstruction==='lighting' ?
        'lighting' : 'object'
    });
    console.log('Compared',report.samples.length,'fog frames. Wrote',directory);
  },
  environment() {
    if (pos[0] === 'aesthetics') {
      if (pos.length < 2 || pos.length > 3)
        die('Usage: ink-studio environment aesthetics <pack-or-bundle.json> [query] [--json]');
      const {assetPacks,environments} = lib().KIT.authoring;
      const packs = require('./asset-pack.js').install(assetPacks,[],pos[1]);
      const found = environments.findAesthetics(assetPacks.create({packs}),pos[2]);
      if (opt.json) process.stdout.write(JSON.stringify(found,null,2)+'\n');
      else if (!found.length) console.log('No matching aesthetics');
      else for (const {id,label,description,tags} of found)
        console.log(id+'  '+label+'  ['+tags.join(', ')+']\n  '+description);
      return;
    }
    if (pos[0] !== 'inspect' || pos.length !== 2)
      die('Usage: ink-studio environment inspect <scene|run> --at x,y,z [--t seconds]');
    if (typeof opt.at !== 'string' || opt.at.split(',').length !== 3 || opt.at.split(',').some(value=>!value.trim()) ||
        !list('at').every(Number.isFinite)) die('--at needs three finite comma-separated coordinates');
    const requested = num('t',0);
    if (opt.t === true || !Number.isFinite(requested) || requested < 0) die('--t needs nonnegative scene seconds');
    const snapshot = worldCLI().environmentSnapshot(pos[1]);
    const world = snapshot ?? buildPreview(pos[1]);
    const t = snapshot?.lookSnapshot?.time ?? requested;
    if (!snapshot) pose(world,t);
    const { inspectEnvironment } = require('./environment-inspector.js');
    const report = inspectEnvironment(world,view({t,at:list('at')}));
    if (snapshot && opt.t !== undefined) report.time.requested = requested;
    const json = JSON.stringify(report,null,opt.json ? 0 : 2)+'\n';
    if (opt.out === undefined) process.stdout.write(json);
    else {
      if (typeof opt.out !== 'string') die('--out needs a report filename');
      const file = path.resolve(opt.out);
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,json);
    }
  },
  'effect-recipe'() {
    return require('./effect-recipes.js').command(pos,opt);
  },
  effect() {
    const action = pos[0];
    if (action === 'transfers' || action === 'impacts') {
      if (pos.length !== 2 || Object.entries(opt).some(([key,value]) => !['t','out'].includes(key) || typeof value !== 'string'))
        die('Use effect ' + action + ' <scene> [--t seconds] [--out report.json]');
      const world = buildPreview(pos[1]);
      const track = world.materialResponse;
      if (!track) die('Effect ' + action + ' needs a scene with a material response track');
      const time = num('t', 1e6);
      const kind = action === 'impacts' ? 'particle-impacts' : 'material-transfers';
      const report = { format:'ink-studio/' + kind, version:1, time, events:track[action](time) };
      if (!opt.out) return process.stdout.write(JSON.stringify(report,null,2)+'\n');
      const file = outputFile(kind + '.json');
      if (file === path.resolve(pos[1])) die('Choose a report path separate from the scene');
      require('./asset-files.js').json(file,report);
      return;
    }
    if (pos[0] !== 'inspect' || pos.length !== 2 || typeof opt.at !== 'string' || !/^\d+\s*,\s*\d+$/.test(opt.at) ||
        ['t', 'out'].some(key => opt[key] === true))
      die('Use effect inspect <scene> --at x,y [--t seconds] [--out report.json]');
    const t = num('t', 0);
    if (!Number.isFinite(t)) die('Effect pixel inspection time must be finite');
    const world = buildPreview(pos[1]);
    pose(world, t);
    const report = R.inspectEffectPixel(world, view({ t, at: list('at'), transparent: onOffOption('transparent') }));
    if (!opt.out) return process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    const file = outputFile('effect-pixel.json');
    if (file === path.resolve(pos[1])) die('Choose a report path separate from the scene');
    require('./asset-files.js').json(file, report);
  },
  look() {
    const io = require('./look.js');
    if (pos[0] === 'parity' || pos[0] === 'profile') {
      if (pos.length !== 1) die('Usage: ink-studio look ' + pos[0] + ' [options]');
      return require('./look-renderers.js').run(pos[0], opt);
    }
    if (pos[0] === 'bake') {
      if (pos.length !== 2) die('Usage: ink-studio look bake <look-file> [--format auto|palette|lut]');
      return io.bake(pos[1], opt, lib());
    }
    if (pos[0] === 'sample') {
      if (pos.length !== 2) die('Usage: ink-studio look sample <look-file> [--colors JSON | --chart]');
      return io.sample(pos[1], opt, lib());
    }
    if (pos[0] !== 'inspect') return io.run(pos, opt, lib().KIT.authoring);
    if (pos.length !== 2) die('Usage: ink-studio look inspect <scene|run|look-file>');
    const file = pos[1];
    return io.report(io.isSource(file) ? io.inspectSource(file, opt, lib()) : worldCLI().inspectLook(file), opt, file);
  },
  lut() {
    const [mode, file] = pos;
    if (mode !== 'import' || !file || (opt.out !== undefined && typeof opt.out !== 'string'))
      die('Usage: ink-studio lut import <file.cube|file.json> [--out file.json]');
    const lut = require('./lut.js'), definition = lut.read(file, lut.importOptions(opt));
    if (opt.out) lut.write(opt.out, definition);
    else process.stdout.write(JSON.stringify(definition) + '\n');
  },
  'hybrid-ownership'() {
    return require('./hybrid-ownership.js').command(pos,opt,lib());
  },
  tileset() {
    return require('./tileset-image.js').command(pos,opt,lib(),cfg.texelsPerUnit,openUVEditor);
  },
  'asset-part'() {
    return require('./asset-part.js').command(pos, opt, lib());
  },
  'material-bake'() {
    return require('./registered-part-bakes.js')(pos, opt, lib());
  },
  async 'bake-job'() {
    const [action,input]=pos, {out,preset,port}=opt;
    if(pos.length!==2||!['inspect','run','serve','preset','batch'].includes(action)||
       (action==='inspect'?out!==undefined:typeof out!=='string')||
       port!==undefined&&action!=='serve'||preset!==undefined&&action==='batch'||
       Object.entries(opt).some(([key,value])=>!['out','preset','port'].includes(key)||typeof value!=='string'||!value.trim()))
      die('Use bake-job inspect|run|serve|preset <job.json> or bake-job batch <batch.json> --out directory');
    const api=require('./bake-jobs.js'), controller=new AbortController(), options={presetFile:preset,signal:controller.signal};
    const stop=()=>controller.abort(new Error('Bake cancelled'));
    process.on('SIGINT',stop);process.on('SIGTERM',stop);
    try {
      let result;
      if(action==='inspect') result=await api.inspectBakeJob(input,options);
      else if(action==='preset') {
        if(path.resolve(input)===path.resolve(out)||preset&&path.resolve(preset)===path.resolve(out))
          die('Save the bake preset to a separate file');
        result=api.saveBakePreset(out,(await api.inspectBakeJob(input,options)).preset);
      } else if(action==='serve') {
        const session=await require('./bake-job-server.js').serveBakeJob(input,{...options,directory:out,port:port===undefined?0:Number(port)});
        console.log(session.url);
        if(!controller.signal.aborted)await new Promise(resolve=>controller.signal.addEventListener('abort',resolve,{once:true}));
        await session.close();
        return;
      } else {
        const run=action==='batch'?require('./bake-batch.js').runBakeBatch:api.runBakeJob;
        result=await run(input,{...options,directory:out,onProgress:row=>console.error(JSON.stringify(row))});
        if(result.status==='cancelled')process.exitCode=2;
      }
      console.log(JSON.stringify(result,null,2));
    } finally {
      process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);
    }
  },
  async materialx() {
    const [action,input]=pos;
    const catalog={
      inspect:['python','material','color-settings'],
      validate:['python','material','color-settings','strict'],
      import:['python','out','material','color-settings','strict'],
      export:['python','out','output','strict'],
      migration:[]
    };
    const allowed=Object.hasOwn(catalog,action)&&catalog[action];
    if(pos.length!==2||!allowed||Object.entries(opt).some(([key,value])=>!allowed.includes(key)||
      (key==='strict'?value!==true:typeof value!=='string'))||
      ['import','export'].includes(action)&&typeof opt.out!=='string')
      die('Use materialx inspect|validate|import <file.mtlx> or materialx export <graph.json> or materialx migration <legacy-file>');
    const api=require('./materialx-interchange.js');
    const options={python:opt.python,strict:!!opt.strict,material:opt.material,colorSettings:opt['color-settings'],toolkit:lib()};
    const result=action==='migration'?api.materialMigration(input):
      action==='export'?await api.exportMaterialX(input,{...options,out:opt.out,output:opt.output}):
      action==='import'?api.importMaterialX(input,{...options,directory:opt.out}):api.inspectMaterialX(input,options);
    console.log(JSON.stringify(result,null,2));
    if(result.status==='blocked'||result.library&&!result.library.valid ||
      action==='validate'&&opt.strict&&(result.summary.dropped||result.summary.approximated)) process.exitCode=2;
  },
  'scene-resource'() {
    const [action,input]=pos, {out,materialx,python,blender}=opt;
    const convert=action==='convert';
    if(pos.length!==2||!['inspect','validate','convert'].includes(action)||
       (convert?typeof out!=='string':out!==undefined||materialx!==undefined)||
       Object.entries(opt).some(([key,value])=>!['out','materialx','python','blender'].includes(key)||
         typeof value!=='string'||!value.trim()))
      die('Use scene-resource inspect|validate <file> or scene-resource convert <file> --out <file> [--materialx look.mtlx --python path --blender path]');
    const api=require('./scene-resources.js');
    const result=convert?api.convertSceneResource(input,{out,materialx,python,blender}):
      api.inspectSceneResource(input,{python,blender});
    console.log(JSON.stringify(action==='validate'?{passed:true,...result}:result,null,2));
  },
  interchange() {
    const [input] = pos, { out } = opt;
    if (pos.length !== 1 || typeof out !== 'string')
      die('Usage: ink-studio interchange <asset.gltf|.glb|.json> --out <file>');
    try {
      if (path.resolve(input) === path.resolve(out)) throw new Error('Choose an output different from the input asset');
      const studio = require('../index.js');
      let result;
      if (/\.(gltf|glb)$/i.test(input)) {
        const asset = studio.readGltfAsset(input), manifest = opt.manifest;
        if (manifest !== undefined && typeof manifest !== 'string') throw new TypeError('--manifest needs a revision JSON file');
        result = studio.writeGltfAsset(manifest === undefined ? asset : asset.withRevision(
          JSON.parse(fs.readFileSync(manifest, 'utf8'))), { out });
      } else if (/\.json$/i.test(input)) {
        if (opt.manifest !== undefined) throw new TypeError('--manifest applies to glTF and GLB');
        const manifest = JSON.parse(fs.readFileSync(input, 'utf8'));
        if (manifest?.layers) result = studio.writeRasterAsset(studio.readRasterAsset(input), { out });
        else if (manifest?.files?.color) result = studio.writeSpriteAtlas(studio.readSpriteAtlas(input), { out });
        else throw new Error('Expected a layered raster or sprite atlas manifest');
      } else throw new Error('Expected glTF, GLB or a raster manifest');
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      die(error.message);
    }
  },
  async scenery() {
    const [mode, file] = pos;
    const { encodeSceneryPack, readSceneryPack } = require('./scenery-delivery.js');
    if (pos.length === 2 && mode === 'inspect')
      return console.log(JSON.stringify((await readSceneryPack(file)).receipt,null,2));
    if (pos.length === 2 && mode === 'pack' && typeof opt.out === 'string' && sceneryFile(opt.out)) {
      if (!/\.js$/i.test(file)) die('Scenery pack expects a JavaScript scene with a scenery(seed) hook');
      const authored = scene(file);
      if (typeof authored.scenery !== 'function') die('The scene needs a scenery(seed) hook exposing its indexed meshes');
      const data = await encodeSceneryPack(authored.id, authored.scenery(num('seed',authored.seed)));
      fs.mkdirSync(path.dirname(path.resolve(opt.out)),{recursive:true});
      fs.writeFileSync(opt.out,data);
      return console.log(opt.out);
    }
    die('Usage: ink-studio scenery pack <scene.js> --out <asset.inkscenery> | scenery inspect <asset.inkscenery>');
  },
  'export-glb'() {
    const id = pos[0];
    if (!id || typeof opt.out !== 'string') die('Usage: ink-studio export-glb <scene.js|.json|mesh> --out model.glb');
    const reportFile = opt['rebake-report'];
    if (reportFile !== undefined && (typeof reportFile !== 'string' || !reportFile.trim() ||
        typeof opt['rebake-from'] !== 'string' || !/\.json$/i.test(reportFile) ||
        [id, opt.out, opt['rebake-from'], opt['chart-edits'], opt['cage-bake'], opt['paint-views'], opt['capture-paint'], opt.authoring,
          typeof opt['bake-dir'] === 'string' && path.join(opt['bake-dir'], 'material-bake.json')]
          .some(file => typeof file === 'string' && path.resolve(file) === path.resolve(reportFile))))
      die('--rebake-report needs a distinct JSON file and a rebake baseline');
    try {
      let source = id;
      const retainedTopology = !id.startsWith('@') && /\.json$/i.test(id) &&
        JSON.parse(fs.readFileSync(path.resolve(id), 'utf8'))?.format === 'ink-studio/mesh-topology';
      if (!retainedTopology && !/\.(obj|gltf|glb)$/i.test(id)) {
        const authored = scene(id);
        if (typeof authored.model !== 'function') die('This scene needs a model(seed, options) hook that exposes its rest geometry');
        const box = list('bounds');
        if (box && (box.length !== 6 || !box.every(Number.isFinite))) die('--bounds expects xmin,ymin,zmin,xmax,ymax,zmax');
        const options = {
          resolution: num('res', undefined), method: opt.method, targetTriangles: num('triangles', undefined),
          duration: num('duration', undefined), fps: num('fps', undefined)
        };
        if (opt.authoring !== undefined) {
          if (typeof opt.authoring !== 'string') throw Error('--authoring needs a file path');
          options.snapshot = JSON.parse(fs.readFileSync(path.resolve(opt.authoring), 'utf8'));
        }
        if (box) options.bounds = { min: box.slice(0, 3), max: box.slice(3) };
        source = authored.model(num('seed', options.snapshot?.seed ?? authored.seed), options);
      }
      const result = require('../index.js').exportGlb(source, {
        out: opt.out, textureSize: num('texture-size', undefined), uvMargin: num('uv-margin', 0.008),
        bakeDir:opt['bake-dir'],paintViews:opt['paint-views'],capturePaint:opt['capture-paint'],
        rebakeFrom:opt['rebake-from'],chartEdits:opt['chart-edits'],cageBake:opt['cage-bake'],
        geometryMasks:opt['geometry-masks']==='off' ? false : opt['geometry-masks']==='on' ? true : opt['geometry-masks']
      });
      if (reportFile) require('./asset-files.js').json(path.resolve(reportFile),
        { ready: true, meshes: result.meshes.map(({ name, registeredBake }) => ({ name, ...registeredBake })),
          materialBake: result.materialBake });
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      if (reportFile) require('./asset-files.js').json(path.resolve(reportFile),
        { ready: false, error: error.message, ...error.report });
      die(error.message);
    }
  },
  scenes() {
    for (const s of lib().SCENES) console.log(s.id.padEnd(12), s.name.padEnd(20), s.blurb);
  },
  catalog() {
    if (opt.all) return require('./reference-search.js').print(pos, opt);
    const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog.json'), 'utf8')),
      words = pos.map(s => s.toLowerCase());
    const hit = e =>
        words.every(w =>
          (e.id + ' ' + e.title + ' ' + e.what + ' ' + (e.tags || []).join(' ') + ' ' + e.kind)
            .toLowerCase()
            .includes(w)
        ),
      found = cat.entries.filter(hit);
    if (opt.json) {
      console.log(JSON.stringify({ ...cat, entries: found }, null, 2));
      return;
    }
    if (found.length === 1 || opt.full)
      for (const e of found)
        console.log(
          '\n' +
            e.id +
            '  [' +
            e.kind +
            ', ' +
            e.status +
            ']\n  ' +
            e.title +
            '\n  ' +
            e.what +
            (e.use ? '\n  use:  ' + e.use : '') +
            (e.example ? '\n  e.g.  ' + e.example : '') +
            (e.where ? '\n  in:   ' + e.where : '') +
            (e.from ? '\n  after: ' + e.from : '')
        );
    else
      for (const e of found)
        console.log((e.status === 'ready' ? '  ' : '~ ') + e.id.padEnd(18), ('[' + e.kind + ']').padEnd(10), e.title);
    if (!found.length) console.log('nothing matches');
    else if (found.length > 1 && !opt.full)
      console.log('\n~ = planned, not built yet.   ink-studio catalog <id> for the details');
  },
  stats() {
    const w = build(pos[0]),
      d = w.data,
      N = w.count,
      lo = [1e9, 1e9, 1e9],
      hi = [-1e9, -1e9, -1e9],
      byCol = new Map();
    let soft = 0,
      glow = 0,
      moving = 0,
      big = 0;
    for (let i = 0, q = 0; i < N; i++, q += 16) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], d[q + k]);
        hi[k] = Math.max(hi[k], d[q + k]);
      }
      byCol.set(d[q + 7], (byCol.get(d[q + 7]) || 0) + 1);
      if (d[q + 3] < 1) soft++;
      const kr = Math.round(d[q + 11]);
      if (kr & 32) glow++;
      if (kr % 16) moving++;
      if (Math.sqrt((d[q + 4] + d[q + 8] + d[q + 10]) / 3) > 0.4) big++;
    }
    if(w.spriteSurfaces){
      const surface=w.spriteSurfaces;
      for(let i=0;i<surface.vertices.length;i+=5)for(let k=0;k<3;k++){
        lo[k]=Math.min(lo[k],surface.vertices[i+k]);hi[k]=Math.max(hi[k],surface.vertices[i+k]);
      }
      console.log('surfaces    '+surface.vertices.length/15+' triangles, '+surface.width+'×'+surface.height+' atlas');
    }
    console.log(w.id + '  "' + w.name + '"   built in ' + w.buildMs + ' ms');
    console.log(
      'splats      ' +
        N +
        '   (soft ' +
        soft +
        ', glowing ' +
        glow +
        ', shader-animated ' +
        moving +
        ', large ' +
        big +
        ')'
    );
    console.log(
      'extent      x ' +
        lo[0].toFixed(1) +
        '..' +
        hi[0].toFixed(1) +
        '   y ' +
        lo[1].toFixed(1) +
        '..' +
        hi[1].toFixed(1) +
        '   z ' +
        lo[2].toFixed(1) +
        '..' +
        hi[2].toFixed(1) +
        '   (radius ' +
        w.radius +
        ', camera ' +
        w.cam.dist +
        ' away)'
    );
    const warn = [];
    if (N > 150000) warn.push('more than 150,000 splats: heavy on a phone');
    if (w.pal.length > 48) warn.push('palette has ' + w.pal.length + ' colours; the page can only use 48');
    if (w.anim) {
      const a = w.anim,
        FR = 60;
      let rowsum = 0;
      if (a.rows) {
        for (let k = 0; k < 90; k++) a.update(1 / 30, k / 30);
        a.rows.fill(0);
      }
      const t0 = Date.now();
      for (let k = 0; k < FR; k++) {
        a.update(1 / 30, a.rows ? 3 + k / 30 : k * 0.37);
        if (a.rows) {
          for (let r = 0; r < a.rows.length; r++) rowsum += a.rows[r];
          a.rows.fill(0);
        }
      }
      const ms = (Date.now() - t0) / FR,
        rows = a.rows ? rowsum / FR : Math.ceil((a.start + a.count) / 512) - Math.floor(a.start / 512),
        mb = (rows * 8192 * 4) / 1e6;
      console.log(
        'animation   ' +
          a.count +
          ' splats in the moving span, ' +
          ms.toFixed(1) +
          ' ms of work and ' +
          mb.toFixed(1) +
          ' MB sent to the graphics card each frame' +
          (a.parts ? '   parts: ' + a.parts.length : '')
      );
      if (mb > 8) warn.push('sends ' + mb.toFixed(1) + ' MB per frame: likely to stutter on a phone');
      if (ms > 8) warn.push('animation takes ' + ms.toFixed(1) + ' ms a frame');
      pose(w, 0);
    }
    const im = R.render(w, view({})),
      hexs = (im.palette || w.pal).map(h => '#' + h.toString(16).padStart(6, '0')),
      tot = im.w * im.h;
    console.log('picture     ' + im.w + ' x ' + im.h + ' art pixels, each ' + im.px + ' screen pixels');
    console.log('colours on screen (share of the picture):');
    im.use.forEach((u, i) =>
      console.log(
        '  ' +
          String(i).padStart(2) +
          ' ' +
          hexs[i] +
          ' ' +
          ((100 * u) / tot).toFixed(1).padStart(5) +
          '%  ' +
          '#'.repeat(Math.round((40 * u) / tot)) +
          (u === 0 ? '  (never shows from here)' : '')
      )
    );
    const unused = [];
    im.use.forEach((u, i) => {
      if (!u) unused.push(i);
    });
    if (unused.length > hexs.length / 3)
      warn.push(unused.length + ' of ' + hexs.length + ' colours never show from the default view');
    console.log(warn.length ? 'warnings:\n  ' + warn.join('\n  ') : 'no warnings');
  },
  shot() {
    if (pos[0] === 'directions') {
      if (pos.length !== 2 || Object.keys(opt).some(key => !['out', 'report-only'].includes(key)) ||
          opt.out === true || (opt['report-only'] !== undefined && opt['report-only'] !== true))
        die('Use shot directions <plan.json> [--out directory] [--report-only]');
      const directory = outputFile('direction-review');
      const report = require('./direction-review-command.js').run(pos[1], directory, { build, pose, view });
      console.log('52 directions,', report.frames.length - 52, 'motion frames,', report.flagged, 'flagged frames.');
      for (const issue of report.issues) console.warn(issue);
      console.log('Wrote', path.join(directory, 'index.html'));
      if (!report.ok && !opt['report-only']) process.exitCode = 2;
      return;
    }
    if (pos[0] === 'light-approve') {
      if (pos.length !== 2 || Object.keys(opt).some(key => key !== 'out') || opt.out === true)
        die('Use shot light-approve <plan.json> [--out directory]');
      const directory = outputFile('native-lighting-approval');
      const report = require('./native-lighting-approval-command.js').run(pos[1], directory, { build, pose, view, kit: lib() });
      console.log('Approved', report.summary.after + '/' + report.summary.total, 'grid checks with one rig after',
        report.work.evaluations, 'candidate evaluations (was', report.summary.before + '/' + report.summary.total + ').');
      for (const row of report.rows.filter(row => !row.after.passed)) console.log(row.grid + '/' + row.id, row.diagnostic);
      console.log('Wrote', directory);
      return;
    }
    if (pos[0] === 'silhouette-repair') {
      if (pos.length !== 2 || Object.keys(opt).some(key => key !== 'out') || opt.out === true)
        die('Use shot silhouette-repair <plan.json> [--out directory]');
      const directory = outputFile('silhouette-repair');
      const report = require('./silhouette-repair-command.js').run(pos[1], directory, { build, pose, view });
      console.log('Found', report.intervals.length, 'collision intervals.');
      if (report.repair) console.log('Verified camera orbit offset (yaw,pitch degrees):', report.repair.offsetDegrees.join(','));
      else if (report.status === 'unsupported-camera') console.log('The repair requires an orbit-authored camera.');
      else if (report.intervals.length) console.log('No verified repair within the camera offset budget.');
      else if (report.status === 'unverified') console.log('Some frames could not be verified.');
      console.log('Wrote', directory);
      return;
    }
    if (pos[0] === 'match-cut') {
      if (pos.length !== 2 || Object.keys(opt).some(key => key !== 'out') || opt.out === true)
        die('Use shot match-cut <plan.json> [--out directory]');
      const directory = outputFile('match-cut');
      const report = require('./match-cut-command.js').run(pos[1], directory, { build, pose, view });
      console.log('Compared', report.comparedPairs, 'frame pairs and shortlisted', report.candidates.length, 'cuts');
      if (report.candidates.length) {
        const first = report.candidates[0];
        console.log('Best cut: outgoing frame', first.outgoing.frame, 'to incoming frame', first.incoming.frame,
          '(' + first.score.toFixed(2) + '/100)');
      }
      console.log('Wrote', directory);
      return;
    }
    if (pos[0] === 'reframe') {
      if (pos.length !== 2 || Object.keys(opt).some(key => key !== 'out') || opt.out === true)
        die('Use shot reframe <plan.json> [--out directory]');
      const directory = outputFile('subject-reframe');
      const report = require('./subject-reframe-command.js').run(pos[1], directory, { build, pose, view });
      for (const delivery of report.formats)
        console.log(delivery.label + ': ' + delivery.safeFrames + '/' + report.source.frames + ' safe frames (' +
          delivery.centerSafeFrames + ' with center crop)');
      console.log('Wrote', directory);
      return;
    }
    if (pos[0] === 'grade-match') {
      if (pos.length !== 2 || Object.keys(opt).some(key => key !== 'out') || opt.out === true)
        die('Use shot grade-match <plan.json> [--out directory]');
      const directory = outputFile('shared-object-grade');
      const report = require('./shared-object-grade-command.js').run(pos[1], directory, { build, pose, kit: lib() });
      console.log('Chroma error', report.beforeError.toFixed(4), '→', report.afterError.toFixed(4) + '. Wrote', directory);
      return;
    }
    if (pos[0] === 'light-paint' || pos[0] === 'light-fit') {
      const paint = pos[0] === 'light-paint';
      if (pos.length !== 2 || typeof opt.out !== 'string' ||
          (paint ? !/\.html$/i.test(opt.out) : typeof opt.targets !== 'string'))
        die(paint ? 'Use shot light-paint <scene> --out targets.html' :
          'Use shot light-fit <scene> --targets targets.json --out folder');
      const { capture, fitShotLighting } = require('./shot-light-fit.js');
      const output = require('./shot-light-output.js');
      const plan = paint ? undefined : JSON.parse(fs.readFileSync(path.resolve(opt.targets), 'utf8'));
      const frame = paint ? { grid: [num('w', 160), num('h', 120)], time: num('t', 0) } : plan;
      if (!frame || !Number.isFinite(frame.time) || frame.time < 0 ||
          !paint && (opt.t !== undefined && num('t') !== frame.time ||
            opt.w !== undefined && num('w') !== frame.grid?.[0] || opt.h !== undefined && num('h') !== frame.grid?.[1]) ||
          artPixelSize !== undefined && artPixelSize !== 1)
        die('Painted lighting uses the target time, native art dimensions and --px 1');
      const world = buildPreview(pos[1]);
      pose(world, frame.time);
      const settings = view({ t: frame.time });
      if (paint) {
        output.writePainter(path.resolve(opt.out), capture(world, { frame, view: settings }));
      } else {
        if (opt.interactive !== undefined && opt.interactive !== true) die('--interactive is a flag');
        const preview = opt.interactive && output.previewBank();
        const result = fitShotLighting(world, { plan, view: settings, evaluations: num('evaluations', 64), kit: lib(),
          onCandidate: preview ? preview.add : undefined });
        output.writeFit(path.resolve(opt.out), plan, result, preview?.rows);
        console.log(result.report.status, 'after', result.report.work.evaluations, 'candidate evaluations');
      }
      console.log('wrote', path.resolve(opt.out));
      return;
    }
    if (pos[0] === 'approve') {
      if (pos.length !== 2 || opt.plan === true || typeof opt.out !== 'string' || !/\.json$/i.test(opt.out) ||
          opt.frame === true || opt['report-only'] !== undefined && opt['report-only'] !== true)
        die('Use shot approve <scene> [--plan plan.json] --out report.json [--frame N] [--report-only]');
      const approval = require('./shot-approval.js');
      const document = opt.plan === undefined ? undefined : JSON.parse(fs.readFileSync(path.resolve(opt.plan), 'utf8'));
      if (document?.format === approval.format && document.version !== 1) die('Unsupported shot approval report version');
      const world = buildPreview(pos[1]);
      const settings = view({ w: num('w', undefined), h: num('h', undefined), transparent: onOffOption('transparent') });
      const result = approval.approveShot(world, { plan:document?.format === approval.format ? document.plan : document,
        view:settings, pose, camera:clipCamera(world), kit:lib(), frame:num('frame', undefined) });
      const findings = require('./shot-approval-output.js').write(result, {
        file:path.resolve(opt.out), source:pos[1], options:opt, cwd:CWD, entry:__filename
      });
      console.log('wrote', path.resolve(opt.out));
      if (findings) {
        console.log('First failure at frame', findings.frame, '(' + findings.time.toFixed(6) + 's)',
          findings.category + '/' + findings.check, 'on', findings.subject);
        console.log(findings.reproduce.command);
        if (!opt['report-only']) process.exitCode = 2;
      }
      return;
    }
    if (pos[0] !== 'replay') die('Use shot replay <recipe.json> --out <image.png>');
    if (opt.shot !== undefined) {
      if (opt.root !== undefined) die('A bundled shot uses its packaged project root');
      return require('./project-bundle.js').replayProjectShot(pos[1], opt.shot, { out:opt.out, entry:__filename });
    }
    Shot.replay(pos[1],{out:opt.out,root:opt.root,entry:__filename});
  },
  render() {
    const Compatibility = require('./scene-compatibility.js');
    const finishOutput = outputFinish();
    const w = buildPreview(), diagnostics = previewPasses(),
      t = num('t', 0);
    const suffixes = reviewSidecars(diagnostics);
    const report=opt['reflection-report'];
    if(report!==undefined&&(typeof report!=='string'||[outputFile(w.id+'.png'),path.resolve(pos[0])].includes(path.resolve(report))))
      die('--reflection-report needs a separate JSON output path');
    const transparencyReport=opt['transparency-report'];
    if(transparencyReport!==undefined&&(typeof transparencyReport!=='string'||
        [outputFile(w.id+'.png'),path.resolve(pos[0]),opt['transparency-settings'] && path.resolve(opt['transparency-settings']),
          report && path.resolve(report),opt.recipe && path.resolve(opt.recipe)].includes(path.resolve(transparencyReport))))
      die('--transparency-report needs a separate JSON output path');
    const output = outputFile(w.id+'.png'), directionalUVReport = opt['directional-uv-report'];
    if (directionalUVReport !== undefined && (typeof directionalUVReport !== 'string' || !/\.json$/i.test(directionalUVReport) ||
        [output,pos[0],report,transparencyReport,opt.recipe].some(file=>
          typeof file==='string' && path.resolve(file)===path.resolve(directionalUVReport))))
      die('--directional-uv-report needs a separate JSON output path');
    const compatibilityFile = onOffOption('compatibility-report') &&
      Compatibility.sidecar(output, pos[0], report, transparencyReport, opt.recipe);
    if (compatibilityFile) suffixes.push(Compatibility.suffix);
    shot?.destination(output, suffixes);
    pose(w, t);
    const t0 = Date.now(),
      im = R.render(w, view({ t, ...diagnostics?.settings, ...(report&&{renderStats:true}), captureCompatibility: true }));
    Compatibility.preview(im.compatibility, compatibilityFile);
    if (directionalUVReport) require('./asset-files.js').json(path.resolve(directionalUVReport),
      {format:'ink-studio/directional-uv-report',version:1,scene:w.id,time:t,choices:im.directionalUV ?? []});
    if(report)require('./asset-files.js').json(path.resolve(report),{
      scene:w.id,time:t,width:im.w,height:im.h,
      receivers:im.renderStats?.reflectionSources?.receivers??[],planarCaptures:im.renderStats?.planarCaptures??0,
      planarPixels:im.renderStats?.planarPixels??0,probeFaces:im.renderStats?.reflectionProbeFaces??0,
      probePixels:im.renderStats?.reflectionProbePixels??0
    });
    if(transparencyReport)require('./asset-files.js').json(path.resolve(transparencyReport),{
      scene:w.id,time:t,...(im.transparencyReport ?? {mode:'center',width:im.w,height:im.h,tiles:[]})
    });
    diagnostics?.capture(im, opt.px1 ? 1 : im.px);
    console.log('drawn in', Date.now() - t0, 'ms');
    /* --text [ascii|symbols|braille|blocks]: drawn as text (K.ascii.draw), --tg screen pixels a font pixel (2), --tcolour scene|ink|mono;
       the characters themselves are written beside it, as <id>.txt */
    if (opt.text) {
      const T = asciiFrame(im, w);
      const f = save(w.id + '.png', T), ft = textSidecar(f); fs.writeFileSync(ft, T.text + '\n'); console.log('wrote', ft); console.log('as text:', T.cols, 'x', T.rows, 'characters');
      diagnostics?.write(f, { times: [t] });
      shot?.finish(f,{suffixes});
      return;
    }
    const file = save(w.id + '.png', R.upscale(finishOutput(im), opt.px1 ? 1 : im.px));
    diagnostics?.write(file, { times: [t] });
    shot?.finish(file,{suffixes});
  },
  tasks() {
    return require('./task-worker-command.js').command(pos, opt, { load: lib, entry: __filename });
  },
  sweep() {
    const sweeps = require('./visual-sweep.js');
    const command = pos[0];
    const directory = sweeps.outputPath(opt, command === 'pin' ? ['note'] : command === 'apply' ? ['scene'] : []);
    if (command === 'compare' || command === 'rank' || command === 'apply') {
      const review = require('./sweep-review.js');
      if (command === 'compare' && pos.length === 4) review.compare(lib().KIT, pos[1], pos[2], pos[3], directory);
      else if (command === 'rank' && pos.length === 2) review.rank(pos[1], directory);
      else if (command === 'apply' && pos.length === 2 && (opt.scene === undefined || opt.scene === true))
        review.apply(lib().KIT, pos[1], directory, opt.scene === true);
      else die('Use sweep compare <report> <left> <right>, rank <report>, or apply <pin.json> with --out');
      console.log('wrote', directory);
      return;
    }
    if (command === 'pin') {
      if (pos.length !== 3) die('Use sweep pin <report-or-directory> <run-id|sample-id|tile> --out pin.json');
      const input = path.resolve(pos[1]);
      const report = fs.statSync(input).isDirectory() ? path.join(input, 'report.json') : input;
      if (report === directory) die('Choose a separate filename for the pin');
      require('./asset-files.js').json(directory, sweeps.pin(sweeps.read(report),pos[2],opt.note));
      console.log('wrote', directory);
      return;
    }
    let source, plan, anchor;
    if (pos[0] === 'replay' || pos[0] === 'nearby') {
      if (pos.length !== (pos[0] === 'replay' ? 2 : 3))
        die('Use sweep replay <pin.json> or sweep nearby <pin.json> <offsets.json> with --out');
      const pin = sweeps.loadPin(pos[1], pos[2]);
      ({ source, plan } = pin.recipe);
      anchor = pin.anchor;
      if (pin.recipe.mode === 'sim') {
        const result = worldCLI().visualSweep(source, plan, directory, pin.recipe.runtime, anchor);
        console.log('wrote', result.report, '(' + result.cases + ' cases)');
        return;
      }
    } else {
      if (pos.length !== 2) die('Use sweep <scene> <plan.json> --out directory');
      source = sweeps.sourcePath(pos[0]);
      plan = sweeps.read(pos[1]);
    }
    const result = sweeps.runScene({ kit: lib().KIT, source, plan, directory, anchor, loadScene: scene,
      renderCase(id, { seed, controls }, settings, approval) {
        const { width: w, height: h, pixelSize: px, at, times, views } = settings;
        const assemble = () => build(id, seed, { controls });
        const lanes = views?.map(({ camera }) => {
          const { target, yaw, pitch, dist, fov, ortho } = camera;
          return {
            camera: { ...camera, pose: lib().CameraLens.orbitPose(yaw, pitch, dist, target) },
            target, yaw, pitch, dist, fov, ortho, lockCamera: true, cameraStaging: false,
            cameraOrbitOffset: undefined, focalLength: undefined, composition: [.5, .5]
          };
        }) ?? [{}];
        const frames = lanes.map(() => new Map());
        const keep = (time, images) => images.forEach((image, i) => frames[i].set(time, R.upscale(image, px)));
        const samplers = motion => lanes.map(lane =>
          view({ w, h, px, ...lane, ...(motion && sequenceHistory()), transparent: false }));
        const draw = (world, options, t, resetRenderHistory) => {
          pose(world, t);
          return options.map(settings => R.render(world, { ...settings, t, resetRenderHistory }));
        };
        let approvals;
        if (approval) {
          const { approveShot } = require('./shot-approval.js');
          const options = samplers(false);
          approvals = approval.map((plan, i) => approveShot(assemble(), {
            plan, view: options[i], pose, kit: lib(), capture(image, sample) {
              frames[i].set(times[sample.frame] ?? at, R.upscale(image, px));
            }
          }));
        } else if (times.length) {
          const world = assemble(), options = samplers(true);
          const replay = feedbackReplay(world, times[0], options[0]);
          const sample = (t, reset) => draw(world, options, t, reset);
          for (const t of times) keep(t, replay ? replay.sample(t, sample) : sample(t));
        }
        if (!frames[0].has(at)) {
          const world = assemble();
          keep(at, draw(world, samplers(false), at));
        }
        return { frames: views ? frames : frames[0], approvals };
      }
    });
    console.log('wrote', result.report, '(' + result.cases + ' cases)');
    if (result.passed === false) process.exitCode = 2;
  },
  variants() {
    const seeds = list('seeds', [3, 7, 12, 19, 22, 27]), group = opt.group || 'silhouette';
    if (!seeds.length || seeds.length > 48 || !seeds.every(Number.isSafeInteger) ||
        !['silhouette', 'openness', 'wear'].includes(group))
      die('variants requires up to 48 integer seeds and a valid grouping dimension');
    const C = require('./crisp.js'), critic = require('./critic.js');
    const t = num('t', 0), w = num('w', 104), h = num('h', 82);
    const results = seeds.map(seed => {
      const world = build(pos[0], seed);
      if (!world.variant || !Number.isFinite(world.variant[group])) die('this scene does not publish variant metrics');
      pose(world, t);
      const config = view({ t, w, h, px: 1, ortho: true });
      const shot = R.render(world, config);
      const { mark, bg, ...lint } = critic.lint(shot, { bg: world.pal[0] });
      const shimmer = opt.motion ? critic.flicker(Array.from({ length: 8 }, (_, index) =>
        R.render(world, { ...config, yaw: (config.yaw ?? world.cam.yaw) + index * .006 })), { bg: world.pal[0] }) : undefined;
      return { seed, shot, data: { ...world.variant, crisp: C.measure(shot, { bg: world.pal[0] }), lint, shimmer } };
    }).sort((a, b) => a.data[group] - b.data[group] || a.seed - b.seed);
    const file = save('variants.png', R.grid(results.map(row => R.upscale(row.shot, num('scale', 3))),
      num('cols', Math.min(3, results.length)), results.map(row => String(row.seed))));
    const report = file.replace(/\.[^.]+$/, '') + '.json';
    fs.writeFileSync(report, JSON.stringify({ group, variants: results.map(row => ({ seed: row.seed, ...row.data })) }, null, 2) + '\n');
    console.log('wrote', report);
  },
  atlas() {
    const w = build(pos[0]);
    if (opt.clips !== undefined && (typeof opt.clips !== 'string' || ['from','to','t'].some(key=>opt[key]!==undefined)))
      die('--clips needs a JSON plan path and supplies its own times');
    const clips = opt.clips===undefined ? undefined : JSON.parse(fs.readFileSync(path.resolve(opt.clips),'utf8'));
    const fps = num('fps', 12), from = num('from', num('t', 0)), to = num('to', from);
    if (!Number.isFinite(fps) || fps <= 0 || fps > 240 || !Number.isFinite(from) || !Number.isFinite(to) || to < from)
      die('atlas needs a positive frame rate and an ordered time range');
    const frames = Math.max(1, Math.ceil((to - from) * fps - 1e-8));
    if (frames > 512) die('atlas supports up to 512 frames');
    const times = Array.from({ length: frames }, (_, index) => from + index / fps);
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT, w.id + '-atlas');
    const { spriteAtlas, writeAtlas } = require('./sprite-atlas.js');
    const cutoutMipmaps = opt['cutout-mipmaps'] === undefined || opt['cutout-mipmaps'] === 'off' ? undefined :
      { mode: opt['cutout-mipmaps'] === true ? 'coverage' : opt['cutout-mipmaps'], cutoff: num('alpha-cutoff', .5) };
    if (opt['alpha-cutoff'] !== undefined && !cutoutMipmaps) die('--alpha-cutoff needs --cutout-mipmaps');
    const chooseViews=onOffOption('adaptive-views');
    const viewReview=onOffOption('view-review');
    const controls=['min-directions','view-probes','view-error','view-protect','view-pose-samples'];
    if (!chooseViews && (viewReview || controls.some(key=>opt[key]!==undefined)))
      die('View assessment controls need --adaptive-views');
    if (opt['view-protect']!==undefined && typeof opt['view-protect']!=='string')
      die('--view-protect needs a JSON array of target selectors');
    const pitches=opt.pitches===undefined ? undefined : list('pitches');
    if (viewReview && (clips || times.length!==1 || (pitches?.length ?? 1)!==1))
      die('--view-review takes one pose time and one elevation');
    const adaptive=chooseViews ? { minDirections:num('min-directions'),probes:num('view-probes'),
      tolerance:num('view-error'),poseSamples:num('view-pose-samples'),
      ...(opt['view-protect']!==undefined && {protect:JSON.parse(opt['view-protect'])}) } : undefined;
    const settings={ width: num('w', 96), height: num('h', 96), directions: num('directions', 8),
      columns: num('cols', num('directions', 8)), maps: opt.maps ? String(opt.maps).split(',') : [],
      pivot: opt.pivot ? list('pivot') : w.cam.target, view: view(), yaw: num('yaw', w.cam.yaw),
      pitches,...(clips===undefined?{times}:{clips}),fps,pose,cutoutMipmaps,normalSpace:opt['normal-space'],viewBlend:opt['impostor-blend'],adaptive };
    const atlas=spriteAtlas(w,settings);
    writeAtlas(directory, atlas);
    if (viewReview) require('./impostor-view-review.js').review(w,atlas,settings,path.join(directory,'review'));
    console.log('wrote', directory, atlas.metadata.frames.length, 'frames');
  },
  'transition-review'() {
    const world = buildPreview();
    if (opt.plan !== undefined && typeof opt.plan !== 'string') die('--plan needs a transition review JSON file');
    if (opt.out !== undefined && (typeof opt.out !== 'string' || !/\.png$/i.test(opt.out)))
      die('Transition review output needs a PNG filename');
    const plan = opt.plan === undefined ? world.transitionReview : JSON.parse(fs.readFileSync(path.resolve(opt.plan), 'utf8'));
    shot?.destination(outputFile(world.id+'-transition-review.png'),['.json']);
    const { transitionReview } = require('./transition-review.js');
    const { image, report } = transitionReview(world,{ plan, width:num('w',160), height:num('h',90), scale:num('scale',1), view:view(), pose });
    const file = save(world.id+'-transition-review.png',image);
    const reportFile = file.replace(/\.png$/i,'')+'.json';
    fs.writeFileSync(reportFile, JSON.stringify(report,null,2)+'\n');
    console.log('wrote',reportFile, '('+report.flagCount+' flags)');
    shot?.finish(file,{fps:report.fps,suffixes:['.json']});
    if (opt['fail-on-flags'] && report.flagCount) process.exitCode = 2;
  },
  'camera-review'() {
    const world = buildPreview(), from = num('from', num('t', 0)), to = num('to', from);
    const { cameraReview } = require('./camera-review.js');
    const { image, report } = cameraReview(world, {
      from, to, frames: num('frames', to === from ? 1 : 5), width: num('w',160), height: num('h',96),
      columns: num('cols',4), scale: num('scale',1), view: view(), pose
    });
    const file = save(world.id + '-camera-review.png', image);
    const reportFile = file.replace(/\.[^.]+$/, '') + '.json';
    fs.writeFileSync(reportFile, JSON.stringify(report,null,2) + '\n');
    console.log('wrote', reportFile, '(' + report.flagCount + ' flagged subjects across ' + report.frames.length + ' frames)');
    if (opt['fail-on-flags'] && report.flagCount) process.exitCode = 2;
  },
  'silhouette-review'() {
    const world=buildPreview(), time=num('t',0);
    pose(world,time);
    const {silhouetteReview}=require('./silhouette-review.js');
    const {image,report}=silhouetteReview(world,{time,width:num('w',96),height:num('h',96),
      directions:num('directions',8),pitches:opt.pitches===undefined?undefined:list('pitches'),
      yaw:num('yaw',world.cam.yaw),pivot:opt.pivot ? list('pivot') : world.cam.target,
      columns:num('cols',4),scale:num('scale',1),view:view()});
    const file=save(world.id+'-silhouette-review.png',image);
    const reportFile=file.replace(/\.[^.]+$/,'')+'.json';
    fs.writeFileSync(reportFile,JSON.stringify(report,null,2)+'\n');
    console.log('wrote',reportFile);
  },
  'character-rig'() {
    return require('./character-rig.js').command(pos,opt,lib());
  },
  'character-motion'() {
    return require('./character-motion.js').command(pos,opt,lib());
  },
  'solver-network'() {
    return require('./solver-network.js').command(pos,opt,lib());
  },
  fracture() {
    return require('./fracture.js').command(pos,opt,lib());
  },
  'material-lab'() {
    return require('./material-lab.js').command(pos,opt,lib());
  },
  liquid3d() {
    return require('./liquid3d.js').command(pos,opt,lib());
  },
  'cloud-materials'() {
    return require('./cloud-materials.js').command(pos,opt);
  },
  'gaussian-train'() {
    return require('./gaussian-training.js').command(pos,opt,lib().KIT,
      (id,time) => buildPreview(id,{ parameterInputs:{ time } }),
      (world,t) => require('./diarama-pose.js').pose(world,t,{ kit:lib(),maxSteps:7200 }));
  },
  atmosphere3d() {
    return require('./atmosphere3d.js').command(pos,opt,lib());
  },
  'skinned-crowd'() {
    return require('./skinned-crowd.js').command(pos,opt,lib());
  },
  channels() {
    return require('./channel-tools.js').command(pos,opt,lib());
  },
  'pose-review'() {
    const w = build(pos[0]);
    const blocking = w.poseBlocking;
    if (!blocking?.markers?.length) die('pose-review needs a scene with poseBlocking landmarks');
    const { spriteAtlas, writeAtlas } = require('./sprite-atlas.js');
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT, w.id + '-poses');
    const directions = num('directions', 8);
    const atlas = spriteAtlas(w, { width: num('w', 96), height: num('h', 96), directions,
      columns: directions, maps: ['silhouette'], yaw: num('yaw', w.cam.yaw),
      pivot: opt.pivot ? list('pivot') : w.cam.target, view: view(),
      fps: blocking.clip.fps, times: blocking.markers.map(marker => marker.time), pose });
    atlas.metadata.poses = blocking.markers;
    writeAtlas(directory, atlas);
    const empty = atlas.metadata.frames.filter(frame => !frame.silhouette.pixels).length;
    const atEdge = atlas.metadata.frames.filter(frame => frame.silhouette.touchesBorder).length;
    console.log('wrote', directory, blocking.markers.length + ' poses × ' + directions + ' directions');
    if (empty || atEdge) console.log('review:', empty + ' empty, ' + atEdge + ' touching the sprite bounds');
  },
  'motion-review'() {
    const world = build(pos[0]);
    const review = world.motionReview;
    if (!review?.findings || !review.focus) die('motion-review needs a scene with a motion review');
    const findings = review.findings.filter(issue => !opt.finding || opt.finding === issue.kind || opt.finding === issue.id);
    if (opt.finding && !findings.length) die('no motion finding matches ' + opt.finding);
    const report = JSON.stringify({ scene: world.id, duration: review.duration,
      findings: findings.map(issue => ({ ...issue, focus: review.focus(issue.id) })) }, null, 2) + '\n';
    if (!opt.out) process.stdout.write(report);
    else {
      const file = path.resolve(opt.out);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, report);
      console.log('wrote', file);
    }
  },
  'clip-sequence'() {
    const world = build(pos[0]), sequence = world.clipSequence;
    if (!sequence?.steps || !sequence.suggestCut) die('clip-sequence needs a scene with a clip sequence');
    const cut = opt.handoff === undefined ? undefined : sequence.suggestCut(num('handoff'));
    const { duration, alignment, travel, steps, handoffs, keys, cues, change } = sequence;
    const report = JSON.stringify({ scene: world.id, duration, alignment, travel, steps, handoffs, keys, cues, change, cut }, null, 2) + '\n';
    if (!opt.out) process.stdout.write(report);
    else {
      const file = path.resolve(opt.out);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, report);
      console.log('wrote', file);
    }
  },
  'authored-contacts'() {
    const world = build(pos[0]), timeline = world.contactTimeline;
    if (!timeline?.contacts || !timeline.inspect) die('authored-contacts needs a scene with an authored contact timeline');
    const { duration, contacts, handoffs } = timeline;
    const sample = opt.at === undefined ? undefined : timeline.inspect(num('at'));
    const report = JSON.stringify({ scene: world.id, duration, contacts,
      handoffs: handoffs.map(key => ({ ...key, focus: timeline.focus(key.id) })), sample }, null, 2) + '\n';
    if (!opt.out) process.stdout.write(report);
    else {
      const file = path.resolve(opt.out);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, report);
      console.log('wrote', file);
    }
  },
  'motion-fx'() {
    const world = build(pos[0]), fx = world.motionFx;
    if (!fx?.effects || !fx.at) die('motion-fx needs a scene with an authored Motion FX stack');
    const time = opt.at === undefined ? undefined : num('at');
    const sample = time === undefined ? undefined : world.motionFxDemo?.update?.(time) ?? { time, layers: fx.at(time) };
    const report = JSON.stringify({ scene: world.id, duration: fx.duration,
      capacity: fx.capacity, effects: fx.effects(), sample }, null, 2) + '\n';
    if (!opt.out) process.stdout.write(report);
    else {
      const file = path.resolve(opt.out);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, report);
      console.log('wrote', file);
    }
  },
  wardrobe() {
    return require('./wardrobe.js').command(pos,opt,lib());
  },
  async 'cloth-review'() {
    const world = build(pos[0]), review = world.clothReview, demo = world.clothDemo;
    if (!review?.bake || !demo?.start) die('cloth-review needs a scene with an authored cloth panel');
    if (opt.bake !== undefined && typeof opt.bake !== 'string') die('--bake needs a JSON output filename');
    if (opt.compact !== undefined && (opt.compact !== true || !opt.bake)) die('--compact needs --bake take.json');
    const sourceTime = num('pose', demo.selected());
    demo.start(sourceTime);
    review.advance(num('through', 30));
    let bake;
    if (opt.bake) {
      const take = review.bake();
      bake = path.resolve(opt.bake);
      fs.mkdirSync(path.dirname(bake), { recursive: true });
      const payload = opt.compact ? await lib().KIT.cloth.review.pack(take) : take;
      fs.writeFileSync(bake, JSON.stringify(payload) + '\n');
    }
    const regions = Object.fromEntries(['pin', 'free', 'protected'].map(role => [role, review.regions().filter(value => value === role).length]));
    process.stdout.write(JSON.stringify({ scene: world.id, sourceTime: demo.selected(),
      nu: review.nu, nv: review.nv, regions, ...review.state(), ...(bake && { bake }) }, null, 2) + '\n');
  },
  'animation-graph'() {
    if (!pos[0] || opt.inputs === true || opt.at === true || opt.out === true)
      throw Error('Use animation-graph <graph.json> [--at seconds] [--inputs file.json] [--out report.json]');
    const read = file => JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
    const machine = lib().KIT.anim.animationGraph.create(read(pos[0]));
    const actions = opt.inputs === undefined ? [] : read(opt.inputs);
    if (!Array.isArray(actions) || actions.length > 10000) throw Error('Expected an ordered list of animation graph inputs');
    const end = num('at', actions.at(-1)?.time ?? 0);
    if (!Number.isFinite(end) || end < 0) throw Error('Animation graph needs a finite nonnegative time');
    const events = [];
    let time = 0, frame;
    function advance(at) {
      frame = machine.advance(at - time);
      events.push(...frame.events);
      if (events.length > 10000) throw Error('Animation graph report exceeds its event budget');
      time = at;
    }
    for (const row of actions) {
      if (!row || !Number.isFinite(row.time) || row.time < time || row.time > end ||
          (row.set !== undefined && (!row.set || typeof row.set !== 'object' || Array.isArray(row.set))) ||
          (row.fire !== undefined && !Array.isArray(row.fire)))
        throw Error('Animation graph inputs need ordered times, set values, and trigger lists');
      if (row.time > time) advance(row.time);
      for (const [key, value] of Object.entries(row.set ?? {})) machine.set(key, value);
      for (const trigger of row.fire ?? []) machine.fire(trigger);
      advance(time);
    }
    advance(end);
    const layers = frame.layers.map(layer => ({ ...layer, samples: layer.samples.map(sample => ({
      ...sample, clip: sample.clip.id ?? null
    })) }));
    const report = JSON.stringify({ ...frame, layers, events, pose: machine.pose() }, null, 2) + '\n';
    if (opt.out) {
      const out = path.resolve(opt.out);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, report);
    } else process.stdout.write(report);
  },
  take() {
    return require('./take.js').command(pos,opt,{kit:lib(),operations:cfg.graphOperations,adapters:cfg.graphAdapters});
  },
  'scene-pose'() {
    return require('./scene-pose.js')(pos,opt,
      (file,source)=>dataScene(file,source,{refreshTilesets:false}));
  },
  'scene-record'() {
    return require('./scene-record.js')(pos,opt,
      (file,source)=>dataScene(file,source,{refreshTilesets:false}));
  },
  timeline() {
    return worldCLI().inspectTimeline(pos[0]);
  },
  'randomness'() {
    return require('./randomness.js')(pos,opt,lib());
  },
  'math-fields'() {
    return require('./math-fields.js')(pos,opt,lib());
  },
  'flow-map'() {
    return require('./flow-map.js').command(pos,opt,require('../index.js').bundle);
  },
  'splat-footprints'() {
    return require('./splat-footprints.js')(pos,opt,lib());
  },
  'render-grid'() {
    return require('./render-grid.js')(pos,opt,lib());
  },
  'pixel-lighting'() {
    if (pos.length !== 1 || typeof opt.out !== 'string' || opt.frame === true ||
        Object.keys(opt).some(key => key !== 'out' && key !== 'frame'))
      die('usage: ink-studio pixel-lighting <scene.json> --out frame.png [--frame lighting.json]');
    const read = file => JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
    const api = require('../src/pixel-lighting.js');
    const scene = read(pos[0]), options = opt.frame === undefined ? undefined : read(opt.frame);
    const { w, h, rgba } = api.render(scene, options);
    const png = require('./png.js').encode(w, h, rgba, 4);
    fs.writeFileSync(path.resolve(opt.out), png);
  },
  'render-graph'() {
    return require('./render-graph-plan.js')(pos,opt,lib());
  },
  patch() {
    return require('./patch-cli.js')(pos,opt,{kit:lib(),operations:cfg.graphOperations,adapters:cfg.graphAdapters});
  },
  story() {
    return require('./story-document.js').storyCommand(pos,opt,lib);
  },
  beat() {
    return require('./inspection-links.js').command(pos,opt,lib());
  },
  assets() {
    return require('./asset-references.js').command(pos, opt, lib());
  },
  graph() {
    return require('./graph-cli.js')(pos,opt,{kit:lib(),operations:cfg.graphOperations,adapters:cfg.graphAdapters});
  },
  'reference-clip'() {
    return require('./reference-clip-review.js').command(pos,opt,lib());
  },
  'effect-clip'() {
    return require('./effect-clip-command.js').command(pos,opt,{kit:lib(),operations:cfg.graphOperations,adapters:cfg.graphAdapters});
  },
  'output-latency'() {
    return require('./output-latency.js').command(pos, opt, lib());
  },
  'room-impulse'() {
    console.log(JSON.stringify(require('./room-impulse-capture.js').run(pos,opt),null,2));
  },
  music() {
    return require('./music-composer.js')(pos,opt,lib());
  },
  'material-controls'() {
    return require('./material-controls.js')(pos,opt,lib());
  },
  'light-emitters'() {
    return require('./light-emitters.js')(pos,opt,lib());
  },
  typography() {
    return require('./typography.js')(pos,opt,lib());
  },
  'camera-impulses'() {
    return require('./camera-impulses.js')(pos,opt,lib());
  },
  'camera-rig'() {
    return worldCLI().inspectCameraRig(pos[0]);
  },
  'animation-timeline'() {
    const world = build(pos[0]), timeline = world.animationTimeline;
    if (typeof timeline?.report !== 'function') die('animation-timeline needs a scene with world.animationTimeline');
    for (const key of ['state', 'preview', 'out', 'stage', 'at', 'part', 'direction', 'loop', 'finding', 'fix', 'frames', 'w', 'h'])
      if (opt[key] === true) die('--' + key + ' needs a value');
    const state = opt.state && path.resolve(opt.state);
    const reportFile = opt.out && path.resolve(opt.out);
    if (state && state === reportFile) die('--state and --out need different paths');
    let saved;
    if (state && fs.existsSync(state)) {
      saved = JSON.parse(fs.readFileSync(state, 'utf8'));
      if (saved.scene !== world.id) die('Timeline state belongs to another scene');
      timeline.restore(saved.context);
    }
    const patch = {};
    if (opt.stage !== undefined) patch.stage = opt.stage;
    if (opt.at !== undefined) patch.time = num('at');
    if (opt.part !== undefined) patch.part = opt.part === 'off' ? null : opt.part;
    if (opt.direction !== undefined) patch.direction = num('direction');
    if (opt.loop === 'off') patch.loop = null;
    else if (opt.loop !== undefined) {
      const ends = String(opt.loop).split(',');
      if (ends.length !== 2 || ends.some(value => !value.trim())) die('--loop needs start,end or off');
      const [start, end] = ends.map(Number);
      patch.loop = { start, end, wraps: start > end };
    }
    if (opt.finding === 'off') timeline.clearFocus();
    timeline.set(patch);
    if (opt.finding && opt.finding !== 'off') timeline.focus(opt.finding);
    const motion = timeline.motionReview();
    for (const layer of saved?.corrections ?? []) {
      if (!motion?.accept(layer.id)) die('Saved correction is no longer available: ' + layer.id);
      motion.setEnabled(layer.id, layer.enabled);
    }
    if (opt.fix !== undefined) {
      const id = timeline.snapshot().focus?.id;
      if (!id) die('--fix needs a focused motion finding');
      if (opt.fix === 'accept') {
        if (!motion.accept(id)) die('No correction is available for ' + id);
        motion.setEnabled(id, true);
      } else if (opt.fix === 'remove') motion.remove(id);
      else if (opt.fix === 'mute' || opt.fix === 'enable') {
        if (!motion.setEnabled(id, opt.fix === 'enable')) die('Accept this correction before changing its state');
      } else die('--fix needs accept, mute, enable, or remove');
    }
    const before = !!opt.before, report = { scene: world.id, ...timeline.report({ before }) };
    if (opt.at !== undefined || report.state.focus) report.frame = timeline.frame(report.state.time, { before });
    if (opt.preview) {
      const { previewTimeline } = require('./animation-timeline.js');
      const { writeAtlas } = require('./sprite-atlas.js');
      const directory = path.resolve(opt.preview);
      if ([state, reportFile].some(file => file && ['atlas.json', 'color.png', 'silhouette.png']
        .some(name => file === path.join(directory, name)))) die('Use a different path for the timeline state or report');
      const atlas = previewTimeline(world, { width: num('w'), height: num('h'), frames: num('frames'), before,
        view: view(), yaw: num('yaw'), pivot: opt.pivot ? list('pivot') : undefined });
      writeAtlas(directory, atlas);
      report.preview = { directory, ...atlas.metadata };
    }
    const json = JSON.stringify(report, null, 2) + '\n';
    if (reportFile) {
      fs.mkdirSync(path.dirname(reportFile), { recursive: true });
      fs.writeFileSync(reportFile, json);
    }
    if (state) {
      fs.mkdirSync(path.dirname(state), { recursive: true });
      const pending = state + '.' + require('node:crypto').randomUUID() + '.tmp';
      try {
        fs.writeFileSync(pending, JSON.stringify({ scene: world.id, context: report.state,
          corrections: report.lanes.corrections.map(({ id, enabled }) => ({ id, enabled })) }, null, 2) + '\n');
        fs.renameSync(pending, state);
      } finally {
        if (fs.existsSync(pending)) fs.unlinkSync(pending);
      }
    }
    if (!reportFile) process.stdout.write(json);
  },
  retarget() {
    require('./retarget.js').run({ K: lib().KIT, build, pos, options: opt, view: view() });
  },
  'curve-subdivision-review'() {
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT,'curve-subdivision-review');
    const report = require('./curve-subdivision-review.js').run(directory,{ chrome:opt.chrome,hardware:opt.hardware });
    for (const { distance,webgl } of report.views)
      console.log(distance, webgl.dense.segments, 'to', webgl.adaptive.segments, 'spans, mean byte error', webgl.error.mean.toFixed(3));
    console.log('wrote',directory);
  },
  'curve-bake'() {
    const world = buildPreview(), time = num('t',0);
    pose(world,time);
    const { bakeCurves,writeCurveBake } = require('./curve-bake.js');
    const result = bakeCurves(world,{
      object:opt.object,part:opt.part,width:num('w',96),height:num('h',96),
      directions:num('directions',8),yaw:num('yaw',world.cam.yaw ?? 0),time,
      ...(opt.pitches!==undefined && { pitches:list('pitches') }),
      ...(opt.pivot!==undefined && { pivot:list('pivot') }),
      padding:num('pad',3),normals:onOffOption('normals') ?? false,cutoutMipmaps:onOffOption('cutout-mipmaps'),
      ribbon:onOffOption('ribbon')===false ? false : {
        view:num('ribbon-view',0),alphaCutoff:num('alpha-cutoff',.5),depthTolerance:num('depth-tolerance',.02)
      }
    });
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT,world.id+'-curve-bake');
    writeCurveBake(directory,result);
    console.log('wrote',directory,result.atlas.metadata.frames.length,'card views',
      result.ribbon ? result.ribbon.strips+' ribbon strips' : '');
  },
  'curve-bake-review'() {
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT,'curve-bake-review');
    const report = require('./curve-bake-review.js').run(directory,{ chrome:opt.chrome,hardware:opt.hardware });
    for (const asset of report.assets)
      console.log(asset.object,asset.sourceSpans,'native spans,',asset.strips,'ribbon strips,',asset.cardViews,'card views');
    console.log('wrote',directory);
  },
  'strand-lod-review'() {
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT,'strand-lod-review');
    const report = require('./strand-lod-review.js').run(directory,{chrome:opt.chrome,hardware:opt.hardware,motion:opt.motion});
    for (const {id,webgl} of report.views)
      console.log(id,webgl.native.segments,'to',webgl.lod.segments,'finite curve spans');
    console.log('wrote',directory);
  },
  'strand-shadow-review'() {
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT,'strand-shadow-review');
    const {views,visibleSpans} = require('./strand-shadow-review.js').run(directory,{motion:opt.motion});
    console.log(visibleSpans,'visible curve spans,',views.detail.submittedSpans,'to',views.budget.submittedSpans,'shadow spans');
    console.log(views.layers.peakLayers,'independent translucent layers');
    console.log('wrote',directory);
  },
  'surface-growth-review'() {
    const directory=opt.out ? path.resolve(opt.out) : path.join(OUT,'surface-growth-review');
    const report=require('./surface-growth-review.js').run(directory,{chrome:opt.chrome,hardware:opt.hardware,motion:opt.motion});
    for (const {id,groups,webgl} of report.views)
      console.log(id,webgl,'visible curve spans,',groups.shoots.attached,'attached clay shoots');
    console.log('wrote',directory);
  },
  async 'canvas-grid-check'() {
    if (pos.length > 1 || opt.out === true || opt.chrome === true)
      die('Use canvas-grid-check [<plan.json>] [--chrome executable] [--hardware] [--out directory] [--fail-on-flags]');
    const directory = outputFile('canvas-grid-check'), planFile = pos[0] && path.resolve(pos[0]);
    if (planFile === path.join(directory, 'report.json')) die('Choose an output directory separate from the canvas grid plan');
    const report = await require('./canvas-grid-check.js').run(directory, {
      ...(planFile && { plan: JSON.parse(fs.readFileSync(planFile, 'utf8')), root: path.dirname(planFile) }),
      chrome: opt.chrome, hardware: opt.hardware,
      onCase({ viewport, flags }) {
        const kinds = [...new Set(flags.map(flag => flag.kind))];
        console.log(viewport.width + '×' + viewport.height, 'at DPR', viewport.dpr,
          kinds.length ? kinds.join(', ') : 'clean');
      }
    });
    console.log('wrote', directory);
    if (opt['fail-on-flags'] && report.cases.some(result => result.flags.length)) process.exitCode = 2;
  },
  'protected-lod-review'() {
    if (pos.length !== 1 || typeof opt.plan !== 'string')
      die('Use protected-lod-review <scene> --plan file.json [--out directory] [--fail-on-hold]');
    const directory = outputFile('protected-lod-review');
    const plan = JSON.parse(fs.readFileSync(path.resolve(opt.plan),'utf8'));
    const report = require('./protected-lod-review.js').run(() => buildPreview(),plan,{ directory, kit:lib(), render:view() });
    for (const row of report.firstFailures)
      console.log(row.pose, row.distance, row.feature, row.request.from, '→', row.request.to, row.status);
    for (const row of report.untested)
      console.log(row.feature, row.transition, 'untested');
    for (const row of report.unresolved)
      console.log(row.pose, row.distance, row.feature, row.status);
    console.log(report.guard.holds.length, 'holds, wrote', directory);
    if (opt['fail-on-hold'] && (report.guard.holds.length || report.unresolved.length)) process.exitCode = 2;
  },
  'render-suite'() {
    if (pos.length) die('Use render-suite [--scene gatehouse|signal-coil|night] [--profile file.json] [--out directory]');
    const directory = outputFile('render-suite');
    const report = require('./render-suite.js').run(directory, {
      width: num('w'), height: num('h'), fps: num('fps'), framesPerMove: num('frames-per-move'), scene: opt.scene,
      profiles: opt.profile === undefined ? undefined : JSON.parse(fs.readFileSync(opt.profile, 'utf8')),
      onScene: id => console.log('comparing', id)
    });
    for (const { id, performance } of report.scenes) {
      const { reference, candidate } = performance;
      const pair = key => reference.frameMs[key].toFixed(1) + ' → ' + candidate.frameMs[key].toFixed(1) + ' ms';
      console.log(id, 'p50', pair('p50'), 'p95', pair('p95'));
    }
    console.log('wrote', directory);
  },
  async 'modeling-benchmark'() {
    const result = await require('./modeling-benchmark-review.js').command(pos,opt);
    console.log(JSON.stringify(result,null,2));
  },
  'relief-review'() {
    const api=require('./relief-review.js'), read=file=>JSON.parse(fs.readFileSync(path.resolve(file),'utf8'));
    if(pos[0]==='approve'){
      if(pos.length!==2||typeof opt.choices!=='string'||typeof opt.out!=='string')
        die('Use relief-review approve <report.json> --choices file.json --out approval.json');
      const output=path.resolve(opt.out);
      if([pos[1],opt.choices].some(file=>path.resolve(file)===output))die('Write the relief approval to a separate file');
      const approval=api.approve(read(pos[1]),read(opt.choices),{kit:lib()});
      require('./asset-files.js').json(output,approval);
      console.log(approval.choices.length,'approved ranges, wrote',output);
      return;
    }
    if(pos.length!==1||typeof opt.plan!=='string')
      die('Use relief-review <scene> --plan file.json [--out directory]');
    const directory=outputFile('relief-review');
    const report=api.run(()=>buildPreview(),read(opt.plan),{directory,kit:lib(),render:view()});
    console.log(report.asset.id,report.ranges.length,'camera ranges, wrote',directory);
  },
  'finite-curve-review'() {
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT,'finite-curve-review');
    const report = require('./finite-curve-review.js').run(directory,{ chrome:opt.chrome,hardware:opt.hardware,orbit:opt.orbit });
    for (const { yaw, curves, error } of report.frames)
      console.log(yaw, curves.segments, 'visible spans, mean byte error', error.mean.toFixed(3));
    console.log('wrote',directory);
  },
  'hybrid-depth-review'() {
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT,'hybrid-depth-review');
    const report = require('./hybrid-depth-review.js').run(directory, {chrome:opt.chrome,hardware:opt.hardware});
    for (const [backend, frames] of Object.entries(report.backends)) {
      console.log(backend, frames.combined.views.length, 'depth views');
      for (const [id, frame] of Object.entries(frames))
        if (frame.difference) console.log(' ', id, frame.difference.changed, 'changed pixels');
    }
    console.log('wrote',directory);
  },
  'environment-parity'() {
    const parity = require('./environment-parity.js');
    const result = parity.compare({chrome:opt.chrome,hardware:opt.hardware,fixture:opt.fixture});
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT,'environment-parity');
    parity.write(directory,result);
    for (const {id,mean,p95} of result.frames) console.log(id,mean.toFixed(3),'mean RGB byte error, p95',p95);
    console.log('wrote',directory);
  },
  passes() {
    const w = buildPreview(), t = num('t', 0);
    const art = require('../src/art-passes.js');
    const passes = art.select(opt.channels ? String(opt.channels).split(',') : true);
    const motionFrom = priorArtReference(w, t, { captureMotion:true, capturePartMotion:true,
      captureStrandMotion:art.needsStrandMotion(passes),captureSurfaceMotion:art.needsSurfaceMotion(passes) });
    pose(w, t);
    const im = R.render(w, view({ t, passes, motionFrom }));
    const directory = opt.out ? path.resolve(opt.out) : path.join(OUT, w.id + '-passes');
    require('./pass-preview.js').writePasses(directory, im, opt.px1 ? 1 : im.px);
    console.log('wrote', directory);
  },
  'inspect-gltf'() {
    if (pos.length !== 1 || opt.out === true) die('Use inspect-gltf <asset.gltf|asset.glb> [--scene N] [--ray ox,oy,oz,dx,dy,dz] [--out inspection.json]');
    const world = gaussianGltfScenes.get(pos[0])?.build();
    if (!world) die('The file has no KHR_gaussian_splatting primitives');
    const report = { ...world.gltfParts };
    if (opt.ray !== undefined) {
      const values = list('ray');
      if (values.length !== 6 || !values.every(Number.isFinite)) die('--ray needs an XYZ origin and XYZ direction');
      const picker = lib().KIT.procedural.contributions.create(world);
      const origin = values.slice(0,3), direction = values.slice(3);
      report.ray = { origin, direction, ...picker.ray({ origin, direction,
        maxDistance:Math.hypot(...origin.map((n,i)=>n-world.cam.target[i]))+world.radius*2, soft:true }) };
    }
    if (opt.out) require('./asset-files.js').json(path.resolve(opt.out),report);
    else process.stdout.write(JSON.stringify(report,null,2) + '\n');
  },
  'surface-pixel'() {
    if (pos.length !== 1 || typeof opt.at !== 'string' || !/^\d+,\d+$/.test(opt.at) || opt.out === true)
      die('Use surface-pixel <scene> --at x,y [--t seconds] [--out inspection.json]');
    const world = buildPreview(), t = num('t', 0), [x,y] = list('at');
    const art = require('../src/art-passes.js');
    const passes = [...art.opaque.filter(channel => !art.needsSurfaceMotion([channel])), 'partId'];
    pose(world,t);
    const frame = R.render(world,view({t,passes}));
    const report = {scene:world.id,time:t,at:[x,y],hit:art.pick(frame.passes,x,y)};
    if (opt.out) require('./asset-files.js').json(path.resolve(opt.out),report);
    else process.stdout.write(JSON.stringify(report,null,2) + '\n');
  },
  'strand-pixel'() {
    if (pos.length !== 1 || typeof opt.at !== 'string' || !/^\d+,\d+$/.test(opt.at) || opt.out === true)
      die('Use strand-pixel <scene> --at x,y [--t seconds] [--previous seconds] [--out inspection.json]');
    const world = buildPreview(), t = num('t', 0);
    const motionFrom = priorArtReference(world, t, { captureStrandMotion: true });
    pose(world, t);
    const frame = R.render(world, view({ t, strandPixel: list('at'), motionFrom,
      captureStrandMotion: !!motionFrom }));
    const report = { scene: world.id, ...frame.strandPixel };
    if (opt.out) require('./asset-files.js').json(path.resolve(opt.out), report);
    else process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  },
  'strand-review'() {
    if (pos.length !== 1 || opt.out === true || opt.w === undefined || opt.h === undefined ||
        ['w', 'h', 't', 'from', 'to', 'fps'].some(flag => opt[flag] === true))
      die('Use strand-review <scene> --w WIDTH --h HEIGHT [--t TIME | --from START --to END --fps RATE] [--out directory]');
    const world = buildPreview(), frame = view(), directory = outputFile('strand-review');
    const time = num('t'), from = num('from'), to = num('to');
    const replay = feedbackReplay(world, from ?? time ?? 0, frame);
    const report = require('./curve-quality-review.js').writeCurveQualityReview(world, {
      kit: lib(), frame, time, from, to, fps: num('fps',12), camera:clipCamera(world), replay, samplePose:pose
    }, directory);
    console.log('wrote', directory, report.frames.length, 'matched samples at', report.width + 'x' + report.height, 'art pixels');
  },
  'export-deep'() {
    if (pos.length!==1 || typeof opt.out!=='string' ||
        opt.t!==undefined && (typeof opt.t!=='string' || opt.t.split(',').some(t=>!t.trim())) ||
        ['from','to','n','layers','reflection'].some(key=>opt[key]===true) ||
        !Number.isSafeInteger(num('n',1)) || num('n',1)<1 || num('n',1)>512)
      die('Use export-deep <scene> [--t seconds,... | --from seconds --to seconds --n count] --out file.exr|directory');
    const ts = ['t','from','to','n'].some(key=>opt[key]!==undefined) ? times() : [0];
    const world = buildPreview();
    const {file,frames}=require('./deep-openexr.js').exportDeepEXR(world,{
      out:opt.out,view:view({w:num('w',256),h:num('h',144),px:artPixelSize??1}),times:ts,pose,
      layers:num('layers'),reflection:opt.reflection,coalesce:onOffOption('coalesce')!==false,
      allowTruncated:onOffOption('allow-truncated')===true
    });
    console.log('wrote',file,frames.length,'frame(s)');
    for (const frame of frames) if (frame.droppedSamples)
      console.log('frame at',frame.time,'s dropped',frame.droppedSamples,'samples across',frame.truncatedPixels,'pixels');
  },
  'deep-shot'() {
    return require('./deep-shot.js').command(pos,opt);
  },
  'export-layers'() {
    if (pos.length !== 1 || opt.out === true)
      die('Use export-layers <scene> [--t seconds,... | --from seconds --to seconds --n count] [--out directory]');
    if (opt.t !== undefined && (typeof opt.t !== 'string' || opt.t.split(',').some(time => !time.trim())))
      die('--t needs one or more comma-separated times');
    if (['from', 'to', 'n'].some(key => opt[key] === true) || !Number.isSafeInteger(num('n', 1)) || num('n', 1) < 1)
      die('Layered exports need numeric range endpoints and a positive frame count');
    const world = buildPreview(), ts = ['t', 'from', 'to', 'n'].some(key => opt[key] !== undefined) ? times() : [0];
    if (opt.compositing !== undefined && typeof opt.compositing !== 'string') die('--compositing needs a JSON file');
    const compositing = opt.compositing && JSON.parse(fs.readFileSync(path.resolve(opt.compositing),'utf8'));
    const frame = view(ts.length > 1 ? sequenceHistory() : {});
    const out = opt.out ?? path.join(OUT, world.id + '-layers');
    const { file, manifest } = require('./export-layers.js').exportLayers(world, {
      out, view: frame, times: ts, native: !!opt.px1, pose, replay: feedbackReplay(world, ts[0], frame),
      partMotion: onOffOption('part-motion') === true, strandPasses: onOffOption('strand-passes') === true, compositing
    });
    console.log('wrote', file, manifest.frames.length, 'frame(s)');
  },
  async 'export-scene'() {
    if (pos.length !== 1 || typeof opt.out !== 'string')
      die('Use export-scene <scene> --out directory [--formats still,loop,replay,embed]');
    if (['w', 'h', 'still-scale', 't', 'from', 'to', 'fps'].some(key => opt[key] === true) || opt.formats === true)
      die('Scene export flags need values');
    const settings = sceneEmbedConfig(), kit = lib();
    const transparent = onOffOption('transparent');
    if ([opt.audio, opt.mux, opt.adapters].includes(true))
      die('Use --audio soundtrack.json with an optional --mux codec ID and --adapters module');
    const host = await require('./graph-host-command.js').adapters(opt.adapters, {
      kit, operations: cfg.graphOperations, adapters: cfg.graphAdapters
    });
    return require('./agent-project.js').withExportSource(pos[0], (source, bundledAudio) => {
      const native = require('./scene-export-world.js').readExportWorld(source, kit);
      const soundtrack = opt.audio ?? native?.audio ?? bundledAudio;
      if (opt.mux !== undefined && soundtrack === undefined) die('A review mux needs a take soundtrack or --audio');
      const audio = soundtrack === undefined ? undefined : require('./scene-audio.js').readSceneAudio(soundtrack, { ...host, jointPriority:jointPriorityOption() });
      const video = opt.mux === undefined ? undefined : require('./graph-host.js').createGraphHost(host.adapters, { kit });
      video?.requireCodec(opt.mux, 'mux');
      const fpsText = opt.fps, fraction = typeof fpsText === 'string' && /^(\d+)\/(\d+)$/.exec(fpsText);
      const fps = fraction ? { numerator: Number(fraction[1]), denominator: Number(fraction[2]) } :
        fpsText === undefined ? native?.fps ?? 12 : Number(fpsText);
      const { file, manifest } = require('./scene-export.js').exportScene(({ width, height, moving, from }) => {
        const frame = view({ ...(moving && sequenceHistory()), w: width, h: height, transparent, captureCompatibility: true,
          ...(opt.px1 && { px: 1 }) });
        if (native) return native.capture({ width, height, from, render: R.render, options: frame });
        const world = buildPreview(source, { parameterInputs: { time: num('parameter-time', from) } });
        const camera = moving ? clipCamera(world) : null, replay = moving ? feedbackReplay(world, from, frame) : null;
        return {
          scene: world.id, title: world.name,
          timeline: world.materialResponse?.audioTimeline(world.timeline) ?? world.timeline,
          ...(world.simulationInputs && { seed: world.simulationInputSeed,
            simulationInputs: lib().KIT.simulationInputs.tracks(world.simulationInputs) }),
          duration: Math.max(world.timeline?.duration ?? 0, world.cameraRig?.duration ?? 0, world.materialResponse?.duration ?? 0),
          sample(time, lastTime) {
            function draw(t, resetRenderHistory) {
              const phase = lastTime > from ? Math.max(0, Math.min(1, (t - from) / (lastTime - from))) : 0;
              pose(world, t);
              return R.render(world, { ...frame, ...camera?.(phase), time: t, t, resetRenderHistory });
            }
            return replay ? replay.sample(time, draw) : draw(time);
          }
        };
      }, { out: opt.out, formats: opt.formats?.split(',').map(format => format.trim()), embed: settings,
        width: num('w', 640), height: num('h', 360), fps, from: num('from', 0), to: num('to'),
        stillScale: num('still-scale', 2), stillTime: num('t'), loopJoin: onOffOption('loop-join'), kit, audio,
        ...(video && { mux: payload => video.mux(opt.mux, payload) }) });
      require('./scene-compatibility.js').warn(manifest.compatibility);
      console.log('wrote', file);
    });
  },
  'scene-replay'() {
    if (pos.length !== 1 || typeof opt.out !== 'string' || opt.at === true ||
        opt.embed !== undefined && opt.embed !== true)
      die('Use scene-replay <recording.json> [--at seconds | --embed] --out <file>');
    const api = require('./scene-replay.js'), document = api.readSceneReplay(pos[0]);
    const file = path.resolve(opt.out);
    if (path.resolve(pos[0]) === file) die('Choose an output different from the scene replay');
    if (opt.embed) api.writeSceneEmbed(document, { out: file, settings: sceneEmbedConfig() });
    else {
      if (!/\.png$/i.test(file)) die('Choose a .png replay frame filename');
      const frame = api.sampleSceneReplay(document, num('at', 0));
      require('./asset-files.js').write(file, frame.png);
    }
    console.log('wrote', file);
  },
  'scene-stage'() {
    return Stage.command(pos, opt, lib().KIT);
  },
  async project() {
    const [mode, input] = pos, api = require('./project-bundle.js');
    if (mode === 'author') return require('./agent-project.js').command(pos.slice(1), opt);
    if (pos.length !== 2 || !['pack', 'inspect', 'unpack', 'verify'].includes(mode))
      die('Use project pack, inspect, unpack, verify or author with a JSON document');
    if (mode === 'unpack') {
      const { entry } = api.unpackProject(input, { out: opt.out });
      console.log('unpacked', entry);
      return;
    }
    if (mode === 'inspect') {
      const project = api.readProjectBundle(input), { format, version, attachments } = project.snapshot();
      process.stdout.write(JSON.stringify({ format, version, ...project.metadata, files: project.files(), attachments,
        take: project.takeDocument?.(), experiment: project.experimentDocument?.(),
        ...(project.storyManifest&&{story:project.storyManifest(),inventory:project.storyInventory(),
          templates:project.storyTemplates(),resources:project.storyResources()}) }, null, 2) + '\n');
      return;
    }
    if (mode === 'verify') {
      if (Object.keys(opt).some(key => key !== 'out' && key !== 'compare-engine') ||
          opt.out !== undefined && (typeof opt.out !== 'string' || !opt.out.trim()) ||
          opt['compare-engine'] !== undefined && opt['compare-engine'] !== true)
        die('Use project verify <experiment-or-story-bundle.json> [--out report.json --compare-engine]');
      if (opt.out && fs.existsSync(opt.out)) {
        const source = fs.statSync(input), destination = fs.statSync(opt.out);
        if (source.dev === destination.dev && source.ino === destination.ino) die('Choose a report separate from its experiment bundle');
      }
      const project=api.readProjectBundle(input);
      if(project.storyManifest&&opt['compare-engine'])die('--compare-engine applies to experiment bundles');
      const report=project.storyManifest?await require('./story-exchange.js').verify(project,lib().KIT):
        require('./project-experiment.js').verify(project,{compareEngine:opt['compare-engine']??false});
      if (opt.out) require('./asset-files.js').json(path.resolve(opt.out), report);
      else process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      if (!report.passed) process.exitCode = 2;
      return;
    }
    if ([opt.root, opt.revision].includes(true)) die('--root and --revision need values');
    const { file, project } = api.packProject(input, { out: opt.out, root: opt.root,
      revision: opt.revision === undefined ? undefined : num('revision', 1),
      assetPack: opt['asset-pack'], paint: opt.paint, attachments: opt.attachments });
    console.log('wrote', file, project.files().length, 'file(s)');
  },
  /* the ramps a diorama is shaded on, most used first, and what kind each is: one hue darker and lighter, or turning as it darkens.
     For a one-hue ramp a turning one made from the same palette is offered (the diorama is not changed). */
  ramps() {
    globalThis.INK_RAMPS = new Map();
    const w = build(pos[0]),
      K = lib().KIT,
      hx = i => '#' + w.pal[i].toString(16).padStart(6, '0'),
      all = [...globalThis.INK_RAMPS.entries()].sort((a, b) => b[1] - a[1]),
      total = all.reduce((s, e) => s + e[1], 0);
    let dull = 0;
    console.log(w.id + ': ' + all.length + ' ramps, ' + total.toLocaleString() + ' dabs shaded on them');
    for (const [ramp, cnt] of all.slice(0, num('n', 12))) {
      const c = K.ramp.check(w.pal, ramp);
      console.log(
        (((100 * cnt) / total).toFixed(1) + '%').padStart(6) +
          '  [' +
          ramp.join(', ') +
          ']  ' +
          ramp.map(hx).join(' ') +
          '   ' +
          c.says
      );
      if (c.says.startsWith('one hue')) {
        dull += cnt;
        const mid = w.pal[ramp[ramp.length >> 1]],
          uniq = [...new Set(ramp)],
          m = K.ramp.make(w.pal, {
            base: mid,
            n: uniq.length,
            dark: K.ramp.hsl(w.pal[ramp[0]])[2],
            light: K.ramp.hsl(w.pal[ramp[ramp.length - 1]])[2]
          });
        if (m.ramp.length === uniq.length && m.ramp.join() !== uniq.join() && Math.abs(m.travel) >= 12)
          console.log(
            '          try [' +
              m.ramp.join(', ') +
              ']  ' +
              m.ramp.map(hx).join(' ') +
              '   ' +
              m.says +
              ' (furthest reach ' +
              Math.max(...m.miss).toFixed(2) +
              ')'
          );
      }
    }
    console.log(
      Math.round((100 * dull) / Math.max(1, total)) + '% of the dabs in the ramps listed are on one-hue ramps'
    );
  },
  /* the value check: does the picture read in three tones? The picture is drawn small, the background taken out, and what is left
     sorted into dark, middle and light by how bright it is. A picture that is nearly all one of them is flat however good its colours. */
  values() {
    const w = build(pos[0]),
      t = num('t', 0);
    pose(w, t);
    const im = R.render(w, view({ t })),
      bg = (im.palette || w.pal)[0],
      bgc = [(bg >> 16) & 255, (bg >> 8) & 255, bg & 255],
      n = im.w * im.h,
      lum = new Float32Array(n),
      on = new Uint8Array(n);
    let lo = 255,
      hi = 0,
      cnt = 0;
    for (let i = 0; i < n; i++) {
      const r = im.rgb[i * 3],
        g = im.rgb[i * 3 + 1],
        b = im.rgb[i * 3 + 2];
      if (r === bgc[0] && g === bgc[1] && b === bgc[2]) continue;
      on[i] = 1;
      cnt++;
      lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum[i] < lo) lo = lum[i];
      if (lum[i] > hi) hi = lum[i];
    }
    const a = lo + (hi - lo) / 3,
      b = lo + ((hi - lo) * 2) / 3,
      share = [0, 0, 0],
      out = { w: im.w, h: im.h, px: im.px, rgb: new Uint8Array(n * 3) },
      tone = [40, 128, 230];
    for (let i = 0; i < n; i++) {
      if (!on[i]) continue;
      const k = lum[i] < a ? 0 : lum[i] < b ? 1 : 2;
      share[k]++;
      out.rgb[i * 3] = out.rgb[i * 3 + 1] = out.rgb[i * 3 + 2] = tone[k];
    }
    const pc = share.map(v => Math.round((100 * v) / Math.max(1, cnt))),
      least = Math.min(...pc),
      most = Math.max(...pc),
      says =
        hi - lo < 90
          ? 'FLAT: the darkest and lightest things are close together (' +
            Math.round(lo) +
            ' to ' +
            Math.round(hi) +
            ' of 255)'
          : most > 72
            ? 'ONE TONE: ' + most + '% of it is ' + ['dark', 'middle', 'light'][pc.indexOf(most)]
            : least < 8
              ? 'TWO TONES: almost no ' + ['dark', 'middle', 'light'][pc.indexOf(least)] + ' (' + least + '%)'
              : 'reads in three tones';
    console.log(
      w.id +
        '  dark ' +
        pc[0] +
        '%  middle ' +
        pc[1] +
        '%  light ' +
        pc[2] +
        '%   brightness ' +
        Math.round(lo) +
        ' to ' +
        Math.round(hi) +
        '   ' +
        says
    );
    if (!opt.quiet) save(w.id + '-values.png', R.grid([R.upscale(im, im.px), R.upscale(out, im.px)], 2));
  },
  sheet() {
    const w = buildPreview(), diagnostics = previewPasses(),
      ts = times(),
      cols = num('cols', Math.min(4, ts.length)),
      imgs = [];
    const frame = { ...sequenceHistory(),
      w: num('w', 600), h: num('h', 420), ...diagnostics?.settings };
    const replay = feedbackReplay(w, Math.min(...ts), view(frame));
    function draw(t, resetRenderHistory) {
      pose(w, t);
      return R.render(w, view({ ...frame, t, resetRenderHistory }));
    }
    for (const t of ts) {
      const im = replay ? R.sequenceOutput(frame, ()=>replay.sample(t, draw)) : draw(t);
      diagnostics?.capture(im, opt.px1 ? 1 : im.px);
      imgs.push(displayFrame(im, w));
    }
    const output = save(
      w.id + '-sheet.png',
      R.grid(
        imgs,
        cols,
        ts.map(t => t + 's')
      )
    );
    diagnostics?.write(output, { times: ts, cols });
    console.log('times', ts.join(' '));
  },
  /* one picture with the moments either side laid faintly over it: what moved, and how far, at a glance */
  ghost() {
    const w = build(pos[0]),
      t = num('t', 1),
      sp = num('spacing', 0.12),
      n = num('n', 2),
      ts = opt.ghosts
        ? list('ghosts')
            .concat([t])
            .sort((a, b) => a - b)
        : Array.from({ length: 2 * n + 1 }, (_, i) => +(t + (i - n) * sp).toFixed(4)).filter(x => x >= 0),
      imgs = [];
    for (const q of ts) {
      pose(w, q);
      const im = R.render(w, view({ t: q, w: num('w', 600), h: num('h', 420) }));
      imgs.push({ t: q, im: R.upscale(im, im.px) });
    }
    const main = imgs.find(q => q.t === t) || imgs[imgs.length - 1],
      others = imgs.filter(q => q !== main),
      out = main.im.rgb.slice(),
      a = num('fade', 0.5) / Math.max(1, others.length);
    for (let i = 0; i < out.length; i++) {
      let v = main.im.rgb[i] * (1 - a * others.length);
      for (const g of others) v += g.im.rgb[i] * a;
      out[i] = Math.round(v);
    }
    save(w.id + '-ghost.png', { w: main.im.w, h: main.im.h, rgb: out });
    console.log('at', main.t + 's, with ghosts at', others.map(q => q.t + 's').join(' '));
  },
  /* the ready clips and reactions, by name */
  acts() {
    const K = lib().KIT;
    console.log(
      'squash and stretch clips (K.acts.clip):',
      K.acts.KINDS.map(k => k + ' ' + K.acts.DUR[k] + 's').join(', ')
    );
    console.log('reaction fields (K.deform.emote):', K.deform.EMOTES.join(', '));
    console.log('reactions (K.acts.emotes):');
    for (const r of K.acts.REACTIONS)
      console.log('  ' + r.id.padEnd(18) + r.motion.padEnd(11) + r.expression.padEnd(12) + r.label);
    console.log('easings (K.anim.ease):', K.anim.EASES.join(', '));
    console.log('presentation cues (K.anim.cue):', Object.keys(K.anim.CUES).join(', '));
    console.log('presets (K.anim.preset): heavy-impact, contact-impact, lightning, discovery, slow');
    console.log('actions (K.acts.clock):', Object.keys(K.acts.ACTION.duration).join(', '));
  },
  perf() {
    const secs = num('secs', 5), fps = num('fps', 60), uploadGap = num('upload-gap', 0);
    if (!(secs > 0 && Number.isFinite(secs) && fps > 0 && Number.isFinite(fps)) ||
      !Number.isSafeInteger(uploadGap) || uploadGap < 0) die('perf needs positive --secs and --fps, and nonnegative integer --upload-gap');
    const frames = Math.ceil(secs * fps);
    if (!Number.isSafeInteger(frames) || frames > 36000) die('perf can sample at most 36000 frames');
    const w = build(pos[0]), a = w.anim;
    const report = { scene: w.id, splats: w.count, buildMs: w.buildMs, frames: a ? frames : 0,
      pixelBudget: w.look?.pixelBudget ?? null, meanMs: 0, p95Ms: 0, worstMs: 0, meanBytes: 0, peakBytes: 0, meanUploads: 0 };
    if (a) {
      const { uploadRows } = require('../src/frame-budget.js');
      if (opt['gpu-signal'] && w.signal) a.gpuSignal = true;
      const timings = [];
      let bytes = 0, uploads = 0, total = 0;
      for (let frame = 0; frame < frames; frame++) {
        const start = process.hrtime.bigint();
        const changed = a.update(1 / fps, frame / fps);
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        timings.push(ms);
        total += ms;
        let frameBytes = 0;
        if (changed && a.rows) {
          uploadRows(a.rows, (first, end) => {
            frameBytes += (end - first) * 32768;
            uploads++;
          }, uploadGap);
        } else if (changed && a.count) {
          frameBytes += (Math.ceil((a.start + a.count) / 512) - Math.floor(a.start / 512)) * 32768;
          uploads++;
        }
        if (a.bones) frameBytes += Math.ceil(a.bones.length / (768 * 4)) * 768 * 16;
        bytes += frameBytes;
        report.peakBytes = Math.max(report.peakBytes, frameBytes);
      }
      timings.sort((left, right) => left - right);
      report.meanMs = total / frames;
      report.p95Ms = timings[Math.ceil(frames * .95) - 1];
      report.worstMs = timings[frames - 1];
      report.meanBytes = bytes / frames;
      report.meanUploads = uploads / frames;
    }
    if (opt.json) {
      console.log(JSON.stringify(report));
      return;
    }
    console.log(w.id + ': ' + w.count.toLocaleString() + ' splats, built in ' + w.buildMs + ' ms');
    console.log('Animation: ' + report.meanMs.toFixed(2) + ' ms/frame (' + report.p95Ms.toFixed(2) + ' ms at p95)');
    console.log('Planned uploads: ' + Math.round(report.meanBytes / 1024) + ' KiB/frame, peak ' +
      Math.round(report.peakBytes / 1024) + ' KiB, ' + report.meanUploads.toFixed(1) + ' splat uploads/frame');
    console.log('The browser measures drawing and GPU time separately.');
  },
  validate() {
    if (!pos[0]) die('validate which file?');
    if (sceneAssetParts.has(path.resolve(pos[0]))) {
      const descriptor = scene(pos[0]), result = { valid: true, id: descriptor.id };
      if (opt.out) require('./asset-files.js').json(path.resolve(opt.out), result);
      else console.log(opt.json ? JSON.stringify(result) : pos[0] + ': sound');
      return;
    }
    const io = require('./look.js');
    if (!opt.world && (opt.kind === 'look' || io.isSource(pos[0])))
      return io.report(io.assertValid(io.inspectSource(pos[0], opt, lib())), opt, pos[0]);
    if (lib().KIT.world && worldCLI().validate(pos[0])) return;
    const report = io.assertValid(worldCLI().inspectLook(pos[0]));
    if (opt.json || opt.out) return io.report(report, opt, pos[0]);
    const label = report.scene ? ' (' + report.scene.id + ', "' + report.scene.name + '")' : '';
    console.log(pos[0] + ': sound' + label);
  },
  'scan-fuse'() {
    if (pos.length!==1) die('Use scan-fuse <manifest.json> --out asset.glb');
    return require('./scan-fusion.js').command(pos[0],opt,lib());
  },
  'scan-mesh'() {
    return require('./scan-mesh.js').command(pos[0],opt,lib());
  },
  depth() {
    require('./depth.js')(pos[0], opt, lib(), path.join(OUT, 'depth-import'));
  },
  shape() {
    require('./turntable-shape.js').command(pos, opt, lib(), { build: file => build(file, undefined, { retainSdf: true }) });
  },
  'mesh-topology'() {
    if (pos[0]==='sections') return require('./section-mesh.js').command(pos.slice(1),opt,lib());
    require('./mesh-topology.js').command(pos, opt, lib(), {
      projectTexelsPerUnit:cfg.texelsPerUnit,
      build: file => build(file, undefined, { retainSdf: true }),
      openEditor(file) {
        const descriptor = scene(file);
        if (!descriptor.openEditor) throw new TypeError('A component transform needs a plain editable scene');
        return descriptor.openEditor();
      }
    });
  },
  'mesh-uv'() {
    if (['prepare', 'validate-batch'].includes(pos[0]))
      return require('./mesh-uv-prepare.js')(pos, opt, lib(), openUVEditor);
    if (['layout', 'guide', 'select', 'edit'].includes(pos[0]))
      return require('./mesh-uv-editor.js').command(pos, opt, lib(), openUVEditor, {projectTexelsPerUnit:cfg.texelsPerUnit});
    require('./mesh-uv.js').command(pos,opt,{num,list});
  },
  mesh() {
    const w = build(pos[0]),
      m = w.mesh;
    console.log(
      m.tris +
        ' faces, ' +
        m.verts +
        ' points; ' +
        (m.mode === 'uv' ? (m.geometry === 'sdf' ? 'SDF reconstruction with UV transfer and alpha' : 'UV surface stamps with alpha') : m.sheet
          ? 'open (' + (m.open * 100).toFixed(0) + '% of its edges are loose): treated as a sheet with thickness'
          : 'closed: treated as a solid') +
        '; materials: ' +
        m.mats.join(', ')
    );
    console.log(
      w.count +
        ' splats in ' +
        m.hues +
        ' colours of ' +
        (w.pal.length - 1) / m.hues +
        ' shades' +
        (m.mode === 'uv' ? ', UV-atlas detail' : ', field cell ' + m.cell.toFixed(3)) +
        ', built in ' +
        w.buildMs +
        ' ms'
    );
    opt.n = opt.n || 4;
    CMD.turn(w);
  },
  turn(w0) {
    const transparencyHistory = lib().KIT.stableTransparency.history();
    const w = w0 || build(pos[0]),
      n = num('n', 8),
      t = num('t', 0),
      imgs = [],
      labs = [];
    pose(w, t);
    for (let k = 0; k < n; k++) {
      const yaw = w.cam.yaw + (k / n) * Math.PI * 2,
        im = R.render(w, view({ t, yaw, transparencyHistory, w: num('w', 600), h: num('h', 420) }));
      imgs.push(R.upscale(im, im.px));
      labs.push('y' + yaw.toFixed(1));
    }
    save(w.id + '-turn.png', R.grid(imgs, num('cols', 4), labs));
  },
  clip() {
    const Compatibility = require('./scene-compatibility.js'), compatibility = Compatibility.collect();
    const finishOutput = outputFinish();
    const join = onOffOption('loop-join') && require('./loop-join.js');
    const w = buildPreview(), diagnostics = previewPasses(),
      fps = num('fps', 12),
      from = num('from', 0),
      duration = Math.max(w.timeline?.duration ?? 0, w.cameraRig?.duration ?? 0, w.materialResponse?.duration ?? 0,
        w.paintEvaporation?.duration ?? 0, w.paintThrob?.duration ?? 0, w.paintEffects?.duration ?? 0),
      to = num('to', duration > from ? duration : 6),
      n = Math.max(2, Math.round((to - from) * fps)),
      frames = [], ts = [], camera = clipCamera(w),
      f = outputFile(w.id+'-clip.png');
    const boundaryFile=opt['pixel-boundaries'];
    if (boundaryFile!==undefined && typeof boundaryFile!=='string')
      die('--pixel-boundaries needs a shot settings JSON file');
    const boundaryPath=boundaryFile && path.resolve(boundaryFile);
    const boundaryReport=f.replace(/\.(?:a?png)$/i,'')+'.boundaries.json';
    if (boundaryPath===f || boundaryPath===boundaryReport) die('Write boundary output separately from its settings');
    if (boundaryPath) shot?.dependency(boundaryPath);
    const suffixes = [...reviewSidecars(diagnostics), ...(join ? join.suffixes : []), ...(boundaryPath ? ['.boundaries.json'] : [])];
    const compatibilityFile = onOffOption('compatibility-report') && Compatibility.sidecar(f, pos[0], boundaryPath, opt.recipe);
    if (compatibilityFile) suffixes.push(Compatibility.suffix);
    shot?.destination(f,suffixes);
    const frame = { ...sequenceHistory(),
      w: num('w', 600), h: num('h', 420) };
    const replay = feedbackReplay(w, from, view(frame));
    let exposure = w;
    function sampleWorld(t) {
      if (!w.paintBoil && w.paintWave===undefined && !w.paintEvaporation && !w.paintThrob && !w.paintEffects?.animated) return w;
      const time = num('parameter-time', t);
      if (w.paintBoil && exposure.paintBoil?.key !== w.paintBoil.at(time) ||
          w.paintWave!==undefined && exposure.paintWave!==time ||
          w.paintEvaporation && exposure.paintEvaporation?.key!==w.paintEvaporation.at(time) ||
          w.paintThrob && exposure.paintThrob?.key!==w.paintThrob.at(time) ||
          w.paintEffects?.animated && exposure.paintEffects?.time!==time ||
          exposure.anim?.stateful && t < exposure.clock)
        exposure = buildPreview(pos[0], { parameterInputs: { time } });
      return exposure;
    }
    function draw(t, resetRenderHistory, fraction = Math.max(0, Math.min(1, (t - from) * fps / (n - 1))), overrides={}) {
      const world = sampleWorld(t);
      pose(world, t);
      return R.render(world, view({ ...frame, t, resetRenderHistory, ...camera?.(fraction), ...diagnostics?.settings, ...overrides, captureCompatibility: true }));
    }
    function deliver(im,t) {
      diagnostics?.capture(im, opt.px1 ? 1 : im.px);
      compatibility.sequence(im.compatibility, t, ts.length);
      ts.push(t);
      frames.push(displayFrame(finishOutput(im), w));
    }
    let boundaries;
    if (boundaryPath) {
      const opts=view(frame);
      if (replay || w.anim?.stateful || join || opts.shutter || opts.renderGraph || opts.composite ||
          (opts.shutter ?? w.look?.shutter) || (opts.renderGraph ?? w.look?.renderGraph) ||
          (opts.composite ?? w.look?.composite) || opts.renderGrid || (opts.renderGrid ?? w.look?.renderGrid) ||
          artPixelSize!==undefined && artPixelSize!==1 || opt.text)
        die('Pixel boundaries need a seekable native raster clip without shutter, render graph, composite, grid, loop analysis, or text output');
      const analyze=(k,overrides,lane,passes)=>{
        const t=from+k/fps, world=sampleWorld(t);
        if (lane==='native') pose(world,t);
        return R.render(world,view({t,...camera?.(k/(n-1)),...overrides,passes}));
      };
      boundaries=require('./pixel-boundary-shot.js').shot({width:frame.w,height:frame.h,count:n,
        settings:JSON.parse(fs.readFileSync(boundaryPath,'utf8')),draw:analyze,
        output(k,overrides) { deliver(draw(from+k/fps,undefined,k/(n-1),{px:1,...overrides}),from+k/fps); }
      });
    } else for (let k = 0; k < n; k++) {
      const t = from + k / fps;
      deliver(replay ? R.sequenceOutput(frame, ()=>replay.sample(t, draw)) : draw(t, undefined, k / (n - 1)),t);
    }
    const end = from + n / fps;
    const audit = join && join.inspect({ first: frames[0], penultimate: frames[n - 2], last: frames[n - 1],
      endpoint: displayFrame(finishOutput(replay ? replay.sample(end, draw) : draw(end, undefined, 1)), w), from, fps, count: n });
    fs.mkdirSync(path.dirname(f), { recursive: true });
    PNG.animate(f, frames, fps);
    Compatibility.preview(compatibility.report(), compatibilityFile);
    if (boundaries) require('./asset-files.js').json(boundaryReport,{...boundaries,times:ts,fps});
    if (audit) {
      const base = f.replace(/\.(?:a?png)$/i, '');
      PNG.write(base + '-join.png', audit.image.w, audit.image.h, audit.image.rgb);
      require('./asset-files.js').json(base + '-join.json', audit.report);
    }
    diagnostics?.write(f, { times: ts, fps });
    if (opt.text) {
      const textFile = textSidecar(f);
      fs.writeFileSync(textFile, frames.map(frame => frame.text).join('\n\f\n') + '\n');
      console.log('wrote', textFile);
    }
    shot?.finish(f,{fps,suffixes});
    console.log('wrote', f, frames.length, 'frames at', fps, 'a second (an animated PNG: a browser will play it)');
  },
  reel() {
    if (pos.length !== 1 || Object.keys(opt).some(key => !['out', 'clean'].includes(key)) ||
        opt.out === true || (opt.clean !== undefined && opt.clean !== true))
      die('Use reel <manifest.json> [--out reel.html] [--clean]');
    const file = outputFile('reel.html');
    if (!/\.html$/i.test(file) || file === path.resolve(pos[0])) die('A reel needs a separate .html output');
    const result = require('./reel.js').write(file, pos[0], { clean: opt.clean });
    console.log('wrote', file, result.shots, 'shots and', result.frames, 'captured frames');
  },
  motion() {
    const w = build(pos[0]);
    if (!w.anim) die(w.id + ' has no animation of its own');
    const a = w.anim,
      d = w.data,
      n0 = a.start,
      n1 = a.start + a.count,
      M = n1 - n0,
      from = num('from', 0),
      to = num('to', 12),
      dt = 1 / 30,
      prev = new Float32Array(M * 3),
      rest = new Float32Array(M * 3),
      peak = new Float32Array(M);
    pose(w, from);
    for (let i = 0; i < M; i++) for (let k = 0; k < 3; k++) rest[i * 3 + k] = prev[i * 3 + k] = d[(n0 + i) * 16 + k];
    let worst = 0,
      worstT = 0,
      worstI = 0,
      low = 1e9,
      lowT = 0,
      bad = 0;
    const jumps = [],
      JUMP = num('jump', 0.6);
    for (let t = from + dt; t <= to + 1e-9; t += dt) {
      pose(w, t);
      let stepMax = 0,
        cnt = 0,
        jx = 0,
        jy = 0,
        jz = 0;
      for (let i = 0; i < M; i++) {
        const q = (n0 + i) * 16,
          x = d[q],
          y = d[q + 1],
          z = d[q + 2];
        if (!(x === x && y === y && z === z)) {
          bad++;
          continue;
        }
        const m = Math.hypot(x - prev[i * 3], y - prev[i * 3 + 1], z - prev[i * 3 + 2]);
        if (m > peak[i]) peak[i] = m;
        if (m > stepMax) stepMax = m;
        if (m > JUMP) {
          cnt++;
          jx += rest[i * 3];
          jy += rest[i * 3 + 1];
          jz += rest[i * 3 + 2];
        }
        if (m > worst) {
          worst = m;
          worstT = t;
          worstI = i;
        }
        if (y < low) {
          low = y;
          lowT = t;
        }
        prev[i * 3] = x;
        prev[i * 3 + 1] = y;
        prev[i * 3 + 2] = z;
      }
      if (cnt)
        jumps.push(
          t.toFixed(2) +
            's  ' +
            String(cnt).padStart(6) +
            ' splats, up to ' +
            (stepMax / dt).toFixed(0) +
            ' units a second, around (' +
            (jx / cnt).toFixed(1) +
            ', ' +
            (jy / cnt).toFixed(1) +
            ', ' +
            (jz / cnt).toFixed(1) +
            ') at rest'
        );
    }
    const sorted = Float32Array.from(peak).sort(),
      pc = f => (sorted[Math.min(M - 1, Math.floor(f * M))] / dt).toFixed(1);
    let still = 0;
    for (let i = 0; i < M; i++) if (peak[i] < 1e-4) still++;
    console.log(w.id + ': ' + M + ' splats watched from ' + from + 's to ' + to + 's, thirty times a second');
    console.log(
      'fastest any splat moves   ' +
        (worst / dt).toFixed(1) +
        ' units a second, at ' +
        worstT.toFixed(2) +
        's, a splat that rests at (' +
        [0, 1, 2].map(k => rest[worstI * 3 + k].toFixed(1)).join(', ') +
        ')'
    );
    console.log(
      'peak speed by share       half are under ' +
        pc(0.5) +
        ', 90% under ' +
        pc(0.9) +
        ', 99% under ' +
        pc(0.99) +
        ' units a second'
    );
    console.log(
      'never move at all         ' +
        still +
        ' (' +
        ((100 * still) / M).toFixed(0) +
        '% of the span: these are sent to the graphics card for nothing)'
    );
    console.log('lowest point reached      y = ' + low.toFixed(2) + ' at ' + lowT.toFixed(2) + 's');
    console.log(
      jumps.length
        ? 'FAST: more than ' +
            (JUMP / dt).toFixed(0) +
            ' units a second (a strike, or something teleporting):\n  ' +
            jumps.slice(0, 12).join('\n  ') +
            (jumps.length > 12 ? '\n  and ' + (jumps.length - 12) + ' more' : '')
        : 'nothing moves faster than ' + (JUMP / dt).toFixed(0) + ' units a second'
    );
    if (bad) console.log('NOT A NUMBER: ' + bad + ' positions');
    if (a.parts) {
      const pk = new Float32Array(a.parts.length);
      for (let i = 0; i < M; i++) {
        const b = a.partOf ? a.partOf(n0 + i) : 0;
        if (peak[i] > pk[b]) pk[b] = peak[i];
      }
      console.log(
        'fastest part: ' +
          Array.from(pk)
            .map((v, i) => [v, a.parts[i]])
            .sort((p, q) => q[0] - p[0])
            .slice(0, 8)
            .map(e => e[1] + ' ' + (e[0] / dt).toFixed(1))
            .join(',  ')
      );
    }
    if (a.period) {
      pose(w, from);
      const p0 = Float32Array.from({ length: M * 3 }, (_, k) => d[(n0 + ((k / 3) | 0)) * 16 + (k % 3)]);
      if (!a.stateful) {
        pose(w, from + a.period);
        let mx = 0;
        for (let i = 0; i < M; i++)
          mx = Math.max(
            mx,
            Math.hypot(
              d[(n0 + i) * 16] - p0[i * 3],
              d[(n0 + i) * 16 + 1] - p0[i * 3 + 1],
              d[(n0 + i) * 16 + 2] - p0[i * 3 + 2]
            )
          );
        console.log('loop: after one period of ' + a.period + 's the pose is off by at most ' + mx.toFixed(3));
      }
    }
  },
  selftest() {
    process.exit(require('./selftest.js')(lib()) ? 1 : 0);
  },
  snap() {
    fs.mkdirSync(SNAPS, { recursive: true });
    const ids = pos[0] === 'all' ? lib().SCENES.map(s => s.id) : pos;
    if (!ids.length) die('snap which diorama? (or: all)');
    for (const id of ids) {
      const w = build(id),
        ts = opt.t !== undefined ? list('t') : w.anim ? [0, 1.7] : [0];
      for (const t of ts) {
        pose(w, t);
        const im = R.render(w, { t });
        PNG.write(path.join(SNAPS, w.id + '@' + t + '.png'), im.w, im.h, im.rgb);
      }
      console.log('kept', w.id, 'at', ts.join(', '));
    }
  },
  /* a diorama beside a reference picture, both at true pixel size: the reference brought down to its art pixels (--px: how many of
     its pixels make one, as 2 for a picture shown at twice its size), the diorama drawn at the same size in art pixels, the two side
     by side scaled up alike (--up, 3), and the crisp measures of each, so a look can be held to a picture it is after */
  async 'pixel-art'() {
    if (pos[0] === 'texels') return require('./pixel-object-texels.js').command(pos.slice(1),opt,lib());
    if (pos[0] === 'splat-diagnostics') {
      if (pos.length !== 2 || ['w','h','t','limit','coverage-threshold','buildup-threshold','out'].some(key=>opt[key]===true) ||
          artPixelSize !== undefined && artPixelSize !== 1)
        die('Use pixel-art splat-diagnostics <scene> [--before fit.json] [--splat-fit fit.json] [--rect x,y,w,h] [--at x,y] at px 1');
      const { splatDiagnosticOptions } = require('./pixel-art.js');
      const { reviewSplatEdit } = require('./splat-edit-diagnostics.js');
      const time = num('t',0), world = buildPreview(pos[1]);
      if (!Number.isFinite(time) || time<0) die('Splat review time must be finite and nonnegative');
      pose(world,time);
      const report = reviewSplatEdit(world,{
        ...splatDiagnosticOptions({ ...opt,'splat-diagnostics':true }),
        width:num('w',160),height:num('h',96),time,view,
        before:renderAssetOption('before'),after:renderAssetOption('splat-fit'),
        limit:num('limit',256),coverageThreshold:num('coverage-threshold'),buildupThreshold:num('buildup-threshold')
      });
      const json = JSON.stringify(report,null,2)+'\n';
      if (opt.out === undefined) process.stdout.write(json);
      else {
        const out = outputFile('splat-diagnostics.json');
        if ([pos[1],opt.before,opt['splat-fit']].some(file=>typeof file==='string' && path.resolve(file)===out))
          die('Write diagnostics to a separate output from its inputs');
        fs.writeFileSync(out,json);
        console.log('wrote',out);
      }
      return;
    }
    if (pos[0] === 'paint-lighting') {
      if (pos.length!==2 || ['subject','part','t','steps','ranges','out'].some(key=>opt[key]===true) ||
          opt.ranges!==undefined && String(opt.ranges).split(',').some(value=>!value.trim()) ||
          opt.part!==undefined && opt.subject===undefined || artPixelSize!==undefined && artPixelSize!==1)
        die('Use pixel-art paint-lighting <scene> [--subject object [--part name]] [--steps N] [--ranges .75,1,1.5] [--out directory] at px 1');
      const Review = require('./paint-lighting-review.js');
      const id=pos[1], t=num('t',0), directory=outputFile('paint-lighting');
      if (!Number.isFinite(t) || t<0) die('Paint lighting needs a finite, nonnegative scene time');
      const input=fs.statSync(path.resolve(id),{throwIfNoEntry:false});
      const outputs = opt.ranges === undefined ? ['review.json'] : ['review.json','review.js','review-data.js','review.html'];
      if (input && outputs.some(file => {
        const output = fs.statSync(path.join(directory,file),{throwIfNoEntry:false});
        return output && input.dev===output.dev && input.ino===output.ino;
      }))
        die('Choose a paint lighting output directory separate from the scene input');
      const world=require('./look-preview.js').withAlbedo(()=>buildPreview(id));
      pose(world,t);
      const subject=opt.subject===undefined ? undefined : {object:opt.subject,...(opt.part!==undefined&&{part:opt.part})};
      const review=Review.reviewPaintLighting(world,{
        view:view({w:num('w',160),h:num('h',96),t,px:1}),subject,steps:num('steps',5),ranges:list('ranges')
      });
      console.log('wrote',Review.writeReview(directory,review));
      return;
    }
    const PixelArt = require('./pixel-art.js'), ViewSource = require('../src/pixel-view-source.js');
    const { sourceBindings } = require('../src/art-passes.js');
    const sourcePasses = [...ViewSource.channels,...sourceBindings,'pigment'];
    function editScene(id,retained,historyLimit) {
      if (!/\.json$/i.test(id)) throw new TypeError('This pixel destination needs an editable JSON diorama');
      const bytes = retained === undefined ? fs.readFileSync(path.resolve(id)) : undefined;
      const descriptor = dataScene(id,retained ?? JSON.parse(bytes));
      if (!descriptor.openEditor) throw new TypeError('This pixel destination needs a plain JSON diorama');
      return { editor:descriptor.openEditor({ historyLimit }),
        ...(bytes && { revision:require('./asset-references.js').hash(bytes) }) };
    }
    function renderView(world,source,settings,{ id,index = 0 } = {}) {
      let camera, sourceView;
      const { w,h } = settings;
      const options = id === undefined ? { shotFrame:row=>{
        if (row.art.width === w && row.art.height === h) camera = row.camera;
      } } : R.cameraCapture(null,(projection,sample)=>{
        if (projection.width !== w || projection.height !== h) return;
        const { view:matrix,eye,clipNear:near,clipFar:far } = projection;
        const { frame,focal,fov } = sample;
        camera = sample.camera;
        sourceView = { id,source,grid:[w,h],origin:'top-left',frame:{ index,...frame },
          camera:{ ...camera,matrix:Array.from(matrix),eye,near,far,fov,focal } };
      });
      const frame = R.render(world,view({ ...settings,...options }));
      if (id === undefined) return { ...frame,camera };
      if (frame.w !== w || frame.h !== h || frame.passes?.w !== w || frame.passes?.h !== h || !sourceView)
        throw new RangeError('Scene source capture must use the requested native grid and camera');
      return { ...frame,camera,scene:world.id,time:sourceView.frame.time,sourceView };
    }
    function capture(id,{ w = num('w',160),h = num('h',96),passes = ['objectId'],
      palettePixel,strandPixel,inspectFragmentPixel,sceneInspection,captureId = 'capture',pixelSelection,
      time = num('t',0),sourceWorld } = {}) {
      if (sceneInspection) ViewSource.grid(w,h);
      const world = sourceWorld ?? buildPreview(id), t = time;
      pose(world,t);
      const settings = { w,h,px:1,t,passes };
      if (!sceneInspection) return pixelSelection ?
        { ...R.render(world,view({ ...settings,pixelSelection,renderGrid:false,cameraGuides:false })),scene:id } :
        R.render(world,view(settings));
      return renderView(world,id,{ ...settings,passes:[...new Set([...sourcePasses,...passes])],
        palettePixel,strandPixel,inspectFragmentPixel,pixelSelection,renderGrid:false,cameraGuides:false },{ id:captureId });
    }
    function captureMotion(id,raw,subject,retainSource) {
      if (subject !== undefined && (typeof subject !== 'string' || !subject.trim()))
        throw new TypeError('--subject needs a scene object ID');
      const Motion = require('../src/pixel-motion-checks.js'), Review = require('./pixel-motion-review.js');
      const w = num('w',160), h = num('h',96), { options,samples } = Review.plan(raw,'scene',w,h);
      const world = buildPreview(id), surface = options.alignment === 'surface', history = R.sequenceHistory(lib().KIT);
      const passes = [...(retainSource ? sourcePasses : ['objectId','coverage']),
        ...(surface ? ['surfaceMotion','surfaceMotionValid','partMotion','partMotionValid'] : [])];
      let matched = false;
      const images = samples.map((row,index)=>{
        pose(world,row.time);
        const image = renderView(world,id,{ ...history,...row.camera,lockCamera:!!row.camera,w,h,px:1,t:row.time,
          passes,transparent:true,renderGrid:false,cameraGuides:false,resetRenderHistory:index === 0 || !!row.cut
        },retainSource ? { id:row.id,index } : undefined);
        if (image.w !== w || image.h !== h || !image.camera)
          throw new RangeError('Motion capture changed the native art grid or did not report its camera');
        if (subject !== undefined && image.passes?.objects?.includes(subject)) matched = true;
        return Review.fromRender(image,row,subject);
      });
      if (subject !== undefined && !matched) throw new RangeError('Unknown visible motion subject '+subject);
      return { images,report:{ ...Motion.audit(images,options),source:id,...(subject !== undefined && { subject }) } };
    }
    function captureSourceSamples(id,retained,draw) {
      let world, previousTime = Infinity;
      return (row,index,[w,h])=>{
        if (row.time < previousTime) world = buildPreview(id,{retained});
        previousTime = row.time;
        pose(world,row.time);
        const settings = { ...row.camera,lockCamera:!!row.camera,w,h,px:1,t:row.time,passes:sourcePasses,
          transparent:true,renderGrid:false,cameraGuides:false,resetRenderHistory:true };
        return draw(extra=>renderView(world,id,{ ...settings,...extra },{ id:row.id,index }));
      };
    }
    function captureTrack(id,{ object,part,featureMapping },{ shot = false } = {}) {
      const scope = { object,...(part !== undefined && { part }) };
      const passes=featureMapping ? [...sourcePasses,'strandId','strandU','strandDepth','strandCoverage'] : sourcePasses;
      return captureSourceSamples(id,undefined,render=>({
        full:render({ passes,pixelSelection:scope,...(shot && { captureShotCorrectionSurface:true,shotCorrections:false }) }),
        isolated:render({ passes,pixelSelection:{ ...scope,isolated:true },trackPixelSources:true })
      }));
    }
    function captureMultiview(id,retained) {
      const passes = [...sourcePasses,'sourceRestNormal','emission',...require('../src/art-passes.js').inkControls];
      return captureSourceSamples(id,retained,render=>render({passes}));
    }
    function pixelWorld(id) {
      const world=buildPreview(id), scanPaint=renderAssetOption('scan-paint'), splatFit=renderAssetOption('splat-fit');
      if (scanPaint!==undefined || splatFit!==undefined) world.look={...world.look,
        ...(scanPaint!==undefined&&{scanPaint}),...(splatFit!==undefined&&{splatFit})};
      return world;
    }
    if (pos[0] === 'session') return PixelArt.sessionCommand(pos.slice(1),opt,{ scene:editScene,capture,view,world:pixelWorld });
    PixelArt.command(pos,opt,outputFile,{
      capture,captureMotion,captureTrack,captureMultiview,view,world:pixelWorld,scene:editScene
    });
  },
  /* pixel-art lint: the mistakes pixel artists name, at a diorama's own pixel size, beside what the references come to (the medians
     of the pixel-art references at their own size): orphan pixels, doubles (lines two pixels thick at a step), jaggies (uneven steps
     along an edge), banding (tones that only echo an edge), pillow shading (darker all round the rim, whichever way it faces), noise
     (clusters of three pixels or fewer) and colours. --map writes where each is: orphans red, doubles magenta, jaggies yellow,
     banding cyan */
  lint() {
    const Cr = require('./critic.js'),
      ids = pos.length ? pos : die('lint <id ...> [--map --ortho]'),
      keys = ['orphans', 'doubles', 'jaggies', 'banding', 'pillow', 'noise', 'colours'],
      fmt = (k, v) => (k === 'colours' ? String(v) : (v * 100).toFixed(1) + '%');
    console.log(''.padEnd(16) + keys.map(k => k.padStart(10)).join(''));
    console.log('references'.padEnd(16) + keys.map(k => fmt(k, Cr.REFERENCE[k]).padStart(10)).join(''));
    for (const id of ids) {
      const t = num('t', 2),
        w = build(id);
      pose(w, t);
      const im = R.render(w, view({ t })),
        img = { w: im.w, h: im.h, rgb: im.rgb || im.color },
        r = Cr.lint(img, { bg: (im.palette || w.pal)[0] });
      console.log(w.id.padEnd(16) + keys.map(k => fmt(k, r[k]).padStart(10)).join(''));
      if (opt.map) save(w.id + '-lint.png', R.upscale(Cr.lintMap(img, r), im.px));
    }
  },
  /* a review sheet: the diorama from a fixed set of shots (its own view, its four sides, from above, from low down, far, near and
     close), one sheet, with the lint of each under its label in the log; beside the last sheet of it (kept as -review-before.png),
     so a change can be seen. --ref picture.png --px 2 puts a reference first */
  review() {
    const Cr = require('./critic.js'),
      [id] = pos.length ? pos : die('review <id> [--ref picture.png --px 2 --ortho]'),
      t = num('t', 2),
      w = build(id),
      c = w.cam || {},
      shots = [];
    pose(w, t);
    for (const [label, dy, pitch, zoom] of Cr.SHOTS) {
      const im = R.render(
        w,
        view({
          t,
          w: num('w', 480),
          h: num('h', 340),
          yaw: (opt.yaw === undefined ? c.yaw || 0 : +opt.yaw) + dy,
          pitch: pitch === null ? (opt.pitch === undefined ? c.pitch : +opt.pitch) : pitch,
          zoom
        })
      );
      const img = { w: im.w, h: im.h, rgb: im.rgb || im.color },
        r = Cr.lint(img, { bg: (im.palette || w.pal)[0] });
      console.log(
        label.padEnd(8),
        ['orphans', 'doubles', 'jaggies', 'banding', 'pillow']
          .map(k => k + ' ' + (r[k] * 100).toFixed(1) + '%')
          .join('  ')
      );
      shots.push(R.upscale(img, im.px));
    }
    if (opt.ref) {
      const k = num('px', 1),
        src = PNG.read(path.resolve(opt.ref)),
        W = Math.floor(src.w / k),
        H = Math.floor(src.h / k),
        ref = { w: W, h: H, rgb: new Uint8Array(W * H * 3) };
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          const s0 =
            (Math.min(src.h - 1, Math.floor(y * k + k / 2)) * src.w + Math.min(src.w - 1, Math.floor(x * k + k / 2))) *
            3;
          ref.rgb.set(src.rgb.subarray(s0, s0 + 3), (y * W + x) * 3);
        }
      const up = Math.max(1, Math.round(shots[0].h / H));
      shots.unshift(R.upscale(ref, up));
    }
    // (the shots padded to one size, for the sheet)
    const SW = Math.max(...shots.map(q => q.w)),
      SH = Math.max(...shots.map(q => q.h)),
      pad = q => {
        const o = { w: SW, h: SH, rgb: new Uint8Array(SW * SH * 3) };
        for (let y = 0; y < q.h; y++) o.rgb.set(q.rgb.subarray(y * q.w * 3, (y + 1) * q.w * 3), y * SW * 3);
        return o;
      },
      sheet = R.grid(shots.map(pad), num('cols', 3)),
      file = path.join(OUT, w.id + '-review.png'),
      before = path.join(OUT, w.id + '-review-before.png');
    fs.mkdirSync(OUT, { recursive: true });
    if (fs.existsSync(file)) fs.copyFileSync(file, before);
    save(w.id + '-review.png', sheet);
    if (fs.existsSync(before)) {
      const b = PNG.read(before);
      if (b.w === sheet.w && b.h === sheet.h) save(w.id + '-review-vs-before.png', R.grid([b, sheet], 2));
    }
  },
  /* shimmer: the diorama over a short move of the camera (--mode orbit, zoom, pan, or still: the camera at rest while time runs),
     frame by frame at one pixel size; the share of pixels that change and change back (A, B, A over three frames), which a smooth
     move should not cause, and an animated GIF of it (--frames 24, --step: how far each frame moves) */
  shimmer() {
    const Cr = require('./critic.js'),
      [id] = pos.length ? pos : die('shimmer <id> [--mode orbit|zoom|pan|still --frames 24 --step s --ortho]'),
      t0 = num('t', 2),
      n = num('frames', 24),
      mode = opt.mode || 'orbit',
      w = build(id),
      c = w.cam || {},
      frames = [];
    const motionalCoverageHistory = require('../index.js').createMotionalCoverageHistory();
    const st = num('step', mode === 'orbit' ? 0.004 : mode === 'zoom' ? 0.012 : mode === 'pan' ? 0.02 : 1 / 12);
    let px = 0, bg = w.pal[0];
    for (let k = 0; k < n; k++) {
      const t = mode === 'still' ? t0 + k * st : t0;
      pose(w, t);
      const v = view({ t, w: num('w', 480), h: num('h', 340), motionalCoverageHistory }),
        T = (v.target || c.target || [0, 0, 0]).slice();
      if (mode === 'orbit') v.yaw = (v.yaw === undefined ? c.yaw || 0 : v.yaw) + k * st;
      if (mode === 'zoom') v.zoom = (v.zoom || 1) * (1 + k * st);
      if (mode === 'pan') v.target = [T[0] + k * st, T[1], T[2] + k * st * 0.5];
      if (px) v.px = px;
      const im = R.render(w, v);
      px = px || im.px;
      bg = (im.palette || w.pal)[0];
      frames.push({ w: im.w, h: im.h, rgb: im.rgb || im.color });
    }
    const fl = Cr.flicker(frames, { bg });
    console.log(w.id + ' ' + mode + ': ' + (fl * 100).toFixed(2) + '% of pixels flicker (change and change back)');
    fs.mkdirSync(OUT, { recursive: true });
    const f = opt.out ? path.resolve(opt.out) : path.join(OUT, w.id + '-shimmer-' + mode + '.gif');
    fs.writeFileSync(
      f,
      Cr.gif(
        frames.map(q => R.upscale(q, Math.max(1, Math.min(4, px)))),
        Math.round(num('delay', 8))
      )
    );
    console.log('wrote', f);
  },
  /* paint-over: a view of the diorama at its own pixel size, to be painted over by hand or by a script, and the painted pixels taken
     back as decals: each pinned to the place on the surface it fell on (a pixel painted just past an edge is put on the surface beside
     it, carried on), so it stays put from every view. The decals are kept in studio/paint/<id>/decals.json; the game's build puts
     them in the page, and the CLI draws them at once */
  paint() {
    if (['mix', 'ramp', 'table', 'swatches'].includes(pos[0])) return require('./paint.js')(pos, opt, lib());
    const [sub, id] = pos;
    if (!['export', 'absorb', 'clear', 'layers', 'tune', 'cause'].includes(sub) || !id)
      die(
        'paint export|absorb|layers|tune|clear <id> [--layer name] [--dir studio/paint/<id>], or paint cause <id> <recipe.json> [--replace]'
      );
    const Paint = require('../src/paint-corrections.js'), name = opt.layer;
    if (name !== undefined && !Paint.idOK(name)) die('Paint layer needs a lowercase ID');
    if (sub === 'cause' && (pos.length !== 3 || name !== undefined || opt.replace !== undefined && opt.replace !== true ||
        opt.events !== undefined && typeof opt.events !== 'string'))
      die('paint cause <scene> <recipe.json> [--events <run-or-checkpoint.json>] [--dir path] [--replace]');
    if (sub === 'tune' && name === undefined) die('Paint tune needs --layer name');
    if (sub === 'absorb' && !name && ['angle', 'feather', 'opacity', 'region'].some(key => opt[key] !== undefined))
      die('Paint controls need a named layer');
    const world = sub === 'cause' ? build(id, undefined, { paint:false,retainSdf:true }) :
      sub === 'export' ? build(id, undefined, { paint: name === undefined }) : null,
      dir = paintDirectory(opt.dir ? id : world ? world.id : scene(id).id),
      dfile = path.join(dir, 'decals.json'),
      capture = name ? path.join(dir, 'layers', name) : dir;
    function save(doc) {
      const tmp = dfile + '.' + require('node:crypto').randomUUID() + '.tmp';
      try {
        fs.writeFileSync(tmp, JSON.stringify(doc), { flag: 'wx' });
        fs.renameSync(tmp, dfile);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    function controls(prior) {
      const value = option => {
        if (opt[option] === true) throw Error('--' + option + ' needs a number');
        return num(option);
      };
      if (prior?.type === 'surface' && (opt.angle !== undefined || opt.feather !== undefined))
        die('Surface paint uses opacity and region. Angle and feather belong to camera captures.');
      const angle = value('angle') ?? prior?.angle;
      const feather = value('feather') ?? (prior?.feather === undefined ? undefined : Math.min(prior.feather, angle));
      const opacity = value('opacity') ?? prior?.opacity;
      let region = prior?.region;
      if (opt.region !== undefined) {
        if (typeof opt.region !== 'string') throw Error('--region needs JSON, a file, or off');
        region = opt.region === 'off' ? undefined :
          JSON.parse(fs.existsSync(opt.region) ? fs.readFileSync(opt.region, 'utf8') : opt.region);
      }
      return { angle, feather, opacity, region };
    }
    if (sub === 'cause') {
      const recipe = JSON.parse(fs.readFileSync(path.resolve(pos[2]),'utf8'));
      const { surfaceMarks, world: { runtime } } = lib().KIT;
      const source = opt.events && JSON.parse(fs.readFileSync(path.resolve(opt.events),'utf8'));
      function* committedEvents() {
        if (source?.version === 1 && source.format === runtime.checkpointFormat &&
            Array.isArray(source.history) && Array.isArray(source.events)) {
          yield* source.history;
          yield* source.events;
          return;
        }
        if (source?.format !== runtime.runFormat) die('--events needs a world run recording or checkpoint');
        const run = runtime.openRecording(source);
        yield* run.events;
        while (run.view().tick < source.end.tick) {
          run.step();
          yield* run.events;
        }
        if (!runtime.checkpointsEqual(run.checkpoint(),source.end)) die('Event recording diverged from its saved end checkpoint');
      }
      const generated = opt.events ? surfaceMarks.bakeEvents(world,committedEvents(),recipe) : surfaceMarks.bake(world,recipe);
      const existing = readPaint(dfile);
      const doc = Array.isArray(existing) ? {decals:existing} : existing;
      const layers = Paint.layers(doc);
      const added = [], kept = [], report = ({ id, decals, sourceEvent }) => ({
        id, samples:decals.length, ...(sourceEvent && { sourceEvent })
      });
      for (const layer of generated.layers) {
        const slot=layers.findIndex(entry=>entry.id===layer.id);
        if (slot<0) layers.push(layer);
        else if (layer.sourceEvent && JSON.stringify(layers[slot].sourceEvent) === JSON.stringify(layer.sourceEvent)) {
          if (opt.replace) layers[slot]=layer;
          else {
            kept.push(report(layers[slot]));
            continue;
          }
        } else if (opt.replace && !layer.sourceEvent) layers[slot]=layer;
        else die('Paint layer '+layer.id+' already exists.' + (layer.sourceEvent ? ' Give this run or rule a distinct ID.' :
          ' Use --replace to rebake it.'));
        added.push(report(layer));
      }
      if (added.length) {
        fs.mkdirSync(dir,{recursive:true});
        save({ ...doc,id:world.id,detail:world.detail,layers });
      }
      console.log(JSON.stringify({file:dfile,layers:added,...(kept.length && {kept})},null,2));
      return;
    }
    if (sub === 'layers') {
      const { decals = [], ...doc } = readPaint(dfile);
      console.log(JSON.stringify({ permanent: decals.length, layers: Paint.layers(doc).map(({ decals, ...layer }) =>
        ({ ...layer, samples: decals.length })) }, null, 2));
      return;
    }
    if (sub === 'clear') {
      if (name) {
        const doc = readPaint(dfile), layers = Paint.layers(doc);
        if (!layers.some(layer => layer.id === name)) die('Unknown paint layer ' + name);
        save({ ...doc, layers: layers.filter(layer => layer.id !== name) });
      } else if (fs.existsSync(dfile)) fs.unlinkSync(dfile);
      console.log('cleared', dfile);
      return;
    }
    if (sub === 'tune') {
      const doc = readPaint(dfile), layers = Paint.layers(doc), slot = layers.findIndex(layer => layer.id === name);
      if (slot < 0) die('Unknown paint layer ' + name);
      layers[slot] = Paint.layer({ ...layers[slot], ...controls(layers[slot]) });
      save({ ...doc, layers });
      console.log('updated paint layer', name);
      return;
    }
    if (sub === 'export') {
      const t = num('t', 2),
        w = world;
      pose(w, t);
      const pick = {},
        vw = view({ t, pick, ...(name && { paintCorrections: false }) }),
        im = R.render(w, vw);
      if (!pick.W)
        die('paint: ' + id + ' is not drawn per pixel (its look.pixel), so there is nothing to pin paint to');
      fs.mkdirSync(capture, { recursive: true });
      const { W, H } = pick,
        buf = new Float32Array(W * H * 6).fill(NaN);
      for (let r = 0; r < H; r++)
        for (let x = 0; x < W; x++) {
          const q = (H - 1 - r) * W + x,
            i = pick.win[q];
          if (i < 0 || !pick.PIX[i * 8]) continue;
          buf.set(
            [pick.X[q], pick.Y[q], pick.Z[q], pick.PIX[i * 8 + 3], pick.PIX[i * 8 + 4], pick.PIX[i * 8 + 5]],
            (r * W + x) * 6
          );
        }
      PNG.write(path.join(capture, 'view.png'), im.w, im.h, im.rgb);
      PNG.write(path.join(capture, 'paint.png'), im.w, im.h, im.rgb);
      fs.writeFileSync(path.join(capture, 'view.bin'), Buffer.from(buf.buffer));
      fs.writeFileSync(
        path.join(capture, 'view.json'),
        JSON.stringify(
          {
            id,
            w: W,
            h: H,
            t,
            camera: pick.camera,
            view: { yaw: vw.yaw, pitch: vw.pitch, zoom: vw.zoom, target: vw.target, ortho: vw.ortho },
            detail: w.detail,
            pal: w.pal.map(c => '#' + c.toString(16).padStart(6, '0')),
            how:
              'paint over paint.png in the palette colours (#ff00ff takes paint off), then: ink-studio paint absorb ' +
              id + (name ? ' --layer ' + name : '')
          },
          null,
          1
        )
      );
      console.log(
        'wrote',
        path.join(capture, 'paint.png'),
        W + 'x' + H,
        '(paint over it, then: ink-studio paint absorb ' + id + (name ? ' --layer ' + name : '') + ')'
      );
      return;
    }
    // absorb
    const meta = JSON.parse(fs.readFileSync(path.join(capture, 'view.json'), 'utf8')),
      raw = fs.readFileSync(path.join(capture, 'view.bin')),
      buf = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4),
      a = PNG.read(path.join(capture, 'view.png')),
      b = PNG.read(path.resolve(opt.png || path.join(capture, 'paint.png'))),
      W = meta.w,
      H = meta.h;
    if (b.w !== a.w || b.h !== a.h)
      die('paint: the painted picture is ' + b.w + 'x' + b.h + ', the view ' + a.w + 'x' + a.h);
    if (W !== a.w || H !== a.h || buf.length !== W * H * 6)
      die('Paint capture metadata and surface coordinates do not match the view');
    if (opt['paint-mask'] !== undefined && (!name || typeof opt['paint-mask'] !== 'string'))
      die('--paint-mask needs a PNG path and a named paint layer');
    const mask = opt['paint-mask'] && PNG.raster(path.resolve(opt['paint-mask']));
    if (mask && (mask.w !== W || mask.h !== H)) die('The paint mask must have the same dimensions as paint.png');
    const pal = meta.pal.map(h => parseInt(h.slice(1), 16)),
      nearest = (r, g, bl) => {
        let best = 0,
          bd = 1e9;
        pal.forEach((c, i) => {
          const d = (((c >> 16) & 255) - r) ** 2 + (((c >> 8) & 255) - g) ** 2 + ((c & 255) - bl) ** 2;
          if (d < bd) ((bd = d), (best = i));
        });
        return [best, bd];
      },
      ok = (x, y) => x >= 0 && y >= 0 && x < W && y < H && buf[(y * W + x) * 6] === buf[(y * W + x) * 6],
      P3 = (x, y) => Array.from(buf.subarray((y * W + x) * 6, (y * W + x) * 6 + 6)),
      px = 1 / (meta.detail || 12);
    let off = 0,
      lost = 0;
    const fresh = [],
      erase = [];
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const k = (y * W + x) * 3;
        if (a.rgb[k] === b.rgb[k] && a.rgb[k + 1] === b.rgb[k + 1] && a.rgb[k + 2] === b.rgb[k + 2]) continue;
        const del = b.rgb[k] === 255 && b.rgb[k + 1] === 0 && b.rgb[k + 2] === 255;
        let at = null;
        if (ok(x, y)) at = P3(x, y);
        else {
          // (past the edge of a thing: the nearest pixel that has a surface, carried on across the picture by how it changes there)
          for (let r = 1; r <= 4 && !at; r++)
            for (let dy = -r; dy <= r && !at; dy++)
              for (let dx = -r; dx <= r && !at; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== r || !ok(x + dx, y + dy)) continue;
                const nx = x + dx,
                  ny = y + dy,
                  q = P3(nx, ny),
                  gx = ok(nx + 1, ny)
                    ? P3(nx + 1, ny)
                    : ok(nx - 1, ny)
                      ? P3(nx - 1, ny).map((v, i) => 2 * q[i] - v)
                      : q,
                  gy = ok(nx, ny + 1)
                    ? P3(nx, ny + 1)
                    : ok(nx, ny - 1)
                      ? P3(nx, ny - 1).map((v, i) => 2 * q[i] - v)
                      : q;
                at = q.slice();
                for (let i = 0; i < 3; i++) at[i] = q[i] + (gx[i] - q[i]) * -dx + (gy[i] - q[i]) * -dy;
              }
        }
        if (!at) {
          lost++;
          continue;
        }
        if (del) {
          erase.push(at);
          continue;
        }
        const [ci, d] = nearest(b.rgb[k], b.rgb[k + 1], b.rgb[k + 2]);
        if (d > 12) off++;
        const row = [...at.map(v => Math.round(v * 1e4) / 1e4), ci];
        if (mask) {
          const i = (y * W + x) * 4, d = mask.data;
          row.push(Math.min(1, (.2126 * d[i] + .7152 * d[i + 1] + .0722 * d[i + 2]) * d[i + 3] / mask.max ** 2));
        }
        fresh.push(row);
      }
    const doc = readPaint(dfile), layers = name && Paint.layers(doc),
      slot = name ? layers.findIndex(layer => layer.id === name) : -1,
      prior = name && layers[slot], surface = prior?.type === 'surface',
      source = name && !surface && Paint.view(meta.camera),
      captureMatches = prior && (surface || prior.time === meta.t && Paint.sameView(prior.view, source)),
      old = name ? (captureMatches ? prior.decals : []) : doc.decals ?? [],
      near = (d, e) => Math.hypot(d[0] - e[0], d[1] - e[1], d[2] - e[2]) < px * 0.45,
      kept = old.filter(d => !fresh.some(e => near(d, e)) && !erase.some(e => near(d, e))),
      decals = kept.concat(fresh);
    if (name) {
      const placement = surface ? {type:'surface',sourceEvent:prior.sourceEvent} : {view:source,time:meta.t};
      const correction = Paint.layer({ id: name, ...placement, ...controls(prior), decals });
      if (slot < 0) layers.push(correction);
      else layers[slot] = correction;
      save({ ...doc, id, detail: meta.detail, layers });
    } else save({ ...doc, id, detail: meta.detail, decals });
    console.log(
      `${fresh.length} pixels painted, ${erase.length} taken off; ${decals.length} decals in ${dfile}` +
        (off ? `; ${off} were not palette colours (the nearest was taken)` : '') +
        (lost ? `; ${lost} had no surface within 4 pixels and were left out` : '')
    );
  },
  compare() {
    const [id, ref] = pos;
    if (opt['curve-modes'] !== undefined) {
      if (opt['curve-modes'] !== true || pos.length !== 1 || opt.out === true || opt.w === undefined ||
          opt.w === true || opt.h === undefined || opt.h === true ||
          ['looks', 'curve-mode', 'curve-splats', 'px', 'up'].some(flag => opt[flag] !== undefined) ||
          ['t', 'from', 'to', 'fps'].some(flag => opt[flag] === true))
        die('Use compare <scene> --curve-modes --w WIDTH --h HEIGHT [--t TIME | --from START --to END --fps RATE] [--out directory]');
      const world = buildPreview(), frame = view(), directory = outputFile('curve-modes');
      const time = num('t'), from = num('from'), to = num('to');
      const replay = feedbackReplay(world, from ?? time ?? 0, frame);
      const result = require('./curve-compare.js').writeCurveComparison(world, {
        kit: lib(), frame, time, from, to, fps: num('fps', 12), camera: clipCamera(world), replay, samplePose: pose
      }, directory);
      console.log('wrote', directory, result.frames.length, 'matched frames at', result.width + 'x' + result.height, 'art pixels per mode');
      return;
    }
    if (opt.looks !== undefined || /\.json$/i.test(ref ?? '')) {
      const file = opt.looks ?? ref;
      if (!id || typeof file !== 'string') die('compare needs a scene and --looks cases.json');
      if (opt.out !== undefined && (typeof opt.out !== 'string' || !/\.png$/i.test(opt.out)))
        die('A look comparison image needs --out sheet.png');
      if (typeof opt.report === 'string' && (path.resolve(id) === path.resolve(opt.report) ||
        opt.out && path.resolve(opt.out) === path.resolve(opt.report))) die('--report needs a separate path');
      const cases = JSON.parse(fs.readFileSync(file, 'utf8'));
      const comparison = opt.comparison === undefined ? null : lib().KIT.comparison.settings({
        mode: opt.comparison,divider:num('divider',.5),axis:opt['swipe-axis']??'x',
        difference:{channel:opt['difference-channel']??'luminance',gain:num('difference-gain',3)}
      });
      if (comparison && (!opt.out || !Array.isArray(cases) || cases.length!==2))
        die('--comparison needs two look cases and --out');
      const Preview = require('./look-preview.js');
      let world = worldCLI().lookSnapshot(id);
      if (!world) {
        world = Preview.withAlbedo(() => build(id));
        pose(world, num('t', 0));
      }
      const time = world.lookSnapshot?.time ?? num('t', 0);
      const { report, frames } = require('./look-compare.js').compare(world, cases, lib(),
        view({ t: time, px: num('px', 1) }), { opt, file, images: Boolean(opt.out) });
      if (opt.out) {
        const up = num('up', 1), cols = num('cols', Math.min(4, frames.length));
        if (![up, cols].every(n => Number.isSafeInteger(n) && n > 0)) die('--up and --cols need positive integers');
        const sheet = comparison ? R.upscale(lib().KIT.comparison.compose(...frames,comparison),up) :
          R.grid(frames.map(frame => R.upscale(frame, up)), cols, report.results.map(row => String(row.id)));
        fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
        PNG.write(opt.out, sheet.w, sheet.h, sheet.rgb);
      }
      return require('./look.js').report(report, { out: opt.report }, file);
    }
    if (!id || !ref) die('compare <id> <reference.png> [--px 2 --up 3]');
    const C = require('./crisp.js');
    const k = num('px', 1),
      src = PNG.read(path.resolve(ref)),
      W = Math.floor(src.w / k),
      H = Math.floor(src.h / k),
      rimg = { w: W, h: H, rgb: new Uint8Array(W * H * 3) };
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const s0 =
          (Math.min(src.h - 1, Math.floor(y * k + k / 2)) * src.w + Math.min(src.w - 1, Math.floor(x * k + k / 2))) * 3;
        rimg.rgb.set(src.rgb.subarray(s0, s0 + 3), (y * W + x) * 3);
      }
    // (a reference with more colours than a pixel artist's palette, as a JPEG has, is brought to --colours of them, 32 by default)
    const seen = new Set();
    for (let i = 0; i < W * H && seen.size <= 256; i++)
      seen.add((rimg.rgb[i * 3] << 16) | (rimg.rgb[i * 3 + 1] << 8) | rimg.rgb[i * 3 + 2]);
    if (seen.size > 256 || opt.colours) Object.assign(rimg, C.quantize(rimg, num('colours', 32)));
    const t = num('t', 2),
      w = buildPreview();
    pose(w, t);
    // Use one art pixel per reference pixel, regardless of the scene's detail setting.
    const im = R.render(w, view({ t, w: W, h: H, px: 1 })),
      cols = ['stray', 'specks', 'flat', 'fine', 'edges', 'spread', 'cool', 'colours'],
      fmt = (c, v) => {
        if (!Number.isFinite(v)) return 'n/a';
        if (c === 'fine') return v.toFixed(3);
        return c === 'colours' ? String(v) : (v * 100).toFixed(1) + '%';
      },
      mr = C.measure(rimg, { bg: (rimg.rgb[0] << 16) | (rimg.rgb[1] << 8) | rimg.rgb[2] }), // (its corner colour, joined to the edge, is its background)
      md = C.measure(im, { bg: (im.palette || w.pal)[0] });
    console.log(''.padEnd(16) + cols.map(c => c.padStart(10)).join(''));
    console.log(path.basename(ref).slice(0, 15).padEnd(16) + cols.map(c => fmt(c, mr[c]).padStart(10)).join(''));
    console.log(w.id.padEnd(16) + cols.map(c => fmt(c, md[c]).padStart(10)).join(''));
    const up = num('up', 3),
      a = R.upscale(rimg, up),
      b = R.upscale(im, up);
    save(w.id + '-vs-' + path.basename(ref).replace(/\.[a-z]+$/i, '') + '.png', R.grid([a, b], 2));
  },
  /* how crisp a diorama is at its own pixel size, beside what the pixel-art references came to: stray pixels (unlike all eight round
     them), specks (in same-colour patches of 3 or fewer), flat area (like all eight), the share of brightness variation at the finest
     frequencies, how much of it runs straight across or down, checker (dither) and how many colours make up 95% of it.
     A mark (!) is a target missed. --map writes where the stray pixels are. --t, and the view options, as for render */
  crisp() {
    const C = require('./crisp.js'),
      ids = pos[0] === 'all' ? lib().SCENES.map(s => s.id) : pos;
    if (!ids.length) die('crisp which diorama? (or: all)');
    const t = num('t', 2),
      pc = v => (v * 100).toFixed(1) + '%',
      cols = ['stray', 'specks', 'flat', 'fine', 'straight', 'edges', 'spread', 'cool', 'checker', 'colours'],
      fmt = (k, v) => {
        if (!Number.isFinite(v)) return 'n/a';
        if (k === 'fine' || k === 'straight') return v.toFixed(3);
        return k === 'colours' ? String(v) : pc(v);
      },
      miss = (k, v) =>
        C.FLOORS[k] !== undefined
          ? v >= C.FLOORS[k]
            ? ' '
            : '!'
          : C.TARGETS[k] === undefined
            ? ' '
            : (k === 'flat' ? v >= C.TARGETS[k] : v <= C.TARGETS[k])
              ? ' '
              : '!';
    console.log('diorama'.padEnd(16) + cols.map(c => c.padStart(11)).join(''));
    console.log(
      'references'.padEnd(16) +
        cols.map(c => (C.REFERENCE[c] ? fmt(c, C.REFERENCE[c][2]) : '').padStart(10) + ' ').join('') +
        '  (median of 8 at true pixel size)'
    );
    console.log(
      'targets'.padEnd(16) +
        cols
          .map(
            c =>
              (C.FLOORS[c] !== undefined
                ? '>' + fmt(c, C.FLOORS[c])
                : C.TARGETS[c] === undefined
                  ? ''
                  : (c === 'flat' ? '>' : '<') + fmt(c, C.TARGETS[c])
              ).padStart(10) + ' '
          )
          .join('')
    );
    let missed = 0;
    for (const id of ids) {
      const w = build(id);
      pose(w, t);
      const im = R.render(w, view({ t })),
        m = C.measure(im, { bg: (im.palette || w.pal)[0] });
      const marks = cols.map(c => (Number.isFinite(m[c]) ? miss(c, m[c]) : ' '));
      missed += marks.some(x => x === '!') ? 1 : 0;
      console.log(w.id.padEnd(16) + cols.map((c, i) => fmt(c, m[c]).padStart(10) + marks[i]).join(''));
      if (opt.map) {
        save(w.id + '-stray.png', R.upscale(C.strayMap(im, { bg: (im.palette || w.pal)[0] }), im.px));
        save(w.id + '-edges.png', R.upscale(C.edgeMap(im, { bg: (im.palette || w.pal)[0] }), im.px));
      }
    }
    if (ids.length > 1) console.log(missed + ' of ' + ids.length + ' miss a target');
  },
  check() {
    const files = fs.existsSync(SNAPS)
      ? fs
          .readdirSync(SNAPS)
          .filter(f => f.endsWith('.png') && (!pos.length || pos.includes(f.split('@')[0])))
          .sort()
      : [];
    if (!files.length) die('no reference pictures: make some with  ink-studio snap <id>');
    let fails = 0,
      cur = null,
      w = null;
    for (const f of files) {
      const [id, tt] = f.replace('.png', '').split('@'),
        t = +tt;
      if (id !== cur) {
        w = build(id);
        cur = id;
      }
      pose(w, t);
      const im = R.render(w, { t }),
        ref = PNG.read(path.join(SNAPS, f));
      let diff = 0;
      if (ref.w !== im.w || ref.h !== im.h) diff = im.w * im.h;
      else
        for (let i = 0; i < im.w * im.h; i++)
          if (
            ref.rgb[i * 3] !== im.rgb[i * 3] ||
            ref.rgb[i * 3 + 1] !== im.rgb[i * 3 + 1] ||
            ref.rgb[i * 3 + 2] !== im.rgb[i * 3 + 2]
          )
            diff++;
      const pct = (100 * diff) / (im.w * im.h),
        ok = pct <= num('allow', 0.2);
      if (!ok) {
        fails++;
        fs.mkdirSync(OUT, { recursive: true });
        const both = R.grid([R.upscale(ref.w === im.w && ref.h === im.h ? ref : im, 3), R.upscale(im, 3)], 2, [
          '0',
          '1'
        ]);
        PNG.write(path.join(OUT, 'check-' + id + '@' + t + '.png'), both.w, both.h, both.rgb);
      }
      console.log(
        (ok ? 'same     ' : 'CHANGED  ') +
          f.padEnd(26) +
          pct.toFixed(2) +
          '% of pixels differ' +
          (ok ? '' : '   (before | after in studio/out/check-' + id + '@' + t + '.png)')
      );
    }
    console.log(fails ? fails + ' changed' : 'all ' + files.length + ' the same');
    process.exit(fails ? 1 : 0);
  }
};
async function run() {
  const mode = Shot.modeFor(cmd,pos);
  if (opt.recipe !== undefined)
    shot = Shot.createRecorder(opt.recipe,{mode,scene:pos[cmd === 'sim' ? 1 : 0],options:opt,root:CWD});
  shotReplay = Shot.replayState(mode);
  shotRender = shot?.render ?? shotReplay?.render;
  if (worldCommands.has(cmd)) {
    await worldCLI().execute(cmd,pos);
    shotReplay?.verify();
    return;
  }
  const captureScenes = cmd === 'gaussian-train' && pos[0] === 'capture' ? pos.slice(1, 2) : [];
  const pixelInputs=cmd==='pixel-art' ? (['capture','splat-diagnostics'].includes(pos[0]) ? [pos[1]] : [opt.scene,...(pos[0]==='feature-rebind' ? [opt.replacement] : [])]).filter(value=>typeof value==='string') : [];
  const splatInputs = captureScenes.length ? captureScenes : cmd === 'pixel-art' ? pixelInputs : cmd === 'snap' ? pos :
    cmd === 'splat-attributes' ? pos.slice(1, 2) : ['render', 'turn', 'sheet', 'clip', 'atlas', 'passes', 'splat-groups', 'splat-redistribute'].includes(cmd)
      ? pos.slice(0, 1) : [];
  for (const file of new Set(splatInputs.filter(packedSplatFile))) {
    const world = await require('./splat-exchange.js').load(file, lib().KIT);
    shot?.dependency(path.resolve(file));
    const name = path.basename(file), id = name.replace(/\W+/g, '-');
    gaussianScenes.set(file, { id, name, seed: world.seed, build: () => ({ ...world }) });
  }
  const splatFiles = splatInputs.filter(gaussianFile);
  if (splatFiles.length) {
    const ink = require('../index.js');
    const { gaussianSplatWorld } = await import('../src/gaussian-splats.mjs');
    for (const file of new Set(splatFiles)) {
      const cloud = await ink.readGaussianSplat(path.resolve(file));
      const name = path.basename(file), id = name.replace(/\W+/g, '-');
      gaussianScenes.set(file, {
        id, name, seed: 1,
        build: () => gaussianSplatWorld(cloud, { size: num('size', 6), up: opt.up, colorMode:cmd==='splat-attributes'||cmd==='pixel-art'||cmd==='splat-groups'||cmd==='splat-redistribute'||opt['scan-appearance']!==undefined||opt['splat-fit']!==undefined ? 'rgb':'baked', objectId:'gaussian-cloud' })
      });
    }
  }
  const sceneryFiles = captureScenes.length ? captureScenes.filter(sceneryFile) : cmd === 'snap' ? pos.filter(sceneryFile)
    : ['render','turn','sheet','clip','surface-pixel'].includes(cmd) ? pos.slice(0,1).filter(sceneryFile) : [];
  for (const file of new Set(sceneryFiles)) {
    shot?.dependency(path.resolve(file));
    const pack = await require('./scenery-delivery.js').readSceneryPack(path.resolve(file));
    const low=[Infinity,Infinity,Infinity], high=[-Infinity,-Infinity,-Infinity];
    for (const {positions} of pack.assets) for (let i=0;i<positions.length;i++) {
      low[i%3]=Math.min(low[i%3],positions[i]);
      high[i%3]=Math.max(high[i%3],positions[i]);
    }
    const span=Math.max(1,...high.map((value,i)=>value-low[i]));
    sceneryScenes.set(file,{id:pack.id,name:pack.id,seed:1,
      build:seed=>lib().makeBuilder(seed,[0x121c22,0x33484f,0x647e77,0xa8aa8b,0xeddfba]).finish({
        meshes:pack.meshes,dither:0,
        cam:{target:high.map((value,i)=>(value+low[i])/2),dist:span*2.05,yaw:.24,pitch:.22,ortho:true}
      })
    });
  }
  const sceneFiles = captureScenes.length ? captureScenes : cmd === 'snap' ? pos : cmd === 'pixel-art' ? pixelInputs :
    cmd === 'scene-pose' ? pos.slice(1, pos[0] === 'capture' ? 3 : 2) :
    cmd === 'scene-record' ? pos.slice(1, 2) :
    cmd === 'cable-route' && pos[0] === 'review' ? pos.slice(1, 2) :
    cmd === 'mesh-uv' && ['layout', 'guide', 'select', 'edit'].includes(pos[0]) && typeof opt.object === 'string' ? pos.slice(1, 2) :
    cmd === 'mesh-topology' && ['tint-remap','construction-light'].includes(pos[0]) ? pos.slice(1, 2) :
    cmd === 'mesh-topology' && pos[0] === 'modifiers' && typeof opt.object === 'string' ? pos.slice(2, 3) :
    cmd === 'mesh-topology' && (pos[0] === 'select' && typeof opt.view === 'string' ||
      ['transform', 'repair', 'cut', 'boolean', 'retopology', 'face-region', 'edge-edit', 'bevel', 'shading', 'skin', 'shape-keys', 'tint'].includes(pos[0]) && typeof opt.object === 'string') ? pos.slice(1, 2) :
    ['render', 'turn', 'sheet', 'clip', 'atlas', 'passes', 'surface-pixel', 'validate', 'splat-groups', 'splat-redistribute', 'protected-lod-review'].includes(cmd) ? pos.slice(0, 1) : [];
  for (const file of new Set(sceneFiles.filter(file => /\.json$/i.test(file)))) {
    if (!fs.existsSync(file)) continue;
    let source;
    try { source = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    source = stageScene(file, source);
    if (source?.assetParts === undefined) continue;
    const onFile = shot?.dependency;
    const imported = await require('./asset-part.js').loadSceneParts(source, file, { toolkit: lib(), onFile });
    sceneAssetParts.set(path.resolve(file), imported);
  }
  const gltfInputs = captureScenes.length ? captureScenes : cmd === 'pixel-art' ? pixelInputs : cmd === 'snap' ? pos :
    ['render','turn','sheet','clip','passes','surface-pixel','inspect-gltf','splat-groups','splat-redistribute'].includes(cmd) ? pos.slice(0,1) : [];
  for (const file of new Set(gltfInputs.filter(file=>/\.(gltf|glb)$/i.test(file)))) {
    if (opt.scene === true) die('--scene needs a glTF scene index');
    const world = await require('../index.js').readGaussianGltf(file, {
      optional:true, scene:cmd==='pixel-art' || opt.scene === undefined ? undefined : num('scene'), onFile:shot?.dependency
    });
    if (world) {
      const name = path.basename(file);
      gaussianGltfScenes.set(file,{ id:name.replace(/\W+/g,'-'), name, seed:1, build:()=>({ ...world }) });
    }
  }
  if (/\.glb$/i.test(pos[0] || '') && opt.uv !== 'off' && !gaussianGltfScenes.has(pos[0])) {
    try {
      importedAssets.set(path.resolve(pos[0]), await require('../index.js').readAsset(path.resolve(pos[0]), { size: 3 }));
    } catch (error) {
      if (opt.uv === true) throw error;
      console.error('UV asset import unavailable: ' + error.message + '. Using the geometry importer. Pass --uv to require UV import.');
    }
  }
  if (!Object.hasOwn(CMD, cmd)) die('unknown command "' + cmd + '". try: ink-studio help');
  await CMD[cmd]();
  shotReplay?.verify();
}
run().catch(error => { console.error(error.message); process.exitCode = 1; });
