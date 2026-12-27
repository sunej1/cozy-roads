import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ConeGeometry, Scene, InstancedMesh, Matrix4, MeshBasicMaterial, PerspectiveCamera, Texture } from 'three/webgpu';
import { uniform } from 'three/tsl';
import { makeTreeImpostor, selectTreeLOD } from '../src/tree-impostor.js';
import { deciduousTree } from '../src/forest.js';
import { Treeline } from '../src/treeline.js';
import { createWorld } from '../src/world.js';

test('treeline detail changes match fresh planting and keep the same GPU buffers', () => {
  const raster = readFileSync(new URL('../assets/shuksan.u16', import.meta.url));
  const world = createWorld(275, new Uint16Array(raster.buffer, raster.byteOffset, raster.byteLength / 2));
  const camera = new PerspectiveCamera();
  const canopy = new ConeGeometry(3, 12), silhouette = new ConeGeometry(2, 10);
  const proxy = makeTreeImpostor('fir', canopy, { color: new Texture(), surface: new Texture() },
    new MeshBasicMaterial(), uniform(0), uniform(0));
  let lift = 0;
  const surface = (s, x) => lift + 80 + Math.sin(s + x);
  const trees = new Treeline(new Scene(), world, surface, silhouette, canopy, proxy);
  const car = { x: -500, s: 6638 };
  camera.position.set(car.x, 85, -car.s);
  trees.update(car, true, false, camera, 900);
  const { mesh } = trees.cells.get('-2:17');
  assert.ok(mesh.count > 0);
  const buffer = mesh.instanceMatrix;
  for (const close of [true, false, true]) {
    lift += 5;
    const version = buffer.version;
    trees.update(car, !close, false, camera, 900);
    const fresh = new Treeline(new Scene(), world, surface, silhouette, canopy, proxy);
    fresh.update(car, !close, false, camera, 900);
    const reference = fresh.cells.get('-2:17').mesh;
    assert.equal(trees.cells.get('-2:17').mesh.instanceMatrix, buffer);
    assert.ok(buffer.version > version);
    assert.deepEqual(buffer.array, reference.instanceMatrix.array);
    assert.deepEqual(mesh.instanceColor.array, reference.instanceColor.array);
    assert.deepEqual(mesh.boundingSphere, reference.boundingSphere);
    assert.deepEqual(mesh.boundingBox, reference.boundingBox);
    assert.equal(mesh.geometry, reference.geometry);
  }
});

test('tree impostors preserve emitters and bounds and use screen size with hysteresis', () => {
  const source = deciduousTree('aspen'), camera = new PerspectiveCamera();
  const material = new MeshBasicMaterial(), atlas = { color: new Texture(), surface: new Texture() };
  const proxy = makeTreeImpostor('aspen', source, atlas, material, uniform(0), uniform(0));
  assert.equal(proxy.geometry.index.count, 6);
  assert.deepEqual(proxy.geometry.boundingSphere, source.boundingSphere);
  assert.equal(proxy.geometry.userData.crownCenters, source.userData.crownCenters);

  const batch = new InstancedMesh(source, material, 2);
  batch.setMatrixAt(0, new Matrix4().makeTranslation(0, 0, -90));
  batch.setMatrixAt(1, new Matrix4().makeScale(1.5, 2, 1.5).setPosition(0, 0, -330));
  const eligible = (z, focal, active = false, tree = proxy) => {
    camera.position.z = z;
    batch.geometry = active ? tree.geometry : source;
    selectTreeLOD(batch, camera, focal, tree, source, true);
    if (batch.geometry === tree.geometry) {
      assert.ok(batch.renderOrder > 0 && batch.renderOrder < 1);
    } else {
      assert.equal(batch.renderOrder, 0);
    }
    return batch.material === tree.material;
  };
  assert.equal(eligible(0, 520), false, 'one close tree keeps the whole batch geometric');
  assert.equal(eligible(120, 520), true);
  assert.equal(eligible(120, 1500), false, 'large projected crowns keep the mesh');
  assert.equal(eligible(120, 700), false);
  assert.equal(eligible(120, 700, true), true, 'a small camera motion should not toggle repeatedly');
  assert.equal(eligible(1500, 520, true), true, 'broadleaves retain the cheap distant representation');
  const fir = makeTreeImpostor('fir', source, atlas, material, uniform(0), uniform(0));
  assert.equal(eligible(1500, 520, true, fir), false, 'tiny firs use their skyline silhouette');
});
