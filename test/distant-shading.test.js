import assert from 'node:assert/strict';
import test from 'node:test';
import { Matrix4, PerspectiveCamera } from 'three/webgpu';
import { leadBackdrop, makeBackdropTest } from '../src/distant-shading.js';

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
