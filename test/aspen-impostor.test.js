import assert from 'node:assert/strict';
import test from 'node:test';
import { Color, InstancedMesh, Matrix4, MeshBasicMaterial, PerspectiveCamera, Texture } from 'three/webgpu';
import { uniform } from 'three/tsl';
import { makeAspenImpostor, useAspenImpostor } from '../src/aspen-impostor.js';
import { deciduousTree } from '../src/forest.js';

test('aspen proxy preserves tree bounds and emitters and switches only at intermediate screen sizes', () => {
  const source = deciduousTree('aspen'), camera = new PerspectiveCamera();
  const proxy = makeAspenImpostor(source, new Texture(), new Texture(), new Color(), uniform(0));
  assert.equal(proxy.geometry.index.count, 6);
  assert.deepEqual(proxy.geometry.boundingSphere, source.boundingSphere);
  assert.equal(proxy.geometry.userData.crownCenters, source.userData.crownCenters);

  const batch = new InstancedMesh(source, new MeshBasicMaterial(), 2);
  batch.setMatrixAt(0, new Matrix4().makeTranslation(0, 0, -90));
  batch.setMatrixAt(1, new Matrix4().makeScale(1.5, 2, 1.5).setPosition(0, 0, -330));
  const eligible = (z, focal, active = false) => {
    camera.position.z = z;
    return useAspenImpostor(batch, camera, focal, active);
  };
  assert.equal(eligible(0, 520), false, 'one close tree keeps the whole batch geometric');
  assert.equal(eligible(120, 520), true);
  assert.equal(eligible(120, 1500), false, 'large projected crowns keep the mesh');
  assert.equal(eligible(120, 700), false);
  assert.equal(eligible(120, 700, true), true, 'a small camera motion should not toggle repeatedly');
  assert.equal(eligible(1500, 520, true), false);
});
