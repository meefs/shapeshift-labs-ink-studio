// Real-time building blocks. Hosts supply their own camera, render loop,
// world queries and material assignments. No graphics context is opened.
const InkRendering = {
  lightField: InkLightField,
  volumeLighting: InkVolumeLighting,
  spatialGrade: InkSpatialGrade,
  colorStages: InkColorStages,
  lightMap: InkLightMap,
  shadowVolume: InkShadowVolume,
  contactGrid: InkContactGrid,
  paint: InkPaintRendering,
  splats: InkSplats,
  edgeAntialias: InkEdgeAntialias,
  framePacing: InkFramePacing
};
