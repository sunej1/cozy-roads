import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import * as THREE from 'three/webgpu';
import { Meadow } from '../src/meadow.js';
import { carveBedrock } from '../src/highlands.js';
import { createWorld } from '../src/world.js';
import { buildTerrain, tileSurface } from '../src/terrain.js';
import { newCarState, ROAD_EDGE } from '../src/route.js';
import { plantAspenWoods, woodsDensity, WOODS_TREES } from '../src/aspen-woods.js';
import { deciduousTree } from '../src/forest.js';
import { SeasonalGround } from '../src/seasonal-ground.js';

test('the replay enters two-sided mixed woods with open pavement and bounded, recurring gust releases', () => {
  const raster = readFileSync(new URL('../assets/shuksan.u16', import.meta.url));
  const world = createWorld(83472, carveBedrock(new Uint16Array(raster.buffer, raster.byteOffset, raster.length / 2)));
  const car = newCarState(world, 465), center = world.aspenWoodsCenter(car.s);
  assert.equal(woodsDensity(car.s, center), 1);
  assert.equal(woodsDensity(0, world.aspenWoodsCenter(0)), 0);
  assert.equal(woodsDensity(center + 128, center), 1);
  assert.ok(woodsDensity(center - 190, center) > 0);
  assert.equal(woodsDensity(center + 203, center), 0);
  const id = 3, tile = buildTerrain(world, id, 0);
  const broadleaves = ['aspen', 'oak', 'maple'].map(species => {
    const mesh = new THREE.InstancedMesh(deciduousTree(species), new THREE.MeshBasicMaterial(), WOODS_TREES);
    mesh.name = species;
    mesh.count = 0;
    return mesh;
  });
  plantAspenWoods(world, tile, id, broadleaves, center);
  let left = 0, right = 0;
  for (const mesh of broadleaves) {
    assert.ok(mesh.count >= 12, mesh.name);
    const far = deciduousTree(mesh.name, true);
    assert.deepEqual(far.userData.crownCenters, mesh.geometry.userData.crownCenters);
    assert.ok(far.index.count < mesh.geometry.index.count / 2);
    const poses = mesh.instanceMatrix.array;
    for (let i = 0; i < mesh.count; i++) {
      const x = poses[16 * i + 12], s = -poses[16 * i + 14], offset = x - world.centerX(s);
      assert.ok(Math.abs(offset) > ROAD_EDGE + 3.1);
      if (offset < 0) left++; else right++;
    }
  }
  assert.ok(left >= 32 && right >= 32);
  const ground = new SeasonalGround(new THREE.Scene(), world, (s, x) => tileSurface(tile, id, s, x, 0));
  ground.updateAspens(car, new Map([['3:0', { id, band: 0, broadleaves }]]), 1);
  const cells = [...ground.cells.values()], litter = cells.flatMap(c => c.leaves);
  const paved = litter.filter(l => Math.abs(l.x - world.centerX(-l.z)) < ROAD_EDGE);
  assert.ok(paved.length > 800 && litter.length < 18000);
  assert.ok(litter.length - paved.length > 9000);
  const meadow = new Meadow(new THREE.Scene(), world, ground.height);
  const grassUnderTrees = autumn => {
    meadow.setAutumn(autumn);
    const cell = meadow.plant(Math.floor((car.x + 9) / 16), Math.floor(car.s / 16), false);
    meadow.cells.set('core', cell);
    const m = cell.mesh.instanceMatrix.array;
    let count = 0;
    for (let i = 0; i < cell.mesh.count; i++) {
      if (Math.abs(m[16 * i + 12] - world.centerX(-m[16 * i + 14])) < 28) count++;
    }
    return count;
  };
  const summer = grassUnderTrees(false);
  assert.ok(summer > 0);
  assert.equal(grassUnderTrees(true), 0);
  assert.equal(grassUnderTrees(false), summer);
  const root = new THREE.Object3D();
  root.position.set(car.x, world.roadHeight(car.s), -car.s);
  let peak = 0, events = 0, previous = null, quiet = false;
  const before = new Map(litter.map(l => [l, [l.x, l.z]]));
  const known = new Set(litter);
  let blown, falling;
  for (let i = 0; i < 360; i++) {
    const strength = ground.woodsGust(car, 0.05);
    peak = Math.max(peak, strength);
    if (ground.gust && ground.gust !== previous) {
      events++;
      assert.ok(ground.gust.z < -car.s - 5);
      const source = cells.find(c => c.x === ground.gust.x && c.z === ground.gust.z);
      const released = source.leaves.filter(l => !known.has(l));
      for (const leaf of released) known.add(leaf);
      assert.equal(released.length, 48);
      if (!falling) falling = released.map(l => [l, l.x, l.z, l.y]);
      for (const leaf of released) {
        assert.ok(leaf.y > source.base + 3);
        assert.ok(source.crowns.some(p => Math.hypot(p.x - leaf.x, p.y - leaf.y, p.z - leaf.z) < 2.5));
      }
      if (!blown) blown = litter.filter(l => l.airborne);
      assert.ok(blown.some(l => paved.includes(l)) && blown.some(l => !paved.includes(l)));
    }
    if (events && !ground.gust) quiet = true;
    previous = ground.gust;
    ground.leaves(root, [], true, 0, 0.05, strength);
  }
  assert.ok(events >= 2 && peak > 0.95 && quiet);
  assert.ok(cells.every(c => c.mesh.count <= c.settledCount + 96));
  const settled = blown.filter(l => !l.airborne);
  assert.ok(settled.some(l => paved.includes(l)) && settled.some(l => !paved.includes(l)));
  for (const leaf of settled) {
    const [x, z] = before.get(leaf);
    assert.ok((leaf.x - x) * 0.84 - (leaf.z - z) * 0.54 > 0.75);
  }
  for (const [leaf, x, z, y] of falling) {
    assert.ok(leaf.y < y - 4);
    assert.ok((leaf.x - x) * 0.84 - (leaf.z - z) * 0.54 > 6);
  }
  ground.clear();
  assert.equal(ground.woodsGust({ ...car, s: 0 }, 1), 0);
});
