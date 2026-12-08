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
import { deciduousTree, prevailingWind, woodsWind } from '../src/forest.js';
import { SeasonalGround } from '../src/seasonal-ground.js';

test('the replay enters two-sided mixed woods with open pavement and bounded, recurring gust releases', () => {
  const raster = readFileSync(new URL('../assets/shuksan.u16', import.meta.url));
  const world = createWorld(83472, carveBedrock(new Uint16Array(raster.buffer, raster.byteOffset, raster.length / 2)));
  const car = newCarState(world, 465), center = world.aspenWoodsCenter(car.s);
  assert.equal(woodsDensity(car.s, center), 1);
  assert.equal(woodsDensity(0, world.aspenWoodsCenter(0)), 0);
  assert.equal(woodsDensity(center + 128, center), 1);
  assert.ok(woodsDensity(center - 190, center) > 0);
  assert.equal(woodsDensity(center + 325, center), 0);
  const id = 3, tile = buildTerrain(world, id, 0);
  const broadleaves = ['aspen', 'oak', 'maple'].map(species => {
    const mesh = new THREE.InstancedMesh(deciduousTree(species), new THREE.MeshBasicMaterial(), WOODS_TREES);
    mesh.name = species;
    mesh.count = 0;
    return mesh;
  });
  plantAspenWoods(world, tile, id, broadleaves, center);
  let left = 0, right = 0, interior = 0;
  for (const mesh of broadleaves) {
    assert.ok(mesh.count >= 12, mesh.name);
    const far = deciduousTree(mesh.name, true);
    assert.deepEqual(far.userData.crownCenters, mesh.geometry.userData.crownCenters);
    assert.ok(far.index.count < mesh.geometry.index.count / 2);
    const poses = mesh.instanceMatrix.array;
    for (let i = 0; i < mesh.count; i++) {
      const x = poses[16 * i + 12], s = -poses[16 * i + 14], offset = x - world.centerX(s);
      assert.ok(Math.abs(offset) > ROAD_EDGE + 3.1);
      if (Math.abs(offset) > 80) interior++;
      if (offset < 0) left++; else right++;
    }
  }
  assert.ok(left >= 32 && right >= 32);
  assert.ok(interior > 30);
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
  const before = new Map(litter.map(l => [l, [l.x, l.z]]));
  const blown = new Set(), falling = new Map(), shedding = new Set(), farLeaves = new Set();
  const surfaces = l => Math.abs(l.x - world.centerX(-l.z));
  let previous = null, events = 0, releaseFrames = 0, quiet = false, strongSeconds = 0;
  for (let i = 0; i < 420; i++) {
    const strength = ground.woodsGust(car, 0.05);
    assert.ok(Math.abs(woodsWind.value.z - prevailingWind.x * strength) < 1e-8);
    assert.ok(Math.abs(woodsWind.value.w - prevailingWind.y * strength) < 1e-8);
    if (strength > 0.8 && events === 1) strongSeconds += 0.05;
    if (ground.gust && ground.gust !== previous) events++;
    if (events === 1 && ground.gust) {
      const lastCount = falling.size;
      for (const c of cells) {
        for (const idx of c.active) {
          const l = c.leaves[idx];
          if (before.has(l)) blown.add(l);
          else if (!falling.has(l)) {
            assert.ok(c.crowns.some(p => Math.hypot(p.x - l.x, p.y - l.y, p.z - l.z) < 2.5));
            falling.set(l, [l.x, l.z, l.y]);
            shedding.add(c);
          }
        }
      }
      for (const l of ground.distantDrops) farLeaves.add(l);
      if (falling.size > lastCount) releaseFrames++;
    }
    if (events && !ground.gust) quiet = true;
    previous = ground.gust;
    ground.leaves(root, [], true, 0, 0.05);
  }
  assert.ok(events >= 2 && strongSeconds > 3 && quiet);
  assert.equal(shedding.size, cells.filter(c => c.crowns).length);
  assert.ok(releaseFrames > 12, 'crown releases are staggered throughout the gust');
  assert.ok(ground.distantCrowns.length && farLeaves.size >= 4 * ground.distantCrowns.length);

  assert.ok(cells.every(c => c.mesh.count <= c.settledCount + 32));
  const landed = [...blown].filter(l => !l.airborne);
  assert.ok(landed.some(l => surfaces(l) < ROAD_EDGE));
  assert.ok(landed.some(l => surfaces(l) > ROAD_EDGE && surfaces(l) < ROAD_EDGE + 2));
  assert.ok(landed.some(l => surfaces(l) > ROAD_EDGE + 5));
  for (const leaf of landed) {
    const [x, z] = before.get(leaf);
    assert.ok((leaf.x - x) * prevailingWind.x + (leaf.z - z) * prevailingWind.y > 0.75);
  }
  for (const [leaf, [x, z, y]] of falling) {
    assert.ok(leaf.y < y - 4 || Math.abs(leaf.y - ground.floor(leaf.x, leaf.z)) < 0.08);
    assert.ok((leaf.x - x) * prevailingWind.x + (leaf.z - z) * prevailingWind.y > 2);
  }
  ground.clear();
  assert.deepEqual(woodsWind.value.toArray(), [0, 0, 0, 0]);
});

test('a released leaf accelerates into the prevailing air and follows it at different frame rates', () => {
  const ground = new SeasonalGround(new THREE.Scene(), { seed: 83472 }, () => 0);
  const travel = [];
  woodsWind.value.set(0, 0, prevailingWind.x, prevailingWind.y);
  try {
    for (const fps of [30, 60, 120]) {
      const leaf = { x: 0, y: 10, z: 0, vx: 0, vy: 0, vz: 0, tilt: 0, yaw: 0, spin: 3, scale: 1, phase: 2 };
      for (let i = 0; i < fps * 1.5; i++) ground.advect(leaf, 1 / fps);
      assert.ok(leaf.vx * prevailingWind.x + leaf.vz * prevailingWind.y > 7.7);
      assert.ok(leaf.y < 10 && leaf.y > 6);
      travel.push(leaf.x * prevailingWind.x + leaf.z * prevailingWind.y);
    }
    assert.ok(Math.max(...travel) - Math.min(...travel) < 0.13);
  } finally {
    woodsWind.value.setScalar(0);
  }
});
