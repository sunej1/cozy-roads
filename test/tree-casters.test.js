import test from 'node:test';
import assert from 'node:assert/strict';
import { StaticDrawUsage, BoxGeometry, Color, DirectionalLight, Frustum, Group, InstancedMesh, Matrix4, PerspectiveCamera, PlaneGeometry, Vector3 } from 'three/webgpu';
import { aspenMaterial } from '../src/forest.js';
import { CASTER_LAYER, makeCrownDepth, primeSolidShadow, primeTreeShadow, shadowReceivers, updateTreeCasters, visibleCrowns } from '../src/tree-casters.js';

const right = new Vector3(1, 0, 0), up = new Vector3(0, 1, 0);

test('woodland depth shares only the visible prefix and leaves the original colour pass intact', () => {
  const { update } = makeCrownDepth();
  const copy = new InstancedMesh(new BoxGeometry(), aspenMaterial, 4);
  copy.layers.set(5);
  const eye = new Vector3(10, 60, -200);
  for (const [i, dx] of [80, -64, 65, 0].entries()) {
    copy.setMatrixAt(i, new Matrix4().makeTranslation(eye.x + dx, 0, eye.z));
  }
  copy.count = 3;
  const record = { copy };
  update(record, new Vector3());
  assert.equal(record.depth, undefined);
  update(record, eye);
  const { depth } = record;
  assert.equal(depth.parent, copy);
  assert.equal(depth.instanceMatrix, copy.instanceMatrix);
  assert.equal(depth.count, 2);
  assert.equal(copy.count, 3);
  assert.equal(depth.layers.mask, copy.layers.mask);
  assert.ok(depth.renderOrder < copy.renderOrder);
  const material = depth.material;
  assert.equal(material.colorWrite, false);
  assert.equal(material.depthWrite, true);
  assert.equal(material.side, aspenMaterial.side);
  assert.equal(material.positionNode, aspenMaterial.positionNode);
  assert.equal(material.alphaTestNode, aspenMaterial.alphaTestNode);
  assert.ok(material.alphaTest > aspenMaterial.alphaTest);
  assert.ok(material.polygonOffset && material.polygonOffsetUnits > 0 && material.polygonOffsetFactor > 0);
  update(record, null);
  assert.equal(depth.visible, false);
  copy.geometry = new BoxGeometry(2, 2, 2);
  copy.count = 4;
  update(record, eye);
  assert.equal(record.depth, depth);
  assert.equal(depth.visible, true);
  assert.equal(depth.geometry, copy.geometry);
  assert.equal(depth.count, 4);
  update(record, new Vector3());
  assert.equal(depth.visible, false);
  let releases = 0;
  copy.instanceMatrix.addEventListener('dispose', () => releases++);
  copy.dispose();
  assert.equal(depth.parent, null);
  assert.equal(releases, 1);
});

test('a cancelled preview retries the hidden crown draw before the first woodland', () => {
  const { warm, update } = makeCrownDepth();
  const scene = new Group(), camera = new PerspectiveCamera();
  camera.position.set(7, 12, 18);
  camera.lookAt(17, 3, 9);
  const batch = new InstancedMesh(new BoxGeometry(), aspenMaterial, 1);
  const chunks = [{ broadleaves: [new InstancedMesh(new PlaneGeometry(), aspenMaterial, 1)] }];
  assert.equal(warm(chunks, scene, camera, 1), undefined);
  chunks.push({ broadleaves: [batch] });
  const cancel = warm(chunks, scene, camera, 1);
  const [primer] = scene.children;
  assert.equal(primer.frustumCulled, false);
  assert.equal(primer.layers.mask, 2);
  assert.equal(primer.count, 1);
  assert.ok(camera.worldToLocal(primer.position.clone()).z > 190);
  cancel(false);
  assert.equal(scene.children.length, 0);
  const finish = warm(chunks, scene, camera, 1);
  assert.equal(scene.children[0], primer);
  finish(true);
  assert.equal(scene.children.length, 0);
  assert.equal(warm(chunks, scene, camera, 1), undefined);
  const record = { copy: batch };
  update(record, camera.position);
  assert.equal(record.depth.material, primer.material);
});

test('the driving view packs only visible crowns without changing the source forest', () => {
  const mesh = new InstancedMesh(new BoxGeometry(1, 1, 1), undefined, 4);
  new Group().add(mesh);
  // The second tree touches the left edge only at full sway.
  for (const [i, x] of [-25, -12.5, 0, 25].entries()) {
    mesh.setMatrixAt(i, new Matrix4().makeTranslation(x, 0, -10));
    mesh.setColorAt(i, new Color(i, 1, 1));
  }
  const camera = new PerspectiveCamera(90, 1, 0.25, 60);
  const cull = x => {
    camera.position.x = x;
    camera.updateMatrixWorld();
    const clip = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    return visibleCrowns(mesh, new Frustum().setFromProjectionMatrix(clip), 5);
  };
  const before = mesh.instanceMatrix.array.slice();
  const { copy } = cull(0);
  assert.equal(copy.count, 2);
  assert.equal(copy.instanceMatrix.array[12], -12.5);
  assert.equal(copy.instanceColor.getX(0), 1);
  assert.equal(copy.instanceColor.getX(1), 2);
  assert.ok(copy.layers.isEnabled(5) && !copy.layers.isEnabled(0));
  const version = copy.instanceMatrix.version;
  const record = cull(0);
  makeCrownDepth().update(record, camera.position);
  assert.equal(record.depth.visible, true);
  assert.equal(cull(0).copy, copy);
  assert.equal(record.depth.visible, false);
  assert.equal(copy.instanceMatrix.version, version);
  cull(25);
  assert.equal(copy.count, 1);
  assert.equal(copy.instanceMatrix.array[12], 25);
  assert.equal(copy.instanceColor.getX(0), 3);
  assert.equal(mesh.count, 4);
  assert.deepEqual(mesh.instanceMatrix.array, before);
  assert.equal(mesh.instanceColor.getX(0), 0);
  mesh.geometry = new PlaneGeometry();
  assert.equal(cull(0), undefined);
});

test('driving crowns upload the changed transform and tint slots across skipped draws', () => {
  const mesh = new InstancedMesh(new BoxGeometry(), undefined, 6);
  new Group().add(mesh);
  for (let i = 0; i < mesh.count; i++) {
    mesh.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 0));
    mesh.setColorAt(i, new Color(i, 1, 1));
  }
  const show = (...indices) => visibleCrowns(mesh, {
    intersectsObject: () => true,
    intersectsSphere: sphere => indices.includes(sphere.center.x),
  }, 5).copy;
  const copy = show(0, 1, 2, 4);
  const { instanceMatrix, instanceColor } = copy;
  const ranges = (start, count) => {
    assert.deepEqual(instanceMatrix.updateRanges, [{ start: start * 16, count: count * 16 }]);
    assert.deepEqual(instanceColor.updateRanges, [{ start: start * 3, count: count * 3 }]);
  };
  ranges(0, 4);
  instanceMatrix.clearUpdateRanges();
  instanceColor.clearUpdateRanges();
  show(0, 1, 2, 5);
  ranges(3, 1);
  // No upload yet. The last slot disappears and then comes back unchanged.
  show(0, 2);
  ranges(1, 3);
  show(0, 2, 3, 5);
  ranges(1, 3);
  for (const [slot, id] of [0, 2, 3, 5].entries()) {
    assert.equal(instanceMatrix.array[slot * 16 + 12], id);
    assert.equal(instanceColor.getX(slot), id);
  }
});

test('driving crowns refresh bounds on mesh and transform changes', () => {
  const mesh = new InstancedMesh(new BoxGeometry(), undefined, 1);
  new Group().add(mesh);
  mesh.setMatrixAt(0, new Matrix4().makeTranslation(5, 0, 0));
  mesh.setColorAt(0, new Color(1, 0, 0));
  const view = { intersectsObject: () => true, intersectsSphere: s => s.center.x <= s.radius };
  const { copy } = visibleCrowns(mesh, view, 5);
  assert.equal(copy.count, 0);
  mesh.geometry = new BoxGeometry(12, 1, 1);
  visibleCrowns(mesh, view, 5);
  assert.equal(copy.count, 1);
  mesh.setMatrixAt(0, new Matrix4().makeTranslation(10, 0, 0));
  mesh.instanceMatrix.needsUpdate = true;
  visibleCrowns(mesh, view, 5);
  assert.equal(copy.count, 0);
  mesh.setMatrixAt(0, new Matrix4().makeTranslation(3, 0, 0));
  mesh.instanceMatrix.needsUpdate = true;
  visibleCrowns(mesh, view, 5);
  assert.equal(copy.count, 1);
  assert.equal(copy.instanceMatrix.array[12], 3);
  mesh.setColorAt(0, new Color(0, 1, 0));
  mesh.instanceColor.needsUpdate = true;
  visibleCrowns(mesh, view, 5);
  assert.equal(copy.instanceColor.getY(0), 1);
});

test('the first canopy pass primes a clipped shadow caster once and keeps its pipeline alive', () => {
  const light = new DirectionalLight();
  Object.assign(light.shadow.camera, { left: -56, right: 56, top: 56, bottom: -56, near: 10, far: 285 });
  light.shadow.camera.updateProjectionMatrix();
  const tree = new InstancedMesh(new BoxGeometry(8, 24, 8), undefined, 1);
  primeTreeShadow(light, tree.geometry, tree.material);
  const [batch] = light.target.children;
  assert.equal(batch.geometry, tree.geometry);
  assert.equal(batch.material, tree.material);
  assert.equal(batch.count, 1);
  assert.equal(batch.layers.mask, 1 << CASTER_LAYER);
  assert.ok(batch.castShadow && batch.visible && !batch.frustumCulled);
  light.target.position.set(234, 88, -640);
  light.target.updateMatrixWorld();
  for (const y of [0.05, 0.7, 8]) {
    light.position.set(1, y, -1).setLength(125).add(light.target.position);
    light.updateMatrixWorld();
    light.shadow.updateMatrices(light);
    assert.equal(light.shadow.getFrustum().intersectsObject(batch), false);
  }
  batch.addEventListener('dispose', () => assert.fail('premature pipeline release'));
  batch.onAfterShadow();
  assert.equal(batch.visible, false);
  assert.equal(batch.parent, light.target);
});

test('untinted boulders warm only on the first solid shadow pass', () => {
  const light = new DirectionalLight(), solid = light.shadow.clone();
  const eye = new PerspectiveCamera();
  eye.layers.enable(1);
  eye.layers.enable(2);
  const stone = new InstancedMesh(new BoxGeometry(), undefined, 1);
  primeSolidShadow(light, solid, stone.geometry, stone.material);
  const [batch] = light.target.children;
  assert.equal(batch.instanceColor, null);
  assert.equal(batch.geometry, stone.geometry);
  assert.equal(batch.material, stone.material);
  assert.ok(batch.visible && batch.castShadow && !batch.frustumCulled);
  assert.ok(solid.camera.layers.test(batch.layers));
  assert.ok(!eye.layers.test(batch.layers) && !light.shadow.camera.layers.test(batch.layers));
  assert.ok(!batch.layers.isEnabled(CASTER_LAYER));
  batch.onAfterShadow();
  assert.ok(!batch.visible && batch.parent === light.target);
});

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

test('shadow batches keep unchanged transforms and merge edits across skipped draws', () => {
  const mesh = new InstancedMesh(new BoxGeometry(), undefined, 4);
  mesh.castShadow = true;
  new Group().add(mesh);
  const move = (i, x) => mesh.setMatrixAt(i, new Matrix4().makeTranslation(x, 0, 0));
  for (let i = 0; i < 4; i++) move(i, i + 1);
  const cull = () => updateTreeCasters(mesh, new Vector3(), right, up, 56);
  const batch = cull(), transforms = batch.instanceMatrix;
  assert.equal(transforms.usage, StaticDrawUsage);
  const initial = transforms.version;
  transforms.clearUpdateRanges();
  cull();
  mesh.count = 2;
  assert.equal(cull().count, 2);
  mesh.count = 4;
  assert.equal(cull().count, 4);
  assert.equal(transforms.version, initial);
  move(3, 9);
  cull();
  assert.deepEqual(transforms.updateRanges, [{ start: 48, count: 16 }]);
  mesh.count = 2;
  move(1, 5);
  cull();
  assert.deepEqual(transforms.updateRanges, [{ start: 16, count: 48 }]);
  assert.equal(transforms.version, initial + 2);
  mesh.count = 4;
  cull();
  assert.deepEqual(transforms.array, mesh.instanceMatrix.array);
  transforms.clearUpdateRanges();
  move(1, 80);
  assert.equal(cull().count, 3);
  assert.deepEqual(transforms.updateRanges, [{ start: 16, count: 32 }]);
  assert.equal(transforms.array[44], 9);
});

test('rigid shadow casters draw nearest to the sun camera first without reordering the driving view', () => {
  const mesh = new InstancedMesh(new BoxGeometry(), undefined, 4);
  mesh.castShadow = true;
  new Group().add(mesh);
  const move = (i, z) => mesh.setMatrixAt(i, new Matrix4().makeTranslation(0, 0, z));
  [3, 8, -2, 6].forEach((z, i) => move(i, z));
  const positions = batch => Array.from({ length: batch.count }, (_, i) => batch.instanceMatrix.array[16 * i + 14]);
  const cull = (axis = right) => updateTreeCasters(mesh, new Vector3(), axis, up, 56);
  const batch = cull();
  assert.deepEqual(positions(batch), [8, 6, 3, -2]);
  const version = batch.instanceMatrix.version;
  cull();
  assert.equal(batch.instanceMatrix.version, version);
  assert.deepEqual(positions(cull(right.clone().negate())), [-2, 3, 6, 8]);
  assert.deepEqual(positions(mesh), [3, 8, -2, 6]);
  mesh.count = 3;
  assert.deepEqual(positions(cull()), [8, 3, -2]);
  move(2, 12);
  mesh.instanceMatrix.needsUpdate = true;
  assert.deepEqual(positions(cull()), [12, 8, 3]);
  mesh.geometry.userData.crownCenters = [];
  assert.deepEqual(positions(cull()), [3, 8, 12]);
});

test('the canopy mask follows sun-camera Y, both edge bits and filter overlap', () => {
  const mesh = new InstancedMesh(new BoxGeometry(0.1, 0.1, 0.1), undefined, 4);
  mesh.castShadow = true;
  new Group().add(mesh);
  const target = new Vector3(200, 3, -450);
  // Just outside the ordinary footprint of each adjacent tile.
  for (const [i, x] of [-55, 55, -0.35, 30].entries()) {
    mesh.setMatrixAt(i, new Matrix4().makeTranslation(target.x + x, target.y + 7.35, target.z));
  }
  const rows = new Uint32Array(32);
  const pack = () => updateTreeCasters(mesh, target, right, up, 56, p => p.x !== 30, rows);
  assert.equal(pack().count, 3);
  const expected = new Uint32Array(32);
  expected[13] = expected[14] = 0x80018001;
  assert.deepEqual(rows, expected);
  // Keep marking unchanged instances even when their transforms need no upload.
  rows.fill(0);
  pack();
  assert.deepEqual(rows, expected);
  mesh.visible = false;
  rows.fill(0);
  pack();
  assert.ok(rows.every(row => row === 0));
});

test('each occupied tile keeps the nearest wind-expanded caster along the light axis', () => {
  const geometry = new BoxGeometry(0.1, 0.1, 0.1);
  geometry.userData.crownCenters = [];
  const trees = new InstancedMesh(geometry, undefined, 2);
  trees.castShadow = true;
  new Group().add(trees);
  const rows = new Uint32Array(32), depths = new Float32Array(1024);
  const light = { distance: 125, direction: new Vector3(0, 0, 1) };
  const target = new Vector3(20, 30, -6000);
  for (const offsets of [[-3, 8], [8, -3], [-11, -4]]) {
    for (const [i, z] of offsets.entries()) {
      trees.setMatrixAt(i, new Matrix4().makeTranslation(target.x - 1.35, target.y - 55, target.z + z));
    }
    rows.fill(0);
    depths.fill(285);
    updateTreeCasters(trees, target, right, up, 56, null, rows, depths, light);
    assert.equal(rows[31], 3 << 15);
    const closest = 125 - Math.max(...offsets) - geometry.boundingSphere.radius - 0.53 - 0.6;
    for (let i = 0; i < depths.length; i++) {
      if (rows[i >> 5] & (1 << (i & 31))) {
        assert.ok(depths[i] <= closest && depths[i] > closest - 1);
      } else assert.equal(depths[i], 285);
    }
  }
});

test('canopy depth uses the closest tile edge and excludes empty corners of the mask', () => {
  const geometry = new BoxGeometry(2, 2, 2);
  const tree = new InstancedMesh(geometry, undefined, 1);
  tree.castShadow = true;
  new Group().add(tree);
  const rows = new Uint32Array(32), depths = new Float32Array(1024);
  const light = { distance: 125, direction: new Vector3(0, 0, 1) };
  for (const sign of [-1, 1]) {
    rows.fill(0);
    depths.fill(285);
    tree.setMatrixAt(0, new Matrix4().makeTranslation(2 * sign, -2 * sign, 5));
    updateTreeCasters(tree, new Vector3(), right, up, 56, null, rows, depths, light);
    const c = sign === 1 ? 16 : 15, outer = c - sign;
    const r = geometry.boundingSphere.radius + 0.8;
    const edge = Math.fround(120 - Math.sqrt(r * r - 4));
    assert.equal(depths[c * 32 + c], Math.fround(120 - r));
    assert.equal(depths[c * 32 + outer], edge);
    assert.equal(depths[outer * 32 + c], edge);
    assert.ok(rows[outer] & (1 << outer));
    assert.equal(depths[outer * 32 + outer], 285);
  }
});

test('sway reaches neighbouring canopy tiles beyond the rigid shadow footprint', () => {
  const geometry = new BoxGeometry(0.1, 0.1, 0.1);
  const mesh = new InstancedMesh(geometry, undefined, 1);
  mesh.castShadow = true;
  new Group().add(mesh);
  mesh.setMatrixAt(0, new Matrix4().makeTranslation(-1.35, -55, 0));
  const rows = new Uint32Array(32);
  const pack = () => updateTreeCasters(mesh, new Vector3(), right, up, 56, null, rows);
  pack();
  assert.equal(rows[31], 1 << 15);
  geometry.userData.crownCenters = [];
  pack();
  assert.equal(rows[31], 3 << 15);
});

test('tilted tree bounds match transformed spheres with and without wind', () => {
  const geometry = new BoxGeometry(2, 9, 3).translate(-0.4, 4, 1.1);
  geometry.computeBoundingSphere();
  const mesh = new InstancedMesh(geometry, undefined, 2);
  mesh.castShadow = true;
  new Group().add(mesh);
  const target = new Vector3(6, 2, 13), matrix = new Matrix4();
  mesh.setMatrixAt(0, matrix.makeRotationX(-0.12).scale(new Vector3(0.7, 2, 1)).setPosition(1, 2, 7));
  mesh.setMatrixAt(1, matrix.makeRotationZ(0.08).scale(new Vector3(1.2, 1, 1.8)).setPosition(-3, 1, -2));
  for (const wind of [false, true]) {
    if (wind) geometry.userData.crownCenters = [];
    let count = 0;
    updateTreeCasters(mesh, target, right, up, 56, (offset, radius) => {
      mesh.getMatrixAt(count++, matrix);
      const expected = geometry.boundingSphere.clone();
      if (wind) expected.radius += 0.53;
      expected.applyMatrix4(matrix);
      if (wind) expected.radius += 0.6;
      assert.deepEqual(offset, expected.center.sub(target));
      assert.equal(radius, expected.radius);
      return true;
    });
    assert.equal(count, mesh.count);
  }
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
  const dry = shadowReceivers(camera, light, right, null);
  assert.ok(!dry(new Vector3(50, 15, -40), 2), 'no reflected view on a dry road');
  assert.ok(dry(new Vector3(50, -15, -40), 2));
  assert.ok(!reaches(new Vector3(-50, -15, -40), 2), 'shadow points away');
  assert.ok(!reaches(new Vector3(0, 0, 40), 2), 'behind both views');
  assert.ok(!reaches(new Vector3(125, -15, -40), 2), 'outside sun depth');
});

test('a diagonal shadow must enter both axes of the view at once', () => {
  const camera = new PerspectiveCamera(32, 1, 0.1, 500);
  const light = new DirectionalLight();
  const direction = new Vector3(1, 1, 0).normalize();
  light.position.copy(direction).multiplyScalar(125);
  Object.assign(light.shadow.camera, { near: 10, far: 285 });
  const reaches = shadowReceivers(camera, light, direction, null);
  assert.ok(!reaches(new Vector3(38, -5, -40), 2), 'already below the view on entering from the right');
  assert.ok(reaches(new Vector3(38, 38, -40), 2), 'crosses the centre from above');
  assert.ok(reaches(new Vector3(38, 12, -40), 2), 'edge of the crown clips the lower corner');
  assert.ok(!reaches(new Vector3(0, 0, 40), 2), 'sweep stays behind the camera');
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
