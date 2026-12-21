// Paint response and palette grading for native, packed material charts.
const InkPaintRendering = (() => {
  // Broad light shapes on top of the original brushwork. The normal is
  // posed, the finish stays in the paint chart, and the key follows the
  // world. No time noise, screen coordinates or extra material textures.
  const finishGLSL = `
vec3 brushedLight(vec3 n,vec3 v,vec3 l,float rough){
  vec3 sum=v+l;
  float facing=dot(n,v);
  if(facing<0.)n=-n;
  float h=dot(n,sum)*inversesqrt(max(.0001,dot(sum,sum)));
  float rim=1.-clamp(abs(facing),0.,1.);
  // Grow the head and shoulder of the same highlight together. The
  // short shoulder keeps painted facets legible through a camera turn.
  float span=mix(.072,.44,rough*rough);
  float stroke=smoothstep(1.-span,1.-span*.19,h);
  float soft=smoothstep(1.-2.4*span,1.,h);
  float lit=smoothstep(-.21,.62,dot(n,l));
  return vec3(stroke*lit,soft*lit,rim*rim*(.28+.72*lit));
}
vec3 inkLacquer(vec3 n,vec3 view,float ridge,float gust){
  // Reflect only the raised lips of the dark liquid. A broad stroke
  // from the transported current holds up when the camera pulls back.
  float rim=1.-clamp(abs(dot(n,view)),0.,1.);
  float band=smoothstep(.43,.78,.61*ridge+.39*gust);
  float lip=1.-smoothstep(.025,.149,abs(.67*gust+.33*ridge-.67));
  return vec3(.089,.113,.14)*(.18+.82*rim)*band*(.28+.72*lip);
}
vec3 boneLight(vec3 paint,vec3 n,vec3 v,vec3 l){
  vec3 light=brushedLight(n,v,l,.89);
  float chalk=smoothstep(.17,.64,dot(paint,vec3(.25,.59,.16)));
  return chalk*(vec3(.081,.068,.046)*light.y+vec3(.036,.049,.067)*light.z);
}
vec3 cofferLight(vec3 paint,vec3 relief,vec3 n,vec3 v,vec3 l){
  // The lock is ochre and the iron bands are neutral. Dark grain,
  // rivet recesses and the keyhole should never catch a white stroke.
  float brass=smoothstep(.036,.104,2.*paint.g-paint.r-paint.b)
    *smoothstep(.09,.197,paint.g-paint.b);
  float iron=1.-smoothstep(.065,.145,paint.r-paint.b);
  float metal=max(iron,brass)*smoothstep(.145,.353,paint.g);
  vec3 light=brushedLight(n,v,l,clamp(.12+.57*relief.b,.25,.71));
  vec3 tint=mix(vec3(.728,.866,1.),vec3(1.,.784,.397),brass);
  float shine=.116*light.x+.067*light.y+.13*light.z;
  return tint*(metal*shine*(.69+.86*relief.g));
}
vec3 forgedLight(vec3 paint,vec3 n,vec3 v,vec3 l,bool enamel){
  vec3 light=brushedLight(n,v,l,enamel?.54:.34);
  float worn=smoothstep(.074,.424,dot(paint,vec3(.31,.57,.12)));
  vec3 colour=mix(vec3(.58,.813,.945),vec3(1.,.789,.418),smoothstep(.072,.26,paint.r-paint.b));
  return colour*(.37+.63*worn)*(.102*light.x+.066*light.y+.156*light.z);
}
`;

  // Each atlas packs the colour square on the left, with two half-size
  // material charts on the right. All boundaries stay on whole texels.
  function mip(pixels, side, scale) {
    if (
      !Number.isSafeInteger(scale) ||
      scale < 1 ||
      !Number.isSafeInteger(side) ||
      side < 1 ||
      side % (scale * 2) !== 0 ||
      pixels.length !== side * side * 6
    )
      throw new RangeError('Invalid packed paint atlas or mip scale');
    const stride = side * 6,
      area = scale * scale;
    const out = new Uint8Array(pixels.length / area);
    // Round once, even for the smallest level. Repeated 8-bit rounding
    // biases the colours and the neutral normal stored in the side charts.
    let k = 0;
    for (let y = 0; y < side; y += scale) {
      for (let x = 0; x < stride; x += scale * 4) {
        let r = 0,
          g = 0,
          b = 0,
          a = 0;
        for (let v = 0; v < scale; v++) {
          const row = (y + v) * stride + x;
          for (let i = row; i < row + scale * 4; i += 4) {
            r += pixels[i];
            g += pixels[i + 1];
            b += pixels[i + 2];
            a += pixels[i + 3];
          }
        }
        out[k++] = Math.round(r / area);
        out[k++] = Math.round(g / area);
        out[k++] = Math.round(b / area);
        out[k++] = Math.round(a / area);
      }
    }
    return out;
  }

  return { mip, finishGLSL };
})();
if (typeof module !== 'undefined') module.exports = InkPaintRendering;
