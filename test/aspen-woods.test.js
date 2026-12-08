import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import * as THREE from 'three/webgpu';
import { createWorld } from '../src/world.js';
import { buildTerrain, tileSurface } from '../src/terrain.js';
import { newCarState, ROAD_EDGE } from '../src/route.js';
import { plantAspenWoods, woodsDensity, WOODS_TREES } from '../src/aspen-woods.js';
import { SeasonalGround } from '../src/seasonal-ground.js';

test('the replay enters two-sided aspen woods with open pavement and bounded, recurring gust releases', () => {
  const raster = readFileSync(new URL('../assets/shuksan.u16', import.meta.url));
  const world = createWorld(83472, new Uint16Array(raster.buffer, raster.byteOffset, raster.length / 2));
  const car = newCarState(world, 465), center = world.aspenWoodsCenter(car.s);
  assert.equal(woodsDensity(car.s, center), 1);
  assert.equal(woodsDensity(0, world.aspenWoodsCenter(0)), 0);
  const id = 3, tile = buildTerrain(world, id, 0);
  const aspens = new THREE.InstancedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial(), WOODS_TREES);
  aspens.count = plantAspenWoods(world, tile, id, aspens, center);
  const poses = aspens.instanceMatrix.array;
  let orange = 0, yellow = 0, left = 0, right = 0;
  for (let i = 0; i < aspens.count; i++) {
    const x = poses[16 * i + 12], s = -poses[16 * i + 14], offset = x - world.centerX(s);
    assert.ok(Math.abs(offset) > ROAD_EDGE + 2.8);
    if (offset < 0) left++; else right++;
    if (aspens.instanceColor.getY(i) > 0.9) yellow++; else orange++;
  }
  assert.ok(left >= 15 && right >= 15 && yellow > 3 && orange > yellow * 2);
  const ground = new SeasonalGround(new THREE.Scene(), world, (s, x) => tileSurface(tile, id, s, x, 0));
  ground.updateAspens(car, new Map([['3:0', { id, band: 0, aspens }]]), 1);
  const cells = [...ground.cells.values()], litter = cells.flatMap(c => c.leaves);
  const paved = litter.filter(l => Math.abs(l.x - world.centerX(-l.z)) < ROAD_EDGE);
  assert.ok(paved.length > 800 && litter.length < 9000);
  const root = new THREE.Object3D();
  root.position.set(car.x, world.roadHeight(car.s), -car.s);
  let peak = 0, events = 0, previous = null, quiet = false;
  for (let i = 0; i < 280; i++) {
    const strength = ground.woodsGust(car, 0.05);
    peak = Math.max(peak, strength);
    if (ground.gust && ground.gust !== previous) {
      events++;
      assert.ok(ground.gust.z < -car.s - 5);
      assert.ok(cells.some(c => c.leaves.slice(c.settledCount).some(l => l.y > c.base + 3)));
      assert.ok(paved.some(l => l.airborne));
    }
    if (events && !ground.gust) quiet = true;
    previous = ground.gust;
    ground.leaves(root, [], true, 0, 0.05, strength);
  }
  assert.ok(events >= 2 && peak > 0.95 && quiet);
  assert.ok(cells.every(c => c.mesh.count <= c.settledCount + 16));
  ground.clear();
  assert.equal(ground.woodsGust({ ...car, s: 0 }, 1), 0);
});
