import test from 'node:test';
import assert from 'node:assert/strict';
import { PerspectiveCamera, Scene, Object3D, Vector3, DataUtils } from 'three/webgpu';
import { Weather } from '../src/weather.js';

test('fog follows the local terrain and headlights, and rain can run independently', () => {
  const weather = new Weather(new Scene());
  const camera = new PerspectiveCamera();
  const root = new Object3D();
  root.position.set(20, 2, -50);
  root.rotation.y = -Math.PI / 2;
  const model = { root, lampMount: new Vector3(0.7, 0.65, -2) };
  weather.setHeadlights(true);
  camera.position.set(50, 200, -80);
  const floor = (s, x) => 180 + x / 8 + s / 16;
  weather.set(true, false);
  weather.update(0, camera, model, floor);
  const { x, y: z } = weather.origin.value;
  assert.equal(DataUtils.fromHalfFloat(weather.ground.image.data[0]), floor(-(z + 16), x + 16));
  const interior = 2 * (weather.ground.image.width + 2);
  const nextColumn = weather.ground.image.data.slice(interior, interior + 2);
  assert.ok(Math.abs(DataUtils.fromHalfFloat(nextColumn[1]) - Math.hypot(1 / 8, 1 / 16)) < 0.001);
  camera.position.x += 32;
  weather.update(1, camera, model, floor);
  assert.deepEqual(weather.ground.image.data.slice(interior - 2, interior), nextColumn,
    'terrain height and slope under a fog bank stay fixed across a grid shift');
  assert.deepEqual(weather.headlights.map(({light}) => light.position.toArray()), [[22, 2.65, -50.7], [22, 2.65, -49.3]]);
  for (const {light} of weather.headlights) {
    assert.ok(light.target.position.x > light.position.x);
    assert.ok(light.target.position.y < light.position.y);
  }
  weather.setHeadlights(false);
  assert.ok(weather.headlights.every(({light}) => !light.visible));
  assert.equal(weather.shower.visible, false);
  weather.set(false, true);
  const unexpectedHeightRead = () => assert.fail('dry air should skip the ground lookup');
  weather.update(0, camera, model, unexpectedHeightRead);
  const drop = weather.drops.array.slice(0, 3);
  weather.update(0.01, camera, model, unexpectedHeightRead);
  assert.ok(weather.drops.array[1] < drop[1]);
  assert.equal(weather.shower.visible, true);
  camera.position.x += 1;
  weather.update(0.01, camera, model, unexpectedHeightRead);
  assert.ok(Math.abs(weather.drops.array[0] + 1 - drop[0] - 0.014) < 0.0001);
});

test('traced lamps follow both measured lenses when the chassis turns and leans', () => {
  const weather = new Weather(new Scene());
  const camera = new PerspectiveCamera();
  const root = new Object3D();
  root.position.set(12, 5, -32);
  root.rotation.set(0.08, 0.31, -0.14);
  const model = { root, lampMount: new Vector3(0.75, 0.8, -2), lensCenter: new Vector3(0.53, 0.89, -1.62) };
  weather.setHeadlights(true);
  for (const traced of [false, true, false]) {
    weather.update(0, camera, model, () => 0, traced);
    for (const { side, light } of weather.headlights) {
      const position = root.worldToLocal(light.position.clone());
      position.x *= side;
      assert.ok(position.distanceTo(traced ? model.lensCenter : model.lampMount) < 1e-8);
    }
  }
});
