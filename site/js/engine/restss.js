// Villar engine — rest-frame supersampling (eng-9). Owner: engine.
//
// While the camera and the scene are still, the frame is rebuilt at the device's full resolution (capped) from
// N sub-pixel-jittered renders of the whole pipeline (MSAA × N samples per pixel: specular glints, thin legs,
// shadow-map edges, the GTAO noise and texture minification all resolve), averaged in display space and shown
// with a short crossfade from the frame that was on screen. Anything that moves drops straight back to the
// adaptive resolution (index.js). This module owns the targets and the passes; index.js owns the state machine.
//
//   const ss = createRestSS({ renderer, post, camera });
//   ss.capturePrev()            the current resolution's frame → `prev` (before the drawing buffer grows)
//   ss.subframe(i, n)           render sub-frame i of n (i = 0 unjittered) and fold it into the mean
//   ss.present(k)               to the canvas: mix(prev upscaled, mean, k)
//   ss.still(w, h, n)           capture(): the mean of n jittered renders at w × h (post sized to it) → HalfFloat target
//   ss.releaseStill()           free that target (a 4K capture holds 74 MB)
//   ss.size / ss.dispose()
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

// Sub-pixel offsets per sample count: the first is the unjittered frame (identical to the moving one, so the
// mean starts where the screen is); the set has a zero mean (the finished frame does not shift) and spreads over
// the pixel between the MSAA samples
export const JITTER = {
  2: [[0, 0], [0.5, 0.5]],
  3: [[0, 0], [0.375, 0.25], [-0.375, -0.25]],
  4: [[0, 0], [0.375, 0.125], [-0.125, 0.375], [-0.25, -0.5]],
};

const VS = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }';

export function createRestSS({ renderer, post, camera }) {
  const opts = { type: THREE.UnsignedByteType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false };
  const acc = new THREE.WebGLRenderTarget(1, 1, opts); acc.texture.name = 'villar.ss.acc';
  const prev = new THREE.WebGLRenderTarget(1, 1, opts); prev.texture.name = 'villar.ss.prev';
  let prevValid = false;
  let cap = null; // capture() still (lazy)
  // running mean by blending: dst = src·a + dst·(1 − a), a = 1 / (i + 1)
  const fold = new FullScreenQuad(new THREE.ShaderMaterial({
    uniforms: { map: { value: null }, a: { value: 1 } }, vertexShader: VS,
    fragmentShader: 'uniform sampler2D map; uniform float a; varying vec2 vUv; void main() { gl_FragColor = vec4( texture2D( map, vUv ).rgb, a ); }',
    transparent: true, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
    depthTest: false, depthWrite: false, toneMapped: false,
  }));
  const copy = new FullScreenQuad(new THREE.ShaderMaterial({
    uniforms: { map: { value: null } }, vertexShader: VS,
    fragmentShader: 'uniform sampler2D map; varying vec2 vUv; void main() { gl_FragColor = vec4( texture2D( map, vUv ).rgb, 1.0 ); }',
    depthTest: false, depthWrite: false, toneMapped: false,
  }));
  const show = new FullScreenQuad(new THREE.ShaderMaterial({
    uniforms: { tPrev: { value: prev.texture }, tAcc: { value: acc.texture }, k: { value: 1 } }, vertexShader: VS,
    fragmentShader: /* glsl */`
      uniform sampler2D tPrev; uniform sampler2D tAcc; uniform float k; varying vec2 vUv;
      void main() {
        vec3 a = texture2D( tAcc, vUv ).rgb;
        gl_FragColor = vec4( k >= 1.0 ? a : mix( texture2D( tPrev, vUv ).rgb, a, k ), 1.0 );
      }`,
    depthTest: false, depthWrite: false, toneMapped: false,
  }));
  const db = new THREE.Vector2();
  const keep = new Float32Array(2);

  function fit(rt, w, h) { if (rt.width !== w || rt.height !== h) rt.setSize(w, h); }
  /** Render the pipeline offscreen at the drawing buffer's size (optionally jittered); returns the output target. */
  function renderJittered(jx, jy, w = 0, h = 0) {
    if (w && h) db.set(w, h); else renderer.getDrawingBufferSize(db);
    const P = camera.projectionMatrix.elements;
    keep[0] = P[8]; keep[1] = P[9];
    if (jx || jy) {
      P[8] += (2 * jx) / db.x; P[9] += (2 * jy) / db.y;
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    }
    try { return post.renderOffscreen(0.016); }
    finally {
      if (jx || jy) { P[8] = keep[0]; P[9] = keep[1]; camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert(); }
    }
  }
  return {
    /** The frame at the current (moving) resolution, kept for the crossfade. */
    capturePrev() {
      renderer.getDrawingBufferSize(db);
      const out = renderJittered(0, 0);
      fit(prev, db.x, db.y);
      const was = renderer.getRenderTarget();
      copy.material.uniforms.map.value = out.texture;
      renderer.setRenderTarget(prev); copy.render(renderer);
      renderer.setRenderTarget(was);
      prevValid = true;
    },
    /** Sub-frame i of the rest frame: jittered pipeline render folded into the running mean (i = 0 resets it). */
    subframe(i, n = 4) {
      renderer.getDrawingBufferSize(db);
      fit(acc, db.x, db.y);
      const set = JITTER[n] || JITTER[4];
      const [jx, jy] = set[i % set.length];
      const out = renderJittered(jx, jy);
      const was = renderer.getRenderTarget(), ac = renderer.autoClear;
      fold.material.uniforms.map.value = out.texture;
      fold.material.uniforms.a.value = 1 / (i + 1);
      renderer.autoClear = false;
      renderer.setRenderTarget(acc); fold.render(renderer);
      renderer.autoClear = ac;
      renderer.setRenderTarget(was);
    },
    /** To the canvas: the mean, crossfaded from the previous resolution's frame (k 0 → 1). */
    present(k = 1) {
      const was = renderer.getRenderTarget();
      show.material.uniforms.k.value = prevValid ? Math.min(1, Math.max(0, k)) : 1;
      renderer.setRenderTarget(null); show.render(renderer);
      renderer.setRenderTarget(was);
    },
    /**
     * [eng-9] A supersampled still for capture(): n jittered renders of the whole pipeline at w × h (the caller has
     * sized post to it), averaged — the frame the AI re-shoot starts from carries no specular sparkle on piping,
     * no stair-stepped legs and no GTAO grain. Display-referred HalfFloat, read like post.renderOffscreen()'s target.
     */
    still(w, h, n = 4) {
      if (!cap) { cap = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false }); cap.texture.name = 'villar.ss.still'; }
      fit(cap, w, h);
      const set = JITTER[n] || JITTER[4];
      const was = renderer.getRenderTarget(), ac = renderer.autoClear;
      try {
        for (let i = 0; i < set.length; i++) {
          const out = renderJittered(set[i][0], set[i][1], w, h);
          fold.material.uniforms.map.value = out.texture;
          fold.material.uniforms.a.value = 1 / (i + 1);
          renderer.autoClear = false;
          renderer.setRenderTarget(cap); fold.render(renderer);
          renderer.autoClear = ac;
        }
      } finally { renderer.autoClear = ac; renderer.setRenderTarget(was); }
      return cap;
    },
    releaseStill() { if (cap) { cap.dispose(); cap = null; } },
    dropPrev() { prevValid = false; },
    get bytes() { return (acc.width * acc.height + (prevValid ? prev.width * prev.height : 0)) * 4; },
    dispose() { cap?.dispose(); acc.dispose(); prev.dispose(); fold.dispose(); copy.dispose(); show.dispose(); fold.material.dispose(); copy.material.dispose(); show.material.dispose(); },
  };
}
