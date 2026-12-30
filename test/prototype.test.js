import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { CHUNK_LENGTH, drive, newCarState, spawnStation, roadBend, restrictedPassing, ROAD_EDGE, LANE_CENTER, surfaceAt, approachingDeepWater, TOUR_SPEED } from '../src/route.js';
import { bandBounds, bandColumns, buildTerrain, buildWater, gravelWidth, terrainBand, tileSurface, TERRAIN_COLUMNS } from '../src/terrain.js';
import { createWorld as seededWorld, DEFAULT_SEED, parseSeed, REGION_LENGTH } from '../src/world.js';
import { carveBedrock } from '../src/highlands.js';
import { updateOutcrops } from '../src/outcrops.js';
import { WorldView, puddleGeometry, roadGeometry } from '../src/world-view.js';
import { Box3, DynamicDrawUsage, Frustum, OrthographicCamera, Scene } from 'three/webgpu';
import { coveredStrips, Horizon, mountainPage } from '../src/horizon.js';
import { GARAGE_ORDER, VEHICLES, vehicleId } from '../src/vehicles.js';
import { DrivingInputBudget, RecentFrames, ResolutionBudget, summarize, PacingTrial } from '../src/timing.js';

const raster = readFileSync(new URL('../assets/shuksan.u16', import.meta.url));
const elevations = carveBedrock(new Uint16Array(raster.buffer, raster.byteOffset, raster.byteLength / 2));
const createWorld = seed => seededWorld(seed, elevations);

test('pacing skips early callbacks, resets on pause and avoids catch-up bursts', () => {
  const trial = new PacingTrial();
  assert.equal(trial.skip(100, true), false);
  assert.equal(trial.skip(116, true), true);
  assert.equal(trial.skip(130.5, true), false);
  assert.equal(trial.skip(159, true), true);
  assert.equal(trial.skip(250, true), false);
  assert.equal(trial.skip(257, true), true);
  assert.ok(Number.isFinite(trial.resumedAt));
  assert.equal(trial.skip(258, false), false);
  assert.equal(trial.resumedAt, undefined);
  assert.equal(trial.skip(260, true), false);
  assert.equal(trial.skippedAt, undefined);
});

test('water forecasts allow an earlier callback without shifting the next deadline', () => {
  const trial = new PacingTrial();
  let forecasts = 0;
  const early = () => { forecasts++; return true; };
  assert.equal(trial.skip(100, true, early), false);
  assert.equal(trial.skip(108, true, early), true);
  assert.equal(trial.skip(116, true, early), false);
  assert.ok(trial.resumedAt >= trial.skippedAt);
  assert.equal(trial.skip(124, true, early), true);
  assert.equal(trial.skip(131, true, early), false);
  assert.equal(trial.skip(146, true, () => false), true);
  assert.equal(trial.skip(148, false, early), false);
  assert.equal(forecasts, 1);
});

test('water forecast respects the ford, reverse motion and changing water level', () => {
  const world = { centerX: () => 0, waterLevel: s => 2 + 0.5 * s };
  const shallow = () => 1.8;
  const car = { s: 0, x: 24, heading: 0, speed: 15 };
  const check = (changes, vehicle = VEHICLES.wagon) =>
    approachingDeepWater({ ...car, ...changes }, world, shallow, vehicle);
  assert.equal(check({}), true);
  assert.equal(check({}, VEHICLES.trail), false);
  assert.equal(check({ speed: -15 }), false);
  assert.equal(check({ speed: -15, heading: Math.PI }), true);
  assert.equal(check({ x: 0 }), false);
  assert.equal(check({ speed: 0 }, VEHICLES.hyper), false);
  assert.equal(check({ s: -0.5 }, VEHICLES.hyper), false);
});

test('pacing discounts only the idle part of an intentional wait', async () => {
  const trial = new PacingTrial(), budget = new DrivingInputBudget();
  budget.update(100);
  budget.hold = 0;
  trial.skippedAt = 115;
  trial.completedAt = 121;
  trial.resumedAt = 130;
  trial.observe(budget, 134);
  assert.equal(budget.samples[0], 25);
  assert.equal(budget.last, 134);
  trial.skippedAt = 151;
  trial.completedAt = 145;
  trial.resumedAt = 168;
  trial.observe(budget, 168);
  assert.equal(budget.samples[1], 17);
  trial.track(Promise.resolve());
  trial.track(new Promise(() => {}));
  await Promise.resolve();
  assert.equal(trial.completedAt, undefined);
  trial.skippedAt = 185;
  trial.resumedAt = 200;
  trial.observe(budget, 202);
  assert.equal(budget.samples[2], 34);
  trial.skippedAt = 219;
  trial.resumedAt = 232;
  trial.completedAt = 234;
  trial.observe(budget, 236);
  assert.equal(budget.samples[3], 34);
  trial.skippedAt = 251;
  trial.completedAt = 255;
  trial.resumedAt = 267;
  trial.observe(budget, 490);
  assert.equal(budget.count, 0);
  assert.equal(budget.last, 490);
});

test('pacing keeps detail when a frame slot is free and remembers a wait across the await', async () => {
  const trial = new PacingTrial(), budget = new DrivingInputBudget();
  for (let i = 0; i < 48; i++) {
    const now = 32 * i;
    assert.equal(trial.skip(now, true), false);
    trial.observe(budget, now);
    trial.track(Promise.resolve());
    await Promise.resolve();
  }
  assert.equal(budget.reduced, false);

  let release;
  trial.track(new Promise(resolve => { release = resolve; }));
  assert.equal(trial.skip(1536, true), false);
  trial.observe(budget, 1536);
  assert.equal(budget.reduced, false);
  trial.track(new Promise(() => {}));
  assert.equal(trial.skip(1568, true), false);
  release();
  await Promise.resolve();
  trial.observe(budget, 1568);
  assert.equal(budget.reduced, true);

  // A new drive must not inherit pressure from the pending submission.
  trial.skip(1584, false);
  trial.track(new Promise(() => {}));
  trial.skip(1600, true);
  assert.equal(trial.waiting, false);
});

test('pacing ignores failed submissions and work that finished before an accepted callback', async () => {
  const trial = new PacingTrial();
  trial.skip(0, true);
  let release;
  trial.track(new Promise(resolve => { release = resolve; }));
  trial.track(Promise.reject(new Error('lost device')));
  assert.equal(trial.skip(16, true), true);
  release();
  await Promise.resolve();
  assert.equal(trial.skip(31, true), false);
  assert.equal(trial.waiting, false);
  assert.equal(trial.completedAt, undefined);
  trial.track(Promise.resolve());
  assert.equal(trial.skip(62, true), false);
  assert.equal(trial.waiting, false);
});

test('driving input resists isolated hitches and recovers only after sustained headroom', () => {
  const budget = new DrivingInputBudget();
  let now = 0;
  function frames(count, ms) {
    for (let i = 0; i < count; i++) budget.update(now += ms);
  }
  frames(60, 25);
  frames(1, 140);
  frames(24, 25);
  assert.equal(budget.reduced, false);
  frames(12, 35);
  assert.equal(budget.reduced, true);
  frames(80, 24);
  assert.equal(budget.reduced, true);
  frames(150, 29);
  assert.equal(budget.reduced, true);
  frames(75, 25);
  assert.equal(budget.reduced, true);
  frames(24, 25);
  assert.equal(budget.reduced, false);
  frames(12, 36);
  assert.equal(budget.reduced, false);
  frames(45, 36);
  assert.equal(budget.reduced, true);
  budget.reset();
  assert.equal(budget.reduced, false);
  frames(30, 36);
  assert.equal(budget.reduced, false);
  frames(1, 1000);
  frames(25, 36);
  assert.equal(budget.reduced, false);
});

test('a water rescue keeps the current input size but discards pre-cut timings', () => {
  const budget = new DrivingInputBudget();
  let now = 0;
  function frames(count, ms) {
    for (let i = 0; i < count; i++) budget.update(now += ms);
  }
  frames(30, 36);
  budget.reset({ keepInputScale: true });
  frames(12, 36);
  assert.equal(budget.reduced, false);
  frames(24, 36);
  assert.equal(budget.reduced, true);
  frames(130, 24);
  budget.reset({ keepInputScale: true });
  assert.equal(budget.reduced, true);
  frames(90, 24);
  assert.equal(budget.reduced, true);
  frames(30, 24);
  assert.equal(budget.reduced, false);
});

test('driving input leaves room for a resize before falling below 30 FPS', () => {
  const budget = new DrivingInputBudget();
  let now = 0;
  for (let i = 0; i < 50; i++) budget.update(now += 1000 / 32);
  assert.equal(budget.reduced, false);
  for (let i = 0; i < 12; i++) budget.update(now += 32);
  assert.equal(budget.reduced, true);

  // A burst of slow frames with a high mean still needs eight slow samples.
  budget.reset();
  for (let i = 0; i < 40; i++) budget.update(now += 22);
  for (let i = 0; i < 7; i++) budget.update(now += 44);
  assert.equal(budget.reduced, false);
  budget.update(now += 44);
  assert.equal(budget.reduced, true);
});

test('adaptive resolution ignores an isolated long frame and responds to sustained pressure', () => {
  const budget = new ResolutionBudget();
  assert.equal(budget.observe(80), false);
  for (let frame = 0; frame < 120; frame++) budget.observe(33.4);
  assert.equal(budget.scale, 1);
  assert.equal(budget.observe(45), false);
  assert.equal(budget.observe(45), true);
  assert.equal(budget.scale, 0.94);
  for (let frame = 0; frame < 551; frame++) budget.observe(16.7);
  assert.equal(budget.scale, 0.94);
  assert.equal(budget.observe(16.7), true);
  assert.equal(budget.scale, 1);
});

test('auto-drive is repeatable and keeps moving past the previous route boundary', () => {
  const world = createWorld();
  const run = () => {
    const car = { ...newCarState(world), speed: TOUR_SPEED };
    for (let step = 0; step < 3600; step++) drive(car, 1 / 120, {}, true, world, () => 0, VEHICLES.wagon);
    return car;
  };
  const car = run();
  assert.deepEqual(car, run());
  assert.ok(Math.abs(car.distance - 600) < 1e-8);
  assert.equal(car.x, world.centerX(car.s) + LANE_CENTER);
  for (let step = 0; step < 18000; step++) drive(car, 1 / 120, {}, true, world, () => 0, VEHICLES.wagon);
  assert.ok(car.s > 3000);
  assert.ok(Math.abs(car.distance - 3600) < 1e-7);
});

test('road position and grade stay independent through reversals and long jumps', () => {
  const world = createWorld(275);
  for (const s of [31.99, 32, 32.25, -0.25, -32, 40000, 32.25, 0]) {
    const fresh = createWorld(275);
    const height = fresh.roadHeight(s, 1.4), x = fresh.centerX(s);
    assert.equal(world.centerX(s), x);
    assert.equal(world.roadHeight(s, 1.4), height);
    world.roadHeight(s - 200);
    assert.equal(world.centerX(s), x);
    assert.equal(world.roadHeight(s, 1.4), height);
  }
});

test('shore queries used by streamed vegetation match the full terrain section', () => {
  for (const seed of [275, 83472]) {
    const world = createWorld(seed);
    for (let s = -8192; s <= 8192; s += 41.125) {
      const full = world.section(s);
      const shore = world.shoreSection(s, full.x);
      assert.equal(shore.x, full.x);
      assert.equal(world.treeDensity(s), full.trees);
      assert.equal(world.turnoutWidth(s), full.turnout);
      assert.deepEqual(shore.pass, full.pass);
      assert.deepEqual(shore.water, full.water);
      assert.deepEqual(shore.lakes, full.lakes);
      const cutoff = (full.water?.level ?? 0) + 2;
      assert.deepEqual(world.shoreSection(s, full.x, cutoff, 2), shore);
      if (full.water) assert.equal(world.shoreSection(s, full.x, cutoff + 1e-6, 2), null);
      for (const offset of [-91, 18, 76]) {
        assert.equal(world.shoreDistance(shore, offset), world.shoreDistance(full, offset));
      }
    }
  }
});

test('distant water strips match the full shoreline at both ends of each lake', () => {
  for (const seed of [275, 83472, 1001]) {
    const world = createWorld(seed);
    const reach = CHUNK_LENGTH / 2;
    for (let id = -256; id <= 256; id++) {
      const s = (id + 0.5) * CHUNK_LENGTH;
      const { lakes } = world.shoreSection(s);
      assert.equal(world.lakeWithin(s, reach), lakes.some(lake => lake.pastHead <= reach));
    }
  }
});

test('meadow shore ceiling bounds the full stream between the edges of each planting cell', () => {
  for (const seed of [275, 83472]) {
    const world = createWorld(seed);
    let bounded = 0;
    for (let start = -8192; start < 8192; start += 16) {
      const ceiling = world.shoreCeiling(start + 8, 8);
      if (!Number.isFinite(ceiling)) continue;
      bounded++;
      for (const offset of [0, 0.001, 4, 8, 12, 15.999, 16]) {
        const row = world.shoreSection(start + offset, 0);
        assert.ok((row.water?.level ?? 0) <= ceiling);
      }
    }
    assert.ok(bounded > 512);
    assert.equal(world.shoreCeiling(0, 8), Infinity);
  }
});

test('autumn leaf water cutoffs match the full level on banks, streams and dry ground', () => {
  let wet = 0, dry = 0;
  for (const seed of [1001, 83472]) {
    const world = createWorld(seed);
    for (let s = -8192; s < 8192; s += 83.25) {
      const row = world.section(s);
      for (const offset of [0, -120, 120, row.water?.center ?? 0]) {
        const x = row.x + offset, level = world.waterLevel(s, x);
        if (level > 0) wet++;
        else dry++;
        for (const margin of [0.03, 0.06, 0.07]) {
          const edge = level + margin;
          for (const y of [edge - 1e-6, edge, edge + 1e-6, edge + 500]) {
            assert.equal(world.belowWaterMargin(s, x, y, margin), y < edge);
          }
        }
      }
    }
  }
  assert.ok(wet && dry);
});

test('the seed fixes the road, all terrain types recur, and lakes close off the roadway', () => {
  assert.equal(parseSeed('?seed=0'), 0);
  assert.equal(parseSeed('?seed=4294967295'), 4294967295);
  assert.equal(parseSeed('?seed=-12'), DEFAULT_SEED);
  const world = createWorld();
  const other = createWorld(275);
  assert.notEqual(world.centerX(230), other.centerX(230));

  for (const start of [0, 4, 40]) {
    const names = Array.from({ length: 4 }, (_, i) => world.biomeAt((start + i) * REGION_LENGTH).name);
    assert.deepEqual(names.sort(), ['Alpine mountains', start % 8 === 0 ? 'Lakeshore' : 'Fjords', 'Pine forest', 'River valley']);
  }

  const start = world.section(0);
  assert.ok(world.sampleTerrain(start, start.lakes[0].lateral) < -1);
  assert.ok(world.sampleTerrain(start, 0) > 0);
  assert.ok(world.sampleTerrain(start, start.lakes[0].lateral - 400) > 1);
  assert.ok(world.sampleTerrain(world.section(350), start.lakes[0].lateral) > 1);
});

test('lane wear meets across road chunks and sealant ends inside each strip', () => {
  const world = createWorld(83472);
  for (const id of [-1, 0, 26, 27]) {
    const a = roadGeometry(world, id).attributes;
    const b = roadGeometry(world, id + 1).attributes;
    const columns = new Set(a.roadOffset.array).size;
    for (let col = 0; col < columns; col++) {
      const last = a.roadWear.count - columns + col;
      assert.equal(a.roadWear.getX(last), b.roadWear.getX(col));
      assert.equal(a.roadWear.getY(last), b.roadWear.getY(col));
      assert.ok(a.roadWear.getZ(last) > 1 && b.roadWear.getZ(col) < -1);
    }
  }
});

test('puddle surfaces meet across chunks and follow the pavement and both gravel shoulders', () => {
  const world = createWorld(83472);
  let seam;
  for (const id of [-1, 0]) {
    const tile = buildTerrain(world, id);
    const { position, roadOffset } = puddleGeometry(world, tile, id).attributes;
    const offsets = new Set(roadOffset.array);
    assert.ok(Math.min(...offsets) < -ROAD_EDGE && Math.max(...offsets) > ROAD_EDGE);
    for (let i = 0; i < position.count; i++) {
      const lateral = roadOffset.getX(i), s = -position.getZ(i);
      const floor = Math.abs(lateral) <= Math.fround(ROAD_EDGE)
        ? world.roadHeight(s, lateral) + 0.03 : tileSurface(tile, id, s, position.getX(i));
      const gap = position.getY(i) - floor;
      assert.ok(gap > 0 && gap < 0.02);
    }
    const stride = offsets.size * 3;
    if (seam) assert.deepEqual(position.array.slice(0, stride), seam);
    seam = position.array.slice(-stride);
  }
});

test('terrain tiles match across boundaries regardless of build order', () => {
  const world = createWorld();
  for (const index of [-1, 0, 12, 290]) {
    const next = buildTerrain(world, index + 1);
    const tile = buildTerrain(world, index);
    const stride = TERRAIN_COLUMNS.length * 3;
    assert.deepEqual(tile.position.slice(-stride), next.position.slice(0, stride));
    assert.deepEqual(tile.normal.slice(-stride), next.normal.slice(0, stride));
    const uvStride = TERRAIN_COLUMNS.length * 4;
    assert.deepEqual(tile.relief.slice(-uvStride), next.relief.slice(0, uvStride));
    assert.deepEqual(tile, buildTerrain(createWorld(), index));
  }
  const lake = buildWater(world, 0);
  assert.ok(lake?.index.length > 0);
  assert.ok(lake.depth.some(value => value === 0) && lake.depth.some(value => value > 15));
  for (const [i, depth] of lake.depth.entries()) {
    const x = lake.position[i * 3], level = lake.position[i * 3 + 1], s = -lake.position[i * 3 + 2];
    assert.ok(Math.abs(depth - Math.max(0, level - world.terrainHeight(s, x - world.centerX(s)))) < 0.001);
  }
  const river = buildWater(world, 6);
  assert.equal(river.hasLake, false);
  assert.equal(lake.hasLake, true);
  assert.ok(river.flow.some((value, i) => i % 3 === 1 && value > 0.5));
  const next = buildWater(world, 7);
  for (const [field, stride] of [['position', 39], ['flow', 39], ['depth', 13], ['banks', 26], ['channel', 26], ['obstacle', 39]]) {
    assert.deepEqual(river[field].slice(-stride), next[field].slice(0, stride));
  }
});

test('terrain bands stitch across the lateral grid and stream away from the road', () => {
  const world = createWorld();
  assert.equal(terrainBand(959), 0);
  assert.equal(terrainBand(960), 1);
  assert.equal(terrainBand(-960), -1);
  for (const [left, right] of [[-2, -1], [-1, 0], [0, 1], [1, 2]]) {
    assert.equal(bandBounds(left)[1], bandBounds(right)[0]);
    const outerRows = CHUNK_LENGTH / 4 + 1;
    const west = buildTerrain(world, 2, left);
    const east = buildTerrain(world, 2, right);
    for (const attribute of ['position', 'relief', 'normal']) {
      const width = attribute === 'relief' ? 4 : 3;
      const westStride = west[attribute].length / outerRows;
      const eastStride = east[attribute].length / outerRows;
      for (let row = 0; row < outerRows; row++) {
        const last = (row + 1) * westStride;
        const first = row * eastStride;
        assert.deepEqual(west[attribute].slice(last - width, last), east[attribute].slice(first, first + width));
      }
    }
  }
});

test('manual steering can leave the road, turn back and reverse', () => {
  const world = createWorld();
  const flat = () => 0;
  const car = newCarState(world);
  for (let i = 0; i < 300; i++) drive(car, 1 / 120, { throttle: true, right: true }, false, world, flat, VEHICLES.retro);
  assert.ok(Math.abs(car.x - world.centerX(car.s)) > ROAD_EDGE + 4);
  assert.equal(surfaceAt(car, world, flat), 'Off road');
  assert.ok(Math.cos(car.heading) < 0);
  const beforeReverse = car.distance;
  for (let i = 0; i < 470; i++) drive(car, 1 / 120, { brake: true }, false, world, flat, VEHICLES.retro);
  assert.ok(car.speed < 0 && car.distance > beforeReverse);
});

test('handbrake stops either direction, holds on a slope and releases to gravity', () => {
  const world = { centerX: () => 0, routePose: () => ({ length: 1, yaw: 0 }) };
  for (const grade of [-0.25, 0.25]) {
    const height = s => 200 + grade * s;
    for (const speed of [-8, 16]) {
      const car = { ...newCarState(world), speed };
      const step = (input) => drive(car, 1 / 120, input, false, world, height, VEHICLES.wagon);
      const held = { handbrake: true, throttle: speed > 0, brake: speed < 0 };
      step(held);
      assert.ok(Math.abs(car.speed) < Math.abs(speed) && car.speed * speed > 0);
      for (let i = 0; i < 240; i++) step(held);
      const stopped = car.s;
      for (let i = 0; i < 120; i++) step(held);
      assert.ok(car.speed === 0);
      assert.equal(car.s, stopped);
      car.parkedBrake = true;
      for (let i = 0; i < 120; i++) step({});
      assert.equal(car.s, stopped);
      assert.equal(Math.abs(car.speed), 0);
      step({ throttle: true });
      assert.equal(car.parkedBrake, false);
      car.speed = 0;
      step({});
      assert.ok(car.speed * grade < 0);
    }
  }
});

test('vehicle response differs between pavement and steep trails', () => {
  const world = { centerX: () => 0, routePose: () => ({ length: 1, yaw: 0 }) };
  const flat = () => 0;
  const climb = s => 0.64 * s;
  const run = (vehicle, height, x) => {
    const car = { ...newCarState(world), x };
    for (let frame = 0; frame < 1080; frame++) drive(car, 1 / 120, { throttle: true }, false, world, height, vehicle);
    return car;
  };
  assert.equal(vehicleId('__proto__'), 'wagon');
  assert.ok(run(VEHICLES.hyper, flat, 0).speed > run(VEHICLES.retro, flat, 0).speed);
  assert.ok(run(VEHICLES.retro, flat, 0).speed > run(VEHICLES.wagon, flat, 0).speed);
  assert.ok(run(VEHICLES.trail, climb, 40).distance > 10);
  assert.ok(run(VEHICLES.hyper, climb, 40).distance < 1);
});

test('rolling samples preserve order and benchmark math includes slow frames', () => {
  const recent = new RecentFrames(4);
  for (const frame of [8, 10, 14, 16, 40]) recent.add(frame);
  assert.deepEqual([...recent.values()], [10, 14, 16, 40]);
  const stats = summarize(recent.values());
  assert.equal(stats.fps, 50);
  assert.equal(stats.medianMs, 15);
  assert.ok(Math.abs(stats.p95Ms - 36.4) < 1e-8);
  assert.equal(stats.framesOver33Ms, 1);
  assert.equal(stats.maxMs, 40);
  recent.clear();
  assert.equal(summarize(recent.values()), null);
});

test('terrain coverage keeps signed road stations and adjacent bands separate', () => {
  const chunks = new Map();
  for (const [id, band] of [[-9, 0], [-8, 0], [-1, 0], [0, 0], [1, 0], [7, 0], [8, 0], [1, -1], [-1, 1]]) {
    chunks.set(id + ':' + band, { id, band });
  }
  const coverage = coveredStrips(chunks);
  assert.deepEqual(coverage.get(0), new Map([[-2, 128], [-1, 129], [0, 131], [1, 1]]));
  assert.deepEqual(coverage.get(-1), new Map([[0, 2]]));
  assert.deepEqual(coverage.get(1), new Map([[-1, 128]]));
  chunks.delete('-1:0');
  assert.equal(coveredStrips(chunks).get(0).get(-1), 1);
});

test('horizon culling keeps grazing views but rejects empty space inside the bounding sphere', () => {
  const world = createWorld(83472);
  const horizon = new Horizon(new Scene(), world, undefined, new Map());
  horizon.update({ s: 512, x: world.centerX(512) }, true, 0, false);
  const mesh = horizon.pages.get('0:0').mesh;
  const { max } = new Box3().setFromBufferAttribute(mesh.geometry.attributes.position);
  const view = left => new Frustum().setFromProjectionMatrix(
    new OrthographicCamera(left, left + 20, 2000, -2000, 0, 2000).projectionMatrix);
  assert.equal(view(max.x + 1).intersectsObject(mesh), true);
  assert.equal(mesh.intersectsFrustum(view(max.x + 1)), false);
  assert.equal(mesh.intersectsFrustum(view(max.x - 1)), true);
});

test('mountain indices upload on a strip change and survive repeated draws', () => {
  const world = createWorld(83472), chunks = new Map();
  const horizon = new Horizon(new Scene(), world, undefined, chunks);
  const focus = { s: 512, x: world.centerX(512) };
  horizon.update(focus, true, 0, false);
  const { geometry } = horizon.pages.get('0:0').mesh;
  const index = geometry.index, version = index.version;
  const original = index.array.slice(0, geometry.drawRange.count);
  assert.notEqual(index.usage, DynamicDrawUsage);
  index.clearUpdateRanges();
  horizon.update(focus, true, 1, false);
  assert.equal(index.version, version);
  assert.deepEqual(index.updateRanges, []);
  chunks.set('1:0', { id: 1, band: 0 });
  horizon.update(focus, true, 2, false);
  assert.ok(geometry.drawRange.count < original.length);
  assert.equal(index.version, version + 1);
  assert.deepEqual(index.updateRanges, [geometry.drawRange]);
  chunks.clear();
  horizon.update(focus, true, 3, false);
  assert.equal(index.version, version + 2);
  assert.deepEqual(index.updateRanges, [{ start: 0, count: original.length }]);
  assert.deepEqual(index.array.slice(0, geometry.drawRange.count), original);
});

test('regular mountain pages share indices but sample their own terrain and seams', () => {
  const world = createWorld(275);
  for (const divisions of [32, 64]) {
    const west = mountainPage(world, -2, -1, divisions);
    const east = mountainPage(createWorld(83472), 4, 3, divisions);
    assert.equal(east.lod, west.lod);
    assert.notEqual(east.position, west.position);
    assert.notDeepEqual(east.errors, west.errors);
    assert.equal(east.position.length, west.position.length);
    for (const strip of east.lod) for (const level of strip) {
      for (const id of level) assert.ok(id * 3 < east.position.length);
    }
    // Equal width alone is insufficient. The road adds extra edge points.
    const center = mountainPage(world, 0, 0, divisions);
    assert.notEqual(center.lod, mountainPage(world, 1, 0, divisions).lod);
  }
  assert.notEqual(mountainPage(world, 2, 0, 16).lod, mountainPage(world, 2, 1, 16).lod);
});

test('mixed-detail mountain clusters share their actual drawn edges with each other and driving tiles', () => {
  const world = createWorld(275);
  const west = mountainPage(world, 1, -1, 64);
  const east = mountainPage(world, 2, -1, 32);
  const strip = 5;
  function seam(page, level) {
    const result = [];
    for (const id of new Set(page.lod[strip][level])) {
      const p = Array.from(page.position.slice(id * 3, id * 3 + 3));
      if (Math.abs(p[0] - world.centerX(-p[2]) - 960) < 0.001) result.push(p);
    }
    return result.sort((a, b) => b[2] - a[2]);
  }
  const boundary = seam(west, 0);
  assert.equal(boundary.length, CHUNK_LENGTH / 4 + 1);
  const driving = buildTerrain(world, -8 + strip, 1);
  for (let i = 0; i < boundary.length; i++) {
    const k = (i * driving.position.length) / boundary.length;
    assert.deepEqual(Array.from(driving.position.slice(k, k + 3)), boundary[i]);
  }
  for (const level of [0, 1, 2]) {
    assert.deepEqual(seam(west, level), boundary);
    assert.deepEqual(seam(east, level), boundary);
  }
  assert.ok(east.lod[strip][2].length < east.lod[strip][0].length);
  assert.ok(west.errors[strip][2] > 0);
  const skyline = mountainPage(world, 2, -1, 16);
  assert.deepEqual(seam(skyline, 0), boundary);
  assert.ok(skyline.position.length < east.position.length);
  const next = mountainPage(world, 1, 0, 32);
  function northEdge(page, strip, level) {
    const points = [...new Set(page.lod[strip][level])].map((id) =>
      Array.from(page.position.slice(3 * id, 3 * id + 3)),
    );
    return points.filter((p) => p[2] === 0).sort((a, b) => a[0] - b[0]);
  }
  assert.deepEqual(northEdge(west, 7, 1), northEdge(next, 0, 2));
  assert.deepEqual(northEdge(west, 7, 2), northEdge(mountainPage(world, 1, 0, 16), 0, 0));
});

test('terrain queries follow fractional shoulders and both outer bands for height and ground cover', () => {
  for (const band of [-1, 0, 1]) {
    const offsets = bandColumns(band);
    // Alternate values at adjacent columns so the wrong interval changes the answer.
    const position = new Float32Array(6 * offsets.length);
    const cover = new Float32Array(2 * offsets.length);
    for (let i = 0; i < cover.length; i++) {
      position[i * 3] = offsets[i % offsets.length];
      cover[i] = (i % offsets.length) % 2;
      position[i * 3 + 1] = 10 - cover[i];
    }
    const tile = { position };
    for (let i = 1; i < offsets.length; i++) {
      for (const t of [0.25, 0.75]) {
        const x = offsets[i - 1] + t * (offsets[i] - offsets[i - 1]);
        const expected = i % 2 ? t : 1 - t;
        assert.ok(Math.abs(tileSurface(tile, -1, -126, x, band) - (10 - expected)) < 1e-9);
        assert.ok(Math.abs(tileSurface(tile, -1, -126, x, band, cover) - expected) < 1e-9);
      }
    }
  }
});

test('surface queries drop cached tiles on removal and replacement', () => {
  const chunks = new Map(), world = { centerX: () => 0, terrainHeight: () => -1 };
  const view = { chunks, world, terrainRevision: 0 };
  const height = () => WorldView.prototype.surfaceHeight.call(view, 1, 0);
  function install(y) {
    const position = new Float32Array(6 * TERRAIN_COLUMNS.length);
    for (let i = 0; i < position.length; i += 3) {
      position[i] = TERRAIN_COLUMNS[(i / 3) % TERRAIN_COLUMNS.length];
      position[i + 1] = y;
    }
    chunks.set('0:0', { id: 0, band: 0, tile: { position }, outcrops: new Map() });
    view.terrainRevision++;
  }
  install(10);
  assert.equal(height(), 10);
  install(20);
  assert.equal(height(), 20);
  chunks.clear();
  view.terrainRevision++;
  assert.equal(height(), -1);
});

test('cliff relief cuts and raises drawn terrain while preserving shores and ground contact', async () => {
  const { BufferAttribute, BufferGeometry, Mesh, MeshBasicMaterial, Raycaster, Vector3 } = await import('three/webgpu');
  const world = createWorld();
  const id = 47;
  const tile = buildTerrain(world, id);
  assert.deepEqual(tile, buildTerrain(createWorld(), id));
  const terrain = new Mesh(
    new BufferGeometry()
      .setAttribute('position', new BufferAttribute(tile.position, 3))
      .setIndex(new BufferAttribute(tile.index, 1)),
    new MeshBasicMaterial(),
  );
  const s = 6121.5;
  for (const lateral of [-293, -242, -145, 2.2]) {
    const x = world.centerX(s) + lateral;
    const ray = new Raycaster(new Vector3(x, 1500, -s), new Vector3(0, -1, 0));
    const [hit] = ray.intersectObject(terrain);
    assert.ok(Math.abs(hit.point.y - tileSurface(tile, id, s, x)) < 0.001);
  }

  const cliffDeltas = [];
  let protectedShore = 0;
  for (const vertex of new Set(tile.index)) {
    const lateral = tile.groundOffsets[vertex * 4];
    const shore = tile.groundOffsets[vertex * 4 + 1];
    const row = world.section(-tile.position[vertex * 3 + 2]);
    const y = tile.position[vertex * 3 + 1];
    if (Math.abs(lateral) <= Math.fround(ROAD_EDGE)) {
      assert.equal(y, Math.fround(world.roadHeight(row.s, lateral)));
    } else if (lateral < -30 && shore >= -38) {
      assert.equal(y, Math.fround(world.naturalHeight(row, lateral)));
      protectedShore++;
    } else if (lateral < -220 && lateral > -360) {
      cliffDeltas.push(y - world.naturalHeight(row, lateral));
    }
  }
  assert.ok(protectedShore > 0);
  assert.ok(cliffDeltas.some(y => y > 8) && cliffDeltas.some(y => y < -8));

  const mid = mountainPage(world, 2, 5, 32);
  const coarseDrawn = new Set(mid.lod.flatMap(levels => Array.from(levels[2])));
  const displaced = [...coarseDrawn].filter(vertex => {
    const row = world.section(-mid.position[vertex * 3 + 2]);
    const lateral = mid.groundOffsets[vertex * 4];
    return Math.abs(mid.position[vertex * 3 + 1] - world.naturalHeight(row, lateral)) > 8;
  });
  assert.ok(displaced.length > 20);
});

test('streamed cliff chips stay grounded, clear the shoreline and support wheels on their actual faces', async () => {
  const { Group, Matrix4, MeshBasicMaterial, Raycaster, Vector3 } = await import('three/webgpu');
  const world = createWorld(), id = 47, band = 0, column = -2;
  const tile = buildTerrain(world, id, band), material = new MeshBasicMaterial();
  const entry = { id, band, tile, outcrops: new Map(), chunk: new Group() };
  const view = { world, chunks: new Map([[id + ':' + band, entry]]) };
  const height = (s, x) => WorldView.prototype.surfaceHeight.call(view, s, x);
  const stream = current => updateOutcrops(world, entry, current, column, 1, material);
  stream(id);
  assert.equal(entry.outcrops.size, 3);
  const { mesh } = entry.outcrops.get(column);
  assert.ok(mesh.count > 0 && mesh.count <= 8 * 8 * 5);
  const matrices = mesh.instanceMatrix.array.slice();
  const vertex = new Vector3(), matrix = new Matrix4();
  const ray = new Raycaster(new Vector3(), new Vector3(0, -1, 0));
  let supported = 0;
  for (let i = 0; i < mesh.count; i++) {
    mesh.getMatrixAt(i, matrix);
    const positions = mesh.geometry.attributes.position;
    for (let j = 0; j < positions.count; j++) {
      vertex.fromBufferAttribute(positions, j).applyMatrix4(matrix);
      const s = -vertex.z, row = world.section(s), lateral = vertex.x - row.x;
      const ground = tileSurface(tile, id, s, vertex.x);
      assert.ok(Math.abs(lateral) > ROAD_EDGE + Math.abs(row.turnout));
      assert.ok(world.shoreDistance(row, lateral) < 0 && vertex.y > (row.water?.level ?? 0));
      assert.ok(vertex.y - ground <= 1.251);
      if (positions.getY(j) < -0.54) assert.ok(vertex.y < ground);
    }
    // Probe inside a cap triangle, including any overlapping higher chip in its cluster.
    const cap = new Vector3();
    for (let j = 39; j < 42; j++) cap.add(vertex.fromBufferAttribute(positions, j));
    cap.divideScalar(3).applyMatrix4(matrix);
    ray.ray.origin.set(cap.x, cap.y + 10, cap.z);
    const [hit] = ray.intersectObject(mesh);
    const ground = tileSurface(tile, id, -cap.z, cap.x);
    assert.ok(hit && Math.abs(height(-cap.z, cap.x) - Math.max(ground, hit.point.y)) < 0.001);
    if (hit.point.y > ground + 0.1) supported++;
  }
  assert.ok(supported > 5);
  stream(id + 4);
  assert.equal(entry.outcrops.size, 0);
  assert.equal(entry.chunk.children.length, 0);
  stream(id);
  assert.deepEqual(entry.outcrops.get(column).mesh.instanceMatrix.array, matrices);
});

test('debris continues across the valley wall base and its fallen blocks support the tires', async () => {
  const { Group, Matrix4, MeshBasicMaterial, Raycaster, Vector3 } = await import('three/webgpu');
  const world = createWorld(), id = 26, tile = buildTerrain(world, id);
  const next = buildTerrain(world, id + 1);
  assert.deepEqual(tile.footslope.slice(-TERRAIN_COLUMNS.length), next.footslope.slice(0, TERRAIN_COLUMNS.length));
  const s = 3426, base = world.centerX(s);
  const cover = x => tileSurface(tile, id, s, base + x, 0, tile.footslope);
  assert.equal(cover(ROAD_EDGE + 2), 0);
  assert.equal(cover(25), 0);
  assert.ok(cover(58) > 0.8);

  const entry = { tile, id, band: 0, chunk: new Group(), outcrops: new Map() };
  const view = { world, chunks: new Map([[id + ':0', entry]]) };
  updateOutcrops(world, entry, id, 2, 0, new MeshBasicMaterial());
  const { mesh } = entry.outcrops.get(2), matrix = new Matrix4();
  const ray = new Raycaster(new Vector3(), new Vector3(0, -1, 0));
  let fallen = 0;
  for (let i = 0; i < mesh.count; i++) {
    mesh.getMatrixAt(i, matrix);
    const [x, y, z] = matrix.elements.slice(12);
    if (tileSurface(tile, id, -z, x, 0, tile.footslope) < 0.32) continue;
    const cross = tileSurface(tile, id, -z, x + 0.5) - tileSurface(tile, id, -z, x - 0.5);
    const along = tileSurface(tile, id, -z + 0.5, x) - tileSurface(tile, id, -z - 0.5, x);
    if (Math.hypot(cross, along) >= 0.94) continue;
    ray.ray.origin.set(x, y + 3, z);
    const [hit] = ray.intersectObject(mesh);
    assert.ok(hit && hit.point.y > tileSurface(tile, id, -z, x));
    assert.ok(Math.abs(WorldView.prototype.surfaceHeight.call(view, -z, x) - hit.point.y) < 0.001);
    fallen++;
  }
  assert.ok(fallen > 2);
});

test('the outer skyline keeps an isolated summit between coarse grid samples', () => {
  const world = {
    section: s => ({s, x: 0, turnout: 0}),
    sampleTerrain: (row, x) => Math.max(0, 61 - Math.hypot(x - 1080, row.s - 352) * 4),
    shoreDistance: () => -128,
    reliefCoordinates: (_row, _x, array) => array.push(0, 0, 0, 1),
  };
  const page = mountainPage(world, 2, 0, 16);
  const drawn = page.lod.flatMap(strip => Array.from(strip[0]));
  assert.ok(drawn.some(id => page.position[id*3 + 1] === 61));
});

test('distant shadow rebuilds stay bounded during a drive and restart after a reversal', async () => {
  const { mountainLight } = await import('../src/mountain-light.js');
  let samples = 0;
  const world = {
    section: () => ({ x: 0 }),
    sampleTerrain: () => { samples++; return 100; },
  };
  const shadows = mountainLight(world, { x: -0.84, y: 0.48, z: 0.23 });
  const start = { x: 0, s: 0 }, next = { x: 0, s: 1536 };
  function count(position, eager = false) {
    samples = 0;
    shadows.update(position, eager);
    return samples;
  }
  const full = count(start, true);
  const batch = count(next);
  assert.ok(batch > 0 && batch < full / 10);
  assert.equal(count(start), 0);
  let total = 0;
  for (let i = 0; i < Math.ceil(full / batch); i++) total += count(next);
  assert.equal(total, full);
  assert.equal(count(next), 0);
});

test('the garage lists every vehicle once with a preview, matching axles and brake lights', () => {
  assert.deepEqual([...GARAGE_ORDER].sort(), Object.keys(VEHICLES).sort());
  for (const id of GARAGE_ORDER) {
    const preview = readFileSync(new URL('../assets/vehicles/previews/' + id + '.webp', import.meta.url));
    assert.equal(preview.toString('ascii', 8, 12), 'WEBP', id);
    const name = ({ retro: 'coupe', trail: 'offroad' })[id] ?? id;
    const bytes = readFileSync(new URL('../assets/vehicles/' + name + '.glb', import.meta.url));
    const json = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)));
    const roots = json.scenes[json.scene].nodes.map(index => json.nodes[index]);
    for (const axle of ['f', 'r']) {
      for (const side of ['l', 'r']) {
        const wheel = roots.find(node => node.name === 'wheel_' + axle + side);
        assert.ok(wheel?.children?.length, name);
        const z = wheel.translation?.[2] ?? wheel.matrix[14];
        const expected = VEHICLES[id].wheelbase * (axle === 'f' ? -0.5 : 0.5);
        assert.ok(Math.abs(z - expected) < 0.001, name);
        if (id === 'hyper' || id === 'roadster') {
          assert.ok(wheel.children.some(i => json.nodes[i].name === 'caliper'), name);
        }
      }
    }
    assert.ok(json.materials.some(m => ['RearLamps', 'Light_Red'].includes(m.name) && m.emissiveFactor[0] > 0), name);
  }
});

test('both 911 wheelbases match their driving models and GT3 RS calipers steer independently of the rims', () => {
  for (const id of ['930', 'gt3rs']) {
    const bytes = readFileSync(new URL('../assets/vehicles/' + id + '.glb', import.meta.url));
    const gltf = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)));
    const wheels = gltf.scenes[gltf.scene].nodes.map(i => gltf.nodes[i]).filter(n => n.name.startsWith('wheel_'));
    for (const side of ['l', 'r']) {
      const [front, rear] = ['f', 'r'].map(axle => wheels.find(n => n.name === 'wheel_' + axle + side));
      assert.ok(Math.abs(rear.translation[2] - front.translation[2] - VEHICLES[id].wheelbase) < 0.001);
      for (const wheel of [front, rear]) {
        assert.equal(Math.sign(wheel.translation[0]), side === 'l' ? -1 : 1);
        if (id === 'gt3rs') assert.ok(wheel.children.some(i => gltf.nodes[i].name === 'caliper'));
      }
    }
  }
});

test('meadow and fir detail levels progressively simplify the same vegetation', () => {
  for (const [file, names] of [
    ['meadow-leaves', ['Meadow', 'MeadowMid', 'MeadowFar']],
    ['fir-canopy', ['Canopy', 'Silhouette']],
  ]) {
    const bytes = readFileSync(new URL('../assets/' + file + '.glb', import.meta.url));
    const model = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)));
    let previous = Infinity;
    for (const name of names) {
      const mesh = model.meshes[model.nodes.find(node => node.name === name).mesh].primitives[0];
      const indices = model.accessors[mesh.indices].count;
      const bounds = model.accessors[mesh.attributes.POSITION];
      assert.ok(indices > 0 && indices % 3 === 0 && indices < previous, name);
      assert.ok(bounds.min[1] <= 0.4 && bounds.max[1] > 0.18);
      previous = indices;
    }
  }
});

test('meadow grass varies from two to four feet and clears sloping pavement and turnouts', async () => {
  const { Matrix4, Scene, Vector3 } = await import('three/webgpu');
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const { Meadow } = await import('../src/meadow.js');
  const bytes = readFileSync(new URL('../assets/meadow-leaves.glb', import.meta.url));
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '');
  // visibleMeadow uses these local extents for the full range of blade detail.
  for (const name of ['Meadow', 'MeadowMid', 'MeadowFar']) {
    const p = scene.getObjectByName(name).geometry.attributes.position;
    for (let i = 0; i < p.count; i++) {
      assert.ok(Math.hypot(p.getX(i), p.getZ(i)) <= 0.71);
      assert.ok(p.getY(i) >= -0.05 && p.getY(i) <= 0.65);
    }
  }
  const blades = scene.getObjectByName('Meadow').geometry;
  const centerX = s => 0.52 * s;
  const turnoutWidth = s => 3 + 2 * Math.sin(s / 7);
  const world = { seed: 17, centerX, turnoutWidth, section: s => ({ x: centerX(s) }) };
  const meadow = new Meadow(new Scene(), world, (s, x) => 40 + 0.25 * (s + x));
  const matrix = new Matrix4(), vertex = new Vector3(), scale = new Vector3();
  const clearance = (x, s, side) => (x - centerX(s)) * side - ROAD_EDGE - Math.max(0, turnoutWidth(s) * side);

  for (const low of [false, true]) {
    const heights = [], bladeHeights = [], cellHeights = [];
    blades.computeBoundingBox();
    let verges = 0;
    for (let cx = -6; cx <= 6; cx++) {
      const cell = meadow.plant(cx, 0, low);
      const { mesh } = cell;
      const first = heights.length;
      mesh.geometry.computeBoundingBox();
      for (let i = 0; i < mesh.count; i++) {
        mesh.getMatrixAt(i, matrix);
        const x = matrix.elements[12], s = -matrix.elements[14];
        const side = Math.sign(x - centerX(s));
        const verge = clearance(x, s, side);
        const heightScale = scale.setFromMatrixScale(matrix).y;
        if (verge >= 4) {
          assert.ok(Math.hypot(matrix.elements[4], matrix.elements[6]) < 0.01, 'upright stems');
          const burial = 40 + 0.25 * (s + x) - matrix.elements[13];
          heights.push(heightScale * mesh.geometry.boundingBox.max.y - burial);
          bladeHeights.push(heightScale * blades.boundingBox.max.y - burial);
        }
        if (verge >= 5) continue;
        verges++;
        for (const { attributes: { position } } of [mesh.geometry, blades]) {
          for (let j = 0; j < position.count; j++) {
            vertex.fromBufferAttribute(position, j).applyMatrix4(matrix);
            const swayRoom = 0.25 * heightScale * Math.max(0, position.getY(j) / 0.5);
            assert.ok(clearance(vertex.x, -vertex.z, side) > swayRoom);
          }
        }
      }
      const local = heights.slice(first).sort((a, b) => a - b);
      if (local.length) cellHeights.push(local[Math.floor(local.length / 2)]);
      meadow.remove(cell);
    }
    assert.ok(Math.max(...cellHeights) - Math.min(...cellHeights) > 0.42, 'distinct short and tall areas');
    assert.ok(verges > 0);
    for (const layer of [heights, bladeHeights]) {
      layer.sort((a, b) => a - b);
      const percentile = q => layer[Math.floor(q * layer.length)];
      assert.ok(Math.abs(percentile(0.1) - 0.61) < 0.06);
      assert.ok(Math.abs(percentile(0.9) - 1.22) < 0.08);
    }
  }
});

test('wildflower colonies recur across signed cell boundaries amid open meadow at both qualities', async () => {
  const { Scene } = await import('three/webgpu');
  const { Meadow } = await import('../src/meadow.js');
  const world = { seed: 17, centerX: () => -1000, turnoutWidth: () => 0, section: () => ({ x: -1000 }) };
  const meadow = new Meadow(new Scene(), world, () => 40);
  for (const low of [false, true]) {
    let empty = 0, mixed = 0, peak = 0, crosses = false;
    const species = new Set();
    for (let s = -5; s <= 5; s++) {
      let previous = new Set();
      for (let x = -5; x <= 5; x++) {
        const cell = meadow.plant(x, s, low), right = new Set();
        if (!cell.flowers.length) empty++;
        if (cell.flowers.length === 3) mixed++;
        for (const group of cell.flowers) {
          const name = group.geometry.name;
          species.add(name);
          peak = Math.max(peak, group.count);
          const matrices = group.instanceMatrix.array;
          assert.equal(group.count % 5, 0, 'five rooted plants per original flower');
          for (let i = 0; i < group.count; i++) {
            const px = matrices[i * 16 + 12], ps = -matrices[i * 16 + 14];
            assert.ok(px >= x * 16 && px <= (x + 1) * 16 && ps >= s * 16 && ps <= (s + 1) * 16);
            if (i % 5) {
              const root = (i - i % 5) * 16;
              assert.ok(Math.hypot(px - matrices[root + 12], ps + matrices[root + 14]) > 0.22);
            }
            const band = Math.floor(ps / 4);
            if (px > (x + 1) * 16 - 2) right.add(name + band);
            if (px < x * 16 + 2 && previous.has(name + band)) crosses = true;
          }
          const replay = meadow.plant(x, s, low);
          assert.deepEqual(replay.flowers.find(f => f.geometry.name === name).instanceMatrix.array, matrices);
          meadow.remove(replay);
        }
        previous = right;
        meadow.remove(cell);
      }
    }
    assert.deepEqual([...species].sort(), ['Anaphalis margaritacea', 'Arnica latifolia', 'Lupinus latifolius']);
    assert.ok(mixed > 5 && empty > 15 && peak >= (low ? 15 : 50) && crosses);
  }
});

test('the shipped cloud shadows follow rays through the density field toward the daytime sun', async () => {
  const { gunzipSync } = await import('node:zlib');
  const { CLOUD_WIDTH: width, CLOUD_LAYERS: layers, CLOUD_BOTTOM, CLOUD_TOP, CLOUD_SCALE_X, CLOUD_SCALE_Z } = await import('../src/cloud-field.js');
  const { daylight } = await import('../src/climate.js');
  const field = gunzipSync(readFileSync(new URL('../assets/cloud-field.bin', import.meta.url)));
  const plane = width ** 2;
  assert.equal(field.length, plane * (2 * layers + 1));
  const shade = field.subarray(-plane);
  const [sx, sy, sz] = daylight.day.direction;
  const wrap = value => ((Math.round(value) % width) + width) % width;
  let clear = 0, dense = 0;
  for (let z = 3; z < width; z += 8) {
    for (let x = 3; x < width; x += 8) {
      let density = 0;
      for (let y = 0; y < layers; y++) {
        const distance = (CLOUD_TOP - CLOUD_BOTTOM) * y / ((layers - 1) * sy);
        const u = wrap(x + distance * sx * CLOUD_SCALE_X * width);
        const v = wrap(z + distance * sz * CLOUD_SCALE_Z * width);
        density += field[((v * layers + y) * width + u) * 2] / 255;
      }
      const transmission = shade[z * width + x] / 255;
      if (density / layers < 0.003) { clear++; assert.ok(transmission > 0.94); }
      if (density / layers > 0.21) { dense++; assert.ok(transmission < 0.53); }
    }
  }
  assert.ok(clear > 0 && dense > 0);
});

test('both wheel tracks survive reversing, streaming and time until the drive resets', async () => {
  const { Object3D } = await import('three/webgpu');
  const { GrassTracks } = await import('../src/grass-tracks.js');
  const world = { centerX: () => -100, turnoutWidth: () => 0 };
  const tracks = new GrassTracks(world), root = new Object3D();
  const tires = [-0.8, 0.8].flatMap(x => [-1.2, 1.2].map(z => {
    const pivot = new Object3D();
    pivot.position.set(x, 0.3, z);
    return { pivot, halfWidth: 0.12 };
  }));
  const update = (x, z, grounded = true) => {
    root.position.set(x, 0, z);
    tracks.update(root, tires, grounded, { x, s: -z });
  };
  const value = (x, z) => {
    const { width, data } = tracks.map.image;
    const i = Math.floor((x - tracks.origin.value.x) / 0.25);
    const j = Math.floor((z - tracks.origin.value.y) / 0.25);
    return data[(j * width + i) * 2];
  };
  update(0, 0, false);
  assert.equal(tracks.active.value, 0);
  for (const z of [0, -3, -6, -9, -6, -3, 0, 3, 6]) update(0, z);
  function checkLanes() {
    for (let z = -9; z <= 6; z += 0.25) {
      assert.equal(value(-0.8, z), 255);
      assert.equal(value(0.8, z), 255);
      assert.equal(value(0, z), 0);
    }
  }
  checkLanes();
  const version = tracks.map.version;
  for (let i = 0; i < 600; i++) update(0, 6);
  assert.equal(tracks.map.version, version, 'parked grass needs no fading or upload');
  update(405, -510);
  update(0, 24, false);
  checkLanes();
  assert.equal(value(0.8, 15), 0, 'teleports never sweep a line between chunks');
  const savedTracks = tracks.tiles;
  tracks.reset();
  update(405, -510, false);
  update(0, 0, false);
  assert.equal(tracks.active.value, 0);
  assert.ok(tracks.data.every(x => x === 0));
  tracks.reset(savedTracks);
  update(0, 0, false);
  checkLanes();
  tracks.reset();

  // One tire is on the grass alongside a right-hand turnout, the other on gravel.
  world.centerX = () => 0;
  world.turnoutWidth = () => 3;
  update(8, 0);
  assert.equal(value(7.2, 1.2), 0);
  assert.equal(value(8.8, 1.2), 255);
});

test('chassis pressure follows the grounded footprint, fades behind it and never touches saved ruts', async () => {
  const { Object3D } = await import('three/webgpu');
  const { GrassTracks } = await import('../src/grass-tracks.js');
  const tracks = new GrassTracks({ centerX: () => -100, turnoutWidth: () => 0 });
  const root = new Object3D();
  tracks.center(0, 0);
  const footprint = { halfWidth: 0.74, halfLength: 2.2, centerZ: -0.3 };
  const sample = (x, z) => {
    const { width, data } = tracks.map.image;
    const i = Math.floor((x - tracks.origin.value.x) / 0.25);
    const j = Math.floor((z - tracks.origin.value.y) / 0.25);
    return data[(j * width + i) * 2 + 1];
  };
  root.position.set(-0.1, 0, -0.1);
  root.rotation.y = Math.PI / 2;
  const step = (grounded = true) => tracks.pressBody(root, footprint, grounded, 0.1);
  step(false);
  assert.equal(sample(0, 0), 0);
  step();
  const pressed = sample(0, 0);
  assert.ok(pressed > 230 && sample(-2, 0) === pressed && sample(0, 1.2) === 0);
  const version = tracks.map.version;
  step();
  assert.equal(tracks.map.version, version);
  root.position.x = 6;
  step();
  const departing = sample(0, 0);
  for (let i = 0; i < 3; i++) step();
  assert.ok(sample(0, 0) > 0 && sample(0, 0) < departing && departing <= pressed);
  for (let i = 0; i < 4; i++) step();
  assert.equal(sample(0, 0), 0);
  assert.equal(sample(6, 0), pressed);
  assert.equal(tracks.tiles.size, 0);
  tracks.reset();
  assert.equal(sample(6, 0), 0);
  assert.ok(tracks.data.every(v => !v));
});

test('canopy shade follows planted trees across chunk and field boundaries', async () => {
  const { canopyShade } = await import('../src/canopy-shade.js');
  const { Matrix4 } = await import('three/webgpu');
  const canopy = canopyShade();
  let map;
  canopy.ambient.traverse(node => { if (node.isTextureNode) map = node.value; });
  const tree = new Matrix4().makeTranslation(7.5, 0, -129);
  const stand = { count: 1, instanceMatrix: { array: tree.elements } };
  const chunks = new Map([['1:0', { id: 1, trees: stand, broadleaves: [] }]]);
  for (const x of [0, 32]) {
    canopy.update({ x, s: 128 }, chunks, 1);
    const { data, width } = map.image;
    // The field scrolls in 24-texel steps. Check both the local ground
    // cover and the broader, weaker occlusion of diffuse skylight.
    const u = Math.floor((7.5 - Math.round(x / 30) * 30) / 1.25 + width / 2);
    const v = Math.floor((120 - 129) / 1.25 + width / 2);
    const index = 2 * (v * width + u);
    assert.ok(data[index] > 120);
    assert.equal(data[index + 2 * 6], 0);
    assert.ok(data[index + 1] > data[index + 2 * 3 + 1]);
    assert.ok(data[index + 2 * 3 + 1] > 0);
    assert.equal(data[index + 2 * 8 + 1], 0);
    const version = map.version;
    canopy.update({ x, s: 128 }, chunks, 1);
    assert.equal(map.version, version);
  }
  canopy.update({ x: 32, s: 128 }, new Map(), 2);
  assert.ok(map.image.data.every(x => x === 0));
});

test('the shadow behind an isolated ridge follows the sun from either side of the route', async () => {
  const { mountainLight } = await import('../src/mountain-light.js');
  const { DataUtils } = await import('three/webgpu');
  const world = {
    section: s => ({ x: 0, s }),
    sampleTerrain: (row, x) => Math.abs(x + 168) < 1 && Math.abs(row.s - 24) < 1 ? 1300 : 0,
  };
  for (const direction of [-1, 1]) {
    const sun = { x: -1, y: 0.5, z: direction };
    const light = mountainLight(world, sun);
    light.update({ x: 0, s: 0 }, true);
    let map;
    light.visibility.traverse(node => { if (node.isTextureNode) map = node.value; });
    const { data, width } = map.image;
    const height = (x, s) => DataUtils.fromHalfFloat(data[Math.floor(s / 48 + width / 2) * width + Math.floor(x / 48 + width / 2)]);
    assert.ok(height(24, 24 + direction * 192) > 1000);
    assert.ok(height(24, 24 - direction * 192) < 1);
    sun.x = 1;
    light.invalidate();
    light.update({ x: 0, s: 0 }, true);
    assert.ok(height(-360, 24 + direction * 192) > 1000);
    assert.ok(height(24, 24 + direction * 192) < 1);
  }
});

test('driving tiles and mountain pages carry finite signed distances to the road, waterline and shore', () => {
  const world = createWorld(DEFAULT_SEED);
  for (const mesh of [buildTerrain(world, 0), buildTerrain(world, 6), mountainPage(world, 0, 0, 32)]) {
    assert.equal(mesh.groundOffsets.length, mesh.position.length / 3 * 4);
    let wet = 0, dry = 0;
    for (let i = 0; i < mesh.groundOffsets.length / 4; i++) {
      const row = world.section(-mesh.position[i * 3 + 2]);
      const offset = mesh.groundOffsets[i * 4], shore = mesh.groundOffsets[i * 4 + 1];
      assert.ok(Math.abs(mesh.groundOffsets[i * 4 + 2] - (row.water?.level ?? 0)) < 0.001);
      assert.ok(Math.abs(row.x + offset - mesh.position[i * 3]) < 0.001);
      assert.ok(Math.abs(shore - Math.max(-128, world.shoreDistance(row, offset))) < 0.001);
      const side = offset < 0 ? -1 : 1;
      const width = Math.max(0, side * world.turnoutWidth(row.s)) + gravelWidth(world.seed, row.s, side);
      assert.ok(Math.abs(mesh.groundOffsets[i * 4 + 3] - width) < 0.001);
      if (shore > 0) wet++;
      if (shore < -8) dry++;
    }
    assert.ok(wet > 0 && dry > 0);
  }
});

test('quality changes keep the meadow visible while cell densities are replaced', async () => {
  const { Scene } = await import('three/webgpu');
  const { Meadow } = await import('../src/meadow.js');
  const meadow = new Meadow(new Scene(), { seed: 17, centerX: () => -1000, turnoutWidth: () => 0, section: () => ({x: -1000}) }, () => 40);
  const car = { x: 0, s: 0 };
  meadow.update(car, false, true);
  const sample = () => {
    for (let s = -2; s <= 1; s++) {
      for (let x = -2; x <= 1; x++) assert.ok(meadow.cells.get(x + ',' + s)?.mesh.count > 0);
    }
  };
  for (const low of [true, false]) {
    meadow.update(car, low);
    sample();
    assert.ok([...meadow.cells.values()].some(cell => cell.low !== low));
    while (meadow.pending.length) { meadow.update(car, low); sample(); }
    assert.ok([...meadow.cells.values()].every(cell => cell.low === low));
  }
});

test('gravity rolls downhill, slows an uphill coast and leaves a cross-slope car planted', () => {
  const world = { centerX: () => 0, routePose: () => ({ length: 1, yaw: 0 }) };
  const coast = (height, speed) => {
    const car = { ...newCarState(world), speed };
    for (let i = 0; i < 120; i++) drive(car, 1 / 120, {}, false, world, height, VEHICLES.wagon);
    return car;
  };
  const downhill = coast(s => 100 - s * 0.16, 0);
  assert.ok(downhill.s > 0.4 && downhill.speed > 1);
  assert.equal(downhill.clearance, 0);
  assert.ok(coast(s => 100 + s * 0.16, 12).speed < coast(() => 100, 12).speed);
  const crossSlope = coast((s, x) => 100 + x * 0.38, 12);
  assert.equal(crossSlope.x, LANE_CENTER);
  assert.ok(crossSlope.roll > 0.3);
});

test('a crest launches the car, gravity brings it down, and steering stays predictable', () => {
  const world = { centerX: () => 0, routePose: () => ({ length: 1, yaw: 0 }) };
  const height = s => 100 + Math.min(s, 0) * 0.30;
  for (const vehicle of Object.values(VEHICLES)) {
    const car = { ...newCarState(world), speed: 20, s: -5 };
    let peak = 0, flight = 0, landed = false;
    for (let i = 0; i < 350; i++) {
      const airborne = car.clearance > 0;
      const oldVelocity = car.verticalSpeed, oldSpeed = car.speed;
      drive(car, 1 / 120, { right: airborne, throttle: airborne }, false, world, height, vehicle);
      peak = Math.max(peak, car.clearance);
      if (airborne && car.clearance > 0) {
        assert.ok(Math.abs(car.verticalSpeed - oldVelocity + 9.81 / 120) < 1e-10);
        assert.equal(car.speed, oldSpeed);
        assert.equal(car.heading, 0);
        flight++;
      }
      if (airborne && car.clearance === 0) { landed = true; break; }
    }
    assert.ok(landed && peak > 0.75 && peak < 2.3 && flight > 75, vehicle.name);
    for (let i = 0; i < 120; i++) drive(car, 1 / 120, { right: true }, false, world, height, vehicle);
    assert.equal(car.clearance, 0);
    assert.ok(car.heading > 0.3);
  }
});

test('bedrock shaping preserves flat elevations and changes the surveyed cliff relief', () => {
  const original = new Uint16Array(raster.buffer, raster.byteOffset, raster.byteLength / 2);
  const plain = new Uint16Array(original.length).fill(2400);
  assert.deepEqual(carveBedrock(plain), plain);
  let incised = 0, raised = 0;
  for (let i = 0; i < original.length; i++) {
    const delta = elevations[i] - original[i];
    if (delta < -24) incised++;
    if (delta > 24) raised++;
  }
  assert.ok(incised > 1000 && raised > 1000);
});

test('a car can clear a flooded ditch and recovers if it lands in deep water', () => {
  const world = { centerX: () => 0, routePose: () => ({ length: 1, yaw: 0 }) };
  const vehicle = VEHICLES.trail;
  const water = s => s <= 0 || s >= 3 ? 0.25 : -3;
  const jump = { ...newCarState(world), s: -1, speed: 12, pitch: 0, clearance: 1.5, verticalSpeed: 1 };
  for (let i = 0; i < 55; i++) drive(jump, 1 / 120, {}, false, world, water, vehicle);
  assert.ok(jump.s > 3 && jump.speed > 10);
  const falling = { ...newCarState(world), x: 20, clearance: 2, pitch: 0 };
  const basin = (s, x) => x > 10 ? -12 : 3;
  assert.equal(drive(falling, 1 / 120, {}, false, world, basin, vehicle), undefined);
  let recovery;
  for (let i = 0; i < 180 && !recovery; i++) recovery = drive(falling, 1 / 120, {}, false, world, basin, vehicle);
  assert.equal(recovery, 'deep-water');
  assert.equal(falling.x, LANE_CENTER);
  assert.equal(falling.clearance, 0);
});

test('seeded rivers run downhill into lakes on either side of a divide and keep the roadway dry', () => {
  for (const seed of [0, DEFAULT_SEED, 4294967295]) {
    const world = createWorld(seed);
    let left = 0, right = 0, mouths = 0;
    for (let s = -16 * REGION_LENGTH; s < 16 * REGION_LENGTH; s += 4) {
      const row = world.section(s), water = row.water;
      assert.ok(world.shoreDistance(row, 0) < -ROAD_EDGE);
      if (!water || Math.abs(water.flow) < 0.01 || water.source < 0.999) continue;
      const x = row.x + water.center;
      const downstream = world.section(s - Math.sign(water.flow) * 4);
      assert.equal(downstream.water.basin, water.basin);
      assert.ok(downstream.water.level <= water.level);
      assert.ok(world.sampleTerrain(row, water.center) < water.level - 0.3);
      assert.equal(world.waterLevel(s, x), water.level);
      assert.equal(surfaceAt({s, x}, world, () => world.sampleTerrain(row, water.center)), 'Shallows');
      if (water.level > 0 && downstream.water.level === 0) mouths++;
      if (water.flow > 0) left++;
      else right++;
    }
    assert.ok(left > 500 && right > 500 && mouths >= 8);
  }
});

test('spring water clears the rendered terrain up to its head in mountain passes', () => {
  const world = createWorld(DEFAULT_SEED);
  for (const center of [-5600, 2780]) {
    let wet = 0, dry = 0;
    for (let id = Math.floor((center - 160) / CHUNK_LENGTH); id <= Math.floor((center + 160) / CHUNK_LENGTH); id++) {
      const tile = buildTerrain(world, id, 0);
      for (let s = id * CHUNK_LENGTH; s < (id + 1) * CHUNK_LENGTH; s += 2) {
        const row = world.section(s);
        if (!row.water) { dry++; continue; }
        if (row.water.source < 0.06) continue;
        for (const fraction of [-0.25, 0, 0.25]) {
          const x = row.x + row.water.center + fraction * row.water.width;
          assert.ok(tileSurface(tile, id, s, x, 0) < row.water.level, 'buried river at ' + s);
        }
        wet++;
      }
    }
    assert.ok(wet > 30 && dry > 30);
  }
});

test('trail suspension absorbs small crests and preserves takeoff pitch over a drop', () => {
  const world = { centerX: () => 0, routePose: () => ({ length: 1, yaw: 0 }) };
  const height = s => 12 + (s > 10 && s < 21 ? 0.47 * Math.sin((s - 10) * Math.PI / 11) ** 2 : 0);
  const car = { ...newCarState(world), speed: 14 };
  let peak = 0, extended = false, compressed = false;
  for (let i = 0; i < 1400; i++) {
    const inAir = car.clearance > 0, pitch = car.pitch;
    drive(car, 1 / 120, { throttle: true }, false, world, height, VEHICLES.trail);
    if (inAir && car.clearance > 0) assert.equal(car.pitch, pitch);
    peak = Math.max(peak, car.clearance);
    extended ||= car.extension > 0.1;
    compressed ||= car.extension < -0.05;
  }
  assert.ok(extended && compressed && peak > 0.05 && peak < 0.55);
  assert.equal(car.clearance, 0);
});

test('river valleys have a broad floor', () => {
  const world = createWorld();
  const s = 4960, row = world.section(s);
  assert.equal(world.biomeAt(s).name, 'River valley');
  const drySide = -Math.sign(row.water.center);
  const floor = [25, 50, 75, 100].map(offset => world.sampleTerrain(row, drySide * offset));
  assert.ok(Math.max(...floor) - Math.min(...floor) < 2);
  assert.ok(world.sampleTerrain(row, 1700) > Math.max(...floor) + 100);
});

test('every car can ford shallows and drive away after deep water at lake, river and fjord shores', () => {
  const world = createWorld();
  for (const s of [0, 4960, 6390]) {
    const row = world.section(s), id = Math.floor(s / CHUNK_LENGTH), tile = buildTerrain(world, id);
    const height = (station, x) => tileSurface(tile, id, station, x);
    for (const vehicle of Object.values(VEHICLES)) {
      const car = newCarState(world, s);
      car.heading = Math.sign(row.water.center) * Math.PI / 2;
      let recovery, waded = false;
      for (let i = 0; i < 2400 && !recovery; i++) {
        recovery = drive(car, 1 / 120, { throttle: true }, false, world, height, vehicle);
        const depth = world.waterLevel(car.s, car.x) - height(car.s, car.x);
        waded ||= depth > 0 && depth <= vehicle.ford && car.speed > 0;
      }
      assert.ok(waded);
      assert.equal(recovery, 'deep-water');
      assert.equal(car.x, world.centerX(car.s) + LANE_CENTER);
      assert.equal(car.speed, 0);
      const distance = car.distance;
      assert.ok(distance > 10);
      for (let i = 0; i < 120; i++) drive(car, 1 / 120, { throttle: true }, false, world, height, vehicle);
      assert.ok(car.distance > distance + 1 && car.speed > 1);
    }
  }
});

test('random departures start on pavement with a fresh trip meter and pinned starts replay', () => {
  const world = createWorld();
  const sample = [0, 0.33, 0.7, 0.999999].map(r => spawnStation('', () => r));
  assert.equal(new Set(sample).size, 4);
  for (const s of sample) {
    const car = newCarState(world, s);
    assert.equal(car.s, s);
    assert.equal(car.x, world.centerX(s) + LANE_CENTER);
    assert.equal(car.heading, -world.routePose(s).yaw);
    assert.equal(car.distance, 0);
    assert.equal(car.speed, 0);
  }
  assert.equal(spawnStation('?start=-2800'), -2800);
  assert.equal(spawnStation('?start=NaN', () => 0), sample[0]);
});

test('fjords have a deep longitudinal trough, a widening sound and a continuous outer bank', () => {
  for (const seed of [0, DEFAULT_SEED, 4294967295]) {
    const world = createWorld(seed);
    for (const group of [-3, -1, 1, 3]) {
      const regions = Array.from({length: 4}, (_, i) => world.biomeAt((4 * group + i) * REGION_LENGTH));
      const inlet = regions.find(region => region.name === 'Fjords').lake;
      const inner = world.section(inlet.s - 0.37 * inlet.length);
      const outer = world.section(inlet.s + 0.66 * inlet.length);
      assert.ok(outer.water.right - outer.water.left > 1.8 * (inner.water.right - inner.water.left));
      const mouth = world.section(inlet.s + 0.38 * inlet.length);
      for (const t of [0.38, 0.55, 0.70, 0.85]) {
        const row = world.section(inlet.s + t * inlet.length);
        for (const offshore of [550, 1200, 4000, 8000]) {
          const lateral = row.fjord.center + inlet.side * offshore;
          assert.ok(world.shoreDistance(row, lateral) < 0);
          assert.ok(world.sampleTerrain(row, lateral) > row.water.level);
        }
      }
      const strip = buildWater(world, Math.floor(mouth.s / CHUNK_LENGTH));
      for (let i = 0; i < strip.position.length; i += 3) {
        const row = world.section(-strip.position[i + 2]);
        const lateral = strip.position[i] - row.x;
        assert.ok(lateral >= row.water.left - 10.001 && lateral <= row.water.right + 10.001);
      }
      for (const row of [inner, outer]) {
        assert.equal(row.water.level, 0);
        assert.ok(world.sampleTerrain(row, row.fjord.center) < (row === outer ? -60 : -25));
        const bank = inlet.side > 0 ? row.water.right : row.water.left;
        const shelf = world.sampleTerrain(row, bank + inlet.side * 25);
        assert.ok(shelf >= 0 && shelf < 40);
        assert.ok(inlet.length * 2 / (outer.water.right - outer.water.left) > 7, 'long, narrow channel');
        assert.ok(world.sampleTerrain(row, bank + inlet.side * 125) > (row === inner ? 150 : 80), 'near-water rock wall');
        assert.ok(world.sampleTerrain(row, bank + inlet.side * 80) > shelf + 8);
        if (row === inner) assert.ok(world.sampleTerrain(row, bank + inlet.side * 400) > 95);
        assert.ok(world.shoreDistance(row, 0) < -ROAD_EDGE);
      }
    }
  }
});

test('overlooks provide a dry gravel apron and one set of furniture across tile boundaries', async () => {
  const { BoxGeometry, MeshBasicMaterial } = await import('three/webgpu');
  const { wayside } = await import('../src/wayside.js');
  const rock = new BoxGeometry(), material = new MeshBasicMaterial();
  for (const seed of [0, DEFAULT_SEED, 4294967295]) {
    const world = createWorld(seed);
    for (const group of [-1, 0, 1]) {
      const lake = Array.from({length: 4}, (_, i) => world.biomeAt((group * 4 + i) * REGION_LENGTH).lake).find(Boolean);
      const s = lake.overlook;
      assert.equal(world.turnoutWidth(s), 12 * lake.side);
      for (const d of [-49, 49]) assert.equal(Math.abs(world.turnoutWidth(s + d)), 0);
      const counts = {};
      for (let id = Math.floor((s - 12) / CHUNK_LENGTH); id <= Math.floor((s + 12) / CHUNK_LENGTH); id++) {
        const tile = buildTerrain(world, id);
        const fixtures = wayside(world, tile, id, rock, material);
        const rebuilt = wayside(world, tile, id, rock, material);
        assert.deepEqual(fixtures.map(mesh => mesh.instanceMatrix.array), rebuilt.map(mesh => mesh.instanceMatrix.array));
        for (const mesh of fixtures) {
          counts[mesh.name] = (counts[mesh.name] ?? 0) + mesh.count;
          if (mesh.name === 'Overlook bench') {
            const { benchAO, position, normal } = mesh.geometry.attributes;
            assert.equal(mesh.material.aoNode.getAttributeName(), 'benchAO');
            assert.equal(benchAO.count, position.count);
            assert.ok(benchAO.array.every(v => v > 0 && v <= 1));
            assert.ok(benchAO.array.some(v => v < 0.7));
            for (let v = 0; v < position.count; v++) {
              if (position.getY(v) > 0.95 && normal.getY(v) === 1) assert.equal(benchAO.getX(v), 1);
            }
          }
          for (let i = 0; i < mesh.count; i++) {
            const [x, y, z] = mesh.instanceMatrix.array.slice(16 * i + 12, 16 * i + 15);
            assert.ok(Number.isFinite(x + y + z));
            assert.ok(Math.abs(x - world.centerX(-z)) > ROAD_EDGE);
            if (mesh.name === 'Bend markers') {
              const bend = roadBend(world, -z);
              assert.ok(Math.abs(bend) >= 5.2 && (x - world.centerX(-z)) * bend < 0);
            }
            if (mesh.name === 'Overlook bench' || mesh.name === 'Parking stops') {
              assert.ok(y > world.waterLevel(-z, x) + 0.5);
              assert.ok(Math.abs(y - tileSurface(tile, id, -z, x)) < 0.01);
            }
          }
        }
      }
      assert.equal(counts['Overlook bench'], 1);
      assert.equal(counts['Parking stops'], 4);
      const h = (s, x) => world.terrainHeight(s, x - world.centerX(s));
      const x = world.centerX(s) + 11 * lake.side;
      assert.equal(surfaceAt({s, x}, world, h), 'Gravel');
      assert.equal(surfaceAt({s, x: world.centerX(s) - 11 * lake.side}, world, h), 'Off road');
      assert.ok(Math.abs(h(s, x) - world.roadHeight(s)) < 0.65);
    }
  }
});

test('a roadside stone group crosses a tile seam once and clears the gutter', async () => {
  const { BoxGeometry, MeshBasicMaterial } = await import('three/webgpu');
  const { wayside } = await import('../src/wayside.js');
  const world = createWorld(DEFAULT_SEED), rock = new BoxGeometry(), material = new MeshBasicMaterial();
  const seam = 2 * CHUNK_LENGTH;
  let previousEdge;
  for (const id of [1, 2]) {
    const tile = buildTerrain(world, id);
    const rowSize = TERRAIN_COLUMNS.length * 4;
    if (previousEdge) assert.deepEqual(tile.groundOffsets.slice(0, rowSize), previousEdge);
    previousEdge = tile.groundOffsets.slice(-rowSize);
    const stones = () => wayside(world, tile, id, rock, material).find(mesh => mesh.name === 'Shore and verge stones');
    const first = stones(), revisit = stones();
    assert.deepEqual(first.instanceMatrix.array, revisit.instanceMatrix.array);
    assert.deepEqual(first.instanceColor.array, revisit.instanceColor.array);
    let adjacent = 0;
    for (let i = 0; i < first.count; i++) {
      if (first.instanceColor.getX(i) === 1) continue; // Existing shoreline cobbles have no tint.
      const m = first.instanceMatrix.array.subarray(i * 16);
      const s = -m[14], offset = m[12] - world.centerX(s);
      const verge = Math.abs(offset) - ROAD_EDGE - Math.max(0, world.turnoutWidth(s) * Math.sign(offset));
      assert.equal(Math.floor(s / CHUNK_LENGTH), id);
      assert.ok(verge > 1.35 + Math.hypot(m[0], m[2]));
      assert.ok(m[13] <= tileSurface(tile, id, s, m[12]) + 0.001);
      if (Math.abs(s - seam) < 2.1) adjacent++;
    }
    assert.ok(adjacent > 0);
  }
});

test('shallower inner banks, slower margins and riffle reaches follow the generated stream', () => {
  for (const seed of [DEFAULT_SEED, 9, 190013]) {
    const world = createWorld(seed);
    let bends = 0, runs = 0, riffles = 0, bars = 0;
    for (let s = -1250; s < 1500; s += 8) {
      const row = world.section(s), w = row.water;
      if (!w || w.lake || w.source < 0.99 || Math.abs(w.flow) < 0.99) continue;
      if (w.riffle > 0.7) riffles++;
      if (w.riffle < 0.1) runs++;
      if (Math.abs(w.bend) < 0.75) continue;
      const inside = Math.sign(w.bend) * 0.74 * w.width;
      const shelf = world.sampleTerrain(row, w.center + inside);
      assert.ok(shelf > world.sampleTerrain(row, w.center - inside));
      if (shelf >= w.level) bars++;
      bends++;
    }
    assert.ok(bends > 10 && riffles > 3 && runs > 3 && bars > 0);
    const strip = buildWater(world, 0);
    assert.ok(strip.flow.every(Number.isFinite));
    assert.equal(strip.banks.length, strip.depth.length * 2);
    assert.ok(strip.banks.every(value => Number.isFinite(value) && value >= 0 && value <= 2));
    assert.equal(strip.flow.length, strip.position.length);
    const river = Array.from({length: 8}, (_, i) => buildWater(world, i + 4)).find(mesh => mesh && !mesh.hasLake && Math.abs(mesh.flow[19]) > 0.8);
    assert.ok(river);
    const velocity = i => Math.hypot(river.flow[3*i], river.flow[3*i+1]);
    assert.ok(velocity(6) > velocity(0) * 1.5 && velocity(6) > velocity(12) * 1.5);
  }
});

test('blind crests and tight curves use solid markings and open straights allow passing', () => {
  const flat = () => 0;
  assert.equal(restrictedPassing({centerX: flat, roadHeight: flat}, 0), false);
  for (const s of [-47, -4, 0, 12, 120, 128]) {
    assert.equal(restrictedPassing({centerX: s => 0.003*s*s, roadHeight: flat}, s), true);
    assert.equal(restrictedPassing({centerX: flat, roadHeight: s => 90 - 0.001*s*s}, s), true);
    assert.equal(restrictedPassing({centerX: flat, roadHeight: s => 90 + 0.001*s*s}, s), false);
  }
});

test('the road follows surveyed dry ground, with bounded grades and local earthworks', () => {
  for (const seed of [0, DEFAULT_SEED, 999, 43, 1770441893, 4294967295]) {
    const world = createWorld(seed);
    for (let s = -13440; s <= 13440; s += 16) {
      const row = world.section(s), center = world.roadHeight(s);
      const slope = (world.roadHeight(s + 2) - world.roadHeight(s - 2)) / 4;
      assert.ok(Math.abs(slope) <= 0.09001);
      const fill = row.grade - world.naturalHeight(row, 0);
      assert.ok(fill < 1.9 && fill > -4.5, 'pavement follows the existing ground');
      assert.ok(center - Math.max(world.sampleTerrain(row, -22), world.sampleTerrain(row, 22)) < 1.6,
        'both verges must not drop away into a road-shaped ridge');
      for (const side of [-1, 1]) {
        const edge = ROAD_EDGE + Math.max(0, row.turnout * side);
        assert.ok(world.shoreDistance(row, side * edge) < 0);
        assert.equal(world.sampleTerrain(row, side * ROAD_EDGE), world.roadHeight(s, side * ROAD_EDGE));
        const beyond = side * (edge + 10);
        assert.equal(world.sampleTerrain(row, beyond), world.naturalHeight(row, beyond));
      }
    }
  }
});

test('the route climbs sustained mountain passes, crests between peaks and descends to another valley', () => {
  for (const seed of [0, DEFAULT_SEED, 999, 4294967295]) {
    const world = createWorld(seed), summits = new Set();
    for (let s = -32000; s <= 32000; s += 128) {
      const pass = world.section(s).pass;
      if (!pass || summits.has(pass.summit)) continue;
      summits.add(pass.summit);
      const crest = world.section(pass.summit);
      for (const direction of [-1, 1]) {
        const bottom = world.section(pass.summit + direction * pass.run);
        const slope = world.section(pass.summit + direction * pass.run * 0.52);
        assert.ok(crest.grade - bottom.grade > 50 && slope.grade > bottom.grade + 13);
        assert.ok(crest.grade > slope.grade + 15);
        const shoulderPeak = Math.max(...[100, 150, 210, 270, 340].map(d => world.sampleTerrain(crest, d * direction)));
        assert.ok(shoulderPeak > crest.grade + 95, 'the road crosses a saddle between two peaks');
        const tributary = world.section(pass.summit + direction * pass.run * 0.84);
        assert.equal(Math.sign(tributary.water.flow), -direction);
      }
    }
    assert.ok(summits.size >= 4);
  }
});

test('static scenery keeps its world placement across repeated passes and parent updates', async () => {
  const { BoxGeometry, Matrix4 } = await import('three/webgpu');
  const world = createWorld(275), scene = new Scene();
  const view = {
    scene, world, chunks: new Map(), terrainRevision: 0, waterStrips: new Map(),
    water: {}, puddles: {}, rockModels: [], conifer: new BoxGeometry(),
  };
  WorldView.prototype.build.call(view, 2, 0, buildTerrain(world, 2));
  WorldView.prototype.updateWater.call(view, 2, 2, 2);
  const { chunk } = view.chunks.get('2:0'), river = view.waterStrips.get(2);
  const objects = [chunk, ...chunk.children, river, ...river.children];
  scene.matrixAutoUpdate = false;
  scene.updateMatrixWorld();
  const identity = new Matrix4();
  for (const mesh of objects) {
    assert.equal(mesh.matrixAutoUpdate, false);
    assert.deepEqual(new Matrix4().compose(mesh.position, mesh.quaternion, mesh.scale), identity);
    assert.deepEqual(mesh.matrixWorld, identity);
  }
  scene.position.set(11, 2, -4);
  scene.updateMatrix();
  scene.updateMatrixWorld();
  scene.updateMatrixWorld();
  for (const mesh of objects) assert.deepEqual(mesh.matrixWorld, scene.matrixWorld);
});

test('each nearby boulder has independent view and shadow bounds without duplicating its proxy', async () => {
  const { BoxGeometry, MeshBasicMaterial, Matrix4, Vector3 } = await import('three/webgpu');
  const world = createWorld(DEFAULT_SEED), material = new MeshBasicMaterial();
  const rockModels = [1, 2, 3].map(size => ({ geometry: new BoxGeometry(size, size, size), material }));
  const view = {
    world, rockModels, scene: new Scene(), chunks: new Map(), terrainRevision: 0,
    puddles: { material }, rockMaterial: material, conifer: new BoxGeometry(),
  };
  WorldView.prototype.build.call(view, 0, 0, buildTerrain(world, 0));
  const { rocks, nearStones, scanned } = view.chunks.get('0:0');
  const matrix = new Matrix4();
  const roots = mesh => Array.from({ length: mesh.count }, (_, i) => {
    mesh.getMatrixAt(i, matrix);
    return new Vector3().setFromMatrixPosition(matrix).toArray().join(',');
  });
  assert.deepEqual([...roots(nearStones), ...scanned.flatMap(roots)].sort(), roots(rocks).sort());
  assert.equal(scanned.length, 6);
  for (const [i, mesh] of scanned.entries()) {
    assert.equal(mesh.count, 1);
    assert.equal(mesh.geometry, rockModels[Math.floor(i / 2)].geometry);
    assert.ok(mesh.frustumCulled && mesh.castShadow && mesh.receiveShadow);
  }
});

test('river boulders intersect the bed and share the wake coordinates sampled on both sides of a tile seam', () => {
  const world = createWorld(), directions = new Set();
  let rocks = 0, curved = 0;
  for (let id = -64; id < 64; id++) {
    const strip = buildWater(world, id);
    for (const b of strip?.boulders ?? []) {
      const row = world.section(b.station), w = row.water;
      assert.equal(Math.floor(b.station / CHUNK_LENGTH), id);
      assert.ok(b.depth > 0 && b.depth <= b.radius * 1.25);
      assert.ok(Math.abs(b.x - row.x - w.center - b.cross) < 0.001);
      const i = Array.from(strip.position).findIndex((value, j) => j % 3 === 2 && Math.abs(-value - b.station) < 2.01);
      assert.ok(i >= 2 && Math.abs(strip.obstacle[i] - b.radius) < 0.001);
      assert.ok(Math.abs(strip.obstacle[i - 1] - b.cross) < 0.001);
      directions.add(Math.sign(w.flow));
      if (Math.abs(w.bend) > 0.55) curved++;
      rocks++;
    }
  }
  assert.equal(directions.size, 2);
  assert.ok(rocks > 30 && curved > 8);
});

test('inlet headwalls and mountain transitions stay continuous in geographic coordinates', () => {
  for (const seed of [4043606126, DEFAULT_SEED, 0]) {
    const world = createWorld(seed);
    for (let index = -20; index <= 20; index++) {
      const center = index * REGION_LENGTH, feature = world.biomeAt(center);
      const limits = [center - 264, center + 264, center - 280];
      if (feature.lake) for (const side of [-1, 1]) for (const end of [0, 80, 200]) {
        limits.push(feature.lake.s + side * (feature.lake.length + end));
      }
      for (const s of limits) {
        const a = world.section(s - 0.0001), b = world.section(s + 0.0001);
        for (const x of [-1800, -600, -120, 0, 120, 600, 1800]) {
          const before = world.sampleTerrain(a, x), after = world.sampleTerrain(b, x + a.x - b.x);
          assert.ok(Math.abs(before - after) < 0.025, 'no step as a landform enters or leaves a row');
        }
      }
    }
  }
});

test('the water strip reaches dry rendered triangles on both sides of inland streams', () => {
  for (const [seed, id] of [[0, 6], [DEFAULT_SEED, 30], [999, 14], [43, 41]]) {
    const world = createWorld(seed), tile = buildTerrain(world, id), strip = buildWater(world, id);
    assert.ok(strip && !strip.hasLake);
    for (let start = 0; start < strip.position.length; start += 39) {
      for (const i of [start, start + 36]) {
        const [x, level, z] = strip.position.subarray(i, i + 3);
        assert.ok(tileSurface(tile, id, -z, x) >= level - 0.001);
      }
    }
  }
});

test('snow compacts under moving tires and piles up on both sides across signed tile boundaries', async () => {
  const { Snowpack } = await import('../src/snow.js');
  for (const x of [-8,0,8]) {
    const snow = new Snowpack();
    for (let step=-30; step<=30; step++) snow.stamp(x, step*0.1, 0, 1, 0.24);
    const first = snow.offset(x,0);
    assert.ok(first < -0.10 && first > -0.24);
    for (const side of [-1,1]) assert.ok(snow.offset(x+side*0.4,0) > 0.016);
    for (let step=30; step>=-30; step--) snow.stamp(x, step*0.1, 0, -1, 0.24);
    assert.ok(snow.offset(x,0) <= first && snow.offset(x,0) >= -0.24);
    assert.equal(snow.offset(x+1.2,0),0);
    assert.ok(Math.abs(snow.offset(x-0.001,0)-snow.offset(x+0.001,0)) < 0.003);
  }
});

test('loose snow reduces manual acceleration and compacted tracks recover some traction', () => {
  const world = createWorld();
  const speeds = [0, 0.11, 0.28].map(depth => {
    const car = newCarState(world, 0);
    for (let i = 0; i < 120; i++) drive(car, 1/120, {throttle: true}, false, world, () => 3, VEHICLES.wagon, depth);
    return car.speed;
  });
  assert.ok(speeds[0] > speeds[1] && speeds[1] > speeds[2] && speeds[2] > 0);
});
