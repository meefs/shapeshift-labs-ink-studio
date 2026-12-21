// Conservative caster bounds, stable light coordinates and dual-depth
// packing for an orthographic directional light. Receiver and caster use
// the same column-major basis, including when a cached map is reused.
const InkShadowVolume = (() => {
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const normal = a => {
    const length = Math.hypot(...a);
    return a.map(n => n / length);
  };
  // A camera frustum cannot reject a caster. A tree behind the player can
  // still throw a long shadow into the scene. Reject only outside the
  // three independent clipping planes of the light's orthographic cube.
  function envelope(points, offset, end, stride, first, count, pad = 0.015) {
    if (
      !Number.isInteger(stride) ||
      stride < 3 ||
      !Number.isInteger(offset) ||
      !Number.isInteger(end) ||
      offset < 0 ||
      end > points.length ||
      end <= offset ||
      (end - offset) % stride ||
      !Number.isFinite(pad) ||
      pad < 0
    )
      throw new RangeError('Invalid shadow position range');
    let l = Infinity,
      b = Infinity,
      n = Infinity,
      r = -Infinity,
      t = -Infinity,
      f = -Infinity;
    for (let i = offset; i < end; i += stride) {
      const x = points[i],
        y = points[i + 1],
        z = points[i + 2];
      l = Math.min(l, x);
      r = Math.max(r, x);
      b = Math.min(b, y);
      t = Math.max(t, y);
      n = Math.min(n, z);
      f = Math.max(f, z);
    }
    return {
      first,
      count,
      x: (l + r) * 0.5,
      y: (b + t) * 0.5,
      z: (n + f) * 0.5,
      rx: (r - l) * 0.5 + pad,
      ry: (t - b) * 0.5 + pad,
      rz: (f - n) * 0.5 + pad
    };
  }

  function inLight(box, center, basis) {
    if (!basis) return true;
    const x = box.x - center[0],
      y = box.y - center[1],
      z = box.z - center[2];
    for (let i = 0; i < 9; i += 3) {
      const a = basis[i],
        b = basis[i + 1],
        c = basis[i + 2];
      const extent = Math.abs(a) * box.rx + Math.abs(b) * box.ry + Math.abs(c) * box.rz;
      if (Math.abs(a * x + b * y + c * z) > center[3] + extent + 0.002) return false;
    }
    return true;
  }

  // A host may force a moving caster into the volume (+1) or disable it
  // (-1). Zero uses the same light-space bounds test as a static object.
  function runs(boxes, center, basis, spans = [], classify) {
    spans.length = 0;
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      const mode = classify ? classify(box) : 0;
      if (mode < 0 || (mode !== 1 && !inLight(box, center, basis))) continue;
      const n = spans.length;
      if (n && spans[n - 2] + spans[n - 1] === box.first) spans[n - 1] += box.count;
      else spans.push(box.first, box.count);
    }
    return spans;
  }

  function axes(direction) {
    if (!direction || direction.length !== 3 || !Array.from(direction).every(Number.isFinite) || !(direction[1] > 0))
      throw new RangeError('Directional shadow direction must be a finite XYZ vector pointing above the ground');
    const light = normal(direction);
    const right = normal(cross(Math.abs(light[1]) < 0.99 ? [0, 1, 0] : [0, 0, -1], light));
    return [...right, ...cross(light, right), ...light];
  }
  // The weather clock drifts continuously. A tiny light rotation would
  // invalidate both depth layers every frame, even between wind updates.
  // Bound the displacement of every point of the light-space cube along
  // each map axis in texels. Never accumulate error from a skipped frame.
  function withinTexel(previous, proposed, size, tolerance) {
    if (!previous || !(tolerance > 0)) return false;
    const limit = (2 * tolerance) / size;
    for (let i = 0; i < 9; i += 3) {
      const a = proposed[i] - previous[i],
        b = proposed[i + 1] - previous[i + 1],
        c = proposed[i + 2] - previous[i + 2];
      if (3 * (a * a + b * b + c * c) > limit * limit) return false;
    }
    return true;
  }
  const spaceGLSL = `
uniform mat3 u_moonAxes;
uniform vec4 u_moonCenterExtent;
vec3 moonSpace(vec3 p) { return transpose(u_moonAxes)*(p-u_moonCenterExtent.xyz)/u_moonCenterExtent.w; }
`;
  function receiverGLSL(bias = 0.065) {
    if (!Number.isFinite(bias) || bias < 0) throw new RangeError('Invalid directional shadow bias');
    const value = Number.isInteger(bias) ? bias + '.0' : String(bias);
    return `
${spaceGLSL}
uniform highp sampler2D u_moonDepth;
uniform float u_moonStrength, u_moonFilter, u_moonReceiverBias;
uniform vec4 u_moonReceiveBounds;
uniform vec2 u_moonReceivePlane;
float moonOcclusion(vec2 uv, float depth, vec2 slope, vec2 offset, ivec2 grid) {
  ivec2 cell=clamp(ivec2((uv+offset)*vec2(grid)),ivec2(0),grid-1);
  vec2 delta=(vec2(cell)+.5)/vec2(grid)-uv;
  return depth+dot(slope,delta)>texelFetch(u_moonDepth,cell,0).r ? 1.0 : 0.0;
}
float moonFilteredTransmission(vec3 q, vec2 slope) {
  if (any(greaterThanEqual(abs(q),vec3(1.0)))) return 1.0;
  vec2 uv=q.xy*.5+.5;
  float threshold=.5-.5*q.z-${value}/(2.0*u_moonCenterExtent.w);
  if (u_moonFilter<=0.0) {
    return threshold>texture(u_moonDepth,uv).r ? 1.0-u_moonStrength : 1.0;
  }
  ivec2 grid=textureSize(u_moonDepth,0);
  vec2 delta=vec2(u_moonFilter)/vec2(grid);
  float inShadow=moonOcclusion(uv,threshold,slope,vec2(0),grid);
  inShadow+=moonOcclusion(uv,threshold,slope,vec2(delta.x,0),grid);
  inShadow+=moonOcclusion(uv,threshold,slope,vec2(-delta.x,0),grid);
  inShadow+=moonOcclusion(uv,threshold,slope,vec2(0,delta.y),grid);
  inShadow+=moonOcclusion(uv,threshold,slope,vec2(0,-delta.y),grid);
  return 1.0-u_moonStrength*.2*inShadow;
}
float moonTransmission(vec3 point) {
  if (u_moonStrength<=0.0) return 1.0;
  return moonFilteredTransmission(moonSpace(point),vec2(0));
}
float moonSurfaceTransmission(vec3 point) {
  if (u_moonStrength <= 0.0) return 1.0;
  if (u_moonReceivePlane.y > 0.0) {
    if (abs(point.y-u_moonReceivePlane.x) > u_moonReceivePlane.y ||
        any(lessThan(point.xz,u_moonReceiveBounds.xy)) ||
        any(greaterThan(point.xz,u_moonReceiveBounds.zw))) return 1.0;
    point.y=u_moonReceivePlane.x;
  }
  return moonTransmission(point);
}
`;
  }
  const cleanReceiverGLSL = `
uniform bool u_moonSeparateCasters;
float moonForeignTap(ivec2 cell, float threshold, int owner) {
  ivec4 packedDepth=ivec4(texelFetch(u_moonDepth,cell,0)*255.0+.5);
  int front=packedDepth.a;
  float depth=float(owner!=0 && front==owner
    ? packedDepth.g*16+(packedDepth.b&15) : packedDepth.r*16+(packedDepth.b>>4))/4095.0;
  return smoothstep(0.0,.022/u_moonCenterExtent.w,threshold-depth);
}
float moonCleanTransmission(vec3 q, vec2 slope, int owner, bool wide) {
  if (any(greaterThanEqual(abs(q),vec3(1.0)))) return 1.0;
  ivec2 grid=textureSize(u_moonDepth,0);
  vec2 pixel=(q.xy*.5+.5)*vec2(grid)-.5;
  float threshold=.5-.5*q.z-u_moonReceiverBias/(2.0*u_moonCenterExtent.w);
  // A low river wall can also leave the shadow volume through its
  // depth plane. Fade there as well as at the sides of the shadow map.
  float edge=1.0-smoothstep(.88,1.0,max(max(abs(q.x),abs(q.y)),abs(q.z)));
  ivec2 center=ivec2(floor(pixel+.5));
  // When there's no front caster, the otherwise unused back layer holds
  // the minimum depth in the entire filter footprint. Bound the largest
  // slope-biased test, including the half-texel shift to the nearest cell.
  vec4 depths=texelFetch(u_moonDepth,clamp(center,ivec2(0),grid-1),0);
  if(depths.a==0. && (wide || u_moonFilter<2.5)){
    float nearest=(floor(depths.g*255.+.5)*16.+float(int(depths.b*255.+.5)&15))/4095.;
    if(threshold+dot(abs(slope),vec2(2.5)/vec2(grid))+.000002<nearest)return 1.;
  }
  if (!wide) {
    ivec2 cell=ivec2(floor(pixel)), limit=grid-1;
    vec2 t=fract(pixel);
    float a=moonForeignTap(clamp(cell,ivec2(0),limit),threshold,owner);
    float b=moonForeignTap(clamp(cell+ivec2(1,0),ivec2(0),limit),threshold,owner);
    float c=moonForeignTap(clamp(cell+ivec2(0,1),ivec2(0),limit),threshold,owner);
    float d=moonForeignTap(clamp(cell+ivec2(1),ivec2(0),limit),threshold,owner);
    float occlusion=mix(mix(a,b,t.x),mix(c,d,t.x),t.y);
    if(u_moonFilter>1.0){
      ivec2 at=center;
      ivec2 span=ivec2(int(floor(u_moonFilter+.5)),0);
      float surround=moonForeignTap(clamp(at+span,ivec2(0),limit),threshold,owner)
                    +moonForeignTap(clamp(at-span,ivec2(0),limit),threshold,owner)
                    +moonForeignTap(clamp(at+span.yx,ivec2(0),limit),threshold,owner)
                    +moonForeignTap(clamp(at-span.yx,ivec2(0),limit),threshold,owner);
      occlusion=mix(occlusion,.25*surround,.37);
    }
    return 1.0-u_moonStrength*edge*occlusion;
  }
  float radius=clamp(u_moonFilter+.35,1.5,2.7);
  // The tent is separable. Reuse the same five column weights and
  // slope offsets on every row, including clamped edge texels.
  ivec4 xs=clamp(center.x+ivec4(-2,-1,0,1),ivec4(0),ivec4(grid.x-1));
  int last=min(center.x+2,grid.x-1);
  vec4 dx=vec4(xs)-pixel.x;
  float right=float(last)-pixel.x;
  vec4 wx=max(vec4(0.),1.-abs(dx)/radius);
  float wr=max(0.,1.-abs(right)/radius);
  float span=dot(wx,vec4(1.))+wr;
  vec2 stepDepth=slope/vec2(grid);
  float sum=0., weights=0.;
  for(int y=-2;y<=2;y++){
    int row=clamp(center.y+y,0,grid.y-1);
    float dy=float(row)-pixel.y;
    float wy=max(0.,1.-abs(dy)/radius);
    float base=threshold+stepDepth.y*dy;
    vec4 test=base+dx*stepDepth.x;
    vec4 taps=vec4(moonForeignTap(ivec2(xs.x,row),test.x,owner),
                   moonForeignTap(ivec2(xs.y,row),test.y,owner),
                   moonForeignTap(ivec2(xs.z,row),test.z,owner),
                   moonForeignTap(ivec2(xs.w,row),test.w,owner));
    float endTap=moonForeignTap(ivec2(last,row),base+right*stepDepth.x,owner);
    sum+=wy*(dot(wx,taps)+wr*endTap);
    weights+=wy*span;
  }
  return 1.0-u_moonStrength*edge*sum/max(weights,.0001);
}
`;
  const packVertex = `#version 300 es
void main(){
  vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  gl_Position=vec4(p*2.0-1.0,0.0,1.0);
}
`;
  const packFragment = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_firstDepth, u_secondDepth, u_firstId;
layout(location=0) out vec4 packedMap;
void main() {
  ivec2 pixel=ivec2(gl_FragCoord.xy);
  int a=int(texelFetch(u_firstDepth,pixel,0).r*4095.0+.5);
  int b=int(texelFetch(u_secondDepth,pixel,0).r*4095.0+.5);
  float caster=texelFetch(u_firstId,pixel,0).r;
  // An unowned texel never serves its second depth to moonForeignTap.
  // Cache a conservative bound once per map refresh for all receivers.
  if(caster==0.){
    ivec2 limit=textureSize(u_firstDepth,0)-1;
    float nearest=1.;
    for(int y=-2;y<=2;y++)for(int x=-2;x<=2;x++){
      ivec2 cell=clamp(pixel+ivec2(x,y),ivec2(0),limit);
      nearest=min(nearest,texelFetch(u_firstDepth,cell,0).r);
    }
    b=int(nearest*4095.+.5);
  }
  packedMap=vec4(vec3(a>>4,b>>4,((a&15)<<4)|(b&15))/255.0,caster);
}
`;

  const packWGSL = `// Pack independent caster layers. Each gather covers a 2x2 block.
// Pixel coordinates are integers at the intersection of four texels.
@group(0) @binding(1) var tu_firstDepth:texture_depth_2d;
@group(0) @binding(2) var tu_secondDepth:texture_depth_2d;
@group(0) @binding(3) var tu_firstId:texture_2d<f32>;
@group(0) @binding(48) var samp:sampler;
@fragment fn main(@builtin(position) pos:vec4f)->@location(0) vec4f{
  let at=vec2i(pos.xy);
  let depth=textureLoad(tu_firstDepth,at,0);
  let a=u32(depth*4095.+.5);
  let owner=textureLoad(tu_firstId,at,0).x;
  var other=textureLoad(tu_secondDepth,at,0);
  if(owner==0.){
    let uv=vec2f(at)/vec2f(textureDimensions(tu_firstDepth));
    var near=vec4f(1.);
    near=min(near,textureGather(tu_firstDepth,samp,uv,vec2i(-1,-1)));
    near=min(near,textureGather(tu_firstDepth,samp,uv,vec2i(-1,0)));
    near=min(near,textureGather(tu_firstDepth,samp,uv,vec2i(-1,2)));
    near=min(near,textureGather(tu_firstDepth,samp,uv,vec2i(0,-1)));
    near=min(near,textureGather(tu_firstDepth,samp,uv,vec2i(0,0)));
    near=min(near,textureGather(tu_firstDepth,samp,uv,vec2i(0,2)));
    near=min(near,textureGather(tu_firstDepth,samp,uv,vec2i(2,-1)));
    near=min(near,textureGather(tu_firstDepth,samp,uv,vec2i(2,0)));
    near=min(near,textureGather(tu_firstDepth,samp,uv,vec2i(2,2)));
    other=min(min(near.x,near.y),min(near.z,near.w));
  }
  let b=u32(other*4095.+.5);
  return vec4f(vec3f(vec3u(a>>4,b>>4,((a&15u)<<4)|(b&15u)))/255.,owner);
}
`;
  return {
    axes,
    withinTexel,
    envelope,
    inLight,
    runs,
    spaceGLSL,
    receiverGLSL,
    cleanReceiverGLSL,
    packVertex,
    packFragment,
    packWGSL
  };
})();
if (typeof module !== 'undefined') module.exports = InkShadowVolume;
