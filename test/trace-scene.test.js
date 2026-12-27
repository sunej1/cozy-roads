import { buildTerrain } from '../src/terrain.js';
import { frontSamples } from '../src/trace-front.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Box3, BoxGeometry, Color, DoubleSide, Group, InstancedMesh, InterleavedBuffer, InterleavedBufferAttribute, Matrix4, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, PlaneGeometry, Vector3 } from 'three/webgpu';
import { intersect } from '../src/trace-radiance.js';
import { captureVehicle, vehicleBake } from '../src/trace-vehicle.js';
import { packTraceBVH, packVehicle } from '../src/software-trace.js';
import { bakeVoxels, MOVING_TRACE_STEP, solidOpacityBytes } from '../src/voxel-trace.js';
import { acceptTraceCenter, buildTraceScene, collectTraceScene, motionBakeSeconds, CAR_TRACE_SCALE, predictTraceCenter, predictWaterReturn, vehicleTraceTriangles } from '../src/trace-scene.js';

test('both tracers receive scene-local terrain and seasonal crowns', async () => {
  const center = new Vector3(5024, 24, -7010);
  const empty = { count: 0 }, tree = { count: 1, getMatrixAt(_, m) { m.makeTranslation(5030, 24, -7015); } };
  const entry = {
    tile: { position: [5024, 24, -7010, 5026, 24, -7010, 5024, 24, -7012], index: [0, 1, 2],
      normal: [0, 1, 0, 0, 1, 0, 0, 1, 0], groundOffsets: new Array(12).fill(0) },
    trees: empty, treeCount: 0, broadleaves: [tree], rocks: empty, rails: [], outcrops: new Map(),
  };
  const daylight = { color: new Color(1, 1, 1), intensity: 1 };
  const view = { sun: daylight, skyLight: daylight, sunDirection: { value: new Vector3(0, 1, 0) },
    weather: { rain: { value: 0 } }, season: 'autumn' };
  const synchronous = buildTraceScene(view, center, [entry]);
  const { triangles: fall, treeStart } = synchronous;
  assert.deepEqual(await collectTraceScene(view, center, [entry], () => false), synchronous);
  assert.equal(await collectTraceScene(view, center, [entry], () => true), null);
  assert.equal(treeStart, 1);
  assert.deepEqual([...fall.slice(0, 9)], [0, 0, 0, 2, 0, 0, 0, 0, -2]);
  assert.ok(fall.length > 12 && fall.length % 12 === 0 && fall.every(Number.isFinite));
  view.season = 'winter';
  assert.ok(buildTraceScene(view, center, [entry]).triangles.length < fall.length);
});

test('dipped beams use the fitted fir silhouette even when the camera uses an impostor', () => {
  const light = { color: new Color(), intensity: 1 };
  const atlas = { image: { width: 1, height: 1, pixels: new Uint8Array([130,180,90,255]) } };
  const fir = { meshMaterial: { alphaTest: 0.23, map: atlas } };
  const beam = { value: 1 };
  const view = { sun: light, skyLight: light, sunDirection: { value: new Vector3(0,1,0) },
    season: 'summer', weather: { rain: { value: 0 }, beam }, treeImpostors: { fir },
    distantConifer: new PlaneGeometry(0.5, 4).translate(0,2,0) };
  const tree = { count: 1, geometry: new PlaneGeometry(8,8), getMatrixAt(_, m) { m.identity(); } };
  const entry = { tile: { index: [] }, trees: tree, broadleaves: [], rocks: { count: 0 },
    rails: [], outcrops: new Map() };
  const cast = () => {
    const { triangles, treeStart } = buildTraceScene(view, new Vector3(), [entry], true);
    const mesh = packTraceBVH(triangles, treeStart);
    return x => intersect(mesh, new Vector3(x,0.8,4), new Vector3(0,0,-1), 8) >= 0;
  };
  const lit = cast();
  assert.ok(lit(0.1));
  assert.ok(!lit(1.2));
  beam.value = 0;
  assert.ok(cast()(1.2));
  beam.value = 1;
  view.distantConifer = null;
  assert.ok(cast()(1.2));
});

test('terrain clipping preserves the full triangle stream at bends and volume boundaries', () => {
  const world = {
    seed: 275, section: s => ({ s, x: 12 * Math.sin(s / 18), turnout: 0 }),
    sampleTerrain: (row, x) => 10 + x * 0.01, reliefCoordinates() {}, shoreDistance: () => 0,
  };
  const empty = { count: 0 }, light = { color: new Color(), intensity: 1 };
  const view = { sun: light, skyLight: light, sunDirection: { value: new Vector3(0, 1, 0) },
    weather: { rain: { value: 0 } }, season: 'summer' };
  for (const band of [0, -1, 1]) {
    const tile = buildTerrain(world, -1, band);
    const entry = { trees: empty, broadleaves: [], rocks: empty, rails: [], outcrops: new Map() };
    const middle = Math.floor(tile.columns / 2) * 3;
    for (const [dx, z] of [[0, 64], [-64, 128], [64, 112], [0, -64], [0, 192], [2048, 64]]) {
      const center = new Vector3(tile.position[middle] + dx, 10, z);
      const bake = grid => buildTraceScene(view, center, [{ ...entry, tile: grid }], true);
      const full = bake({ ...tile, columns: undefined });
      if (dx !== 2048) assert.ok(full.triangles.length);
      assert.deepEqual(bake(tile), full);
    }
  }
});

test('moving light geometry matches the full transform across mesh layouts and volume boundaries', () => {
  const light = { color: new Color(1, 1, 1), intensity: 1 };
  const view = { sun: light, skyLight: light, sunDirection: { value: new Vector3(0, 1, 0) },
    weather: { rain: { value: 0 } }, season: 'summer' };
  const center = new Vector3(5024, 24, -7010);
  const empty = { count: 0 };
  const entry = { tile: { index: [] }, trees: empty, broadleaves: [], rails: [], outcrops: new Map() };
  const indexed = new BoxGeometry(2, 3, 4);
  const interleaved = new BoxGeometry(2, 3, 4);
  const attr = interleaved.getAttribute('position');
  const values = new Float32Array(attr.count * 4);
  for (let i = 0; i < attr.count; i++) {
    values.set([37, attr.getX(i), attr.getY(i), attr.getZ(i)], i * 4);
  }
  interleaved.setAttribute('position', new InterleavedBufferAttribute(new InterleavedBuffer(values, 4), 3, 1));
  let reference;
  for (const geometry of [indexed, indexed.toNonIndexed(), interleaved]) {
    const rocks = new InstancedMesh(geometry, new MeshStandardMaterial(), 4);
    entry.rocks = rocks;
    for (const [i, dx] of [0, 64, -64, 76].entries()) {
      const matrix = new Matrix4().makeRotationY(0.73).scale(new Vector3(-1.5, 0.7, 1.8));
      matrix.setPosition(center.x + dx, center.y + 1, center.z - 2);
      rocks.setMatrixAt(i, matrix);
      rocks.setColorAt(i, new Color(0.5, 0.8, 0.3));
    }
    const full = buildTraceScene(view, center, [entry]);
    const moving = buildTraceScene(view, center, [entry], true);
    assert.ok(moving.triangles.length > 12 * 12);
    assert.deepEqual(moving.triangles, full.triangles);
    if (reference) assert.deepEqual(moving.triangles, reference);
    reference = moving.triangles;
  }
});

test('a moving bake grows and reuses returned storage without exposing old triangles', async () => {
  const empty = { count: 0 }, light = { color: new Color(), intensity: 1 };
  const view = { sun: light, skyLight: light, sunDirection: { value: new Vector3(0, 1, 0) },
    weather: { rain: { value: 0 } }, season: 'summer' };
  const tile = {
    index: new Uint16Array(3 * 17000), position: [0, 1, 0, 1, 1, 0, 0, 1, -1],
    normal: [0, 1, 0, 0, 1, 0, 0, 1, 0], groundOffsets: new Float32Array(12),
  };
  for (let i = 0; i < tile.index.length; i++) tile.index[i] = i % 3;
  const entry = { tile, trees: empty, broadleaves: [], rocks: empty, rails: [], outcrops: new Map() };
  const bake = moving => buildTraceScene(view, new Vector3(), [entry], moving);
  const full = bake(false), moving = bake(true);
  assert.equal(moving.roadStart, 17000);
  assert.deepEqual(moving.triangles, full.triangles);

  const sent = moving.triangles.buffer;
  const spare = structuredClone(sent, { transfer: [sent] });
  assert.equal(sent.byteLength, 0);
  new Float32Array(spare).fill(NaN);
  tile.index = tile.index.subarray(0, 6);
  const collect = buffer => collectTraceScene(view, new Vector3(), [entry], () => false, true, buffer);
  const smaller = await collect(spare);
  assert.equal(smaller.triangles.buffer, spare);
  assert.equal(smaller.triangles.length, 24);
  assert.deepEqual(smaller, bake(true));
  const grown = await collect(new ArrayBuffer(48));
  assert.deepEqual(grown, smaller);
});

test('vehicle rays follow imported chassis geometry, indexed wheels and unindexed emissive lamps', () => {
  const root = new Group();
  const wheel = new Mesh(new BoxGeometry(0.3, 0.6, 0.6), new MeshStandardMaterial({ color: new Color(0.2, 0.4, 0.6) }));
  wheel.position.set(-0.8, 0.3, 1.6);
  const lamp = new Mesh(new BoxGeometry(0.3, 0.2, 0.05).toNonIndexed(),
    new MeshStandardMaterial({ color: 0, emissive: new Color(1, 0.1, 0), emissiveIntensity: 4 }));
  lamp.position.set(0.8, 0.7, 2);
  root.add(wheel, lamp);
  const bounds = new Box3().setFromObject(root).expandByScalar(1e-5);
  const lighting = { sun: new Color(0, 0, 0), direction: new Vector3(0, 1, 0), sky: new Color(), ground: new Color() };
  const car = vehicleTraceTriangles(root, lighting);
  assert.equal(car.length, 24*12);
  for (let i = 0; i < car.length; i += 12) {
    for (let k = 0; k < 9; k += 3) {
      const point = new Vector3().fromArray(car, i+k).divideScalar(CAR_TRACE_SCALE);
      assert.ok(bounds.containsPoint(point));
      assert.ok(i < 144 ? point.x < 0 : point.x > 0);
    }
    assert.ok(Math.abs(car[i+9] - (i < 144 ? 0.2 : 4)) < 1e-6);
  }
  root.position.set(1200, 300, -7000);
  root.rotation.set(0.05, 2, 0.2);
  assert.ok(vehicleTraceTriangles(root, lighting).every((v, i) => Math.abs(v - car[i]) < 1e-6));
  lamp.material.emissiveIntensity = 0.42;
  assert.ok(Math.abs(vehicleTraceTriangles(root, lighting)[153] - 0.42) < 1e-6);
});

test('sun queries can ignore a crown while reflections see it and overlapping rock still blocks sunlight', () => {
  const rock = [0, 0, 0, 3, 0, 0, 0, 0, 3, 0.25, 0.1, 0.1];
  const canopy = [0, 8, 0, 3, 8, 0, 0, 8, 3, 0.5, 0.3, 0.2];
  const triangles = new Float32Array([...rock, ...canopy, ...rock]);
  const mesh = packTraceBVH(triangles, 1);
  assert.equal(mesh[11], 0.25);
  assert.equal(mesh[23], -1.5);
  const solids = solidOpacityBytes();
  const volume = bakeVoxels(triangles, undefined, { solids, treeStart: 1 });
  const cell = y => 32 + 127 * (y + 64 * 32);
  assert.equal(volume[cell(36) * 4 + 3], 255);
  assert.equal(solids[cell(36)], 0);
  assert.equal(solids[cell(32)], 255);
  bakeVoxels(new Float32Array(canopy), volume, { solids, treeStart: 0 });
  assert.ok(solids.every(value => value === 0));
});

test('the active boulder batch replaces the old proxy at its own transform and tint', () => {
  const stone = (x, color) => {
    const mesh = new InstancedMesh(new BoxGeometry(2, 2, 2), new MeshStandardMaterial({ color }), 1);
    mesh.setMatrixAt(0, new Matrix4().makeTranslation(100+x, 0, 0));
    return mesh;
  };
  const empty = { count: 0 };
  const scan = stone(8, new Color(0.12, 0.25, 0.04));
  const entry = {
    tile: { index: [] }, rocks: stone(0, 0xffffff), scanned: [scan], nearStones: stone(-5, 0xffffff),
    outcrops: new Map(), rails: [], trees: empty, broadleaves: [],
  };
  const light = { color: new Color(), intensity: 1 };
  const landscape = { sun: light, skyLight: light, sunDirection: { value: new Vector3(0,1,0) },
    weather: { rain: { value: 0 } }, season: 'summer' };
  const bake = () => buildTraceScene(landscape, new Vector3(100,0,0), [entry]).triangles;
  const close = bake();
  assert.equal(close.length, 24*12);
  for (let i = 0; i < close.length; i += 12) {
    const scanned = i >= 12*12;
    assert.equal(Math.abs(close[i] - (scanned ? 8 : -5)), 1);
    if (scanned) assert.deepEqual(Array.from(close.slice(i+9, i+12)), scan.material.color.toArray().map(Math.fround));
  }
  scan.visible = false;
  assert.equal(bake().length, 12*12);
  entry.nearStones.visible = false;
  const far = bake();
  assert.equal(far.length, 12*12);
  for (let i = 0; i < far.length; i += 12) assert.equal(Math.abs(far[i]), 1);
});

test('posts and visible wayside details retain local silhouettes and colours outside the tree mask', () => {
  const empty = { count: 0 };
  const box = (x, tint, side = 0) => {
    const mesh = new InstancedMesh(new BoxGeometry(0.1, 1.0, 0.05), new MeshStandardMaterial({ color: tint, side }), 1);
    mesh.setMatrixAt(0, new Matrix4().makeTranslation(x, 0.5, -6000));
    return mesh;
  };
  const post = box(36, 0xffffff), bench = box(37, new Color(0.4,0.2,0.1));
  const hidden = box(39, 0x000000);
  hidden.visible = false;
  const entry = {
    tile: { index: [] }, rails: [], outcrops: new Map(), rocks: empty, trees: empty, broadleaves: [],
    posts: post, detail: [bench, hidden, box(38, 0x00ff00, DoubleSide)],
  };
  const white = { color: new Color(), intensity: 1 };
  const view = { sun: white, skyLight: white, sunDirection: { value: new Vector3(0,1,0) },
    weather: { rain: { value: 0 } }, season: 'summer' };
  const { triangles, porousStart, grassStart, treeStart } = buildTraceScene(view, new Vector3(35,0,-6000), [entry]);
  assert.deepEqual([porousStart, grassStart, treeStart, triangles.length/12], [0,24,36,36]);
  const mesh = packTraceBVH(triangles, treeStart);
  for (const [x, tint] of [[1,post.material.color], [2,bench.material.color], [3,new Color(0x00ff00)], [4,null]]) {
    const hit = intersect(mesh, new Vector3(x,0.5,2), new Vector3(0,0,-1), 3);
    if (!tint) assert.equal(hit, -1);
    else {
      assert.ok(hit >= 0);
      assert.deepEqual([mesh[hit+3],mesh[hit+7],mesh[hit+11]], tint.toArray().map(Math.fround));
    }
  }
});

test('river rocks cross the waterline once even when several terrain bands share the strip', () => {
  const strip = new Group();
  const rocks = new InstancedMesh(new BoxGeometry(2, 2, 2), new MeshStandardMaterial(), 2);
  rocks.setMatrixAt(0, new Matrix4().makeTranslation(500, 10, -420));
  rocks.setMatrixAt(1, new Matrix4().makeTranslation(500, 10, -515));
  strip.add(rocks);
  const empty = { count: 0 };
  const band = { tile: { index: [] }, rocks: empty, outcrops: new Map(), rails: [], trees: empty, broadleaves: [] };
  const white = { color: new Color(), intensity: 1 };
  const view = { sun: white, skyLight: white, sunDirection: { value: new Vector3(0,1,0) },
    weather: { rain: { value: 0 } }, waterStrips: new Map([[2, null], [3, strip]]) };
  const bake = () => buildTraceScene(view, new Vector3(500,10,-420), [band, band]);
  const { triangles, riverStart, porousStart, treeStart } = bake();
  assert.deepEqual([riverStart, porousStart, treeStart, triangles.length / 12], [0,12,12,12]);
  const mesh = packTraceBVH(triangles, treeStart);
  for (const y of [-0.5, 0.5]) {
    assert.ok(intersect(mesh, new Vector3(0,y,2), new Vector3(0,0,-1), 2) >= 0);
  }
  strip.visible = false;
  assert.equal(bake().triangles.length, 0);
});

test('water returns predict a roadside lighting cell only for distant submerged cars', () => {
  const target = new Vector3(1, 2, 3), anchor = new Vector3(-72, 8, -4312);
  const world = { centerX: () => 44, roadHeight: () => 49, waterLevel: () => 14.4 };
  const car = new Vector3(-72, 14.2, -4302), eye = new Vector3(-70, 16, -4296);
  const predict = (pos, camera = eye) => predictWaterReturn(pos, camera, world, anchor, MOVING_TRACE_STEP, target);
  assert.equal(predict(car.clone().setY(14.6)), false);
  assert.equal(predict(car, eye.clone().setX(44)), false);
  assert.equal(predict(car.clone().setX(-10), eye.clone().setX(-5)), false);
  assert.deepEqual(target.toArray(), [1, 2, 3]);
  assert.equal(predict(car), true);
  assert.deepEqual(target.toArray(), [40, 56, -4312]);
  assert.deepEqual(anchor.toArray(), [-72, 8, -4312]);
});

test('lighting forecasts the midpoint of a moving field and rejects a stale turn or stop', () => {
  const eye = new Vector3(31, 13, -455), forward = new Vector3(0, 0, -1);
  const target = new Vector3();
  const predict = (speed, delay) => predictTraceCenter(eye, forward, forward.clone().multiplyScalar(speed), delay, target).clone();
  const parked = predict(0, 4);
  const slow = predict(6, 3);
  const fast = predict(20, 3);
  assert.deepEqual(parked.toArray(), [24,24,-480]);
  assert.deepEqual(slow.toArray(), [24,24,-504]);
  assert.deepEqual(fast.toArray(), [24,24,-552]);
  assert.deepEqual(predict(80, 10).toArray(), [24,24,-576]);
  assert.ok(!acceptTraceCenter(eye, parked, fast));
  assert.ok(!acceptTraceCenter(eye.clone().addScaledVector(forward,-16), parked, fast));
  assert.ok(acceptTraceCenter(eye.clone().addScaledVector(forward,60), parked, fast));
  assert.ok(acceptTraceCenter(eye.clone().addScaledVector(forward,135), parked, fast));
  assert.deepEqual(eye.toArray(), [31,13,-455]);
});

test('long forecasts track road bends and elevation while off-road cameras keep their heading', () => {
  const world = { centerX: s => 20 + (s-100)**2/240, roadHeight: s => s*0.18 };
  const eye = new Vector3(22,20,-100), forward = new Vector3(0,0,-1);
  const predict = () => predictTraceCenter(eye, forward, new Vector3(0,0,-20), 3, new Vector3(), world);
  const bent = predict();
  assert.ok(Math.abs(bent.x-world.centerX(206)-2) <= 12);
  assert.ok(Math.abs(bent.y-world.roadHeight(206)-2) <= 12);
  eye.x = -30;
  assert.deepEqual(predict().toArray(), [-24,24,-216]);
});

test('cabin data follows the indexed faces and keeps opaque paint out of the window list', () => {
  const model = new Group();
  const geometry = new BoxGeometry(1,1,1);
  const glass = new MeshStandardMaterial({ transparent: true, opacity: 0.26 });
  glass.userData.cabinGlass = true;
  model.add(new Mesh(geometry, new MeshStandardMaterial()), new Mesh(geometry, glass));
  const light = { sun: new Color(1,0,0), direction: new Vector3(0,1,0),
    sky: new Color(0,0,1), ground: new Color(0,1,0) };
  const panes = [];
  const direct = [];
  const source = vehicleTraceTriangles(model, { ...light, direct }, [], panes);
  assert.equal(direct.length, source.length / 4);
  for (let i = 0; i < direct.length; i += 3) {
    assert.deepEqual(direct.slice(i, i+3), [source[4*i+9], 0, 0]);
  }
  assert.deepEqual(panes.map(p => p.face), Array.from({ length: 12 }, (_, i) => 12+i));
  assert.ok(panes.every(p => p.opacity === 0.26 && p.environment[0] === 0));
  assert.ok(panes.some(p => source[p.face*12+9] > 0));
  assert.ok(panes.some(p => p.environment[2] === 1));
});

test('dipped beams only use front-facing neutral lenses at the measured height', () => {
  const root = new Group();
  const add = (x, y, z, color) => {
    const lamp = new Mesh(new BoxGeometry(0.2,0.1,0.12), new MeshStandardMaterial({ color }));
    lamp.position.set(x,y,z);
    lamp.material.userData.lensReference = 1;
    root.add(lamp);
  };
  const white = new Color();
  add(0.6,0.72,-1.9,white);
  add(-0.6,0.72,-1.9,white);
  add(0.6,0.72,1.9,white);
  add(0.6,0.4,-1.9,white);
  add(0.3,0.72,-1.9,new Color(1,0.25,0));
  const sky = new Color(0,0,0);
  const front = {height:0.72,faces:[]};
  vehicleTraceTriangles(root, { direction: new Vector3(0,1,0), sun:sky, sky, ground:sky }, [], [], front);
  assert.equal(front.faces.length, 2);
  const mount = new Vector3(0.6,0.72,-1.96);
  const samples = frontSamples(front.faces, mount);
  assert.equal(samples.length, 16);
  assert.ok(Math.abs(samples.reduce((total,p) => total+p.w, 0) - 0.02) < 1e-6);
  for (const p of samples) {
    assert.ok(p.x > 0.5 && p.x < 0.7 && p.y > 0.67 && p.y < 0.77);
    assert.ok(Math.abs(p.z + 1.96) < 1e-6);
  }
  assert.ok(frontSamples([],mount).every(p => p.x === mount.x && p.w === 0));
});

test('a curved finish preserves vertex orientation, independent paint and coat controls', () => {
  const car = new Group();
  const panel = new Mesh(new BoxGeometry(), new MeshPhysicalMaterial({
    color: new Color(0.77,0.05,0.1), roughness: 0.24, metalness: 0.65, clearcoat: 0.82, clearcoatRoughness: 0.16,
  }));
  panel.rotation.y = Math.PI/4;
  car.add(panel);
  const finish = [], dark = new Color(0,0,0);
  const sample = () => vehicleTraceTriangles(car, {
    direction: new Vector3(0,1,0), sun: dark, sky: dark, ground: dark, finish,
  });
  const result = sample();
  assert.equal(finish.length, result.length*16/12);
  const expected = new Vector3(1,0,0).applyQuaternion(panel.quaternion);
  for (let i = 0; i < 12; i += 4) {
    assert.ok(new Vector3().fromArray(finish,i).distanceTo(expected) < 1e-6);
  }
  assert.deepEqual([finish[3],finish[7],finish[11],...finish.slice(12,16)], [0.24,0.65,0.82,0.77,0.05,0.1,0.16]);
  assert.deepEqual([...result.slice(9,12)], [0,0,0]);
  const original = finish.splice(0);
  car.rotation.x = 0.73;
  car.position.set(900,240,-760);
  sample();
  assert.ok(original.every((x,i) => Math.abs(finish[i]-x)<1e-6));
});

test('driving preserves overlapping voxel cells through the first swap, climbs and reversals', () => {
  const forward = new Vector3(0, 0, -1);
  const start = new Vector3(0, 12.5, -6322);
  const center = predictTraceCenter(start, forward, new Vector3(), 0, new Vector3());
  assert.deepEqual(center.toArray(), [0, 24, -6336]);
  const width = MOVING_TRACE_STEP;
  for (const eye of [start, new Vector3(28, 55, -6387), new Vector3(-19, -3, -6310)]) {
    const before = center.clone();
    const next = predictTraceCenter(eye, forward, new Vector3(), 0, new Vector3(), null, width, center);
    assert.deepEqual(center, before);
    const aim = eye.clone().addScaledVector(forward, width * 2 / 3);
    for (const axis of ['x', 'y', 'z']) {
      assert.ok(Math.abs(next[axis] - aim[axis]) <= width / 2);
      assert.ok((next[axis] - center[axis]) % width === 0);
    }
    center.copy(next);
  }
});

test('a slow shader compilation cannot throw the next moving field beyond the car', () => {
  const eye = new Vector3(0, 0, -465), direction = new Vector3(0, 0, -1);
  const velocity = direction.clone().multiplyScalar(52);
  const delay = motionBakeSeconds(0.2, 4.4);
  assert.ok(delay >= 0.2 && delay < 0.3);
  const next = predictTraceCenter(eye, direction, velocity, delay, new Vector3(), null, 16);
  assert.ok(acceptTraceCenter(eye, eye, next));
  assert.ok(eye.clone().addScaledVector(velocity, 0.4).distanceTo(next) < 24);
  assert.equal(next.z % 16 === 0, true);
});

test('the worker reuses vehicle geometry and matches synchronous glass, lamp and wheel lighting', () => {
  const root = new Group();
  const body = new Mesh(new BoxGeometry(1.4, 0.42, 3.8), new MeshPhysicalMaterial({ metalness: 0.54, clearcoat: 1 }));
  const glass = new Mesh(new BoxGeometry(1, 0.5, 1.4), new MeshStandardMaterial({ opacity: 0.4 }));
  glass.material.userData.cabinGlass = true;
  const lamp = new Mesh(new BoxGeometry(0.5, 0.1, 0.1).toNonIndexed(),
    new MeshStandardMaterial({ emissive: 0xff0000, emissiveIntensity: 4 }));
  lamp.material.userData.rearLens = true;
  glass.position.y = 0.42;
  lamp.position.z = 1.95;
  root.add(body, glass, lamp);
  const light = { direction: new Vector3(0,1,0), sun: new Color(1,1,1), sky: new Color(), ground: new Color(0.1,0.2,0.3) };
  const bake = vehicleBake();
  let key;
  for (let i = 0; i < 2; i++) {
    body.rotation.y = i * 0.14;
    root.rotation.y = i * 0.35;
    const job = structuredClone(captureVehicle(root, light, key));
    assert.equal(job.parts === null, i === 1);
    key = job.key;
    const actual = bake(job);
    const direct = [], finish = [], panes = [];
    const triangles = vehicleTraceTriangles(root, { ...light, direct, finish }, [], panes);
    const packed = packVehicle(triangles, panes, direct, finish);
    assert.deepEqual(actual.mesh, packed.mesh);
    assert.deepEqual(actual.materials, packed.materials);
    assert.deepEqual(actual.voxels, bakeVoxels(triangles, undefined, { panes }));
  }
});
