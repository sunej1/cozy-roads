import assert from 'node:assert/strict';
import test from 'node:test';
import { Box3, Color, Vector3 } from 'three/webgpu';
import { buildTraceScene, CAR_TRACE_SCALE, vehicleTraceTriangles } from '../src/trace-scene.js';

test('both tracers receive scene-local terrain, seasonal crowns and a separate vehicle mesh', () => {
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
  const fall = buildTraceScene(view, center, [entry]);
  assert.deepEqual([...fall.slice(0, 9)], [0, 0, 0, 2, 0, 0, 0, 0, -2]);
  assert.ok(fall.length > 12 && fall.length % 12 === 0 && fall.every(Number.isFinite));
  view.season = 'winter';
  assert.ok(buildTraceScene(view, center, [entry]).length < fall.length);
  const bounds = new Box3(new Vector3(-1, 0, -2.4), new Vector3(1, 1.6, 2.4));
  const paint = new Color(0.2, 0.4, 0.6);
  const car = vehicleTraceTriangles(bounds, paint);
  assert.equal(car.length, 24*12);
  for (let i=0; i<car.length; i+=12) {
    for (let k=0; k<9; k+=3) {
      const point = new Vector3().fromArray(car, i+k).divideScalar(CAR_TRACE_SCALE);
      assert.ok(bounds.containsPoint(point));
    }
    assert.ok(Math.abs(car[i+10]-paint.g) < 1e-6);
  }
});
