import test from 'node:test';
import assert from 'node:assert/strict';
import { Box3, Frustum, Matrix4, Mesh, PerspectiveCamera, WebGPUCoordinateSystem, Vector2, Vector3 } from 'three/webgpu';
import { traceOffset } from '../src/trace-lighting.js';
import { followPlane } from '../src/landscape.js';
import { limitTerrainDraw, terrainScreen } from '../src/terrain-screen.js';
import { readFileSync } from 'node:fs';
import { carveBedrock } from '../src/highlands.js';
import { createWorld } from '../src/world.js';
import { CHUNK_LENGTH } from '../src/route.js';
import { buildTerrain, TERRAIN_STEP } from '../src/terrain.js';

test('lighting strata cover both axes with zero mean and no viewport overrun', () => {
  const offsets = Array.from({ length: 8 }, (_, i) => traceOffset(i, new Vector2()));
  for (const axis of ['x', 'y']) {
    assert.equal(new Set(offsets.map(p => p[axis])).size, 8);
    assert.equal(offsets.reduce((sum, p) => sum + p[axis], 0), 0);
    assert.ok(offsets.every(p => Math.abs(p[axis]) < 0.5));
  }
  assert.deepEqual(traceOffset(8, new Vector2()), offsets[0]);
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
