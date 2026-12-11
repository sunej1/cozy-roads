import assert from 'node:assert/strict';
import test from 'node:test';
import { bakeVoxels } from '../src/voxel-trace.js';

test('voxel tracing clips crossing triangles, filters premultiplied radiance and clears streamed geometry', () => {
  const triangles = new Float32Array([
    -100, 0, -100, 100, 0, -100, -100, 0, 100, 2, 1, 0,
    -100, 0, 100, 100, 0, -100, 100, 0, 100, 2, 1, 0,
    70, 0, -10, 80, 6, 10, 90, 20, 10, 0, 0, 4,
  ]);
  const packed = bakeVoxels(triangles);
  const texel = (x, y, z) => {
    const p = (x + 127 * (y + 64 * z)) * 4;
    return [...packed.subarray(p, p + 4)];
  };
  for (const x of [0, 8, 63]) {
    assert.deepEqual(texel(x, 32, 20), [128, 64, 0, 255]);
    assert.deepEqual(texel(x, 31, 20), [0, 0, 0, 0]);
  }
  // Only four of eight fine cells contain the wall. Preserve color ratios as opacity drops.
  assert.deepEqual(texel(64 + 4, 16, 10), [96, 48, 0, 191]);
  // A nearly vertical chip goes through the other dominant-axis raster path.
  bakeVoxels(new Float32Array([17, -5, -5, 17, 5, -5, 17, 0, 5, 0, 0, 3]), packed);
  assert.deepEqual(texel(40, 32, 32), [0, 0, 191, 255]);
  assert.deepEqual(texel(32, 40, 32), [0, 0, 0, 0]);
  bakeVoxels(new Float32Array(), packed);
  assert.equal(packed.some(Boolean), false);
});
