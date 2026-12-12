import assert from 'node:assert/strict';
import test from 'node:test';
import { DataUtils, Vector3 } from 'three/webgpu';
import { mountainLight } from '../src/mountain-light.js';

test('a low sun along either valley axis casts the same finite mountain shadow', () => {
  const world = {
    section: s => ({ x: 0, s }),
    sampleTerrain: ({ s }, x) => x === 24 && s === 24 ? 200 : 0,
  };
  for (const axis of ['x', 'z']) {
    for (const side of [-1, 1]) {
      const sun = new Vector3(0, 0.25, 0);
      sun[axis] = side;
      const map = mountainLight(world, sun);
      map.update({ x: 0, s: 0 }, true);
      const { heights, size } = map.snapshot();
      const centre = 160 * size + 160;
      const stride = axis === 'x' ? -side : side * size;
      const value = n => DataUtils.fromHalfFloat(heights[centre + n * stride]);
      assert.equal(value(1), 188);
      assert.equal(value(8), 104);
      assert.ok(value(-1) < 0);
      assert.ok(value(18) < 0);
    }
  }
});
