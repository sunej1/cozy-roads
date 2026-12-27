import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import * as THREE from 'three/webgpu';
import { SeasonalGround } from '../src/seasonal-ground.js';
import { SnowSurface } from '../src/snow.js';

const world = {
  seed: 17, section: () => ({ x: 0, trees: 1 }), centerX: () => 0,
  roadHeight: () => 1, waterLevel: () => -10, shoreDistance: () => -50,
  belowWaterMargin(s, x, height, margin) { return height < this.waterLevel(s, x) + margin; },
};
const wheel = { pivot: new THREE.Object3D(), halfWidth: 0.13 };

test('a tumbling leaf turns about its own axes on sloped ground', () => {
  const ground = new SeasonalGround(new THREE.Scene(), world, () => 1);
  const mesh = ground.litterMesh(1);
  mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0);
  const leaf = { x: 7, y: 1, z: -10, slopeX: -0.4, slopeZ: 0.7, yaw: 1.2, scale: 0.91 };
  const expected = new THREE.Object3D(), matrix = new THREE.Matrix4(), axis = new THREE.Vector3();
  for (const tilt of [0.73, -2.5, 0]) {
    ground.place(mesh, 0, { ...leaf, tilt, airborne: tilt !== 0 });
    mesh.getMatrixAt(0, matrix);
    expected.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(leaf.slopeX, 1, leaf.slopeZ).normalize());
    expected.rotateY(leaf.yaw);
    expected.rotateX(tilt);
    expected.updateMatrix();
    for (let i = 0; i < 3; i++) {
      axis.setFromMatrixColumn(matrix, i).normalize();
      const reference = new THREE.Vector3().setFromMatrixColumn(expected.matrix, i);
      assert.ok(axis.distanceTo(reference) < 1e-6);
    }
  }
});

test('autumn ground shading survives gaps between patches and releases its warmup mesh on clear', () => {
  const scene = new THREE.Scene(), ground = new SeasonalGround(scene, world, () => 1);
  const primer = ground.warmLitter();
  assert.equal(primer.parent, scene);
  assert.equal(primer.material, ground.material);
  assert.ok(primer.instanceColor && primer.receiveShadow && !primer.frustumCulled);
  assert.deepEqual([...primer.geometry.index.array], [0, 0, 0]);
  assert.notEqual(primer.geometry, ground.geometry);
  // A cancelled preview can leave the shader uncompiled.
  primer.removeFromParent();
  assert.equal(ground.warmLitter(), primer);
  primer.onAfterRender();
  primer.removeFromParent();
  assert.equal(ground.warmLitter(), null);
  let disposed = 0;
  for (const resource of [primer, primer.geometry]) resource.addEventListener('dispose', () => disposed++);
  ground.clear();
  ground.clear();
  assert.equal(disposed, 2);
  assert.notEqual(ground.warmLitter(), primer);
  ground.clear();
});

test('one full gust fits the warmed flight batch and later gusts can still grow it', () => {
  const ground = new SeasonalGround(new THREE.Scene(), world, () => 1);
  ground.distantCrowns.length = 249;
  const batch = ground.warmFlight(new THREE.PerspectiveCamera());
  assert.equal(batch.count, 1);
  assert.equal(ground.ensureFlightBatch(249 * 4), batch);
  const more = ground.ensureFlightBatch(batch.instanceMatrix.count + 1);
  assert.ok(more.instanceMatrix.count > batch.instanceMatrix.count);
  assert.equal(batch.parent, null);
  ground.clear();
});

test('growing gusts retain only the preview batch and clear releases it exactly once', () => {
  const scene = new THREE.Scene(), ground = new SeasonalGround(scene, world, () => 1);
  const camera = new THREE.PerspectiveCamera();
  const disposed = [];
  const watch = mesh => {
    mesh.addEventListener('dispose', () => disposed.push(mesh.id));
    return mesh;
  };
  const first = watch(ground.warmFlight(camera));
  const second = watch(ground.ensureFlightBatch(first.instanceMatrix.count + 1));
  assert.equal(first.parent, null);
  assert.deepEqual(disposed, []);
  const third = watch(ground.ensureFlightBatch(second.instanceMatrix.count + 1));
  assert.equal(second.parent, null);
  assert.equal(third.parent, scene);
  assert.deepEqual(disposed, [second.id]);
  ground.clear();
  ground.clear();
  assert.deepEqual(disposed.sort(), [first.id, second.id, third.id].sort());
  const fresh = watch(ground.warmFlight(camera));
  ground.clear();
  assert.deepEqual(disposed.slice(3), [fresh.id]);
});

test('warming airborne leaves reuses the batch without spawning a leaf or overwriting live instances', () => {
  const scene = new THREE.Scene(), ground = new SeasonalGround(scene, world, () => 1);
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(42, 2, 80);
  camera.lookAt(80, 1, 53);
  camera.updateMatrixWorld();
  const batch = ground.warmFlight(camera);
  const transform = new THREE.Matrix4();
  batch.getMatrixAt(0, transform);
  assert.ok(new THREE.Vector3().setFromMatrixPosition(transform).applyMatrix4(camera.matrixWorldInverse).z > 0);
  assert.equal(batch.count, 1);
  assert.ok(batch.instanceColor);
  assert.equal(ground.distantDrops.length, 0);
  ground.updateDistantDrops(0);
  assert.equal(batch.count, 0);
  assert.equal(ground.warmFlight(camera), null);
  assert.equal(ground.ensureFlightBatch(5), batch);
  ground.clear();
  assert.equal(batch.parent, null);
});

test('the new verge scatter preserves the original lane positions and doubles edge coverage', () => {
  const ground = new SeasonalGround(new THREE.Scene(), world, () => 1);
  const { leaves } = ground.plantWoodsLitter(9, -15, 9, 1.5, 1, 1, new THREE.Color(), 17);
  const lane = leaves.filter(l => Math.abs(l.x) < 3.4);
  // Millimeter positions of all 110 original center-band leaves for this seed.
  const mm = lane.map(l => [l.x, l.y, l.z].map(n => Math.round(n * 1000)));
  assert.equal(createHash('sha256').update(JSON.stringify(mm)).digest('hex'),
    '397a2af40ad7a80b3a5c1805dbbe7b9f5c972d3cfe21e55d8f2c9ed58b804a7a');
  assert.ok(leaves.filter(l => Math.abs(l.x) >= 3.4 && Math.abs(l.x) < 4.4).length >= 2 * 62);
});

test('leaf patches use the road center at each sample station on a bend', () => {
  const woods = { ...world, section: s => ({ s }), aspenWoodsCenter: () => 16,
    centerX: s => 0.03 * s * s - 0.6 * s };
  let samples = 0;
  const bank = (s, x, offset = x - woods.centerX(s)) => {
    assert.equal(offset, x - woods.centerX(s));
    samples++;
    return 2 + 0.1 * offset;
  };
  const ground = new SeasonalGround(new THREE.Scene(), woods, bank);
  const bed = ground.plantBed(0, 2);
  const tree = ground.plantWoodsLitter(9, -16, 9 - woods.centerX(16), 1, 2, 1, new THREE.Color(), 57);
  assert.ok(bed.count > 0 && tree.leaves.length > 0);
  assert.ok(samples > bed.count);
  for (const [i, leaf] of tree.leaves.entries()) {
    const mobility = ground.groundSlip(i, leaf.x, leaf.z);
    assert.equal(tree.mesh.geometry.attributes.leafMobility.getX(i), Math.fround(mobility));
  }
});

test('streamed bed blades follow the bank, share the gust material and thin into the distance', () => {
  const woods = { ...world, section: s => ({s}), aspenWoodsCenter: () => 16 };
  const bank = (s, x) => 1 + x * 0.12 + s * 0.05;
  const scene = new THREE.Scene(), ground = new SeasonalGround(scene, woods, bank);
  const eye = new THREE.Vector3(10, bank(16, 10) + 0.3, -16);
  ground.updateBeds(eye, new Map([['0:0', {}]]), 1);
  const meshes = [...ground.beds.values()].filter(Boolean);
  assert.ok(meshes.some(m => m.geometry === m.userData.near && m.count === m.userData.fullCount));
  assert.ok(meshes.some(m => m.geometry === m.userData.far && m.count < m.userData.fullCount));
  const matrix = new THREE.Matrix4();
  for (const mesh of meshes) {
    assert.equal(mesh.material, ground.material);
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, matrix);
      const [x, y, z] = matrix.elements.slice(12, 15);
      assert.ok(Math.abs(x) >= 4.4);
      const depth = y - bank(-z, x);
      assert.ok(depth >= 0.007 && depth <= 0.036);
    }
  }
  ground.updateBeds(eye, new Map(), 2);
  assert.equal(scene.children.length, 0);
});

test('shoreline prefetch keeps the same leaf placement, LOD and gust origin on return', () => {
  const woods = { ...world, section: s => ({ s }), aspenWoodsCenter: () => 60, waterLevel: () => 0 };
  const chunks = new Map([['0:0', {}]]);
  const bank = (s, x) => x > 40 ? 0.1 : 1 + s * 0.01;
  const eye = new THREE.Vector3(2, 3, -54);
  const scene = new THREE.Scene(), ground = new SeasonalGround(scene, woods, bank);
  const cold = new SeasonalGround(new THREE.Scene(), woods, bank);
  const car = { x: 48, s: 60 };
  ground.prepareReturn({ x: 2, s: 60 }, chunks);
  ground.continueReturn(car, chunks);
  assert.equal(ground.returnBeds.size, 0);
  for (let i = 0; i < 25; i++) {
    const before = ground.returnBeds.size;
    ground.prepareReturn(car, chunks);
    const after = ground.returnBeds.size;
    assert.ok(after <= before + 1);
    ground.continueReturn(car, chunks);
    assert.ok(ground.returnBeds.size <= after + 1);
    if (i === 0) assert.equal(ground.returnBeds.size, 2);
  }
  assert.equal(scene.children.length, 0);
  const prepared = new Map(ground.returnBeds);
  const tiles = [...prepared.values()].map(b => b.mesh).filter(Boolean);
  for (const tile of tiles) {
    const count = tile.count;
    const restore = ground.warmReturn();
    assert.deepEqual(scene.children, [tile]);
    assert.equal(tile.count, 0);
    assert.equal(tile.frustumCulled, false);
    assert.equal(tile.geometry, tile.userData.far);
    restore(true);
    assert.equal(tile.parent, null);
    assert.equal(tile.geometry, tile.userData.near);
    assert.equal(tile.count, count);
    assert.equal(tile.frustumCulled, true);
  }
  assert.equal(ground.warmReturn(), undefined);
  for (const instance of [ground, cold]) {
    instance.windTravel.value = 3;
    instance.leafTime.value = 5;
    instance.updateBeds(eye, chunks, 2);
  }
  assert.deepEqual([...ground.beds.keys()], [...cold.beds.keys()]);
  let reused = 0;
  for (const [key, bed] of ground.beds) {
    const expected = cold.beds.get(key);
    if (!expected) { assert.equal(bed, null); continue; }
    if (bed === prepared.get(key)?.mesh) reused++;
    assert.equal(bed.parent, scene);
    assert.equal(bed.count, expected.count);
    assert.equal(bed.geometry === bed.userData.near, expected.geometry === expected.userData.near);
    assert.deepEqual(bed.instanceMatrix.array, expected.instanceMatrix.array);
    assert.deepEqual(bed.instanceColor.array, expected.instanceColor.array);
    for (const field of ['leafGrade', 'leafMobility']) {
      assert.deepEqual(bed.geometry.attributes[field].array, expected.geometry.attributes[field].array);
    }
    assert.equal(bed.userData.windOrigin, 3);
    assert.equal(bed.userData.windTime, 5);
  }
  assert.ok(reused > 0);
  const extra = [...ground.returnBeds.values()].find(bed => bed.mesh);
  let disposed = 0;
  extra.mesh.addEventListener('dispose', () => disposed++);
  ground.prepareReturn({ x: 2, s: 60 }, chunks);
  assert.equal(disposed, 1);
  ground.continueReturn(car, chunks);
  assert.equal(ground.returnBeds.size, 0);
  ground.clear();
  cold.clear();
  assert.equal(scene.children.length, 0);
});

test('a completed gust leaves loose litter and bed blades at their downwind positions', () => {
  const woods = { ...world, section: s => ({ s }), aspenWoodsCenter: () => 16 };
  const ground = new SeasonalGround(new THREE.Scene(), woods, () => 1);
  const root = new THREE.Object3D(), car = { x: 8, s: 16, heading: 0, speed: 0 };
  const cell = ground.plant(3, -16, 1, new THREE.Color(), 23);
  cell.active = new Set();
  ground.cells.set('tree', cell);
  const bed = ground.plantBed(2, 2);
  ground.beds.set('bed', bed);
  const poses = () => [cell.mesh, bed].map(mesh => Array.from(mesh.instanceMatrix.array.slice(12, 15)));
  const starts = [cell.mesh, bed].map(m => m.instanceMatrix.array.slice());
  ground.gustWait = 0;
  do {
    ground.woodsGust(car, 1 / 30);
    ground.leaves(root, [], true, 0, 1 / 30);
  } while (ground.gust);
  const landed = poses();
  assert.ok(Math.abs(cell.leaves[0].x - landed[0][0]) < 1e-5);
  for (let i = 0; i < 30; i++) {
    ground.woodsGust(car, 1 / 30);
    ground.leaves(root, [], true, 0, 1 / 30);
  }
  assert.deepEqual(poses(), landed);
  const lane = [], woodsFloor = [];
  for (const [k, mesh] of [cell.mesh, bed].entries()) {
    for (let i = 0; i < mesh.count; i++) {
      const j = 16 * i + 12, x = starts[k][j];
      const moved = mesh.instanceMatrix.array[j] > x + 0.1;
      if (moved) assert.ok(mesh.instanceMatrix.array[j + 2] < starts[k][j + 2]);
      if (Math.abs(x) < 5.4) lane.push(moved);
      if (Math.abs(x) > 15.4) woodsFloor.push(moved);
    }
  }
  const fraction = group => group.filter(Boolean).length / group.length;
  assert.ok(fraction(lane) > 0.20 && fraction(lane) < 0.47);
  assert.ok(fraction(woodsFloor) > 0.70 && fraction(woodsFloor) < 0.84);
});

test('fresh and tracked snow share sampler and bump settings without sharing tire marks', () => {
  const snow = new SnowSurface(new THREE.Scene(), world, () => 1);
  const tile = snow.tile(1, 0);
  const fresh = tile.mesh.material;
  assert.equal(fresh.bumpMap, fresh.map);
  assert.deepEqual([...fresh.map.image.data], [255]);

  snow.pack.stamp(9, 1, 0, 1, 0.4);
  snow.pack.tread(9, 1, 0, 1, 1);
  snow.refresh(tile);
  const tracked = tile.mesh.material;
  assert.notEqual(tracked.map, fresh.map);
  assert.equal(tracked.bumpMap, tracked.map);
  assert.equal(tracked.bumpScale, fresh.bumpScale);
  assert.equal(tracked.bumpScale, 0.23);
  for (const key of ['minFilter', 'magFilter', 'format', 'type']) {
    assert.equal(fresh.map[key], tracked.map[key], key);
  }

  snow.pack.treads.clear();
  snow.refresh(tile);
  assert.equal(tile.mesh.material, fresh);
  assert.deepEqual([...fresh.map.image.data], [255]);
});

test('snow contacts stamp block tread across tile seams and eject loose powder', () => {
  const scene = new THREE.Scene(), root = new THREE.Object3D();
  const snow = new SnowSurface(scene, world, () => 1);
  const ground = new SeasonalGround(scene, world, () => 1);
  root.position.set(0, 1.4, -0.8);
  snow.contact(root, [wheel], true);
  root.position.z = 1;
  snow.contact(root, [wheel], true, () => assert.fail('plowed pavement threw powder'));
  assert.equal(snow.ground(0, 0, 1), 1);
  assert.equal(snow.pack.tiles.size, 0);
  assert.ok(snow.depth(8, 0, 1, world.section(0)) > 0.33);
  root.position.set(8, 1.4, -0.8);
  snow.contact(root, [wheel], false);
  snow.contact(root, [wheel], true);
  root.position.z = 1;
  snow.contact(root, [wheel], true, (point, tx, tz, amount, side) => ground.powder(point, tx, tz, amount, side, 12));
  assert.ok(ground.particles.length > 0);
  for (const tile of ['0,-1', '0,0', '1,-1', '1,0']) {
    const mask = snow.pack.treads.get(tile);
    assert.ok(mask.includes(139) && mask.includes(230) && mask.includes(255));
  }
  assert.ok(snow.pack.offset(8, 0) < 0);
  const tile = snow.tile(0, 0);
  snow.refresh(tile);
  assert.equal(tile.mesh.material.bumpMap.image.data, snow.pack.treads.get('0,0'));
  root.position.x = 50;
  snow.contact(root, [wheel], true, () => assert.fail('teleport must not eject snow'));
  ground.updatePowder(0.05);
  assert.ok(ground.puffs.count > 0);
  // Powder is composited from optical depth. Its proxy must stay out of the scene and its MRTs.
  assert.equal(scene.getObjectById(ground.puffs.id), undefined);
  assert.equal(ground.puffs.material.side, THREE.BackSide);
  const matrix = new THREE.Matrix4();
  ground.puffs.getMatrixAt(0, matrix);
  assert.equal(ground.puffField.getZ(0), matrix.elements[0] / 2);
  ground.updatePowder(2);
  assert.equal(ground.puffs.count, 0);
});

test('four tires raise progressively more powder without filling the pool at driving speeds', () => {
  const tires = [-0.8, 0.8].flatMap(x => [-1.3, 1.3].map(z => {
    const pivot = new THREE.Object3D();
    pivot.position.set(x, 0, z);
    return { pivot };
  }));
  let previous = 0;
  for (const speed of [5, 12, 20, 32, 54]) {
    const scene = new THREE.Scene(), root = new THREE.Object3D();
    const snow = new SnowSurface(scene, world, () => 1);
    const ground = new SeasonalGround(scene, world, () => 1);
    let peak = 0;
    for (let frame = 0; frame <= 180; frame++) {
      root.position.set(9, 1.4, -speed * frame / 60);
      snow.contact(root, tires, true, (p, tx, tz, amount, side) => ground.powder(p, tx, tz, amount, side, speed));
      ground.updatePowder(1 / 60);
      peak = Math.max(peak, ground.puffs.count);
    }
    assert.ok(peak > previous && peak < ground.puffs.instanceMatrix.count, `peak of ${peak} puffs at ${speed} m/s`);
    previous = peak;
  }
});

function aspenGrove() {
  const aspens = new THREE.InstancedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial(), 2);
  aspens.setMatrixAt(0, new THREE.Matrix4().makeTranslation(13, 1, -15));
  aspens.setMatrixAt(1, new THREE.Matrix4().makeTranslation(-105, 1, -25));
  aspens.setColorAt(0, new THREE.Color(1.6, 0.96, 0.61));
  aspens.setColorAt(1, new THREE.Color(1.4, 0.96, 0.61));
  return new Map([['0:0', { id: 0, band: 0, broadleaves: [aspens] }]]);
}

test('loose leaf rims and tip rise off the midrib within the instancing budget', () => {
  const ground = new SeasonalGround(new THREE.Scene(), world, () => 1);
  const { position, normal } = ground.geometry.attributes;
  assert.ok(ground.geometry.index.count / 3 <= 13);
  for (const [left, rib, right] of [[1, 2, 3], [4, 5, 6], [7, 8, 9]]) {
    assert.ok(position.getY(left) > position.getY(rib) && position.getY(right) > position.getY(rib));
    assert.ok(normal.getX(left) > 0 && normal.getX(right) < 0);
  }
  assert.ok(position.getY(10) - position.getY(0) > 0.015);
});

test('litter follows the streamed aspen crowns, including their tint and size', () => {
  const scene = new THREE.Scene(), ground = new SeasonalGround(scene, world, () => 1);
  const chunks = aspenGrove();
  const car = { x: 0, s: 15 };
  ground.updateAspens(car, new Map(), 0);
  assert.equal(ground.cells.size, 0);
  ground.updateAspens(car, chunks, 1);
  assert.equal(ground.cells.size, 1);
  const { mesh, leaves } = ground.cells.get('0:0/0/0');
  assert.equal(leaves.length, 420);
  const rings = [0, 0, 0, 0, 0];
  for (const leaf of leaves) {
    const dx = leaf.x - 13, dz = leaf.z + 15, distance = Math.hypot(dx, dz);
    rings[Math.min(4, Math.floor(distance / 4))]++;
    if (distance > 8) assert.ok(0.84 * dx - 0.54 * dz > 0, 'distant strays travel downwind');
    assert.ok(mesh.boundingSphere.containsPoint(new THREE.Vector3(leaf.x, leaf.y, leaf.z)));
  }
  assert.ok(rings[0] > leaves.length / 2 && rings[4] > 0);
  assert.ok(rings.slice(1).every((count, i) => count < rings[i]));
  const tint = new THREE.Color();
  mesh.getColorAt(0, tint);
  assert.ok(Math.abs(tint.r / tint.g - 1.6 / 0.96) < 1e-6);
  assert.ok(Math.abs(tint.b / tint.g - 0.61 / 0.96) < 1e-6);
  ground.updateAspens({ x: -101, s: 20 }, chunks, 1);
  assert.deepEqual([...ground.cells.keys()], ['0:0/0/1']);
  ground.updateAspens(car, chunks, 2);
  assert.deepEqual(ground.cells.get('0:0/0/0').leaves[0], leaves[0]);
  ground.clear();
  assert.equal(ground.cells.size, 0);
  assert.equal(scene.children.length, 0);
});

test('water recovery prefetch preserves placement, activation order and gust timing', () => {
  const woods = { ...world, section: s => ({ s }), waterLevel: () => 0, aspenWoodsCenter: () => 15 };
  const chunks = aspenGrove(), batch = chunks.get('0:0').broadleaves[0];
  batch.geometry.userData.crownCenters = [new THREE.Vector3(0, 6, 0)];
  batch.setMatrixAt(1, new THREE.Matrix4().makeTranslation(9, 1, -16));
  const scene = new THREE.Scene(), ground = new SeasonalGround(scene, woods, () => 1);
  const cold = new SeasonalGround(new THREE.Scene(), woods, () => 1);
  const car = { x: 54, s: 15 };
  ground.updateAspens(car, chunks, 1);
  ground.prepareReturn({ x: 3, s: 15 }, chunks);
  assert.equal(ground.preparedLitter.size, 0);
  ground.prepareReturn(car, chunks);
  assert.equal(ground.preparedLitter.size, 2);
  assert.equal(scene.children.length, 0);
  assert.equal(ground.cells.size, 0);
  assert.equal(ground.distantCrowns.length, 2);
  const staged = new Map(ground.preparedLitter);
  const meshes = [...staged.values()].map(({ cell }) => cell.mesh);
  const counts = meshes.map(mesh => mesh.count);
  // An interrupted draw must restore both meshes and allow another try.
  for (const rendered of [false, true]) {
    const restore = ground.warmReturn();
    for (const mesh of meshes) {
      assert.equal(mesh.parent, scene);
      assert.equal(mesh.count, 0);
      assert.equal(mesh.frustumCulled, false);
    }
    assert.equal(ground.cells.size, 0);
    restore(rendered);
    assert.equal(scene.children.length, 0);
    assert.deepEqual(meshes.map(mesh => mesh.count), counts);
    assert.ok(meshes.every(mesh => mesh.frustumCulled));
  }
  assert.equal(ground.warmReturn(), undefined);
  for (const instance of [ground, cold]) {
    instance.windTravel.value = 6;
    instance.leafTime.value = 2;
    instance.updateAspens({ x: 3, s: 15 }, chunks, 2);
  }
  assert.equal(ground.preparedLitter.size, 0);
  assert.deepEqual([...ground.cells.keys()], [...cold.cells.keys()]);
  for (const [key, cell] of ground.cells) {
    const expected = cold.cells.get(key);
    assert.equal(cell, staged.get(key).cell);
    assert.equal(cell.mesh.parent, scene);
    assert.deepEqual(cell.mesh.instanceMatrix.array, expected.mesh.instanceMatrix.array);
    assert.deepEqual(cell.mesh.instanceColor.array, expected.mesh.instanceColor.array);
    assert.deepEqual(cell.crowns, expected.crowns);
    assert.deepEqual(cell.leaves, expected.leaves);
    assert.equal(cell.mesh.userData.windOrigin, 6);
    assert.equal(cell.mesh.userData.windTime, 2);
  }
  ground.clear();
  cold.clear();
});

test('wild aspen prefetch respects the batch budget and preserves a sloped shoreline', () => {
  const bank = { ...world, aspenWoodsCenter: () => null, waterLevel: () => 0 };
  const height = (s, x) => (x - 12) * 0.03 + (s - 15) * 0.02;
  const chunks = aspenGrove(), batch = chunks.get('0:0').broadleaves[0];
  batch.geometry.userData.crownCenters = [new THREE.Vector3(0, 6, 0)];
  batch.setMatrixAt(1, new THREE.Matrix4().makeScale(1.5, 1, 1.5).setPosition(9, 1, -16));
  const ground = new SeasonalGround(new THREE.Scene(), bank, height);
  const cold = new SeasonalGround(new THREE.Scene(), bank, height);
  const car = { x: 54, s: 15 };
  ground.updateAspens(car, chunks, 1);
  ground.prepareReturn(car, chunks);
  assert.deepEqual([...ground.preparedLitter.keys()], ['0:0/0/0']);
  const { cell } = ground.preparedLitter.get('0:0/0/0');
  assert.equal(cell.mesh.parent, null);
  assert.ok(cell.leaves.length > 0 && cell.leaves.length < 420);
  ground.prepareReturn(car, chunks);
  const second = ground.preparedLitter.get('0:0/0/1').cell;
  assert.equal(second.mesh.parent, null);
  for (const instance of [ground, cold]) {
    instance.windTravel.value = 5;
    instance.leafTime.value = 3;
    instance.updateAspens({ x: 3, s: 15 }, chunks, 2);
  }
  assert.equal(ground.cells.get('0:0/0/0'), cell);
  assert.equal(ground.cells.get('0:0/0/1'), second);
  assert.deepEqual(second.leaves, cold.cells.get('0:0/0/1').leaves);
  const other = cold.cells.get('0:0/0/0');
  assert.deepEqual(cell.leaves, other.leaves);
  assert.deepEqual(cell.mesh.instanceMatrix.array, other.mesh.instanceMatrix.array);
  assert.deepEqual(cell.mesh.instanceColor.array, other.mesh.instanceColor.array);
  assert.equal(cell.mesh.userData.windOrigin, 5);
  assert.equal(cell.mesh.userData.windTime, 3);
  ground.clear();
  cold.clear();
});

test('obsolete litter is discarded on tree replacement, leaving shallow water and reset', () => {
  const woods = { ...world, section: s => ({ s }), waterLevel: () => 0, aspenWoodsCenter: () => 15 };
  const ground = new SeasonalGround(new THREE.Scene(), woods, () => 1);
  const car = { x: 54, s: 15 };
  let disposed = 0;
  for (const [i, action] of ['replace', 'reverse', 'reset'].entries()) {
    const chunks = aspenGrove();
    chunks.get('0:0').broadleaves[0].geometry.userData.crownCenters = [new THREE.Vector3()];
    ground.updateAspens(car, chunks, i + 1);
    ground.prepareReturn(car, chunks);
    const { cell } = ground.preparedLitter.get('0:0/0/0');
    cell.mesh.addEventListener('dispose', () => disposed++);
    if (action === 'replace') {
      ground.updateAspens({ x: 3, s: 15 }, aspenGrove(), 99);
      assert.notEqual(ground.cells.get('0:0/0/0').mesh, cell.mesh);
    } else if (action === 'reverse') {
      ground.prepareReturn({ x: 3, s: 15 }, chunks);
    } else ground.clear();
    assert.equal(ground.preparedLitter.size, 0);
    assert.equal(disposed, i + 1);
  }
});

test('wind-borne strays follow pavement and banks and skip water', () => {
  const bank = (s, x) => 2 + x * 0.05;
  const wet = { ...world, waterLevel: (s, x) => x < -12 ? 10 : -10 };
  const ground = new SeasonalGround(new THREE.Scene(), wet, bank);
  const { leaves, mesh } = ground.plant(-11, -15, 1.4, new THREE.Color(), 17);
  assert.ok(leaves.some(l => Math.abs(l.x) < 4.4) && leaves.some(l => l.x < -4.4));
  for (const l of leaves) {
    assert.ok(l.x >= -12);
    assert.equal(l.y, Math.abs(l.x) < 4.4 ? 1.07 : bank(-l.z, l.x) + 0.015);
  }
  const bankLitter = { mesh, leaves, x: -11, z: -15, active: new Set() };
  ground.cells.set('bank', bankLitter);
  const root = new THREE.Object3D(), version = mesh.instanceMatrix.version;
  ground.leaves(root, [], true, 0, 0.03);
  assert.equal(ground.leafTime.value, 0.03);
  const focus = { x: 0, s: 15, heading: 0, speed: 0 };
  let strength = 0;
  for (let i = 0; i < 60 && !strength; i++) strength = ground.woodsGust(focus, 0.03);
  assert.ok(strength > 0);
  ground.leaves(root, [], true, 0, 0.03);
  assert.equal(mesh.instanceMatrix.version, version, 'ambient motion needs no instance uploads');
  for (let i = 0; i < 90 && !bankLitter.active.size; i++) ground.woodsGust(focus, 0.03);
  assert.ok(bankLitter.active.size > 0, 'gusts also lift loose leaves outside the mixed woods');
});

test('a gust can carry a leaf into a tire path before the cell settles', () => {
  const root = new THREE.Object3D();
  const ground = new SeasonalGround(new THREE.Scene(), world, () => 1);
  ground.updateAspens({ x: 0, s: 15 }, aspenGrove(), 1);
  const cell = ground.cells.get('0:0/0/0'), leaf = cell.leaves[0];
  cell.leaves.length = 1;
  const { leafGrade, leafMobility } = cell.mesh.geometry.attributes;
  const fields = [leafGrade, leafMobility];
  for (const field of fields) assert.notEqual(field.usage, THREE.DynamicDrawUsage);
  const versions = fields.map(field => field.version);
  leafMobility.setX(0, 0.4);
  ground.gust = { age: 1 };
  ground.windTravel.value = 1.5;
  // The resting position is 89 cm outside the tire centerline. Wind
  // moves the rendered leaf about 89 cm right and 57 cm forward.
  root.position.set(leaf.x + 0.89, 1.34, leaf.z - 0.65);
  ground.leaves(root, [wheel], true, 5, 0.03);
  assert.equal(cell.mesh.userData.windOrigin, 0);
  assert.equal(leaf.airborne, false);
  assert.deepEqual(fields.map(field => field.version), versions);
  root.position.z += 0.15;
  ground.leaves(root, [wheel], true, 5, 0.03);
  assert.ok(leaf.airborne && leaf.vy > 0);
  const airborne = fields.map(field => field.version);
  assert.ok(airborne.every((version, i) => version > versions[i]));
  assert.equal(leafMobility.getX(0), 0);
  for (let i = 0; i < 100 && leaf.airborne; i++) ground.leaves(root, [wheel], false, 0, 0.033);
  assert.equal(leaf.airborne, false);
  assert.ok(fields.every((field, i) => field.version > airborne[i]));
});

test('tire contact flicks leaves, a fast pass lifts nearby leaves, and loose leaves settle', () => {
  function pass(speed, distance, reverse = false) {
    const scene = new THREE.Scene(), root = new THREE.Object3D();
    const ground = new SeasonalGround(scene, world, () => 1);
    ground.updateAspens({ x: 0, s: 15 }, aspenGrove(), 1);
    const cell = ground.cells.get('0:0/0/0'), leaf = cell.leaves[0];
    cell.leaves.length = 1;
    const startX = leaf.x;
    const step = speed * 0.03 * (reverse ? -1 : 1);
    root.position.set(leaf.x - distance, 1.34, leaf.z - step / 2);
    ground.leaves(root, [wheel], true, speed, 0.03);
    root.position.z += step;
    ground.leaves(root, [wheel], true, speed, 0.03);
    return { leaf, ground, root, startX };
  }
  assert.equal(pass(2, 0.45).leaf.airborne, false);
  assert.equal(pass(14, 1.8).leaf.airborne, false);
  const direct = pass(14, 0.09);
  const wake = pass(14, 0.45);
  const reversed = pass(14, 0.09, true);
  assert.ok(direct.leaf.vy > wake.leaf.vy && wake.leaf.vy > 0);
  assert.ok(direct.leaf.vx > 0 && reversed.leaf.vx > 0);
  assert.ok(direct.leaf.vz > 0 && reversed.leaf.vz < 0);
  for (let i = 0; i < 100; i++) direct.ground.leaves(direct.root, [wheel], false, 0, 0.033);
  assert.equal(direct.leaf.airborne, false);
  assert.ok(direct.leaf.x > direct.startX + 0.1);
  assert.equal(direct.leaf.y, direct.ground.floor(direct.leaf.x, direct.leaf.z));
});

test('the body wake lifts centerline leaves behind the bumper in either direction', () => {
  const tires = [-0.8, 0.8].flatMap(x => [-1.4, 1.4].map(z => {
    const pivot = new THREE.Object3D();
    pivot.position.set(x, 0.3, z);
    return { pivot, halfWidth: 0.13 };
  }));
  for (const sign of [-1, 1]) {
    const ground = new SeasonalGround(new THREE.Scene(), world, () => 1);
    const cell = ground.plant(0, 0, 1, new THREE.Color(), 17);
    cell.active = new Set();
    cell.mesh.count = cell.leaves.length = 48;
    const heights = [], turns = [], starts = [];
    for (const [i, leaf] of cell.leaves.entries()) {
      leaf.x = (i % 3 - 1) * 0.75;
      leaf.z = 0;
      leaf.y = ground.floor(leaf.x, 0);
      starts[i] = leaf.x;
      heights[i] = turns[i] = 0;
      ground.place(cell.mesh, i, leaf);
    }
    ground.cells.set('lane', cell);
    const root = new THREE.Object3D();
    for (let i = 0; i < 300; i++) {
      root.position.set(0, 1, sign * (i * 14 / 60 - 3));
      ground.leaves(root, tires, true, 14, 1 / 60);
      for (const [j, leaf] of cell.leaves.entries()) {
        if ((root.position.z - leaf.z) * sign < 2.1) continue;
        heights[j] = Math.max(heights[j], leaf.y - ground.floor(leaf.x, leaf.z));
        turns[j] = Math.max(turns[j], Math.abs(leaf.tilt));
      }
    }
    const centerKick = heights.some((h, i) => starts[i] === 0 && h > 0.2 && turns[i] > 0.4);
    assert.ok(centerKick);
    assert.ok(heights.filter(h => h < 0.45).length > heights.length / 2);
    assert.ok(Math.max(...heights) > 0.4 && Math.max(...heights) < 1.8, String(Math.max(...heights)));
    assert.ok(cell.leaves.every(leaf => !leaf.airborne));
  }
});

test('snow streaming releases retired meshes and their geometry once, keeping the shared material', () => {
  const snow = new SnowSurface(new THREE.Scene(), world, () => 1);
  snow.update(0, 0);
  const removed = snow.meshes.get('-2,0').mesh;
  const kept = snow.meshes.get('0,0').mesh;
  const released = [];
  for (const resource of [removed, removed.geometry, kept, kept.geometry, snow.material]) {
    resource.addEventListener('dispose', () => released.push(resource));
  }
  snow.update(8, 0);
  assert.equal(removed.parent, null);
  assert.equal(kept.parent, snow.scene);
  assert.deepEqual(released, [removed.geometry, removed]);
  snow.clear();
  assert.deepEqual(released, [removed.geometry, removed, kept.geometry, kept]);
});

test('snow cuts remove old tiles immediately but keep their pipeline until the replacement frame', () => {
  const snow = new SnowSurface(new THREE.Scene(), world, () => 1);
  snow.update(0, 0);
  const old = [...snow.scene.children];
  let geometry = 0, meshes = 0;
  for (const mesh of old) {
    mesh.geometry.addEventListener('dispose', () => geometry++);
    mesh.addEventListener('dispose', () => meshes++);
  }
  snow.update(-40, 0);
  assert.ok(old.every(mesh => mesh.parent === null));
  assert.equal(snow.scene.children.length, old.length);
  assert.equal(geometry, old.length);
  assert.equal(meshes, 0);
  snow.update(-40, 0);
  assert.equal(meshes, old.length);
  for (const mesh of snow.scene.children) mesh.addEventListener('dispose', () => meshes++);
  snow.update(-40, 64);
  snow.clear();
  assert.equal(meshes, old.length * 2);
  assert.equal(snow.scene.children.length, 0);
});

test('winter driving prepares one detached tile at a time and preserves the whole snow surface', () => {
  const height = (s, x) => 12 + 0.2 * x - 0.13 * s;
  for (const [heading, speed, dx, ds] of [[0, 14, 0, 2], [Math.PI / 2, -14, -2, 0], [Math.PI / 4, 14, 2, 2]]) {
    const car = { s: 15, x: dx < 0 ? 17 : 15, heading, speed };
    const staged = new SnowSurface(new THREE.Scene(), world, height);
    const direct = new SnowSurface(new THREE.Scene(), world, height);
    for (const snow of [staged, direct]) snow.update(car.x, -car.s);
    const active = [...staged.scene.children];
    const count = dx && ds ? 9 : 5;
    for (let i = 1; i <= count; i++) {
      staged.prepareTiles(car);
      assert.equal(staged.preparedTiles.size, i);
    }
    assert.deepEqual(staged.scene.children, active);
    const ready = [...staged.preparedTiles];
    for (const snow of [staged, direct]) {
      snow.pack.stamp(16, -16, 0, 1, 0.4);
      snow.update(car.x + dx, -car.s - ds);
      snow.updateShadowHeights();
    }
    assert.equal(staged.preparedTiles.size, 0);
    for (const [id, tile] of ready) assert.equal(staged.meshes.get(id), tile);
    assert.deepEqual(staged.shadowHeights.image.data, direct.shadowHeights.image.data);
    for (const [id, { mesh }] of direct.meshes) {
      const compared = staged.meshes.get(id).mesh.geometry.attributes;
      for (const name of ['position', 'normal', 'snowCover']) {
        assert.deepEqual(compared[name].array, mesh.geometry.attributes[name].array);
      }
    }
    staged.prepareTiles({ ...car, speed: 0 });
    assert.equal(staged.preparedTiles.size, 0);
    staged.clear();
    direct.clear();
  }
});

test('roadside snow stays detached until recovery and uses the latest tire marks', () => {
  const shore = { ...world, waterLevel: () => 0 };
  const prepared = new SnowSurface(new THREE.Scene(), shore, () => 1);
  const direct = new SnowSurface(new THREE.Scene(), shore, () => 1);
  const car = { s: 0.1, x: 85, speed: 14, heading: 0 };
  prepared.update(car.x, -car.s);
  const before = [...prepared.scene.children];
  for (let i = 1; i <= 28; i++) {
    prepared.prepareTiles(car);
    assert.equal(prepared.preparedTiles.size, Math.min(i, 25));
  }
  assert.deepEqual(prepared.scene.children, before);
  const tile = prepared.preparedTiles.get('1,0');
  assert.equal(tile.mesh.parent, null);
  const fresh = prepared.preparedTiles.get('-2,-3').mesh.geometry;
  assert.ok(fresh.boundingSphere);
  const version = fresh.attributes.position.version;
  for (const snow of [direct, prepared]) {
    // Only the diagonal tile owns the far corner of (0,-1).
    snow.pack.stamp(9.5, 2, 0, 1, 0.4);
    snow.pack.change(40, 0, -130);
    snow.pack.tread(8.1, 0.1, 0, 1, 0.2);
    snow.pack.dirty.clear();
    snow.update(2, -car.s);
    snow.updateShadowHeights();
  }
  assert.equal(prepared.preparedTiles.size, 0);
  assert.equal(fresh.attributes.position.version, version);
  assert.equal(prepared.meshes.get('1,0'), tile);
  assert.equal(tile.mesh.material.map.image.data, prepared.pack.treads.get('1,0'));
  assert.equal(tile.mesh.parent, prepared.scene);
  assert.deepEqual(prepared.shadowHeights.image.data, direct.shadowHeights.image.data);
  for (const [id, { mesh }] of direct.meshes) {
    const recovered = prepared.meshes.get(id).mesh.geometry;
    for (const name of ['position', 'normal', 'snowCover']) {
      assert.deepEqual(recovered.attributes[name].array, mesh.geometry.attributes[name].array);
    }
  }
  prepared.update(car.x, -car.s);
  prepared.prepareTiles(car);
  assert.ok(prepared.preparedTiles.size);
  prepared.prepareTiles({ ...car, x: 160 });
  assert.equal(prepared.preparedTiles.size, 0);
  prepared.prepareTiles(car);
  prepared.clear();
  assert.equal(prepared.preparedTiles.size, 0);
  direct.clear();
});

test('stamping packed snow keeps the same normals as the indexed terrain triangles', () => {
  const snow = new SnowSurface(new THREE.Scene(), world, (s, x) => 10 + 0.08*s + 0.1*Math.sin(x));
  const tile = snow.tile(-2, 3);
  const g = tile.mesh.geometry;
  for (let step = 0; step < 5; step++) {
    if (step) snow.pack.stamp(-8 - 0.4*step, 24 + 0.3*step, -0.8, 0.6, 0.38);
    snow.refresh(tile);
    const normals = g.attributes.normal.array.slice();
    g.computeVertexNormals();
    assert.deepEqual(normals, g.attributes.normal.array);
  }
  snow.release(tile.mesh);
});

test('snow tiles read displaced vertices on both edges and the shared corner at negative coordinates', () => {
  const slope = { ...world, centerX: s => s * 0.125, section: s => ({ x: s * 0.125 }) };
  const snow = new SnowSurface(new THREE.Scene(), slope, (s, x, lateral) => {
    assert.equal(lateral, x - slope.centerX(s));
    return 1;
  });
  const tile = snow.tile(-2, -1);
  // Last two vertices of each axis straddle four different snowpack tiles.
  for (const [x, z, delta] of [[-41,-1,-40], [-40,-1,-80], [-41,0,-120], [-40,0,-160]]) {
    snow.pack.change(x, z, delta);
  }
  snow.refresh(tile);
  const { position } = tile.mesh.geometry.attributes;
  for (let i = 0; i < position.count; i++) {
    const x = Math.round(position.getX(i) / snow.shadowStep);
    const z = Math.round(position.getZ(i) / snow.shadowStep);
    assert.equal(position.getY(i), Math.fround(tile.base[i] + (tile.depth[i] + snow.pack.at(x, z) * 0.001)));
  }
  snow.release(tile.mesh);
});

test('sun occlusion follows pressed snow across tile seams and a moving height field', () => {
  const snow = new SnowSurface(new THREE.Scene(), world, () => 1);
  const sample = (x, z) => {
    const { width, data } = snow.shadowHeights.image;
    const origin = snow.shadowOrigin.value;
    const u = Math.round((x-origin.x)/snow.shadowStep);
    const v = Math.round((z-origin.y)/snow.shadowStep);
    return data[v*width+u];
  };
  snow.update(7.99, -0.01);
  snow.updateShadowHeights();
  const unmarked = sample(8, 0);
  assert.ok(unmarked > 1.32);
  snow.pack.stamp(8, 0, 0, 1, 0.4);
  snow.update(8.01, 0.01);
  snow.updateShadowHeights();
  const groove = sample(8, 0);
  assert.ok(groove < unmarked - 0.15);
  assert.ok(sample(8.4, 0) > unmarked);
  assert.equal(groove, snow.meshes.get('1,0').mesh.geometry.attributes.position.getY(0));
  snow.update(19, 0);
  snow.updateShadowHeights();
  assert.ok(sample(8, 0) < groove, 'the shader lowers snow in the transition to terrain');
  snow.clear();
});
