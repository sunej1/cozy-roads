import assert from 'node:assert/strict';
import test from 'node:test';
import { InstancedMesh, Matrix4, MeshBasicMaterial, PerspectiveCamera, Texture } from 'three/webgpu';
import { uniform } from 'three/tsl';
import { makeTreeImpostor, selectTreeLOD } from '../src/tree-impostor.js';
import { deciduousTree } from '../src/forest.js';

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
