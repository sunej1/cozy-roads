import { StorageTexture, HalfFloatType, NodeMaterial, QuadMesh, RenderTarget, RendererUtils, Vector2 } from 'three/webgpu';
import { Fn, If, globalId, texture, textureStore, uniform, uvec2, vec2 } from 'three/tsl';

// A finished full-resolution pixel has alpha one. Upsampling stores
// negative view Z instead. A cleared texel has neither. Check the half
// floats before an incomplete tile can enter the bloom or history buffers.
export function incompleteRows(data, width, full) {
  const result = [];
  const stride = width*4;
  for (let row = 0; row < data.length; row += stride) {
    for (let i = row; i < row+stride; i += 4) {
      const a = data[i+3];
      if ((full ? a !== 0x3c00 : a <= 0x8000 || a >= 0xfc00) ||
          (data[i]&0x7c00) === 0x7c00 || (data[i+1]&0x7c00) === 0x7c00 || (data[i+2]&0x7c00) === 0x7c00) {
        result.push(row/stride);
        break;
      }
    }
  }
  return result;
}

// Bound the number of paths in flight. Keep the full viewport so projected
// positions, random sequences and history stay continuous across scissors.
export function makeTracePass(node, scale = 1, motionSample = null) {
  const target = new RenderTarget(1, 1, { depthBuffer: false, type: HalfFloatType });
  const size = new Vector2(), state = {};
  // The same half-float attachment is sampled by the denoiser after
  // either path. Keep each 32-lane group on a compact patch of road.
  const groupX = 4, groupY = 8;
  const grid = uniform(new Vector2());
  let kernel, started = false, ready = false;
  if (motionSample) {
    const storage = new StorageTexture();
    storage.copy(target.texture);
    target.texture = storage;
    kernel = Fn(() => {
      const cell = globalId.xy;
      If(cell.lessThan(uvec2(grid)).all(), () => {
        textureStore(storage, cell, motionSample(vec2(cell).add(0.5), grid)).toWriteOnly();
      });
    })().computeKernel([groupX, groupY, 1]);
    kernel.name = 'Local lighting compute';
  }
  const material = new NodeMaterial();
  material.fragmentNode = node;
  material.name = 'Local lighting';
  const quad = new QuadMesh(material);
  // High-cost views (e.g. through a mirror in fog) can exceed the time
  // available for an ordinary strip. Adapt submissions, leaving samples,
  // pixel count and the temporal sequence unchanged.
  const maxPixels = 4096;
  let pixelBudget = maxPixels, cleanFrames = 0;
  // Reconstructed motion frames launch fewer rays per sample. Allow
  // longer bands here without increasing the stationary GPU workload.
  const maxMotionPixels = 32768;
  let motionBudget = maxMotionPixels, cleanMotionFrames = 0, checking = false;
  function reduceMotionBudget() {
    motionBudget = Math.max(1024, motionBudget >> 1);
    cleanMotionFrames = 0;
  }
  return {
    output: texture(target.texture),
    dispose() { kernel?.dispose(); material.dispose(); target.dispose(); },
    async render(renderer, invalidated, resolution = scale, full = scale === 1, moving = false) {
      renderer.getDrawingBufferSize(size);
      const width = Math.max(1, Math.floor(size.x * resolution));
      const height = Math.max(1, Math.floor(size.y * resolution));
      target.setSize(width, height);
      const queue = renderer.backend.device?.queue;
      const rows = queue ? Math.max(1, Math.floor((moving ? motionBudget : pixelBudget) / width)) : height;
      const draw = (y, count, clear) => {
        RendererUtils.resetRendererState(renderer, state);
        try {
          target.scissorTest = count < height;
          target.scissor.set(0, y, width, count);
          renderer.setClearColor(0, 0);
          renderer.setRenderTarget(target);
          renderer.autoClear = clear;
          // Let the existing quad draw during asynchronous compilation.
          if (kernel && !started) {
            started = true;
            renderer.initRenderTarget(target);
            renderer.compileComputeAsync(kernel).then(() => { ready = true; }, error => {
              console.warn('Using fragment lighting after compute compilation failed', error);
            });
          }
          if (ready && moving && !full && clear && count === height && motionBudget === maxMotionPixels) {
            // Sentinel for incompleteRows. Retries and reduced budgets
            // use the banded quad so a failed dispatch cannot repeat.
            renderer.clear(true, false, false);
            grid.value.set(width, height);
            renderer.compute(kernel, [Math.ceil(width / groupX), Math.ceil(height / groupY), 1]);
          } else quad.render(renderer);
        } finally {
          RendererUtils.restoreRendererState(renderer, state);
        }
      };
      for (let y = 0; y < height; y += rows) {
        draw(y, Math.min(rows, height-y), y === 0);
        // A sequence of synchronous submit calls can still get batched into
        // one long GPU job. Yield between bands before queuing more work.
        if (queue && rows < height) {
          await queue.onSubmittedWorkDone();
          if (invalidated()) return false;
        }
      }
      if (!queue) return true;
      // Motion reconstruction can reject invalid neighbours on the GPU.
      // Validate a copy concurrently, falling back to the synchronous
      // retry path on the next frame if even one strip failed.
      if (moving && !full && rows >= height && motionBudget === maxMotionPixels) {
        if (!checking) {
          checking = true;
          renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height)
            .then(pixels => {
              if (incompleteRows(pixels, width, false).length) reduceMotionBudget();
            })
            .catch(reduceMotionBudget)
            .finally(() => { checking = false; });
        }
        return !invalidated();
      }
      // A completed WebGPU submission can still have missing tiles on
      // Metal. Reissue only affected strips, with the same jitter and
      // scene state, before advancing any temporal counters.
      for (let retry = 0; retry <= 4; retry++) {
        const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height);
        if (invalidated()) return false;
        const missing = incompleteRows(pixels, width, full);
        if (!missing.length) {
          // A failed check forces blocking readbacks even when the reduced
          // budget fits one strip. Restore one step per clean driving streak.
          if (moving && !full && !retry && motionBudget < maxMotionPixels && ++cleanMotionFrames >= 16) {
            motionBudget = Math.min(maxMotionPixels, motionBudget * 2);
            cleanMotionFrames = 0;
          }
          if (!moving && !retry && ++cleanFrames >= 16) {
            pixelBudget = Math.min(maxPixels, pixelBudget * 2);
            cleanFrames = 0;
          }
          return true;
        }
        if (retry === 4) return false;
        if (moving) reduceMotionBudget();
        else {
          pixelBudget = Math.max(1024, pixelBudget >> 1);
          cleanFrames = 0;
        }
        let end = 0;
        for (const y of missing) {
          if (y < end) continue;
          end = Math.min(height, y + Math.max(1, rows >> (retry+1)));
          draw(y, end-y, false);
          await queue.onSubmittedWorkDone();
          if (invalidated()) return false;
        }
      }
    },
  };
}
