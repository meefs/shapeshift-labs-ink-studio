export function createTargets(gl, resources) {
  const textureUnit = (unit, texture) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
  };

  function target(colors = 1, { integer = false, floating = false, depth = false, halfColor = false } = {}) {
    if (floating && !gl.getExtension('EXT_color_buffer_float'))
      throw new Error('Spatial dither needs WebGL floating-point render attachments');
    const framebuffer = resources.allocate('Framebuffer');
    const textures = Array.from({ length: colors }, () => resources.texture());
    let depthBuffer = depth ? resources.allocate('Renderbuffer') : null;
    let depthFormat = gl.DEPTH_COMPONENT16;
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    const attachments = textures.map((texture, i) => {
      const attachment = gl.COLOR_ATTACHMENT0 + i;
      gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, texture, 0);
      return attachment;
    });
    gl.drawBuffers(attachments);
    if (depthBuffer) {
      gl.bindRenderbuffer(gl.RENDERBUFFER, depthBuffer);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthBuffer);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    let w = 0, h = 0;
    return {
      framebuffer, textures,
      get width() { return w; },
      get height() { return h; },
      dispose() {
        resources.free(framebuffer);
        for (const texture of textures) resources.free(texture);
        if (depthBuffer) resources.free(depthBuffer);
      },
      ensureDepth(precise = false) {
        // Retained paint may sit only .002 world units off its receiver.
        // A wide orthographic range can quantize both to the same D16
        // value. Upgrade once, before clearing, and keep it on resize.
        if(depthBuffer && (!precise || depthFormat === gl.DEPTH_COMPONENT24))return;
        if(precise)depthFormat = gl.DEPTH_COMPONENT24;
        depthBuffer ??= resources.allocate('Renderbuffer');
        gl.bindRenderbuffer(gl.RENDERBUFFER,depthBuffer);
        if(w&&h)gl.renderbufferStorage(gl.RENDERBUFFER,depthFormat,w,h);
        gl.bindFramebuffer(gl.FRAMEBUFFER,framebuffer);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,depthBuffer);
      },
      resize(width, height) {
        if (w === width && h === height) return;
        for (const [i, texture] of textures.entries()) {
          textureUnit(0, texture);
          if (integer) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32I, width, height, 0, gl.RGBA_INTEGER, gl.INT, null);
          else if (halfColor && i === 0) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
          else if (floating) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, null);
          else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        }
        if (depthBuffer) {
          gl.bindRenderbuffer(gl.RENDERBUFFER, depthBuffer);
          gl.renderbufferStorage(gl.RENDERBUFFER, depthFormat, width, height);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
          throw new Error('Ink Studio could not build a complete WebGL render target');
        w = width;
        h = height;
      }
    };
  }

  // The shader addresses an entire sample in one row. An incomplete final row
  // is zero-padded without copying the complete scene on every upload.
  function table(width, unit, maxSize) {
    const texture = resources.texture();
    const stride = width * 4;
    const tail = new Float32Array(stride);
    let rows = 0;
    function upload(values, count = values.length, dirtyRows) {
      const next = Math.max(1, Math.ceil(count / stride));
      if (next > maxSize) throw new RangeError('Ink Studio data exceeds the WebGL texture size limit');
      textureUnit(unit, texture);
      if (next !== rows) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, next, 0, gl.RGBA, gl.FLOAT, null);
        rows = next;
        dirtyRows = undefined;
      }
      const full = Math.floor(count / stride);
      let uploadTail = dirtyRows === undefined && full < next;
      if (dirtyRows !== undefined) {
        const ordered = dirtyRows.length > 1 ? [...dirtyRows].sort((a, b) => a - b) : dirtyRows;
        for (let i = 0; i < ordered.length;) {
          const first = ordered[i++];
          if (first >= full) {
            uploadTail = first === full && full < next;
            break;
          }
          let end = first + 1;
          while (i < ordered.length && ordered[i] <= end && ordered[i] < full) {
            end = ordered[i++] + 1;
          }
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, first, width, end - first, gl.RGBA, gl.FLOAT, values, first * stride);
        }
      } else if (full) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, full, gl.RGBA, gl.FLOAT, values);
      }
      if (uploadTail) {
        tail.fill(0);
        tail.set(values.subarray(full * stride, count));
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, full, width, 1, gl.RGBA, gl.FLOAT, tail);
      }
    }
    return { bind: (at = unit) => textureUnit(at, texture), upload };
  }

  return { target, table, textureUnit };
}
