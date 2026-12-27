import { StorageTexture, HalfFloatType, NodeMaterial, QuadMesh, RenderTarget, RendererUtils, Vector2 } from 'three/webgpu';
import { atomicAdd, Fn, If, globalId, localId, texture, textureStore, uint, uniform, uvec2, vec2,
  workgroupArray, workgroupBarrier } from 'three/tsl';

// A finished full-resolution pixel has alpha one. Upsampling stores
// negative view Z instead. A cleared texel has neither. Check the half
// floats before an incomplete tile can enter the bloom or history buffers.
export function incompleteRows(data, width, full, pitch = width * 4) {
  const result = [];
  // Pitch counts half floats, including any WebGPU row padding.
  for (let row = 0; row < data.length; row += pitch) {
    const end = row + width * 4;
    for (let i = row; i < end; i += 4) {
      const a = data[i+3];
      if ((full ? a !== 0x3c00 : a <= 0x8000 || a >= 0xfc00) ||
          (data[i]&0x7c00) === 0x7c00 || (data[i+1]&0x7c00) === 0x7c00 || (data[i+2]&0x7c00) === 0x7c00) {
        result.push(row / pitch);
        break;
      }
    }
  }
  return result;
}

// Bound the number of paths in flight. Keep the full viewport so projected
// positions, random sequences and history stay continuous across scissors.
export function makeTracePass(node, scale = 1, motionSample = null, classify = null) {
  const target = new RenderTarget(1, 1, { depthBuffer: false, type: HalfFloatType });
  const size = new Vector2(), state = {};
  const grid = uniform(new Vector2());
  if (motionSample) {
    const storage = new StorageTexture();
    storage.copy(target.texture);
    target.texture = storage;
  }
  // Larger groups let adjacent lanes take similar paths through the
  // lighting shader without a second dispatch or a global sorting buffer.
  function makeKernel(groupX, groupY, groupFirst, dry) {
    const count = groupX * groupY;
    const counters = groupFirst && workgroupArray('uint', 2).toAtomic();
    const order = groupFirst && workgroupArray('uvec2', count);
    const kernel = Fn(() => {
      let cell = globalId.xy;
      if (groupFirst) {
        // WebGPU clears both counters for each group. Fill the list from
        // opposite ends so the two sets meet without a prefix sum. Tail
        // lanes also need a slot and must reach the barrier before exiting.
        const point = globalId.xy.toVar();
        const kind = uint(1).toVar();
        If(point.lessThan(uvec2(grid)).all(), () => {
          kind.assign(groupFirst(point, grid).select(uint(0), uint(1)));
        });
        const rank = atomicAdd(counters.element(kind), uint(1)).toVar();
        const index = kind.equal(uint(0)).select(rank, uint(count - 1).sub(rank));
        order.element(index).assign(point);
        workgroupBarrier();
        cell = order.element(localId.y.mul(uint(groupX)).add(localId.x)).toVar();
      }
      If(cell.lessThan(uvec2(grid)).all(), () => {
        const sample = motionSample(vec2(cell).add(0.5), grid);
        textureStore(target.texture, cell, dry ? sample.context({ dryWeather: true }) : sample).toWriteOnly();
      });
    })().computeKernel([groupX, groupY, 1]);
    kernel.name = 'Local lighting compute';
    return { kernel, groupX, groupY, started: false, ready: false };
  }
  // Compile each weather and ordering combination only on first use.
  const direct = [], daylight = [], headlights = [];
  function programFor(groupWidth, dry) {
    if (!motionSample) return null;
    const index = Number(dry);
    if (groupWidth && classify) {
      const programs = groupWidth === 16 ? headlights : daylight;
      return programs[index] ??= makeKernel(groupWidth, 8, classify, dry);
    }
    return direct[index] ??= makeKernel(4, 8, null, dry);
  }
  // The preview can start compilation while the main scene shaders build.
  // Keep the fragment path available until the matching kernel is ready.
  function prepare(renderer, groupWidth, dry) {
    const program = programFor(groupWidth, dry);
    if (program && !program.started) {
      program.started = true;
      renderer.initRenderTarget(target);
      renderer.compileComputeAsync(program.kernel).then(() => { program.ready = true; }, error => {
        console.warn('Using fragment lighting after compute compilation failed', error);
      });
    }
    return program;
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
  // Only one motion check can be pending. Reuse its staging buffer and
  // inspect the padded RGBA16F rows directly while the buffer is mapped.
  let readback, readDevice, confirmMotion = false;
  async function checkMotion(renderer, width, height) {
    const backend = renderer.backend;
    const source = backend.isWebGPUBackend && backend.get(target.texture).texture;
    if (source?.format !== 'rgba16float') {
      const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height);
      return incompleteRows(pixels, width, false);
    }
    const { device } = backend;
    const bytesPerRow = Math.ceil(width * 8 / 256) * 256;
    const size = bytesPerRow * height;
    if (!readback || device !== readDevice || readback.size < size) {
      readback?.destroy();
      readback = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      readDevice = device;
    }
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: source }, { buffer: readback, bytesPerRow }, [width, height, 1]);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    try {
      return incompleteRows(new Uint16Array(readback.getMappedRange(0, size)), width, false, bytesPerRow / 2);
    } finally {
      readback.unmap();
    }
  }

  function reduceMotionBudget() {
    motionBudget = Math.max(1024, motionBudget >> 1);
    cleanMotionFrames = 0;
  }
  return {
    prepare,
    output: texture(target.texture),
    dispose() {
      for (const program of [...direct, ...daylight, ...headlights]) program?.kernel.dispose();
      readback?.destroy();
      material.dispose();
      target.dispose();
    },
    async render(renderer, invalidated, resolution = scale, full = scale === 1, moving = false, groupWidth = 0, dry = false) {
      renderer.getDrawingBufferSize(size);
      const width = Math.max(1, Math.floor(size.x * resolution));
      const height = Math.max(1, Math.floor(size.y * resolution));
      target.setSize(width, height);
      const program = prepare(renderer, groupWidth, dry);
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
          if (program?.ready && moving && !full && clear && count === height && motionBudget === maxMotionPixels) {
            // Sentinel for incompleteRows. Retries and reduced budgets
            // use the banded quad so a failed dispatch cannot repeat.
            renderer.clear(true, false, false);
            grid.value.set(width, height);
            const { kernel, groupX, groupY } = program;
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
      if (moving && !full && rows >= height && motionBudget === maxMotionPixels && !confirmMotion) {
        if (!checking) {
          checking = true;
          checkMotion(renderer, width, height)
            .then(missing => { if (missing.length) reduceMotionBudget(); })
            .catch(() => {
              readback?.destroy();
              readback = readDevice = undefined;
              // A mapping error gives us no evidence of a failed dispatch.
              // Verify the next motion grid with the renderer before
              // switching to the much more expensive fragment fallback.
              confirmMotion = true;
            })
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
        if (moving && !full) confirmMotion = false;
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
