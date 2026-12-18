import { DataTexture, QuadMesh, RedFormat, RendererUtils, REVISION, Vector2 } from 'three/webgpu';
import { uniformTexture, uv } from 'three/tsl';
import TAAUNode, { taau } from 'three/addons/tsl/display/TAAUNode.js';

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
  }

  setup(builder) {
    // The TSL texture() wrapper shares its base node when passed a node.
    const target = this._historyRenderTarget;
    this._historyRenderTarget = { textures: [this.history, this.zero] };
    try {
      const result = super.setup(builder);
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
