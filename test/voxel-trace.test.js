import assert from 'node:assert/strict';
import test from 'node:test';
import { bakeVoxels, solidOpacityBytes, sunCeiling } from '../src/voxel-trace.js';

test('sun ceiling covers both opacity fields and the filter footprint across fresh bakes', () => {
  const packed = bakeVoxels(new Float32Array()), solids = solidOpacityBytes();
  const offset = (x, y, z) => x + 127 * (y + 64 * z);
  packed[offset(65, 31, 17) * 4 + 3] = 255; // Coarser mip, outside the base cube.
  assert.equal(sunCeiling(packed, solids), -64);
  packed[offset(63, 30, 63) * 4 + 3] = 1;
  assert.equal(sunCeiling(packed, solids), -0.98);
  solids[offset(0, 63, 0)] = 1;
  assert.ok(sunCeiling(packed, solids) > 64);
  bakeVoxels(new Float32Array(), packed, { solids });
  assert.equal(sunCeiling(packed, solids), -64);
});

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

test('voxel edge cells mix clipped and contained faces by their in-bounds area', () => {
  // The outer wall cuts one square metre off the red triangle. The blue
  // triangle sits entirely inside the cell and contributes one square metre.
  for (const sign of [-1, 1]) {
    const point = (x, z) => [sign * (62 + x), 0, z];
    const faces = new Float32Array([
      ...point(0, 0), ...point(4, 0), ...point(0, 2), 4, 0, 0,
      ...point(0.125, 0.125), ...point(1.375, 0.125), ...point(0.125, 1.725), 0, 0, 4,
    ]);
    const p = 4 * ((sign > 0 ? 63 : 0) + 127 * (32 + 64 * 32));
    assert.deepEqual([...bakeVoxels(faces).slice(p, p+4)], [191, 0, 64, 255]);
  }
});

const centre = 4 * (32 + 127 * (32 + 64 * 32));
const patch = (side, r, b) => [0, 0, 0, side, 0, 0, 0, 0, side, r, 0, b];

test('voxel color follows clipped surface area regardless of tessellation and insertion order', () => {
  // A triangle extending into the next cells covers this one completely.
  // 512 blue chips together cover one quarter as much area as the red patch.
  const large = patch(4, 3, 0);
  const chips = Array.from({ length: 512 }, () => patch(1/16, 0, 3)).flat();
  for (const faces of [[...large, ...chips], [...chips, ...large]]) {
    const grid = bakeVoxels(new Float32Array(faces));
    // Total area in square metres is 4 red and 1 blue.
    assert.deepEqual([...grid.slice(centre, centre + 4)], [153, 0, 38, 255]);
  }
});

test('thin canopy opacity builds with area, premultiplies radiance and leaves solid overlaps opaque', () => {
  const leaf = patch(1, 4, 2);
  const grid = n => bakeVoxels(new Float32Array(Array(n).fill(leaf).flat()), undefined, { porousStart: 0 });
  for (const n of [1, 2, 12]) {
    const sample = grid(n);
    const a = Math.round(255 * (1 - Math.exp(-n / 16)));
    assert.deepEqual([...sample.slice(centre, centre + 4)], [a, 0, Math.round(a/2), a]);
  }
  const mixed = bakeVoxels(new Float32Array([...leaf, ...leaf]), undefined, { porousStart: 1 });
  assert.equal(mixed[centre+3], 255);
});

test('a thin non-tree blocker retains only its own fractional area under a crown', () => {
  const solids = solidOpacityBytes();
  const patchA = patch(1, 1, 1);
  const triangles = new Float32Array([...patchA, ...patchA, ...patchA]);
  const grid = bakeVoxels(triangles, undefined, { solids, porousStart: 0, treeStart: 1 });
  assert.equal(solids[centre/4], Math.round(255 * (1 - Math.exp(-1 / 16))));
  assert.equal(grid[centre+3], Math.round(255 * (1 - Math.exp(-3 / 16))));
  bakeVoxels(triangles, grid, { solids, porousStart: 1, treeStart: 2 });
  assert.equal(solids[centre/4], 255);
});

test('a clear pane preserves sky reflection and compounds transmission until an opaque body fills the cell', () => {
  const face = patch(4, 0, 0);
  const grid = (count, glass) => bakeVoxels(new Float32Array(Array(count).fill(face).flat()), undefined, {
    panes: Array.from({ length: glass }, (_, face) => ({ face, opacity: 0, environment: [4,0,0] })),
  });
  for (const n of [1,2]) {
    const alpha = Math.round(255 * (1 - (12/13)**n));
    assert.deepEqual([...grid(n,n).slice(centre,centre+4)], [alpha,0,0,alpha]);
  }
  assert.equal(grid(2,1)[centre+3],255);
});
