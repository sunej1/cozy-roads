import assert from 'node:assert/strict';
import test from 'node:test';
import { packTraceBVH, shortRayRanges, SHORT_RAY_FLOATS } from '../src/software-trace.js';

for (const kind of ['vehicle', 'scenery']) test(kind + ' BVH has enclosing bounds and valid escape addresses', () => {
  // Interleave distant faces and coincident centroids to exercise both splits.
  const source = new Float32Array(47 * 12);
  for (let i = 0; i < 47; i++) {
    const x = i % 3 === 0 ? i : -2;
    source.set([x, 1, -7, x + 3, 1, -7, x, 2, -6, i, 0.25, 2.5], i * 12);
  }
  const addresses = kind === 'scenery' ? new Uint32Array(47) : undefined;
  const tree = packTraceBVH(source, Infinity, addresses, kind === 'scenery');
  const seen = new Set();
  function visit(node, parent) {
    const escape = tree[4 * node + 3], count = tree[4 * node + 7];
    assert.ok(escape > node && escape <= tree.length / 4);
    for (let axis = 0; axis < 3; axis++) {
      const lo = tree[node * 4 + axis], hi = tree[node * 4 + 4 + axis];
      assert.ok(lo <= hi);
      if (parent !== null) {
        assert.ok(lo >= tree[parent * 4 + axis]);
        assert.ok(hi <= tree[parent * 4 + 4 + axis]);
      }
    }
    if (count === 0) {
      let next = node + 2, children = 0;
      while (next < escape) {
        next = visit(next, node);
        children++;
      }
      assert.equal(next, escape);
      assert.ok(children >= 2 && children <= 4);
    } else {
      assert.equal(escape, node + 2 + count * 3);
      for (let i = 0; i < count; i++) {
        const p = (node + 2 + 3 * i) * 4, id = tree[p + 3];
        assert.ok(!seen.has(id));
        seen.add(id);
        if (addresses) assert.equal(addresses[id], p);
        for (let axis = 0; axis < 3; axis++) {
          for (let corner = 0; corner < 3; corner++) {
            const v = tree[p + axis] + (corner ? tree[p + 4 * corner + axis] : 0);
            assert.equal(v, source[id * 12 + corner * 3 + axis]);
            assert.ok(v >= tree[node * 4 + axis] && v <= tree[node * 4 + 4 + axis]);
          }
        }
        assert.equal(tree[p + 7], 0.25);
        assert.equal(tree[p + 11], 2.5);
      }
    }
    return escape;
  }
  assert.equal(visit(0, null), tree.length / 4);
  assert.equal(seen.size, 47);
  assert.equal(packTraceBVH(new Float32Array()).length, 0);
});

test('overlapping boxes collapse to four ordered leaves with distinct material addresses', () => {
  const faces = new Float32Array(16 * 12);
  for (let i = 0; i < 16; i++) {
    faces.set([0, 0, 0, 1, 0, 0, 0, 1, 0, i, 1, 1], i * 12);
  }
  for (const scenery of [false, true]) {
    const addresses = new Uint32Array(16);
    const tree = packTraceBVH(faces, 8, addresses, scenery);
    assert.equal(tree.length, 5 * 8 + faces.length);
    let header = 8;
    for (let i = 0; i < 16; i++) {
      assert.equal(tree[header + 7], 4);
      assert.equal(addresses[i], header + 8 + (i % 4) * 12);
      assert.equal(tree[addresses[i] + 3], i < 8 ? i : -1 - i);
      if (i % 4 === 3) header = tree[header + 3] * 4;
    }
    assert.equal(header, tree.length);
  }
});

test('short ray intervals include both ends across cell boundaries and skip distant leaves', () => {
  // X spans metre boundaries. The 5 m segment around each midpoint
  // reaches into the next cell on either side. Include off-grid geometry.
  const faces = [], positions = [];
  for (let i = -267; i <= 267; i++) {
    const x = i * 0.25;
    positions.push(x);
    faces.push(x, -1, -1, x, 1, -1, x, 0, 1, 1, 1, 1);
  }
  const addresses = new Uint32Array(positions.length);
  const tree = packTraceBVH(new Float32Array(faces), Infinity, addresses, true);
  const ranges = new Float32Array(SHORT_RAY_FLOATS);
  shortRayRanges(tree, ranges);
  for (let x = 0; x < 128; x++) {
    const i = 2 * (x + 128 * 64);
    const start = ranges[i] * 4, stop = ranges[i+1] * 4;
    assert.ok(stop > start && stop - start < tree.length);
    assert.ok(tree[start + 7] > 0);
    for (let j = 0; j < positions.length; j++) {
      if (Math.abs(positions[j] - (x - 63.5)) > 3) continue;
      assert.ok(addresses[j] >= start + 8 && addresses[j] + 12 <= stop);
    }
    assert.equal(ranges[x*2+1], 0);
  }
});

test('short rays through a stacked column retain both high and low faces', () => {
  const faces = [];
  for (const y of [-61, -14, 9, 58]) {
    for (const x of [-56, 0, 56]) {
      faces.push(x, y, -1, x, y+1, -1, x, y, 1, 1, 1, 1);
    }
  }
  const addresses = new Uint32Array(faces.length / 12);
  const tree = packTraceBVH(new Float32Array(faces), Infinity, addresses, true);
  const ranges = new Float32Array(SHORT_RAY_FLOATS);
  shortRayRanges(tree, ranges);
  const cell = 2 * (64 + 128 * 64);
  for (const index of [1, 4, 7, 10]) {
    assert.ok(addresses[index] >= 4 * ranges[cell] + 8);
    assert.ok(addresses[index] + 12 <= 4 * ranges[cell+1]);
  }
});

test('a dense short ray keeps the full traversal budget', () => {
  const faces = new Float32Array(4096 * 12);
  for (let i = 0; i < faces.length; i += 12) {
    faces.set([-1, 0, -1, 1, 0, -1, 0, 0, 1, 1, 1, 1], i);
  }
  const tree = packTraceBVH(faces, Infinity, undefined, true);
  const ranges = new Float32Array(SHORT_RAY_FLOATS);
  shortRayRanges(tree, ranges);
  const i = 2 * (64 + 128 * 64);
  assert.equal(ranges[i], 0);
  assert.equal(ranges[i+1], tree.length / 4);
});

test('dense intervals end at the last column without spilling into the next row', () => {
  const faces = [];
  // A dense cluster at +X reaches the end of a row. The next row
  // starts with an isolated triangle in the last slice.
  for (let i = 0; i < 4096; i++) faces.push(61, -2, 62, 64, -2, 62, 62, -2, 63, 1, 1, 1);
  faces.push(-62, 6, 62, -61, 6, 62, -62, 6, 63, 1, 1, 1);
  const tree = packTraceBVH(new Float32Array(faces), Infinity, undefined, true);
  const ranges = new Float32Array(SHORT_RAY_FLOATS);
  shortRayRanges(tree, ranges);
  const dense = 2 * (127 + 128 * 126);
  assert.equal(ranges[dense], 0);
  assert.equal(ranges[dense+1], tree.length / 4);
  assert.ok(ranges[dense+2] > 0);
  assert.ok(ranges[dense+3] > ranges[dense+2]);
  assert.equal(ranges[dense+2*64+1], 0);
});

test('long vehicle panels split along their centres and visit the exterior first', () => {
  // Alternating near and far panels have identical X spans. Splitting
  // on the longest edge gives both children the full depth of the car.
  const depths = [2, 9, 3, 8, 4, 7, 5, 6];
  const panels = new Float32Array(depths.flatMap(z =>
    [-20, 0, z, 20, 0, z, 0, 1, z, z, 0, 0]));
  for (const sign of [1, -1]) {
    for (let i = 0; i < depths.length; i++) {
      for (const j of [2, 5, 8]) panels[i * 12 + j] = sign * depths[i];
    }
    const addresses = new Uint32Array(depths.length);
    const tree = packTraceBVH(panels, Infinity, addresses);
    const first = 8, second = tree[first + 3] * 4;
    assert.equal(tree[first + 7], 4);
    assert.equal(tree[second + 7], 4);
    const faces = node => Array.from({ length: 4 }, (_, i) => tree[node + 8 + 12*i + 3]).sort();
    assert.deepEqual(faces(first), [6, 7, 8, 9]);
    assert.deepEqual(faces(second), [2, 3, 4, 5]);
    depths.forEach((z, i) => assert.equal(tree[addresses[i] + 2], sign * z));
  }
});
