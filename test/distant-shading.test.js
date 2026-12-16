import assert from 'node:assert/strict';
import test from 'node:test';
import { BoxGeometry, Frustum, InstancedMesh, Matrix4, PerspectiveCamera, Sphere, Vector3 } from 'three/webgpu';
import { makeHiddenFirTest, leadBackdrop, makeBackdropTest } from '../src/distant-shading.js';

test('fir batches retain every instance when a single tree or billboard can be seen', () => {
  const camera = new PerspectiveCamera(60, 1, 0.25, 16800);
  const view = new Frustum().setFromProjectionMatrix(camera.projectionMatrix);
  const geometry = new BoxGeometry(1, 1, 1);
  const trees = new InstancedMesh(geometry, undefined, 2);
  trees.setMatrixAt(0, new Matrix4().makeTranslation(-70, 0, -60));
  trees.setMatrixAt(1, new Matrix4().makeTranslation(40, 0, -60));
  trees.computeBoundingSphere();
  const proxy = { geometry: new BoxGeometry(), billboard: new Sphere(new Vector3(0, 4, 0), 7.08) };
  let blocked = false;
  const hidden = makeHiddenFirTest(view, { hidden: () => blocked }, proxy);
  assert.ok(hidden(trees));
  trees.geometry = proxy.geometry;
  assert.ok(!hidden(trees));
  blocked = true;
  assert.ok(hidden(trees));
  blocked = false;
  assert.ok(!hidden(trees));
  assert.equal(trees.count, 2);
  assert.equal(trees.instanceMatrix.array[28], 40);

  trees.geometry = geometry;
  assert.ok(hidden(trees));
  trees.matrixWorld.makeTranslation(-40, 0, 0);
  assert.ok(!hidden(trees));
  trees.matrixWorld.identity();
  assert.ok(hidden(trees));
  trees.setMatrixAt(0, new Matrix4().makeTranslation(0, 0, -50));
  trees.instanceMatrix.needsUpdate = true;
  assert.ok(!hidden(trees));
  trees.count = 1;
  assert.ok(!hidden(trees));
});

function rig(aspect = 2205 / 1434) {
  const camera = new PerspectiveCamera(59, aspect, 0.25, 16800);
  const source = camera.clone();
  source.zoom = 1 / 1.12;
  source.updateProjectionMatrix();
  const clip = new Matrix4().copy(source.projectionMatrix);
  const fits = makeBackdropTest();
  return { camera, covered: () => fits(camera, source, clip, 1631, 1061) };
}

test('distant reuse checks the current rotation before the renderer updates camera matrices', () => {
  const { camera, covered } = rig();
  camera.rotation.y = 0.045;
  assert.ok(covered());
  camera.rotation.y = 0.06;
  assert.ok(!covered());
  camera.rotation.y = Math.PI;
  assert.ok(!covered());
});

test('the backdrop follows turns in whole texels and rejects a clipped reversal', () => {
  for (const side of [-1, 1]) {
    const camera = new PerspectiveCamera(59, 2205 / 1434, 0.25, 16800);
    const source = camera.clone(), fits = makeBackdropTest();
    source.zoom = 1 / 1.12;
    source.updateProjectionMatrix();
    const before = source.projectionMatrix.clone();
    leadBackdrop(source, 1631, side);
    const clip = source.projectionMatrix;
    const shift = (clip.elements[8] - before.elements[8]) * 1631 / 2;
    assert.ok(shift * side > 0 && Math.abs(shift - Math.round(shift)) < 1e-9);
    assert.equal(clip.elements[0], before.elements[0]);
    assert.equal(clip.elements[5], before.elements[5]);
    assert.deepEqual(source.projectionMatrixInverse, clip.clone().invert());
    assert.ok(fits(camera, source, clip, 1631, 1061));
    camera.rotation.y = -side * 0.06;
    assert.ok(fits(camera, source, clip, 1631, 1061));
    assert.ok(!fits(camera, source, before, 1631, 1061));
    camera.rotation.y = side * 0.03;
    assert.ok(!fits(camera, source, clip, 1631, 1061));
  }
});

test('a translated near ridge can leave the captured view before the sky', () => {
  const { camera, covered } = rig();
  camera.rotation.y = 0.052;
  assert.ok(covered());
  camera.position.x = -5;
  assert.ok(!covered());
  camera.position.x = 5;
  assert.ok(covered());
});

test('portrait framing and off-axis views spend a different amount of overscan', () => {
  const { camera, covered } = rig(9 / 16);
  camera.rotation.y = 0.026;
  assert.ok(covered());
  camera.position.x = -5;
  assert.ok(!covered());
  camera.position.x = 0;
  camera.rotation.y = 0;
  camera.setViewOffset(900, 1600, 80, 0, 900, 1600);
  assert.ok(!covered());
});
