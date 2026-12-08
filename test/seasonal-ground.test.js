import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three/webgpu';
import { SeasonalGround } from '../src/seasonal-ground.js';
import { SnowSurface } from '../src/snow.js';

const world = {
  seed: 17, section: () => ({ x: 0, trees: 1 }), centerX: () => 0,
  roadHeight: () => 1, waterLevel: () => -10, shoreDistance: () => -50,
};
const wheel = { pivot: new THREE.Object3D() };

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
  ground.updatePowder(new THREE.PerspectiveCamera(), 0.05);
  assert.ok(ground.puffs.count > 0);
  ground.updatePowder(new THREE.PerspectiveCamera(), 2);
  assert.equal(ground.puffs.count, 0);
});

test('tires sweep through actual fallen leaves that tumble, land, and clear on season change', () => {
  const scene = new THREE.Scene(), root = new THREE.Object3D();
  const ground = new SeasonalGround(scene, world, () => 1);
  ground.leaves(root, [wheel], true, 0, 0);
  const leaf = ground.cells.get('0,0').leaves[0];
  const startX = leaf.x;
  root.position.set(leaf.x, 1.4, leaf.z - 0.3);
  ground.leaves(root, [wheel], false, 12, 0.02);
  ground.leaves(root, [wheel], true, 12, 0.02);
  root.position.z += 0.4;
  ground.leaves(root, [wheel], true, 12, 0.02);
  assert.ok(leaf.airborne && leaf.y > ground.floor(leaf.x, leaf.z));
  for (let i = 0; i < 100; i++) ground.leaves(root, [wheel], false, 0, 0.033);
  assert.equal(leaf.airborne, false);
  assert.notEqual(leaf.x, startX);
  assert.equal(leaf.y, ground.floor(leaf.x, leaf.z));
  ground.clear();
  assert.equal(ground.cells.size, 0);
  assert.equal(scene.children.length, 1);
});
