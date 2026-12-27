import { TRACE_RADIUS } from './trace-range.js';
import { MOVING_TRACE_STEP } from './voxel-trace.js';
import { BufferGeometry, Mesh, MeshBasicNodeMaterial, Box2, Box3, BufferAttribute, Frustum, Matrix4, Vector3 } from 'three/webgpu';
// A terrain row is an unbroken line of edges in the indexed ground.
// For every horizontal direction interval, store a lower bound on the
// elevation of the highest intervening row. A peak, or even a single
// uncovered direction, keeps the entire far mesh visible.
import { CHUNK_LENGTH } from './route.js';
import { TERRAIN_COLUMNS, TERRAIN_STEP } from './terrain.js';

const bins = 512, radius = 768, half = bins / 2;
const slopeScale = half / 3;
const rows = CHUNK_LENGTH / TERRAIN_STEP + 1;
const bankStep = 32, bankRange = 384;

// Vertices a and b have the same z. Bound the triangle's plane over
// the 2 m square around the camera. Its highest corner is one metre
// uphill on each axis from the centre. Keep an extra centimetre of
// clearance for rounding.
function clearsEye(p, a, b, c, eye) {
  const dx = (p[b + 1] - p[a + 1]) / (p[b] - p[a]);
  const dz = (p[c + 1] - p[a + 1] - dx * (p[c] - p[a])) / (p[c + 2] - p[a + 2]);
  const y = p[a + 1] + dx * (eye.x - p[a]) + dz * (eye.z - p[a + 2]);
  return y + Math.abs(dx) + Math.abs(dz) < eye.y - 1.01;
}

// During reprojection the eye moves at most 5 m. Keep the mask at
// least 110 m behind its blockers, away from the nearest terrain allowed
// in the background texture. Use only the forward, contiguous main strip.
export function terrainMask() {
  // At ±1 slope a 5 m shift moves the intersection of each row by
  // at most 5√2 m. A full bilinear footprint at the maximum angular
  // pixel size adds <4 m at 450 m. Leave the rest for rounding.
  const slices = 192, depth = 560, clearance = 13;
  const heights = new Float32Array(slices);
  const points = new BufferAttribute(new Float32Array(slices * 12), 3);
  const indices = [];
  for (let j = 0; j < slices * 4; j += 4) indices.push(j, j + 1, j + 3, j, j + 3, j + 2);
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', points);
  geometry.setIndex(indices);
  const mesh = new Mesh(geometry, new MeshBasicNodeMaterial({ fog: false, color: 0x000000 }));
  mesh.visible = mesh.frustumCulled = false;
  mesh.renderOrder = -1;
  const strip = [];
  const stride = TERRAIN_COLUMNS.length * 3;
  function valid(chunks, eye) {
    if (!strip.length) return false;
    for (const entry of strip) {
      if (chunks.get(entry.id + ':0') !== entry || !entry.chunk.visible || !entry.groundMesh.visible) return false;
    }
    // A high corner of a wide terrain cell can be several metres
    // outside the near plane. Check both faces before rejecting it.
    const s = -eye.z;
    for (let id = Math.floor((s - 1) / CHUNK_LENGTH); id <= Math.floor((s + 1) / CHUNK_LENGTH); id++) {
      const entry = chunks.get(id + ':0');
      if (!entry || !strip.includes(entry)) return false;
      const p = entry.tile.position;
      const row = (s - id * CHUNK_LENGTH) / TERRAIN_STEP;
      const start = Math.max(0, Math.floor(row - 1 / TERRAIN_STEP)) * stride;
      const end = Math.min(rows - 1, Math.ceil(row + 1 / TERRAIN_STEP)) * stride;
      for (let a = start; a < end; a += stride) {
        for (let k = a; k < a + stride - 3; k += 3) {
          if (Math.max(p[k + 3], p[k + stride + 3]) < eye.x - 1) continue;
          if (Math.min(p[k], p[k+stride]) > eye.x + 1) break;
          const next = k + stride;
          if (Math.max(p[k + 1], p[k + 4], p[next + 1], p[next + 4]) <= eye.y - 1) continue;
          // Match the diagonal in buildTerrain, including sheared rows on turns.
          if (!clearsEye(p, k, k + 3, next, eye) || !clearsEye(p, next + 3, next, k + 3, eye)) return false;
        }
      }
    }
    return true;
  }
  function update(chunks, camera, width, height) {
    strip.length = 0;
    const q = camera.projectionMatrix.elements;
    const dx = (1 + Math.abs(q[8])) / q[0], dy = (1 + Math.abs(q[9])) / q[5];
    if (camera.near > 0.3 || Math.hypot(1, dx, dy) > 1.8 ||
        Math.hypot(2 / (width * q[0]), 2 / (height * q[5])) > 0.003) return false;
    const eye = camera.position;
    // Require the entire cone of potentially blocked rays to stay inside
    // every row. A gap or an unloaded page ends the usable strip.
    const last = Math.floor((450 - eye.z) / CHUNK_LENGTH);
    pages: for (let id = Math.floor((-eye.z - 6) / CHUNK_LENGTH); id <= last; id++) {
      const entry = chunks.get(id + ':0');
      if (!entry || !entry.groundMesh.visible || !entry.chunk.visible) break;
      const p = entry.tile.position;
      for (let a = 0; a < p.length; a += stride) {
        const radius = Math.abs(eye.z - p[a + 2]) + clearance;
        if (eye.x - radius < p[a] || eye.x + radius > p[a + stride - 3]) break pages;
      }
      strip.push(entry);
    }
    if (!valid(chunks, eye)) {
      strip.length = 0;
      return false;
    }
    heights.fill(-1);
    for (const { tile } of strip) {
      const p = tile.position;
      for (let a = 0; a < p.length - stride; a += 3 * stride) {
        const d = eye.z - p[a + 2];
        if (d < 32 || d > 450) continue;
        const step = 2 * d / slices;
        let k = a;
        for (let i = 0; i < slices; i++) {
          const left = eye.x - d + step * i - clearance, right = left + step + 2 * clearance;
          while (k + 6 < a + stride && p[k + 3] < left) k += 3;
          let y = p[k + 1];
          for (let j = k; j + 3 < a + stride && p[j] < right; j += 3) y = Math.min(y, p[j + 4]);
          const h = Math.min(1, (y - eye.y - clearance) / d);
          if (h <= heights[i]) continue;
          // Bound the entire newly hidden slope interval, including
          // its most oblique corner. The first depth sample can come
          // from a different pixel. Stop well short of its 512 m limit.
          const sx = (Math.abs(2 * i + 1 - slices) + 1) / slices;
          const sy = Math.max(Math.abs(heights[i]), Math.abs(h));
          if ((d + 5) ** 2 * (1 + sx * sx + sy * sy) <= 455 ** 2) heights[i] = h;
        }
      }
    }
    for (let i = 0; i < slices; i++) {
      const x = i * 2 / slices - 1, next = (i + 1) * 2 / slices - 1;
      const y = Math.min(1, heights[i]), j = 4 * i;
      points.setXYZ(j, x, -1, -1);
      points.setXYZ(j + 1, next, -1, -1);
      points.setXYZ(j + 2, x, y, -1);
      points.setXYZ(j + 3, next, y, -1);
    }
    points.needsUpdate = true;
    mesh.position.copy(eye);
    mesh.scale.setScalar(depth);
    return true;
  }
  // The same connected strip must still cover the eye and every
  // foreground row used to reject lake samples during reprojection.
  function coversBank(eye) {
    return strip.length > 0 && (strip.at(-1).id + 1) * CHUNK_LENGTH + eye.z >= bankRange;
  }
  // A single horizontal cut is safe only below every forward slice.
  // Keep the upper half of the sky box and leave a 0.01 slope margin.
  function lowerLimit() {
    return Math.max(-1, Math.min(0, ...heights) - 0.01);
  }
  return { mesh, valid, update, coversBank, lowerLimit };
}

export function terrainScreen() {
  const skyline = new Float32Array(bins * 2);
  const banks = new Float32Array(bins * bankRange / bankStep);
  let x, y, z;
  function update(chunks, eye) {
    x = eye.x;
    y = eye.y;
    z = eye.z;
    skyline.fill(-Infinity);
    banks.fill(-Infinity);
    for (const { tile, band } of chunks.values()) {
      if (band !== 0) continue;
      const p = tile.position, stride = p.length / rows;
      // Decimating rows is safe. Never decimate vertices along a row,
      // since even a narrow notch can expose terrain behind it.
      for (let row = 0; row < rows - 1; row += 4) {
        const start = row * stride;
        const dz = p[start + 2] - z, d = Math.abs(dz);
        if (d < 24 || d > radius) continue;
        const side = dz > 0 ? bins : 0;
        const bank = dz < 0 && d <= bankRange ? (Math.ceil(d / bankStep) - 1) * bins : -1;
        const scale = slopeScale / d;
        const left = half + (p[start] - x) * scale;
        let bin = Math.max(0, Math.ceil(left));
        let low = Infinity;
        for (let k = start + 3; bin < bins && k < start + stride; k += 3) {
          const right = half + (p[k] - x) * scale;
          if (right > bin) {
            const height = (Math.min(p[k-2], p[k+1]) - y - 0.25) / d;
            low = Math.min(low, height);
            while (bin < bins && bin + 1 <= right) {
              skyline[side + bin] = Math.max(skyline[side + bin], low);
              if (bank >= 0) banks[bank + bin] = Math.max(banks[bank + bin], low);
              bin++;
              low = height;
            }
          }
        }
      }
    }
  }
  function hidden(box, water = false) {
    const { min, max } = box;
    const side = min.z > z ? bins : 0;
    const near = side ? min.z - z : z - max.z;
    if (water) {
      // Only forward lake rays inside the continuous terrain strip.
      if (side || near <= bankStep + 1 || min.x < x - near || max.x > x + near) return false;
    } else if (near <= radius) return false;
    const far = side ? max.z - z : z - min.z;
    const first = Math.floor(half + slopeScale * (min.x - x) / (min.x < x ? near : far));
    const last = Math.floor(half + slopeScale * (max.x - x) / (max.x > x ? near : far));
    if (first < 0 || last >= bins) return false;
    const top = (max.y - y) / (max.y > y ? near : far);
    if (water) {
      // A different bank can block each direction. Only use whole
      // 32 m intervals at least one metre ahead of the closest water.
      const steps = Math.floor(Math.min(near - 1, bankRange) / bankStep);
      for (let i = first; i <= last; i++) {
        let k = steps;
        while (k && top >= banks[(k - 1) * bins + i]) k--;
        if (!k) return false;
      }
    } else {
      for (let i = first; i <= last; i++) if (top >= skyline[side+i]) return false;
    }
    return true;
  }
  return { update, hidden };
}

// The far lake reads only screenUV.flipX() plus distortion and three
// filter taps. Nearby lake rays also use the wave normals, while nearby
// flowing water keeps the full mirror. Test every strip again before reusing a cropped capture.
export function lakeFootprint(scissor, approach) {
  const clip = new Matrix4(), frustum = new Frustum();
  const bounds = new Box3(), projected = new Box3();
  const area = new Box2(), identity = new Matrix4();
  const chunks = new WeakMap(), point = new Vector3();
  const prior = new Matrix4();
  const localDepth = TRACE_RADIUS + MOVING_TRACE_STEP + 2;
  let reach, eyeY, padX, padW, margin, xScale, wScale, distantOnly, nearest;
  // A strip can span hundreds of metres behind the driver while only
  // its remote tip is visible. Refine that case in six-triangle groups.
  // The indexed water strips are static and already in world space.
  function pieces(g) {
    let boxes = chunks.get(g);
    if (boxes) return boxes;
    boxes = [];
    const indices = g.index.array;
    for (let first = 0; first < indices.length; first += 18) {
      const box = new Box3(), flow = g.attributes.flow;
      let still = !!flow;
      for (let i = first; i < Math.min(indices.length, first + 18); i++) {
        if (still && (flow.getX(indices[i]) !== 0 || flow.getY(indices[i]) !== 0)) still = false;
        box.expandByPoint(point.fromBufferAttribute(g.attributes.position, indices[i]));
      }
      boxes.push({ box, still });
    }
    chunks.set(g, boxes);
    return boxes;
  }
  function include(box, still = false, screen = null) {
    projected.copy(box).expandByScalar(0.25);
    if (!frustum.intersectsBox(projected) || screen?.hidden(projected, true)) return true;
    const { min, max } = projected, m = clip.elements;
    const depth = m[3] * (m[3] > 0 ? min.x : max.x) + m[7] * (m[7] > 0 ? min.y : max.y)
      + m[11] * (m[11] > 0 ? min.z : max.z) + m[15];
    // The wave falloff in makeWater reaches zero at 360 m. View
    // depth bounds distance from below. Keep two metres of clearance.
    if (!(depth >= 362)) distantOnly = false;
    // Clip w is positive view depth. Keep 2 m beyond the traced
    // transition before relying on the screen-space fallback alone.
    if (depth >= localDepth) {
      nearest = Math.min(nearest, depth);
      bounds.union(projected.applyMatrix4(clip));
      return true;
    }
    if (!still || depth < 1 || !(reach <= 2)) return false;
    // P is the eye-to-water vector divided by view depth. Its length
    // cannot exceed the corner ray, and the strip bounds its vertical part.
    const y = Math.min(reach, Math.max(Math.abs(min.y - eyeY), Math.abs(max.y - eyeY)) / depth);
    // For a normal proportional to (s.x, 1, s.y), reflect P then flip Y.
    // Bound the resulting horizontal and vertical shifts separately.
    // The wave and ripple limits are checked against the shader in tests.
    const slope = 0.255, factor = 2 * slope / (1 + slope * slope);
    const horizontal = factor * (y + slope * reach);
    const vertical = factor * (reach + slope * y);
    const dx = xScale * horizontal + Math.abs(m[4]) * vertical + padX;
    const dw = wScale * horizontal + Math.abs(m[7]) * vertical + padW;
    if (!(dw < 0.99)) return false;
    projected.applyMatrix4(clip);
    // Keep the full height. For each horizontal extreme,
    // use the denominator that moves it farther out in the signed direction.
    const lo = min.x - dx, hi = max.x + dx;
    min.x = lo / (1 + Math.sign(lo) * dw) - margin;
    max.x = hi / (1 - Math.sign(hi) * dw) + margin;
    min.y = -1;
    max.y = 1;
    bounds.union(projected);
    return true;
  }
  return (camera, strips, material, lastProjection, lastView, screen) => {
    scissor?.makeEmpty();
    let matched = false;
    clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const p = camera.projectionMatrix.elements;
    if (!camera.isPerspectiveCamera || p[1] || p[3] || p[4] || p[7] ||
        p[11] !== -1 || p[12] || p[13] || p[15]) return null;
    reach = Math.hypot(1, (1.002 + Math.abs(p[8])) / p[0], (1.002 + Math.abs(p[9])) / p[5]);
    eyeY = camera.matrixWorld.elements[13];
    // Blur taps displace X by at most .071 * focal length in UV.
    // Only extend the fallback's .08 margin if that is insufficient.
    margin = 2 * Math.max(0, 0.071 * Math.abs(p[0]) + 0.005 - 0.08);
    const m = clip.elements;
    xScale = Math.hypot(m[0], m[8]);
    wScale = Math.hypot(m[3], m[11]);
    // mirrorProjection transforms a direction, so translation drops out.
    // Include the previous capture's rotation and jitter during reuse.
    const q = lastProjection ? prior.multiplyMatrices(lastProjection, lastView).elements : m;
    padX = 0.002 + reach * Math.hypot(m[0] - q[0], m[4] - q[4], m[8] - q[8]);
    padW = 0.002 + reach * Math.hypot(m[3] - q[3], m[7] - q[7], m[11] - q[11]);
    frustum.setFromProjectionMatrix(clip, camera.coordinateSystem, camera.reversedDepth);
    bounds.makeEmpty();
    distantOnly = true;
    nearest = Infinity;
    for (const mesh of strips.values()) {
      if (!mesh?.visible || mesh.material !== material || !camera.layers.test(mesh.layers)) continue;
      const geometry = mesh.geometry;
      if (!geometry.index || !mesh.matrixWorld.equals(identity)) return null;
      matched = true;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const box = geometry.boundingBox;
      // A bank can hide just one end of a long inlet. Test its pieces
      // separately even when the whole strip uses distant reflections.
      const bank = screen && camera.position.z - box.min.z > bankStep &&
        camera.position.z - box.max.z < bankRange;
      if (bank) {
        if (!frustum.intersectsBox(projected.copy(box).expandByScalar(0.25))) continue;
      } else if (include(box)) continue;
      for (const part of pieces(geometry)) if (!include(part.box, part.still, bank ? screen : null)) return null;
    }
    // An empty box proves that the sphere test admitted a strip with
    // no visible water. Null still requests the full mirror when uncertain.
    if (bounds.isEmpty()) return matched ? area.makeEmpty() : null;
    // A flowing strip can require the entire mirror as soon as it
    // enters the local trace range. Allow two captures to prepare the
    // missing scenery at roughly 8 m of travel per capture.
    if (approach) approach.step = nearest < localDepth + 8 ? 2 : nearest < localDepth + 16 ? 1 : 0;
    if (scissor && distantOnly) {
      // With no fine ripples or current slopes the two long waves
      // contribute at most (.081, .089) * 1.33 * .28. Distortion and
      // the outer filter tap then move UV by at most (.011, .018).
      // Leave room for edge clamping and bilinear filtering too.
      scissor.min.set(Math.max(0, 0.48 - bounds.max.x * 0.5), Math.max(0, 0.47 - bounds.max.y * 0.5));
      scissor.max.set(Math.min(1, 0.52 - bounds.min.x * 0.5), Math.min(1, 0.53 - bounds.min.y * 0.5));
    }
    // Both axes flip from NDC to mirror texture coordinates. Include
    // the largest ripple, current and filter spread, even in shallow water.
    // With current c in [0,1], each disturbance component is bounded
    // by .278(1 - .78c) + 1.26(.28 + .04)c. At most .465 before
    // distortion (.105, .17) and the outer tap (.0072, .012).
    area.min.set(Math.max(0, 0.42 - bounds.max.x * 0.5), Math.max(0, 0.37 - bounds.max.y * 0.5));
    area.max.set(Math.min(1, 0.58 - bounds.min.x * 0.5), Math.min(1, 0.63 - bounds.min.y * 0.5));
    return area;
  };
}

function lakeRect(rect, region, width, height) {
  const x = Math.max(0, Math.floor(region.min.x * width) - 1);
  const y = Math.max(0, Math.floor(region.min.y * height) - 1);
  const right = Math.min(width, Math.ceil(region.max.x * width) + 1);
  const bottom = Math.min(height, Math.ceil(region.max.y * height) + 1);
  rect.set(x, y, right - x, bottom - y);
}

function cropLakeProjection(matrix, target, rect) {
  const { x, y, width: w, height: h } = rect;
  const { width, height } = target;
  const m = matrix.elements;
  for (let i = 0; i < 16; i += 4) {
    m[i] = (m[i] * width + m[i+3] * (width - 2*x - w)) / w;
    m[i+1] = (m[i+1] * height + m[i+3] * (2*y + h - height)) / h;
  }
}

// Three resets the viewport on setSize and then builds the oblique
// clip plane. Apply the crop after each step. The same pixel centres
// map to the same world rays, and the depth and w rows stay intact.
export function captureLake(mirror, frame, capture, region, scissor, widen = 0) {
  const { scene, camera } = frame;
  const virtual = mirror.getVirtualCamera(camera);
  const target = mirror.getRenderTarget(virtual);
  const resize = target.setSize, before = scene.onBeforeRender;
  const pipeline = (scissor || widen) && frame.renderer?.drawingPipeline;
  const begin = pipeline?.begin;
  let cull;
  target.setSize = function (width, height, depth) {
    resize.call(this, width, height, depth);
    lakeRect(this.viewport, region, width, height);
    if (scissor) {
      lakeRect(this.scissor, scissor, width, height);
      this.scissorTest = true;
    }
  };
  scene.onBeforeRender = function (renderer, world, eye, output) {
    before.call(this, renderer, world, eye, output);
    if (eye !== virtual || output !== target) return;
    // Distant water samples a smaller rectangle than the stable viewport.
    // Near the bank, widen the CPU frustum briefly to prepare objects
    // before the next full reflection. Three builds it in begin(). Keep
    // the raster projection and viewport unchanged in both cases.
    if (begin) {
      cull = eye.projectionMatrix.clone();
      const rect = scissor ? target.scissor : target.viewport.clone().lerp(
        target.viewport.clone().set(0, 0, target.width, target.height), widen);
      cropLakeProjection(cull, target, rect);
      pipeline.begin = function (camera, context) {
        if (camera !== virtual) return begin.call(this, camera, context);
        const original = camera.projectionMatrix;
        camera.projectionMatrix = cull;
        try {
          return begin.call(this, camera, context);
        } finally {
          camera.projectionMatrix = original;
        }
      };
    }
    cropLakeProjection(eye.projectionMatrix, target, target.viewport);
  };
  try {
    return capture(frame);
  } finally {
    if (cull) pipeline.begin = begin;
    scene.onBeforeRender = before;
    target.setSize = resize;
    if (scissor) {
      target.scissorTest = false;
      target.scissor.set(0, 0, target.width, target.height);
    }
  }
}

// A terrain tile is much wider than it is long. Its bounding sphere
// often intersects the view even when most columns are behind the eye.
// Keep the simulation's row order and group just the draw indices by
// column. A single range spans all potentially visible groups.
export function limitTerrainDraw(mesh, tile, landscape) {
  const width = tile.position.length / (rows * 3);
  const step = 12, blocks = [];
  const indices = new Uint16Array(tile.index.length);
  const point = new Vector3();
  let cursor = 0;
  for (let x = 0; x < width - 1; x += step) {
    const end = Math.min(width - 1, x + step);
    const box = new Box3(), start = cursor;
    for (let y = 0; y < rows; y++) {
      for (let i = x; i <= end; i++) {
        box.expandByPoint(point.fromArray(tile.position, 3 * (y * width + i)));
      }
      if (y === rows - 1) break;
      const offset = 6 * (y * (width - 1) + x);
      const count = 6 * (end - x);
      indices.set(tile.index.subarray(offset, offset + count), cursor);
      cursor += count;
    }
    blocks.push({ start, end: cursor, box: box.expandByScalar(0.5) });
  }
  mesh.geometry.setIndex(new BufferAttribute(indices, 1));
  const clip = new Matrix4(), frustum = new Frustum();
  mesh.onBeforeRender = function (renderer, scene, camera) {
    clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(this.matrixWorld);
    frustum.setFromProjectionMatrix(clip, camera.coordinateSystem, camera.reversedDepth);
    // A reflected eye can see over a bank that hides the same strip
    // from the car. Only use this frame's skyline for the driving eye.
    const screen = landscape?.camera === camera && landscape.terrainScreen;
    const outside = ({ box }) => !frustum.intersectsBox(box) ||
      (screen && (screen.hidden(box) || screen.hidden(box, true)));
    let first = 0, last = blocks.length - 1;
    while (first <= last && outside(blocks[first])) first++;
    while (last > first && outside(blocks[last])) last--;
    const start = first <= last ? blocks[first].start : 0;
    this.geometry.setDrawRange(start, first <= last ? blocks[last].end - start : 0);
  };
  // The reflection cube borrows this geometry with a different camera.
  mesh.onAfterRender = function () { this.geometry.setDrawRange(0, Infinity); };
}
