import test from 'node:test';
import assert from 'node:assert/strict';
import { Box3, PerspectiveCamera, Vector2, Vector3 } from 'three/webgpu';
import { traceOffset } from '../src/trace-lighting.js';
import { followPlane } from '../src/landscape.js';
import { terrainScreen } from '../src/terrain-screen.js';
import { CHUNK_LENGTH } from '../src/route.js';
import { TERRAIN_STEP } from '../src/terrain.js';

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
