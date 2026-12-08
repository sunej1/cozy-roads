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
  assert.equal(DataUtils.fromHalfFloat(weather.ground.image.data[0]), floor(-(z + 8), x + 8));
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
