import assert from 'node:assert/strict';
import test from 'node:test';
import { BufferGeometry, Float32BufferAttribute, Triangle, Vector3 } from 'three/webgpu';
import { bareTree, deciduousTree } from '../src/forest.js';
import { fitLeafTriangle, treeTraceGeometry } from '../src/trace-tree.js';

test('fitted leaf faces preserve opaque triangles, discard holes and follow the covered area', () => {
  const tri = new Triangle(new Vector3(), new Vector3(1,0,0), new Vector3(0,1,0));
  const { a,b,c } = tri;
  assert.equal(fitLeafTriangle(a,b,c, () => 0), false);
  assert.equal(fitLeafTriangle(a,b,c, () => 1), true);
  assert.ok(Math.abs(tri.getArea() - 0.5) < 1e-6);
  assert.ok(tri.getMidpoint(new Vector3()).distanceTo(new Vector3(1/3,1/3,0)) < 1e-6);
  assert.equal(fitLeafTriangle(a,b,c, u => Number(u > 0.5)), true);
  assert.ok(Math.abs(tri.getArea() - 0.125) < 1e-6);
  assert.ok(tri.getMidpoint(new Vector3()).distanceTo(new Vector3(2/3,1/6,0)) < 1e-6);
});

test('winter meshes retain the same traced branches and culling bounds at both tree detail levels', () => {
  const material = { alphaTest: 0.4, map: { image: { width: 1, height: 1 } } };
  const trace = geometry => treeTraceGeometry({ geometry, material }, true, new Uint8Array([255, 255, 255, 255]));
  for (const species of ['aspen', 'oak', 'maple']) {
    for (const distant of [false, true]) {
      const full = deciduousTree(species, distant);
      const original = full.index.array.slice();
      const winter = bareTree(full);
      assert.equal(bareTree(full), winter);
      assert.ok(winter.index.count < full.index.count);
      assert.deepEqual(full.index.array, original);
      assert.deepEqual(winter.userData.crownCenters, full.userData.crownCenters);
      full.computeBoundingSphere();
      winter.computeBoundingSphere();
      assert.ok(winter.boundingSphere.equals(full.boundingSphere));
      const bare = trace(winter), leafy = trace(full);
      assert.ok(leafy.leaves.attributes.position.count > 0);
      assert.equal(bare.leaves.attributes.position.count, 0);
      assert.deepEqual(bare.branches.attributes.position.array, leafy.branches.attributes.position.array);
    }
  }
});

test('the leaf atlas controls foliage separately from bare branches', () => {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute([
    0,1,0, 1,1,0, 0,2,0, 0,2,0, 1,2,0, 0,3,0, 0,3,0, 1,3,0, 0,4,0,
  ], 3));
  geometry.setAttribute('uv', new Float32BufferAttribute([
    0.8,0, 0.9,0, 0.8,1, 0.1,0.2, 0.1,0.3, 0.2,0.2, 0.1,0.7, 0.1,0.8, 0.2,0.7,
  ], 2));
  const mesh = { geometry, material: { alphaTest: 0.4, map: { image: { width: 1, height: 2 } } } };
  const { branches, leaves } = treeTraceGeometry(mesh, true, new Uint8Array([0,0,0,255, 0,0,0,0]));
  assert.equal(branches.attributes.position.count, 3);
  assert.equal(leaves.attributes.position.count, 3);
  assert.equal(leaves.attributes.position.getY(0), 3);
});

test('foliage integrates only visible texture samples in linear light', () => {
  const spray = alpha => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3));
    geometry.setAttribute('uv', new Float32BufferAttribute([0,0.5, 2/3,0.5, 0,0.5], 2));
    const mesh = { geometry, material: { alphaTest: 0.4, map: { image: { width: 3, height: 1 } } } };
    return treeTraceGeometry(mesh, true, new Uint8Array([128,0,0,255, 0,0,255,alpha, 0,255,0,255])).leaves;
  };
  const solid = spray(255), cut = spray(101);
  const [r, g, b] = solid.userData.faceColors;
  assert.ok(Math.abs(r - 0.75 * 0.21586) < 1e-5);
  assert.equal(g, 0);
  assert.equal(b, 0.25);
  assert.ok(Math.abs(cut.userData.faceColors[0] - 0.21586) < 1e-5);
  assert.equal(cut.userData.faceColors[2], 0);
});

test('branch radiance comes from the bark scan selected by the species UV band', () => {
  const geometry = new BufferGeometry();
  const bands = [0.81, 1.81, 2.81];
  geometry.setAttribute('position', new Float32BufferAttribute(bands.flatMap(x =>
    [x,0,0, x+1,0,0, x,1,0]), 3));
  geometry.setAttribute('uv', new Float32BufferAttribute(bands.flatMap(x =>
    [x,0.1, x,0.1, x,0.1]), 2));
  const mesh = { geometry, material: { alphaTest: 0.4, map: { image: { width: 1, height: 1 } } } };
  const layer = rgb => ({ width: 1, height: 1, data: new Uint8Array([...rgb, 255]) });
  const bark = { maple: layer([255,0,0]), oak: layer([0,255,0]) };
  const { branches, leaves } = treeTraceGeometry(mesh, true, layer([0,0,255]).data, bark);
  assert.equal(leaves.attributes.position.count, 0);
  const colors = branches.userData.faceColors;
  assert.deepEqual([...colors.slice(0,2)], [0,0]);
  assert.ok(Math.abs(colors[2] - (0.83 + 0.45*0.2126)) < 1e-5);
  assert.deepEqual([...colors.slice(3)], [0,1,0, 1,0,0]);
});

test('fir snow uses the needle normals of surviving faces after cutout fitting', () => {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute([
    0,0,0, 1,0,0, 0,1,0, 0,1,0, 1,1,0, 0,2,0,
  ], 3));
  geometry.setAttribute('normal', new Float32BufferAttribute([
    0,-1,0, 0,-1,0, 0,-1,0, 1,0,0, 0,1,0, -1,0,0,
  ], 3));
  geometry.setAttribute('uv', new Float32BufferAttribute([
    0.1,0.2, 0.1,0.3, 0.2,0.2, 0.1,0.7, 0.1,0.8, 0.2,0.7,
  ], 2));
  const mesh = { geometry, material: { alphaTest: 0.23, map: { image: { width: 1, height: 2 } } } };
  const { leaves } = treeTraceGeometry(mesh, false, new Uint8Array([0,255,0,255, 0,0,0,0]));
  assert.deepEqual([...leaves.userData.faceColors], [0,1,0]);
  assert.deepEqual([...leaves.userData.needleNormals], [0,1,0]);
});
