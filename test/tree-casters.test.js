import test from 'node:test';
import assert from 'node:assert/strict';
import { BoxGeometry, DirectionalLight, Group, InstancedMesh, Matrix4, PerspectiveCamera, Vector3 } from 'three/webgpu';
import { CASTER_LAYER, shadowReceivers, updateTreeCasters } from '../src/tree-casters.js';

const right = new Vector3(1, 0, 0), up = new Vector3(0, 1, 0);

test('trees outside the driver view can shade the road without submitting the entire forest', () => {
  const mesh = new InstancedMesh(new BoxGeometry(2, 6, 2).translate(0, 3, 0), undefined, 4);
  mesh.castShadow = true;
  new Group().add(mesh);
  const poses = [[0, 0, 90], [59, 0, 0], [-70, 0, 0], [0, -59, 0]];
  poses.forEach((p, i) => mesh.setMatrixAt(i, new Matrix4().makeTranslation(...p)));
  const before = mesh.instanceMatrix.array.slice();
  const cull = x => updateTreeCasters(mesh, new Vector3(x, 0, 0), right, up, 56);
  const subset = cull(0);
  assert.equal(subset.count, 3);
  assert.ok(subset.layers.isEnabled(CASTER_LAYER) && !subset.layers.isEnabled(0));
  assert.equal(subset.instanceMatrix.array[14], 90);
  assert.equal(cull(-120), subset);
  assert.equal(subset.count, 1);
  assert.equal(subset.instanceMatrix.array[12], -70);
  mesh.castShadow = false;
  cull(-120);
  assert.equal(subset.visible, false);
  assert.equal(mesh.count, poses.length);
  assert.deepEqual(mesh.instanceMatrix.array, before);
});

test('wind and scaled crowns are retained at the sun camera boundary', () => {
  const geometry = new BoxGeometry(2, 2, 2);
  geometry.userData.crownCenters = [];
  const mesh = new InstancedMesh(geometry, undefined, 1);
  mesh.castShadow = true;
  new Group().add(mesh);
  mesh.setMatrixAt(0, new Matrix4().makeScale(2, 2, 2).setPosition(61, 0, 0));
  assert.equal(updateTreeCasters(mesh, new Vector3(), right, up, 56).count, 1);
});

test('offscreen trees can reach the eye or the lake along the light ray', () => {
  const camera = new PerspectiveCamera(20, 1, 0.1, 500);
  camera.position.set(0, 5, 0);
  camera.lookAt(0, -15, -40);
  const light = new DirectionalLight();
  light.position.set(125, 0, 0);
  Object.assign(light.shadow.camera, { near: 10, far: 285 });
  const reaches = shadowReceivers(camera, light, right, 0);
  assert.ok(reaches(new Vector3(50, -15, -40), 2), 'sideways shadow enters view');
  assert.ok(reaches(new Vector3(50, 15, -40), 2), 'visible only through the lake');
  assert.ok(!reaches(new Vector3(-50, -15, -40), 2), 'shadow points away');
  assert.ok(!reaches(new Vector3(0, 0, 40), 2), 'behind both views');
  assert.ok(!reaches(new Vector3(125, -15, -40), 2), 'outside sun depth');
});

test('a shifted portrait view retains crowns at the filter edge after a turn', () => {
  const camera = new PerspectiveCamera(60, 0.5, 0.1, 500);
  camera.setViewOffset(500, 1000, 0.5, -0.5, 500, 1000);
  camera.rotation.y = -Math.PI / 2;
  const light = new DirectionalLight();
  light.position.set(0, 125, 0);
  Object.assign(light.shadow.camera, { near: 10, far: 285 });
  const reaches = shadowReceivers(camera, light, up, 0);
  const edge = 40 * Math.tan(Math.PI / 6) * camera.aspect;
  assert.ok(reaches(new Vector3(40, 15, edge + 2.5), 2));
  assert.ok(!reaches(new Vector3(40, 15, edge + 5), 2));
  assert.ok(!reaches(new Vector3(-40, 15, 0), 2));
});
