import test from 'node:test';
import assert from 'node:assert/strict';
import { BoxGeometry, Group, InstancedMesh, Matrix4, Vector3 } from 'three/webgpu';
import { CASTER_LAYER, updateTreeCasters } from '../src/tree-casters.js';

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
