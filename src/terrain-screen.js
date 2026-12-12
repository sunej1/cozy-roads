import { Box3, BufferAttribute, Frustum, Matrix4, Vector3 } from 'three/webgpu';
// A terrain row is an unbroken line of edges in the indexed ground.
// For every horizontal direction interval, store a lower bound on the
// elevation of the highest intervening row. A peak, or even a single
// uncovered direction, keeps the entire far mesh visible.
import { CHUNK_LENGTH } from './route.js';
import { TERRAIN_STEP } from './terrain.js';

const bins = 512, radius = 768, half = bins / 2;
const slopeScale = half / 3;
const rows = CHUNK_LENGTH / TERRAIN_STEP + 1;

export function terrainScreen() {
  const skyline = new Float32Array(bins * 2);
  let x, y, z;
  function update(chunks, eye) {
    x = eye.x;
    y = eye.y;
    z = eye.z;
    skyline.fill(-Infinity);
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
              bin++;
              low = height;
            }
          }
        }
      }
    }
  }
  function hidden(box) {
    const { min, max } = box;
    const side = min.z > z ? bins : 0;
    const near = side ? min.z - z : z - max.z;
    if (near <= radius) return false;
    const far = side ? max.z - z : z - min.z;
    const first = Math.floor(half + slopeScale * (min.x - x) / (min.x < x ? near : far));
    const last = Math.floor(half + slopeScale * (max.x - x) / (max.x > x ? near : far));
    if (first < 0 || last >= bins) return false;
    const top = (max.y - y) / (max.y > y ? near : far);
    for (let i = first; i <= last; i++) if (top >= skyline[side+i]) return false;
    return true;
  }
  return { update, hidden };
}

// A terrain tile is much wider than it is long. Its bounding sphere
// often intersects the view even when most columns are behind the eye.
// Keep the simulation's row order and group just the draw indices by
// column. A single range spans all potentially visible groups.
export function limitTerrainDraw(mesh, tile) {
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
    let first = 0, last = blocks.length - 1;
    while (first <= last && !frustum.intersectsBox(blocks[first].box)) first++;
    while (last > first && !frustum.intersectsBox(blocks[last].box)) last--;
    const start = first <= last ? blocks[first].start : 0;
    this.geometry.setDrawRange(start, first <= last ? blocks[last].end - start : 0);
  };
  // The reflection cube borrows this geometry with a different camera.
  mesh.onAfterRender = function () { this.geometry.setDrawRange(0, Infinity); };
}
