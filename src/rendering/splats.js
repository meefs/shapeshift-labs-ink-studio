// One splat occupies four RGBA texels. Never upload neighboring rows from a
// different actor. A contiguous span needs at most two edges and one rectangle.
const InkSplats = (() => {
  function upload(gl, data, first, last, rowWidth = 512) {
    if (
      !Number.isSafeInteger(rowWidth) ||
      rowWidth < 1 ||
      !Number.isSafeInteger(first) ||
      !Number.isSafeInteger(last) ||
      first < 0 ||
      last < first ||
      last * 16 > data.length
    )
      throw new RangeError('Invalid splat texture range');
    function rectangle(start, width, height) {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        (start % rowWidth) * 4,
        Math.floor(start / rowWidth),
        width * 4,
        height,
        gl.RGBA,
        gl.FLOAT,
        data,
        start * 16
      );
    }
    if (last <= first) return;
    if (first % rowWidth) {
      const edge = Math.min(last, first + rowWidth - (first % rowWidth));
      rectangle(first, edge - first, 1);
      first = edge;
    }
    const rows = Math.floor((last - first) / rowWidth);
    if (rows) rectangle(first, rowWidth, rows);
    first += rows * rowWidth;
    if (last > first) rectangle(first, last - first, 1);
  }
  const ellipse = `
float inkEllipse(vec3 q, float alpha, float projection, float crisp,
                   bool body, vec2 halfSize, inout vec4 axes){
  // The precision matrix is the inverse of the screen covariance.
  // Leave clamped and near-singular projections in their original box.
  float det=q.x*q.z-q.y*q.y;
  if(!(det>1.e-20))return 8.;
  vec2 sigma=sqrt(q.zx/det);
  bool solid=crisp>.5&&alpha>=1.&&!body&&projection<=0.;
  float threshold=solid?.374:.00397;
  float radius=projection>1.?3.:min(3.,sqrt(2.*log(max(1.,alpha/threshold))));
  if(!all(lessThanEqual(sigma*radius,halfSize*1.0002)))return 8.;
  // Align the longer axis first. A small guard covers raster rounding.
  // The filter adds .15 px² or more, keeping this below the 8+ shape tags.
  float extent=radius*1.002+.012*sqrt(q.x+q.z);
  float rho=-q.y*inversesqrt(q.x*q.z);
  float c=sqrt(max(0.,det/(q.x*q.z)));
  axes=extent*(sigma.y>sigma.x?vec4(c*sigma.x,rho*sigma.x,0.,sigma.y):
                                vec4(sigma.x,0.,rho*sigma.y,c*sigma.y));
  return extent;
}
`;
  return { upload, ellipse };
})();
if (typeof module !== 'undefined') module.exports = InkSplats;
