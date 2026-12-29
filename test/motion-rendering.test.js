import test from 'node:test';
import assert from 'node:assert/strict';
import { Box2, Box3, Float32BufferAttribute, RenderTarget, Scene, Frustum, Matrix4, Mesh, PerspectiveCamera, WebGPUCoordinateSystem, Vector2, Vector3 } from 'three/webgpu';
import { texture, float, velocity } from 'three/tsl';
import { cinematicFinish } from '../src/cinematic.js';
import { waterWaves } from '../src/trace-water.js';
import { traceOffset } from '../src/trace-lighting.js';
import { followTraceBounds } from '../src/trace-range.js';
import { followPlane } from '../src/landscape.js';
import { captureLake, lakeFootprint, limitTerrainDraw, terrainMask, terrainScreen } from '../src/terrain-screen.js';
import { readFileSync } from 'node:fs';
import { carveBedrock } from '../src/highlands.js';
import { createWorld } from '../src/world.js';
import { CHUNK_LENGTH } from '../src/route.js';
import { buildTerrain, TERRAIN_COLUMNS, TERRAIN_STEP } from '../src/terrain.js';

test('lighting strata cover both axes with zero mean and no viewport overrun', () => {
  const offsets = Array.from({ length: 8 }, (_, i) => traceOffset(i, new Vector2()));
  for (const axis of ['x', 'y']) {
    assert.equal(new Set(offsets.map(p => p[axis])).size, 8);
    assert.equal(offsets.reduce((sum, p) => sum + p[axis], 0), 0);
    assert.ok(offsets.every(p => Math.abs(p[axis]) < 0.5));
  }
  assert.deepEqual(traceOffset(8, new Vector2()), offsets[0]);
});

test('driving keeps the visibility samples and mirror projection fixed at both input sizes', () => {
  const width = 2205, height = 1434;
  const renderer = { domElement: { width, height }, backend: { isWebGPUBackend: true } };
  const camera = new PerspectiveCamera();
  const buffer = new RenderTarget(1, 1);
  const source = texture(buffer.texture);
  const beauty = { getTextureNode: () => source, setResolutionScale() {} };
  const finish = cinematicFinish(renderer, camera, { night: float(0) }, beauty, source.rgb, source, { source });
  const full = Math.sqrt(1380000 / (width * height));
  const reduced = Math.sqrt(1110000 / (width * height));
  let captures = 0;
  const mirror = { updateBefore() { captures++; this.hasOutput = true; } };
  followPlane(mirror, { value: 0 }).setMotion('dusk');
  try {
    for (const scale of [full, reduced, full, reduced]) {
      finish.setScale(scale, 'fsr1-aa', scale < full);
      finish.setProjection(full, true);
      assert.equal(camera.view.offsetX, 0);
      assert.equal(camera.view.offsetY, 0);
      assert.equal(camera.view.fullWidth, Math.floor(width * full));
      assert.equal(camera.view.fullHeight, Math.floor(height * full));
      mirror.updateBefore({ camera, renderer });
      camera.clearViewOffset();
    }
    assert.equal(captures, 1);
    finish.setScale(1, 'native');
    finish.setProjection(1, true);
    assert.deepEqual([camera.view.fullWidth, camera.view.fullHeight, camera.view.offsetX, camera.view.offsetY],
      [width, height, 0, 0]);
    camera.clearViewOffset();
    for (const driving of [false, true, true, false]) {
      finish.setScale(driving ? full : 1, 'taau');
      finish.setProjection(driving ? full : 1, driving);
      assert.equal(camera.view.offsetX === 0 && camera.view.offsetY === 0, driving);
      camera.clearViewOffset();
    }
  } finally {
    velocity.setProjectionMatrix(null);
    buffer.dispose();
  }
});

test('plane reuse is bounded and responds to camera, climate, resize and pause', () => {
  let captures = 0;
  const mirror = { updateBefore() { captures++; this.hasOutput = true; } };
  const clock = { value: 0 };
  const { setMotion } = followPlane(mirror, clock);
  const camera = new PerspectiveCamera();
  const renderer = { domElement: { width: 2205, height: 1434 } };
  const draw = () => mirror.updateBefore({ camera, renderer });
  setMotion('dawn');
  draw();
  for (let i = 0; i < 6; i++) draw();
  assert.equal(captures, 1);
  draw();
  camera.position.x += 3;
  draw();
  camera.rotateY(0.04);
  draw();
  clock.value += 0.21;
  draw();
  renderer.domElement.width++;
  draw();
  setMotion('day');
  draw();
  assert.equal(captures, 7);
  setMotion(null);
  draw();
  draw();
  assert.equal(captures, 9);
});

test('distant lake bounds include the jittered reflection, allow offscreen geometry and reject nearby rays', () => {
  const camera = new PerspectiveCamera(60, 1.5, 0.25, 16800);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  camera.setViewOffset(1456, 947, -0.375, 0.25, 1456, 947);
  camera.updateMatrixWorld();
  const footprint = lakeFootprint();
  const lake = new Mesh();
  // Foreground triangles miss the view. The entire strip's box does not.
  const near = [-120, -9, -30, -120, -9, -34, -124, -9, -34];
  const far = [-35, -9, -130, -31, -9, -130, -31, -9, -134];
  lake.geometry.setAttribute('position', new Float32BufferAttribute([...near, ...far], 3));
  lake.geometry.setIndex([...Array(6).fill([0, 1, 2]).flat(), 3, 4, 5]);
  const area = () => footprint(camera, [lake], lake.material);
  const bounds = area();
  assert.ok(bounds && bounds.getSize(new Vector2()).x < 0.3);
  for (let i = 0; i < far.length; i += 3) {
    const p = new Vector3().fromArray(far, i).project(camera);
    for (const dx of [-0.056, 0.056]) for (const dy of [-0.092, 0.092]) {
      assert.ok(bounds.containsPoint(new Vector2(0.5 - p.x / 2 + dx, 0.5 - p.y / 2 + dy)));
    }
  }
  camera.position.z = -54;
  camera.updateMatrixWorld();
  assert.equal(area(), null);
});

test('remote water keeps every long-wave tap and restores the full margin for a closer strip', () => {
  const camera = new PerspectiveCamera(59, 1.54, 0.25, 16800);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  camera.setViewOffset(1456, 947, 0.375, -0.125, 1456, 947);
  camera.updateMatrixWorld();
  const scissor = new Box2(), footprint = lakeFootprint(scissor);
  const far = new Mesh(), near = new Mesh(undefined, far.material);
  for (const [mesh, z] of [[far, -364], [near, -362]]) {
    mesh.geometry.setAttribute('position', new Float32BufferAttribute([-25,-3,z, 0,-3,z-6, 25,-3,z], 3));
    mesh.geometry.setIndex([0, 1, 2]);
  }
  const draw = strips => footprint(camera, strips, far.material).clone();
  const viewport = draw([far]);
  const tight = scissor.clone();
  assert.ok(viewport.containsBox(tight));
  assert.ok(tight.getSize(new Vector2()).y < 0.07);
  for (let i = 0; i < 3; i++) {
    const p = new Vector3().fromBufferAttribute(far.geometry.attributes.position, i).project(camera);
    for (const signX of [-1, 1]) for (const signY of [-1, 1]) {
      const dx = (0.044 + 0.037) * 1.33 * 0.28 * 0.105 + 0.6 * 0.012;
      const dy = (0.065 + 0.024) * 1.33 * 0.28 * 0.17 + 0.012;
      assert.ok(tight.containsPoint(new Vector2(0.5 - p.x / 2 + signX * dx, 0.5 - p.y / 2 + signY * dy)));
    }
  }
  // The expanded near box reaches 361.75 m. Require the larger margin
  // regardless of traversal order, then check a fresh distant capture.
  const mixed = draw([near, far]);
  assert.ok(scissor.isEmpty());
  assert.ok(mixed.getSize(new Vector2()).y > 0.26);
  assert.ok(mixed.equals(draw([far, near])));
  assert.ok(mixed.containsBox(tight));
  assert.ok(draw([far]).equals(viewport));
  assert.ok(scissor.equals(tight));
});

test('still lake bounds contain wave rays and blur taps after a turn', () => {
  // A sum of waves with coefficients in [-1,1] has its largest norm
  // at a corner of that box. Check every combination at peak wind.
  assert.ok(waterWaves.length <= 16, 'use a different bound for larger wave sets');
  let wave = 0;
  for (let mask = 0; mask < 2 ** waterWaves.length; mask++) {
    let x = 0, z = 0;
    for (const [i, [u, v, amplitude]] of waterWaves.entries()) {
      const s = (mask & 2 ** i ? 1 : -1) * amplitude / Math.hypot(u, v);
      x += u * s;
      z += v * s;
    }
    wave = Math.max(wave, Math.hypot(x, z) * 1.35);
  }
  // With no stream velocity, the other 12% comes from the two
  // material ripples and fine noise. Normalizing the steeper one
  // gives it less weight, so the unnormalized bound is conservative.
  const ripple = Math.hypot(0.044 + 0.037 + 0.12, 0.065 + 0.024 + 0.12) * 1.33;
  const blur = Math.sqrt(waterWaves.reduce((v, w) => v + w[2] ** 2 / 2, 0)) * 1.35 * 0.88;
  assert.ok(wave * 0.88 + ripple * 0.12 <= 0.255 && blur <= 0.071);

  const camera = new PerspectiveCamera(60, 1.5, 0.25, 16800);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  camera.setViewOffset(1456, 947, -0.375, 0.25, 1456, 947);
  camera.updateMatrixWorld();
  const lake = new Mesh();
  const positions = new Float32BufferAttribute([15,-3,-20, 16,-3,-20, 16,-3,-22], 3);
  lake.geometry.setAttribute('position', positions);
  lake.geometry.setAttribute('flow', new Float32BufferAttribute(new Float32Array(9), 3));
  lake.geometry.setIndex([0,1,2]);
  const old = camera.clone();
  old.rotation.set(0.01, -0.03, 0.005);
  old.setViewOffset(1456, 947, 0.375, -0.25, 1456, 947);
  old.updateMatrixWorld();
  const bounds = lakeFootprint()(camera, [lake], lake.material, old.projectionMatrix, old.matrixWorldInverse);
  assert.ok(bounds && !bounds.isEmpty() && bounds.max.x < 0.6);
  assert.deepEqual([bounds.min.y, bounds.max.y], [0, 1]);
  for (const view of [camera, old]) {
    for (let i = 0; i < positions.count; i++) {
      for (let j = 0; j < 32; j++) {
        const a = j * Math.PI / 16;
        const normal = new Vector3(0.255 * Math.cos(a), 1, 0.255 * Math.sin(a)).normalize();
        const ray = new Vector3().fromBufferAttribute(positions, i).normalize().reflect(normal);
        ray.y *= -1;
        const u = 0.5 - 0.5 * ray.project(view).x;
        const radius = blur * camera.projectionMatrix.elements[0];
        if (u > 0 && u < 1) {
          assert.ok(Math.max(0, u - radius) >= bounds.min.x && Math.min(1, u + radius) <= bounds.max.x);
        }
      }
    }
  }
  lake.position.x = 1;
  lake.updateMatrixWorld();
  assert.equal(lakeFootprint()(camera, [lake], lake.material), null);
  lake.position.x = 0;
  lake.updateMatrixWorld();
  lake.geometry.attributes.flow.setX(1, 0.1);
  assert.equal(lakeFootprint()(camera, [lake], lake.material), null);
});

test('water behind a continuous bank can skip a reflection without hiding the near shore', () => {
  const screen = terrainScreen(), camera = new PerspectiveCamera(59, 1.54, 0.25, 16800);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  const lake = new Mesh(), footprint = lakeFootprint();
  const area = () => footprint(camera, [lake], lake.material, null, null, screen);
  const bank = gap => {
    const position = [];
    for (let i = 0; i <= CHUNK_LENGTH; i += TERRAIN_STEP) {
      position.push(-200, 3, -128-i, 0, gap ? -20 : 3, -128-i, 200, 3, -128-i);
    }
    screen.update([{ tile: { position }, band: 0 }], camera.position);
  };
  const patch = (x, z) => [x-4, -2, z, x+4, -2, z, x, -2, z-4];
  const draw = (a, b) => {
    lake.geometry.setAttribute('position', new Float32BufferAttribute([...a, ...b], 3));
    lake.geometry.setIndex([...Array(6).fill([0,1,2]).flat(), 3,4,5]);
  };
  const far = patch(0, -240), near = patch(38, -110);
  draw(far, near);
  bank(false);
  const shore = area().clone();
  assert.ok(!shore.isEmpty() && shore.max.x < 0.5);
  bank(true);
  assert.ok(area().max.x > 0.5, 'a notch exposes the distant patch');
  bank(false);
  const distant = new Mesh(undefined, lake.material);
  distant.geometry.setAttribute('position', new Float32BufferAttribute(far, 3));
  distant.geometry.setIndex([0, 1, 2]);
  const visible = () => footprint(camera, [distant], lake.material, null, null, screen);
  assert.ok(visible().isEmpty());
  assert.ok(!footprint(camera, [distant], lake.material).isEmpty());
  screen.update([], camera.position);
  assert.ok(!visible().isEmpty(), 'the previous bank must not survive a camera cut');
});

test('lake occlusion waits for clearance beyond a bank and follows the current eye', () => {
  const screen = terrainScreen(), eye = new Vector3();
  const position = [];
  for (let d = 0; d <= CHUNK_LENGTH; d += TERRAIN_STEP) {
    const y = d === 64 ? 3 : -20;
    position.push(-200, y, -d, 200, y, -d);
  }
  const chunks = [{ band: 0, tile: { position } }];
  const box = new Box3(new Vector3(-1, -1, -68), new Vector3(1, 0, -64.75));
  screen.update(chunks, eye);
  assert.equal(screen.hidden(box, true), false, 'a row just in front is insufficient');
  box.translate(new Vector3(0, 0, -0.5));
  assert.ok(screen.hidden(box, true));
  screen.update(chunks, eye.set(0, 0, 0.1));
  assert.equal(screen.hidden(box, true), false, 'the blocker now belongs to the next interval');
  screen.update(chunks, eye.set(0, 0, -100));
  assert.equal(screen.hidden(box, true), false, 'backward views keep the mirror');
});

test('empty water bounds skip reflection refreshes until the first visible frame', () => {
  const camera = new PerspectiveCamera(60, 1.5, 0.25, 16800);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  const water = new Mesh();
  const strips = [water];
  // The strip's bounding sphere overlaps the view, but its indexed
  // triangles pass on either side of the frustum.
  water.geometry.setAttribute('position', new Float32BufferAttribute([
    -50,-1,-20, -42,-1,-20, -42,-1,-24, 50,-1,-20, 42,-1,-20, 42,-1,-24,
  ], 3));
  water.geometry.setIndex([...Array(6).fill([0,1,2]).flat(), 3,4,5]);
  const footprint = lakeFootprint();
  assert.ok(footprint(camera, strips, water.material).isEmpty());
  assert.equal(footprint(camera, [], water.material), null);
  const clock = { value: 0 };
  let draws = 0;
  const mirror = { updateBefore() { draws++; this.hasOutput = true; this.forceUpdate = false; } };
  const { setMotion } = followPlane(mirror, clock);
  const draw = () => mirror.updateBefore({
    camera, material: water.material, renderer: { domElement: { width: 2205, height: 1434 } },
  });
  setMotion('drive', strips);
  draw();
  assert.equal(draws, 1, 'initialize mirror');
  draw();
  assert.equal(draws, 1, 'reuse the initialized full mirror');
  clock.value = 1;
  draw();
  draw();
  assert.equal(draws, 1);
  mirror.forceUpdate = true;
  draw();
  assert.equal(draws, 2);
  clock.value = 2;
  draw();
  const bank = new Mesh(undefined, water.material);
  bank.geometry.setAttribute('position', new Float32BufferAttribute([-5,-1,-20, 5,-1,-20, 0,-1,-22], 3));
  bank.geometry.setIndex([0,1,2]);
  strips.push(bank);
  draw();
  assert.equal(draws, 3);
  setMotion(null);
  draw();
  assert.equal(draws, 4);
});

test('lake crops track both the local trace boundary and wide turns', () => {
  const camera = new PerspectiveCamera(60, 1.5, 0.25, 16800);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  const scene = new Scene(), virtual = camera.clone(), target = new RenderTarget();
  const lake = new Mesh();
  lake.geometry.setAttribute('position', new Float32BufferAttribute([-9,-3,-81, 8,-3,-81, 6,-3,-83], 3));
  lake.geometry.setIndex([0, 1, 2]);
  const widths = [];
  const mirror = {
    getVirtualCamera: () => virtual, getRenderTarget: () => target,
    updateBefore() {
      target.setSize(1103, 717);
      widths.push(target.viewport.width);
      this.hasOutput = true;
    },
  };
  const { setMotion } = followPlane(mirror, { value: 0 });
  const draw = () => {
    camera.updateMatrixWorld();
    mirror.updateBefore({ scene, camera, material: lake.material, renderer: { domElement: { width: 2205, height: 1434 } } });
  };
  setMotion('day', [lake]);
  draw();
  draw();
  assert.equal(widths.length, 1);
  assert.ok(widths[0] < 1103);
  camera.position.z = -2;
  draw();
  assert.equal(widths[1], 1103);
  setMotion(null);
  draw();
  assert.equal(widths[2], 1103);

  // A broad still lake only needs about 84% of the mirror even after
  // allowing for waves and camera motion. Turning toward it needs all of it.
  const wide = new Mesh(undefined, lake.material);
  wide.geometry.setAttribute('position', new Float32BufferAttribute([0,-3,-30, 28,-3,-30, 28,-3,-35], 3));
  wide.geometry.setAttribute('flow', new Float32BufferAttribute(new Float32Array(9), 3));
  wide.geometry.setIndex([0,1,2]);
  camera.position.z = 0;
  setMotion('day', [wide]);
  draw();
  assert.ok(widths[3] > 1103 * 0.75 && widths[3] < 1103);
  draw();
  assert.equal(widths.length, 4);
  camera.rotation.y = -0.24;
  draw();
  assert.equal(widths[4], 1103);
});

test('lake viewport preserves projected texels, clip depth and renderer callbacks', () => {
  const scene = new Scene(), target = new RenderTarget(), virtual = new PerspectiveCamera();
  const mirror = { getVirtualCamera: () => virtual, getRenderTarget: () => target };
  const before = scene.onBeforeRender, resize = target.setSize;
  const region = new Box2(new Vector2(0.34, 0.20), new Vector2(0.81, 0.65));
  const frame = { scene, camera: new PerspectiveCamera() };
  const run = () => captureLake(mirror, frame, () => {
    target.setSize(1103, 717);
    const view = target.viewport;
    assert.ok(view.width < 600 && view.height < 360);
    assert.ok(target.scissorTest);
    assert.deepEqual(target.scissor.toArray(), [440, 214, 223, 146]);
    virtual.projectionMatrix.elements[2] = -0.04;
    virtual.projectionMatrix.elements[6] = 0.12;
    const point = new Vector3(2, 1, -18);
    const expected = point.clone().applyMatrix4(virtual.projectionMatrix);
    scene.onBeforeRender(null, scene, virtual, target);
    const actual = point.applyMatrix4(virtual.projectionMatrix);
    assert.equal(actual.z, expected.z);
    assert.ok(Math.abs(view.x + (actual.x+1)*view.width/2 - (expected.x+1)*target.width/2) < 1e-9);
    assert.ok(Math.abs(view.y + (1-actual.y)*view.height/2 - (1-expected.y)*target.height/2) < 1e-9);
    throw new Error('capture interrupted');
  }, region, new Box2(new Vector2(0.4, 0.3), new Vector2(0.6, 0.5)));
  assert.throws(run, /capture interrupted/);
  assert.equal(target.scissorTest, false);
  assert.deepEqual(target.scissor.toArray(), [0, 0, 1103, 717]);
  assert.equal(scene.onBeforeRender, before);
  assert.equal(target.setSize, resize);
  target.setSize(1103, 717);
  assert.deepEqual(target.viewport.toArray(), [0, 0, 1103, 717]);
});

test('approaching a lake prepares two wider views without moving a reflection texel', () => {
  const camera = new PerspectiveCamera(60, 1.5, 0.25, 16800);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  const scene = new Scene(), virtual = camera.clone(), target = new RenderTarget();
  const lake = new Mesh(), clock = { value: 0 };
  lake.geometry.setAttribute('position', new Float32BufferAttribute([-9,-3,-100, 8,-3,-100, 6,-3,-102], 3));
  lake.geometry.setIndex([0, 1, 2]);
  const pipeline = { begin: eye => eye.projectionMatrix.elements[0] };
  const renderer = { drawingPipeline: pipeline, domElement: { width: 2205, height: 1434 } };
  const widths = [];
  const mirror = {
    getVirtualCamera: () => virtual, getRenderTarget: () => target,
    updateBefore() {
      target.setSize(1103, 717);
      virtual.projectionMatrix.copy(camera.projectionMatrix);
      scene.onBeforeRender(renderer, scene, virtual, target);
      const focal = camera.projectionMatrix.elements[0] * target.width;
      const width = target.viewport.width;
      const extra = focal / pipeline.begin(virtual) - width;
      assert.ok(Math.abs(focal / virtual.projectionMatrix.elements[0] - width) < 1e-9);
      widths.push(3 * extra / (target.width - width));
      this.hasOutput = true;
    },
  };
  const { setMotion } = followPlane(mirror, clock);
  setMotion('day', [lake]);
  for (const z of [0, -6, -6, -14, -14, -10, -14, 0, -6]) {
    camera.position.z = z;
    camera.updateMatrixWorld();
    clock.value++;
    mirror.updateBefore({ scene, camera, material: lake.material, renderer });
  }
  const expected = [0, 1, 0, 2, 0, 0, 0, 0, 1];
  assert.equal(widths.length, expected.length);
  widths.forEach((width, i) => assert.ok(Math.abs(width - expected[i]) < 1e-9));
});

test('only mirror culling uses the scissor and restores the camera even if projection fails', () => {
  const camera = new PerspectiveCamera(), virtual = camera.clone(), scene = new Scene();
  const target = new RenderTarget(), matrix = virtual.projectionMatrix;
  const original = matrix.clone(), mirror = { getVirtualCamera: () => virtual, getRenderTarget: () => target };
  const viewport = new Box2(new Vector2(0.2, 0.15), new Vector2(0.9, 0.7));
  const paint = new Box2(new Vector2(0.3, 0.28), new Vector2(0.58, 0.48));
  const point = new Vector3(1.4, 1, -20), expected = point.clone().applyMatrix4(original);
  const verify = (projection, rect) => {
    const actual = point.clone().applyMatrix4(projection);
    assert.equal(actual.z, expected.z);
    assert.ok(Math.abs(rect.x + (1 + actual.x) * rect.width / 2 - (1 + expected.x) * target.width / 2) < 1e-9);
    assert.ok(Math.abs(rect.y + (1 - actual.y) * rect.height / 2 - (1 - expected.y) * target.height / 2) < 1e-9);
  };
  function begin(eye, context) {
    assert.equal(this, pipeline);
    if (eye === camera) return eye.projectionMatrix;
    assert.equal(eye, virtual);
    verify(eye.projectionMatrix, target.scissor);
    if (context.fail) throw Error('culling interrupted');
    return context;
  }
  const pipeline = { begin }, renderer = { drawingPipeline: pipeline };
  const frame = { scene, camera, renderer };
  for (const fail of [false, true]) {
    matrix.copy(original);
    const run = () => captureLake(mirror, frame, () => {
      target.setSize(1103, 717);
      scene.onBeforeRender(renderer, scene, virtual, target);
      assert.equal(pipeline.begin(camera), camera.projectionMatrix);
      const context = { fail };
      assert.equal(pipeline.begin(virtual, context), context);
      assert.equal(virtual.projectionMatrix, matrix);
      verify(matrix, target.viewport);
    }, viewport, paint);
    if (fail) assert.throws(run, /culling interrupted/);
    else run();
    assert.equal(pipeline.begin, begin);
    assert.equal(virtual.projectionMatrix, matrix);
    verify(matrix, target.viewport);
    assert.equal(target.scissorTest, false);
  }
});

test('a high bank outside the near plane keeps the backdrop until the camera approaches the slope', () => {
  const camera = new PerspectiveCamera(59, 2205 / 1434, 0.25, 16800);
  const mask = terrainMask(), chunks = new Map();
  for (let id = -1; id <= 4; id++) {
    const position = [];
    for (let row = 0; row <= CHUNK_LENGTH; row += TERRAIN_STEP) {
      const z = -(id * CHUNK_LENGTH + row);
      for (const lateral of TERRAIN_COLUMNS) {
        const x = lateral + 0.25 * z;
        position.push(x, 0.4 * x - 0.3 * z, z);
      }
    }
    chunks.set(id + ':0', { id, tile: { position }, chunk: { visible: true }, groundMesh: { visible: true } });
  }
  camera.position.set(0, 2, -0.5);
  assert.ok(mask.update(chunks, camera, 1631, 1061));
  // Maximum height in the square is 0.85 m. The corner of the
  // source cell is higher. Moving a metre uphill crosses the limit.
  assert.ok(mask.valid(chunks, new Vector3(0, 1.9, -0.5)));
  assert.ok(!mask.valid(chunks, new Vector3(1, 2, -0.5)));
  assert.ok(!mask.valid(chunks, new Vector3(0, 1.9, -1.5)));
  // A spike on either side of the diagonal must still invalidate the mask.
  const p = chunks.get('0:0').tile.position;
  const a = 3 * TERRAIN_COLUMNS.indexOf(300), d = a + 3 * (TERRAIN_COLUMNS.length + 1);
  const eye = new Vector3((p[a] + p[d]) / 2, (p[a + 1] + p[d + 1]) / 2 + 2, -TERRAIN_STEP / 2);
  assert.ok(mask.valid(chunks, eye));
  for (const index of [a, d]) {
    const y = p[index + 1];
    p[index + 1] = y + 20;
    assert.ok(!mask.valid(chunks, eye));
    p[index + 1] = y;
  }
  mask.mesh.geometry.dispose();
  mask.mesh.material.dispose();
});

test('cached terrain blocks only complete foreground ridges and retains an open notch during camera travel', () => {
  const camera = new PerspectiveCamera(59, 2205/1434, 0.25, 16800);
  camera.zoom = 1/1.12;
  camera.updateProjectionMatrix();
  const mask = terrainMask(), chunks = new Map();
  const points = mask.mesh.geometry.getAttribute('position');
  const top = i => points.getY(i * 4 + 2);
  const center = points.count / 8;
  function build(open = false, wall = 128) {
    chunks.clear();
    for (let id = -1; id <= 4; id++) {
      const position = [];
      for (let r = 0; r <= CHUNK_LENGTH; r += TERRAIN_STEP) {
        const s = id * CHUNK_LENGTH + r;
        for (const x of TERRAIN_COLUMNS) {
          const ridge = s === wall && !(open && x === 10);
          position.push(x, ridge ? wall * 0.6 : -20, -s);
        }
      }
      chunks.set(id + ':0', { id, band: 0, tile: { position }, chunk: { visible: true }, groundMesh: { visible: true } });
    }
  }
  const update = () => mask.update(chunks, camera, 1631, 1061);
  // A flat, continuous foreground still hides the lower part of the
  // cached image. Leave the horizon and everything above it exposed.
  build(false, Infinity);
  assert.ok(update());
  assert.ok(top(center) > -0.15 && top(center) < 0);
  assert.ok(mask.lowerLimit() > -1 && mask.lowerLimit() < top(center));
  build();
  assert.ok(update());
  assert.ok(top(center) > 0.4);
  assert.equal(mask.lowerLimit(), -0.01);
  assert.ok(mask.coversBank(camera.position));
  assert.ok(mask.valid(chunks, new Vector3(3, -4, 0)));
  assert.ok(!mask.valid(chunks, new Vector3(0, -19.8, 0)));
  chunks.get('1:0').chunk.visible = false;
  assert.ok(!mask.valid(chunks, camera.position));
  assert.ok(update());
  assert.ok(top(center) < 0);
  build(true);
  assert.ok(update());
  assert.ok(top(center) < 0);
  assert.ok(top(center + 32) > 0.4);
  // A notch in just one slice must protect the whole lower edge.
  assert.ok(mask.lowerLimit() < top(center));
  for (let i = 0; i < points.count / 4; i++) assert.ok(mask.lowerLimit() <= top(i));
  build(false, 384);
  assert.ok(update());
  assert.ok(top(points.count / 4 - 1) < 0);
  chunks.delete('3:0');
  assert.ok(update());
  assert.ok(!mask.coversBank(new Vector3(0, 0, -3)));
  assert.ok(top(center) < 0);
  chunks.delete('0:0');
  assert.ok(!mask.valid(chunks, camera.position));
  assert.ok(!update());
  build();
  assert.ok(!mask.update(chunks, camera, 320, 200));
  camera.near = 2;
  assert.ok(!update());
  mask.mesh.geometry.dispose();
  mask.mesh.material.dispose();
});

test('only continuous, intervening ridge edges can occlude a distant mesh', () => {
  const screen = terrainScreen();
  const eye = new Vector3();
  const box = new Box3(new Vector3(-50, 0, -1500), new Vector3(50, 22, -900));
  function ridge(centerHeight) {
    const position = [];
    for (let i = 0; i <= CHUNK_LENGTH; i += TERRAIN_STEP) {
      const z = -128 - i;
      position.push(-200, 30, z, 0, centerHeight, z, 200, 30, z);
    }
    return [{ tile: { position }, band: 0 }];
  }
  screen.update(ridge(30), eye);
  assert.equal(screen.hidden(box), true);
  assert.equal(screen.hidden(box.clone().translate(new Vector3(0, 0, 300))), false);
  assert.equal(screen.hidden(box.clone().translate(new Vector3(0, 240, 0))), false);
  assert.equal(screen.hidden(box.clone().translate(new Vector3(0, 0, 2400))), false);
  assert.equal(screen.hidden(box.clone().translate(new Vector3(-3000, 0, 0))), false);
  screen.update(ridge(0), eye);
  assert.equal(screen.hidden(box), false);
  screen.update([], eye);
  assert.equal(screen.hidden(box), false);
});

test('a bank trims hidden terrain only for the driving eye and leaves gaps open', () => {
  const camera = new PerspectiveCamera(59, 1.54, 0.25, 16800);
  camera.updateMatrixWorld();
  const terrainScreenForDrive = terrainScreen();
  const landscape = { camera, terrainScreen: terrainScreenForDrive };
  const bank = gap => {
    const position = [];
    for (let s = 128; s <= 256; s += TERRAIN_STEP) {
      position.push(-200, 8, -s, 0, gap ? -20 : 8, -s, 200, 8, -s);
    }
    terrainScreenForDrive.update([{ tile: { position }, band: 0 }], camera.position);
  };
  for (const start of [384, 1024]) {
    const mesh = new Mesh(), position = [], index = [];
    for (let s = start; s <= start + CHUNK_LENGTH; s += TERRAIN_STEP) {
      const i = position.length / 3;
      position.push(-16, 0, -s, 16, 0, -s);
      if (i) index.push(i-2, i-1, i, i-1, i+1, i);
    }
    limitTerrainDraw(mesh, { position, index: new Uint16Array(index) }, landscape);
    function count(eye) {
      mesh.onBeforeRender(null, null, eye);
      const n = mesh.geometry.drawRange.count;
      mesh.onAfterRender();
      assert.equal(mesh.geometry.drawRange.count, Infinity);
      return n;
    }
    bank(false);
    assert.equal(count(camera), 0);
    assert.equal(count(camera.clone()), index.length);
    bank(true);
    assert.equal(count(camera), index.length);
    bank(false);
    landscape.terrainScreen = null;
    assert.equal(count(camera), index.length);
    landscape.terrainScreen = terrainScreenForDrive;
  }
});

test('terrain draws keep every triangle touching the view and restore the full reflection mesh', () => {
  const raster = readFileSync(new URL('../assets/shuksan.u16', import.meta.url));
  const world = createWorld(275, carveBedrock(new Uint16Array(raster.buffer, raster.byteOffset, raster.length / 2)));
  const camera = new PerspectiveCamera(59, 1.54, 0.25, 16800);
  const frustum = new Frustum(), box = new Box3(), point = new Vector3();
  for (const band of [0, -1, 1]) {
    const tile = buildTerrain(world, 27, band);
    const mesh = new Mesh();
    const original = tile.index.slice();
    limitTerrainDraw(mesh, tile);
    const indices = mesh.geometry.index.array;
    // Include the winding and the diagonal of each quad in the comparison.
    function triangles(data) {
      const set = [];
      for (let i = 0; i < data.length; i += 3) set.push(data[i] * 2**32 + data[i+1] * 65536 + data[i+2]);
      return set.sort((a,b) => a-b);
    }
    assert.deepEqual(triangles(indices), triangles(original));
    assert.deepEqual(tile.index, original);
    const s = 3440;
    camera.position.set(world.centerX(s), world.roadHeight(s) + 2, -s);
    for (const coords of [camera.coordinateSystem, WebGPUCoordinateSystem]) {
      camera.coordinateSystem = coords;
      camera.updateProjectionMatrix();
      for (const yaw of [0, 0.45, -1.25, Math.PI]) {
        camera.rotation.y = yaw;
        camera.updateMatrixWorld();
        frustum.setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), coords);
        mesh.onBeforeRender(null, null, camera);
        const { start, count } = mesh.geometry.drawRange;
        if (yaw === 0 && band === 0) assert.ok(count > 0 && count < indices.length);
        for (let i = 0; i < indices.length; i += 3) {
          if (i >= start && i < start + count) continue;
          box.makeEmpty();
          for (let j = 0; j < 3; j++) box.expandByPoint(point.fromArray(tile.position, indices[i+j] * 3));
          assert.equal(frustum.intersectsBox(box), false);
        }
        mesh.onAfterRender();
        assert.deepEqual(mesh.geometry.drawRange, { start: 0, count: Infinity });
      }
    }
  }
});

test('a pending cache retreats on one side and waits for upload to expand on the other', () => {
  const lo = new Vector3(), hi = new Vector3(), eye = new Vector3();
  const next = new Vector3(16, 0, -16);
  followTraceBounds(lo, hi, eye, eye, eye, NaN, true);
  assert.deepEqual(lo, new Vector3(-62, -62, -62));
  assert.deepEqual(hi, new Vector3(62, 62, 62));
  for (let i = 0; i < 9; i++) followTraceBounds(lo, hi, eye, next, eye, 1/30, true);
  assert.deepEqual(lo, new Vector3(-46, -62, -62));
  assert.deepEqual(hi, new Vector3(62, 62, 46));
  followTraceBounds(lo, hi, next, next, eye, 1/30, true);
  assert.deepEqual(lo, new Vector3(-46, -62, -64.5));
  assert.deepEqual(hi, new Vector3(64.5, 62, 46));
});

test('a camera cut near the edge of a bake waits for data and reveals it gradually', () => {
  // Mirror the same recovery across the two lateral faces of the cache.
  for (const sign of [-1, 1]) {
    const current = new Vector3(sign * 48, 0, 6000), next = new Vector3(sign * 16, 16, 6016);
    const eye = new Vector3(sign * 12.8, 10.7, 6019.8);
    const lo = new Vector3(), hi = new Vector3();
    const reach = () => sign === 1 ? -lo.x : hi.x;
    followTraceBounds(lo, hi, current, current, eye, NaN, true);
    for (let i = 0; i < 8; i++) {
      followTraceBounds(lo, hi, current, next, eye, 1/40, true);
      assert.equal(reach(), 14);
    }
    for (let i = 1; i <= 20; i++) {
      followTraceBounds(lo, hi, next, next, eye, 1/40, true);
      assert.equal(reach(), Math.min(46, 14 + 75 * i / 40));
    }
  }
});

test('cache transitions follow elapsed time and protect the camera during a reversal', () => {
  const eye = new Vector3(), next = new Vector3(-64, 0, 64);
  const follow = rate => {
    const lo = new Vector3(), hi = new Vector3();
    followTraceBounds(lo, hi, eye, eye, eye, 0, false);
    for (let i = 0; i < rate / 5; i++) followTraceBounds(lo, hi, eye, next, eye, 1/rate, true);
    return { lo, hi };
  };
  const { lo, hi } = follow(30);
  assert.deepEqual({ lo, hi }, follow(60));
  assert.equal(lo.z, -47);
  assert.equal(hi.x, 47);
  followTraceBounds(lo, hi, eye, next, eye, 0, true);
  assert.equal(lo.z, -47);
  followTraceBounds(lo, hi, eye, next, eye, 1.5, true);
  assert.equal(lo.z, -43.25);
  for (let i = 0; i < 10; i++) followTraceBounds(lo, hi, eye, next, eye, 1/30, true);
  assert.equal(lo.z, -38);
  assert.equal(hi.x, 38);
  // The forecast was discarded. Restore coverage gradually.
  followTraceBounds(lo, hi, eye, eye, eye, 1/30, true);
  assert.equal(lo.z, -40.5);
  const cut = new Vector3(0, 0, -160);
  followTraceBounds(lo, hi, cut, cut, cut, 1/30, true);
  assert.equal(lo.z, -222);
  assert.equal(hi.z, -98);
});
