const test = require('node:test');
const assert = require('node:assert/strict');

test('only retained paint upgrades depth storage, once per target and across resizes', async () => {
  const { createTargets } = await import('../src/webgl/targets.mjs');
  const writes=[], buffers=[];
  const gl={
    DEPTH_COMPONENT16:16, DEPTH_COMPONENT24:24,
    FRAMEBUFFER_COMPLETE:1, checkFramebufferStatus:()=>1,
    bindFramebuffer(){}, framebufferTexture2D(){}, drawBuffers(){}, activeTexture(){},
    bindTexture(){}, texImage2D(){}, bindRenderbuffer(){}, framebufferRenderbuffer(){},
    renderbufferStorage(_,format,w,h){writes.push([format,w,h]);}
  };
  const resources={allocate(name){const obj={};if(name==='Renderbuffer')buffers.push(obj);return obj;},
    texture:()=>({}), free(obj){if(buffers.includes(obj))buffers.splice(buffers.indexOf(obj),1);}};
  const { target }=createTargets(gl,resources);
  const live=target(), ordinary=target(1,{depth:true});
  live.resize(96,96);
  assert.equal(writes.length,0);
  live.ensureDepth();
  live.ensureDepth(true);
  live.ensureDepth(false);
  live.ensureDepth(true);
  live.resize(128,96);
  ordinary.resize(80,80);
  assert.deepEqual(writes,[[16,96,96],[24,96,96],[24,128,96],[16,80,80]]);
  assert.equal(buffers.length,2);
  live.dispose();ordinary.dispose();
  assert.equal(buffers.length,0);
});
