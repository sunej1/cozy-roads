import { HalfFloatType, NodeMaterial, QuadMesh, RenderTarget, RendererUtils, Vector2 } from 'three/webgpu';
import { texture } from 'three/tsl';

// Bound the number of paths in flight. Keep the full viewport so projected
// positions, random sequences and history stay continuous across scissors.
export function makeTracePass(node, scale = 1) {
  const target = new RenderTarget(1, 1, { depthBuffer: false, type: HalfFloatType });
  const size = new Vector2(), state = {};
  const material = new NodeMaterial();
  material.fragmentNode = node;
  material.name = 'Local lighting';
  const quad = new QuadMesh(material);
  return {
    output: texture(target.texture),
    dispose() { material.dispose(); target.dispose(); },
    async render(renderer, invalidated) {
      renderer.getDrawingBufferSize(size);
      const width = Math.max(1, Math.floor(size.x * scale));
      const height = Math.max(1, Math.floor(size.y * scale));
      target.setSize(width, height);
      const queue = renderer.backend.device?.queue;
      const rows = queue ? Math.max(1, Math.floor(65536 / width)) : height;
      for (let y = 0; y < height; y += rows) {
        RendererUtils.resetRendererState(renderer, state);
        try {
          target.scissorTest = rows < height;
          target.scissor.set(0, y, width, Math.min(rows, height - y));
          renderer.setRenderTarget(target);
          renderer.autoClear = y === 0;
          quad.render(renderer);
        } finally {
          RendererUtils.restoreRendererState(renderer, state);
        }
        // A sequence of synchronous submit calls can still get batched into
        // one long GPU job. Yield between bands before queuing more work.
        if (queue && rows < height) {
          await queue.onSubmittedWorkDone();
          if (invalidated()) return false;
        }
      }
      return true;
    },
  };
}
