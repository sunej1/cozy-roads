import { DataTexture, QuadMesh, RedFormat, RendererUtils, REVISION, Vector2 } from 'three/webgpu';
import { Fn, mix, smoothstep, uniform, uniformTexture, uv, vec2, vec4 } from 'three/tsl';
import TAAUNode, { taau } from 'three/addons/tsl/display/TAAUNode.js';

// A branch and the sky behind it can move together during a turn. Reject
// the old branch when it passes the camera and reveals slower scenery.
// The spare alpha channel carries speed in input pixels per frame.
export function trackSurface(v, travel, previousSpeed) {
  const speed = travel.length().toVar();
  const valid = v.z.greaterThan(0).and(v.w.equal(0));
  const agreement = smoothstep(0.05, 0.45, travel.fwidth().length()).oneMinus();
  const match = smoothstep(0.04, 0.36, speed.sub(previousSpeed).abs()).oneMinus();
  return {
    confidence: valid.select(agreement.mul(match, smoothstep(0.02, 0.3, speed)), 0),
    speed: valid.select(speed.min(16), 16),
  };
}

// Keep the addon's jitter, depth dilation, clipping and reconstruction.
// The target layout and camera uniforms below are specific to r187.
export function temporalResolve(beauty, depth, motion, camera) {
  return REVISION === '187' ? new AlternatingResolve(beauty, depth, motion, camera)
    : taau(beauty, depth, motion, camera);
}

// Three r187 seeds the lock channel to zero and copies only resolved
// colour into history. Retain that exact sampling rule while alternating
// the two full-size targets. Previous depth still needs a separate copy.
class AlternatingResolve extends TAAUNode {
  constructor(...args) {
    super(...args);
    this._historyRenderTarget.textures.length = 1;
    this._historyRenderTarget.texture.name = 'TAAUNode.resolve.B';
    this.getTextureNode().mergeable = false;
    this.history = uniformTexture(this._historyRenderTarget.texture);
    this.zero = new DataTexture(new Uint8Array(1), 1, 1, RedFormat);
    this.zero.needsUpdate = true;
    this.quad = new QuadMesh();
    this.size = new Vector2();
    this.state = {};
    this.follow = uniform(0);
  }

  setViewOffset(width, height) {
    // Called both for the separate scene draw and by TAAU's pipeline
    // hook. The reconstruction kernel must use the exact same centre.
    // Keep Halton accumulation for the start and pause screens.
    if (!this.centered) return super.setViewOffset(width, height);
    this._jitterOffset.value.set(0, 0);
    this.camera.setViewOffset(width, height, 0, 0, width, height);
  }

  setup(builder) {
    // The TSL texture() wrapper shares its base node when passed a node.
    const target = this._historyRenderTarget;
    this._historyRenderTarget = { textures: [this.history, this.zero] };
    try {
      const result = super.setup(builder);
      // Keep the built-in depth rejection. On coherent motion, also check
      // the actual pixel's velocity instead of relying only on the closest
      // surface in the 3×3 neighbourhood selected by r187.
      const members = this._resolveMaterial.outputNode.members;
      const color = members[0];
      members[0] = Fn(() => {
        const v = this.velocityNode.sample(uv()).level(0).toVar();
        const delta = v.xy.mul(vec2(0.5, -0.5));
        const travel = delta.mul(this.velocityNode.size().xy.toVec2()).toVar();
        const at = uv().sub(delta);
        const last = this.history.sample(at).level(0).toVar();
        const track = trackSurface(v, travel, last.a);
        const inside = at.greaterThanEqual(0).all().and(at.lessThanEqual(1).all());
        const trust = inside.select(track.confidence.mul(smoothstep(1, 10, track.speed).oneMinus(), 0.46), 0);
        const rgb = mix(color.rgb, last.rgb, trust);
        return this.follow.greaterThan(0).select(vec4(rgb, track.speed), color);
      })();
      // Seed just the one colour attachment. Three r187 does not include
      // the attachment count in its WebGPU pipeline cache key.
      this._seedMaterial.fragmentNode = this.beautyNode.sample(uv());
      return result;
    } finally {
      this._historyRenderTarget = target;
    }
  }

  updateBefore({ renderer }) {
    // The previous depth samples need the projection that rendered them.
    this._previousCameraWorldMatrix.value.copy(this._cameraWorldMatrix.value);
    this._previousCameraProjectionMatrixInverse.value.copy(this._cameraProjectionMatrixInverse.value);
    this._cameraNearFar.value.set(this.camera.near, this.camera.far);
    this._cameraWorldMatrix.value.copy(this.camera.matrixWorld);
    this._cameraWorldMatrixInverse.value.copy(this.camera.matrixWorldInverse);
    this._cameraProjectionMatrixInverse.value.copy(this.camera.projectionMatrixInverse);
    const { width, height } = renderer.getDrawingBufferSize(this.size);
    const old = this._historyRenderTarget, next = this._resolveRenderTarget;
    const reset = old.width !== width || old.height !== height;
    this.setSize(width, height);
    const state = RendererUtils.resetRendererState(renderer, this.state);
    try {
      if (reset) {
        renderer.setRenderTarget(old);
        this.quad.material = this._seedMaterial;
        this.quad.render(renderer);
      }

      this.follow.value = Number(this.centered && !reset);
      this.history.value = old.texture;
      renderer.setRenderTarget(next);
      this.quad.material = this._resolveMaterial;
      this.quad.render(renderer);
      renderer.setRenderTarget(null);
      const current = this.depthNode.value;
      const previous = this._previousDepthRenderTarget;
      if (current.image?.width > 0 && current.image.height > 0) {
        previous.setSize(current.image.width, current.image.height);
        renderer.copyTextureToTexture(current, previous.depthTexture);
      }

      // Publish only after rendering. Retain the pass node so all display
      // taps follow this frame, including those created by the snow pass.
      this.getTextureNode().value = next.texture;
      this._historyRenderTarget = next;
      this._resolveRenderTarget = old;
    } finally {
      RendererUtils.restoreRendererState(renderer, state);
    }
  }

  dispose() {
    this.zero.dispose();
    super.dispose();
  }
}
