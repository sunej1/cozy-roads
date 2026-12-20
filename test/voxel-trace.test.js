import assert from 'node:assert/strict';
import test from 'node:test';
import { daylight } from '../src/climate.js';
import { bakeSunBounds, bakeVoxels, solidOpacityBytes, sunCeiling } from '../src/voxel-trace.js';

test('sun bounds include filtered edge texels in all four directions without touching radiance mips', () => {
  const offset = (x, y, z) => x + 127 * (y + 64 * z);
  const cells = [[0, 0, 0], [63, 63, 63], [0, 63, 7], [40, 12, 38], [63, 4, 1], [31, 32, 34]];
  const solids = solidOpacityBytes();
  const base = bakeVoxels(new Float32Array());
  for (const [i, cell] of cells.entries()) {
    const p = offset(...cell);
    if (i % 2) solids[p] = 1;
    else base[4*p+3] = 1;
  }
  assert.equal(bakeSunBounds(base, solids, [0,1,0]), null);
  for (const { direction } of Object.values(daylight)) {
    const packed = base.slice();
    const sun = bakeSunBounds(packed, solids, direction.map(x => x / Math.hypot(...direction)));
    const axis = Math.abs(sun[0]) > Math.abs(sun[2]) ? 0 : 2;
    const sign = Math.sign(sun[axis]);
    // Sample all eight corners just inside the trilinear support,
    // projecting from a point 12 metres back along the same ray.
    for (const cell of cells) {
      for (let corner = 0; corner < 8; corner++) {
        const p = cell.map((n,i) => 2*n - 63 + ((corner >> i) & 1 ? 1.999 : -1.999));
        if (p.some(x => Math.abs(x) > 64)) continue;
        const origin = p.map((x,i) => x - 12*sun[i]);
        const atPlane = i => Math.floor(origin[i] - origin[axis] * sun[i] / sun[axis] + 128);
        const u = atPlane(2-axis), v = atPlane(1);
        const k = 4 * offset(65 + u%32, 32 + v%32, 8*Math.floor(v/32) + Math.floor(u/32));
        assert.ok(sign*p[axis] <= packed[k]*2 - 63);
        assert.ok(sign*p[axis] >= 63 - packed[k+1]*2);
      }
    }
    for (let size = 64; size; size >>= 1) {
      for (let z = 0; z < size; z++) {
        for (let y = 0; y < size; y++) {
          const i = 4 * offset(128 - size*2, y, z);
          assert.deepEqual(packed.subarray(i, i+size*4), base.subarray(i, i+size*4));
        }
      }
    }
  }
});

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

test('clipped columns retain the full face across split rows on each dominant axis', () => {
  // A tilted square spans six columns and six rows. Every other row
  // straddles two height cells, dividing its coverage equally.
  for (const axis of [0, 1, 2]) {
    const point = (x, z) => {
      const p = [x, 0.5 + z * 0.5, z];
      return [...p.slice(axis), ...p.slice(0, axis)];
    };
    const a = point(-6, -6), b = point(6, -6), c = point(6, 6), d = point(-6, 6);
    const triangles = new Float32Array([...a, ...b, ...c, 4,0,0, ...a, ...c, ...d, 4,0,0]);
    const solids = solidOpacityBytes();
    const grid = bakeVoxels(triangles, undefined, { solids, porousStart: 0 });
    const strides = [1, 127, 127 * 64];
    for (let x = -3; x < 3; x++) {
      for (let z = -3; z < 3; z++) {
        const split = z % 2 !== 0;
        const alpha = Math.round(255 * (1 - Math.exp(-Math.sqrt(1.25) * (split ? 0.25 : 0.5))));
        for (let y = -2; y < 2; y++) {
          const cell = [x, y, z];
          const index = strides.reduce((sum, stride, i) => sum + stride * (32 + cell[(i + axis) % 3]), 0);
          const expected = Math.abs(2*y - z) <= 1 ? alpha : 0;
          assert.equal(solids[index], expected);
          assert.equal(grid[4*index], expected);
          assert.equal(grid[4*index+3], expected);
        }
      }
    }
  }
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
