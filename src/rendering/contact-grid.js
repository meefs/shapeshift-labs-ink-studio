// Project circular contacts and oriented detail patches into a pair of
// intersecting bit masks. The caller owns surface queries and prioritisation.
const InkContactGrid = (() => {
  // Each two-metre strip carries the union of the footprints it intersects.
  // Strip indices wrap every 32 m. A distant contact can cause extra work,
  // never a missing shadow. The fragment still uses the exact falloff below.
  function shader(prefix = 'inkContact', detail = '') {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(prefix)) throw new TypeError('Invalid contact shader prefix');
    return `uniform int u_inkContactCount;
uniform vec4 u_inkContact[12];
uniform vec4 u_inkContactCells[16];
// Up to twelve primary contacts and twelve smaller contact patches fit
// in the 24 exact integer bits of each highp strip mask. Detail never
// evicts a co-op guide or one of the animated boss contacts.
uniform vec4 u_inkContactPins[24];
float inkContactShade(vec3 point, float bladeHeight) {
  ivec2 cell=ivec2(floor(point.xz*.5))&ivec2(15);
  int allMasks=int(u_inkContactCells[cell.x].y)&int(u_inkContactCells[cell.y].z);
  if(allMasks==0)return 0.0;
  int mask=allMasks&4095;
  float darkest=0.0;
  // GLSL ES 3.00 lacks findLSB. In the compiled WebGPU path, only
  // evaluate the few contacts shared by both strips, in actor order.
#ifdef GL_ES
  for(int i=0;i<u_inkContactCount;i++){
    if((mask&(1<<i))==0)continue;
#else
  while(mask!=0){
    int i=findLSB(mask);
    mask&=mask-1;
#endif
    vec4 shadow=u_inkContact[i];
    vec2 shift=(point.xz-shadow.xz)/shadow.w;
    float squared=dot(shift,shift);
    if(squared>=1.0)continue;
    float y=abs(point.y-bladeHeight-shadow.y);
    // A hard inner footprint is the player's landing guide. Keep the
    // soft penumbra of props and the large, jointed shadows of bosses.
    float player=u_inkContactCells[i].w;
    float receiver=1.0-smoothstep(.11+.08*player,.28+shadow.w*.14+.09*player,y);
    float pressure=player>0.0?u_inkContactCells[12+(i&3)].x:0.0;
    float core=mix(.07,.61,player);
    float edge=1.0-smoothstep(mix(core,.018,pressure),1.0,squared);
    darkest=max(darkest,u_inkContactCells[i].x*edge*receiver*(1.-.56*pressure));
  }
  int pins=allMasks>>12;
  if(pins==0)return darkest;
  float local=0.;
#ifdef GL_ES
  for(int i=0;i<12;i++){
    if((pins&(1<<i))==0)continue;
#else
  while(pins!=0){
    int i=findLSB(pins);
    pins&=pins-1;
#endif
    vec4 foot=u_inkContactPins[i],axes=u_inkContactPins[i+12];
    vec2 offset=point.xz-foot.xz;
${detail}    vec2 q=abs(vec2(dot(axes.xy,offset),dot(axes.zw,offset)));
    float r=dot(q,q);
    if(foot.w<0.){
      // Round the coffer corners, keeping the long sides parallel to the boards.
      vec2 corner=max(q-vec2(.54),vec2(0.));
      r=dot(corner,corner)/.2116;
    }
    if(r>=1.)continue;
    float gap=abs(point.y-bladeHeight-foot.y);
    float floorFade=1.-smoothstep(.045,foot.w<0.?.22:.136,gap);
    local=max(local,abs(foot.w)*floorFade*(1.-smoothstep(.012,1.,r)));
  }
  return darkest+(1.-darkest)*local;
}`.replaceAll('inkContact', prefix);
  }
  function create() {
    const rows = new Float32Array(48),
      strength = new Float32Array(12),
      cells = new Float32Array(64);
    const pins = new Float32Array(96),
      load = new Float32Array(4);
    function pin(index, x, y, z, dx, dz, length, width, opacity) {
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= 12 ||
        !(Math.abs(opacity) > 0.003 && length >= 0.001 && width >= 0.001 && length <= 32 && width <= 32) ||
        !Number.isFinite(x + y + z + dx + dz + length + width + opacity)
      )
        return false;
      const mag = Math.hypot(dx, dz);
      if (mag < 1e-5) {
        dx = 0;
        dz = 1;
      } else {
        dx /= mag;
        dz /= mag;
      }
      const j = 4 * index;
      pins[j] = x;
      pins[j + 1] = y;
      pins[j + 2] = z;
      pins[j + 3] = opacity;
      pins[48 + j] = dx / length;
      pins[49 + j] = dz / length;
      pins[50 + j] = -dz / width;
      pins[51 + j] = dx / width;
      return true;
    }
    function stamp(x, z, r, bit) {
      const left = Math.floor((x - r) * 0.5),
        top = Math.floor((z - r) * 0.5);
      const nx = Math.min(16, Math.floor((x + r) * 0.5) - left + 1);
      const nz = Math.min(16, Math.floor((z + r) * 0.5) - top + 1);
      for (let j = 0; j < nx; j++) cells[((left + j) & 15) * 4 + 1] |= bit;
      for (let j = 0; j < nz; j++) cells[((top + j) & 15) * 4 + 2] |= bit;
    }
    function finish(count, pinCount = 0, players = 0, customRadius = 0) {
      if (
        !Number.isInteger(count) ||
        count < 0 ||
        count > 12 ||
        !Number.isInteger(pinCount) ||
        pinCount < 0 ||
        pinCount > 12 ||
        !Number.isInteger(players) ||
        players < 0 ||
        players > Math.min(4, count)
      )
        throw new RangeError('Contact grid capacity exceeded');
      cells.fill(0);
      for (let i = 0; i < count; i++) {
        if (!(strength[i] > 0)) continue;
        const k = i * 4,
          x = rows[k],
          z = rows[k + 2],
          r = rows[k + 3] + 0.001,
          bit = 1 << i;
        cells[k] = strength[i];
        if (i < players) {
          cells[k + 3] = 1;
          if (i < 4) cells[48 + k] = load[i];
        }
        stamp(x, z, r, bit);
      }
      for (let i = 0; i < pinCount; i++) {
        const k = i * 4;
        // Values below -1 are reserved for a host's extra silhouette.
        // Its optional enclosing radius must cover the projected shape.
        if (customRadius > 0 && pins[k + 3] < -1) {
          stamp(pins[k], pins[k + 2], customRadius, 1 << (i + 12));
          continue;
        }
        const a = 1 / Math.hypot(pins[48 + k], pins[49 + k]),
          b = 1 / Math.hypot(pins[50 + k], pins[51 + k]);
        const r = (pins[k + 3] < 0 ? Math.hypot(a, b) : Math.max(a, b)) + 0.001;
        stamp(pins[k], pins[k + 2], r, 1 << (i + 12));
      }
      return cells;
    }
    return { rows, strength, cells, pins, load, pin, finish };
  }
  return { create, shader };
})();
if (typeof module !== 'undefined') module.exports = InkContactGrid;
