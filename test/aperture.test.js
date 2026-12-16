import assert from 'node:assert/strict';
import test from 'node:test';
import { apertureTaps } from '../src/aperture.js';

test('grouped diffraction preserves the core, energy and radial centroid at all supported radii', () => {
  for (let height = 1; height <= 1920; height++) {
    const radius = Math.min(256, Math.max(12, height * 0.14));
    let total = 0, moment = 0;
    for (let i = 1; i < Math.floor(radius); i++) {
      const x = Math.max(0, (i/radius - 0.65)/0.35);
      const w = (1 - x*x*(3-2*x))/(i*i);
      total += w;
      moment += w*i;
    }
    for (const coarse of [false, true]) {
      const taps = apertureTaps(height, coarse);
      assert.ok(taps.length <= (coarse ? 13 : 20));
      assert.deepEqual(taps.slice(0, 7).map(t => t.x), [1, 2, 3, 4, 5, 6, 7]);
      assert.ok(Math.abs(taps.reduce((s,t) => s+t.y, 0)-total) < 1e-12);
      assert.ok(Math.abs(taps.reduce((s,t) => s+t.x*t.y, 0)-moment) < 1e-12);
    }
  }
});
