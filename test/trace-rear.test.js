import test from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three/webgpu';
import { sampleLenses } from '../src/trace-rear.js';

function panel(left, right, red = 1) {
  const a = new Vector3(left, 0, 2), b = new Vector3(right, 0, 2);
  const c = new Vector3(right, 0.1, 2), d = new Vector3(left, 0.1, 2);
  return [{ a, b, c, red }, { a, b: c, c: d, red }];
}
const flux = samples => samples.reduce((sum, sample) => sum + sample.w, 0);

test('rear light sampling preserves projected power and the gaps between two separate lenses', () => {
  const split = sampleLenses([...panel(-0.8, -0.6, 2), ...panel(0.6, 0.8, 2)]);
  const strip = sampleLenses(panel(-0.8, 0.8, 0.5));
  assert.ok(Math.abs(flux(split) - 0.08) < 1e-6);
  assert.ok(Math.abs(flux(strip) - flux(split)) < 1e-6);
  assert.equal(split.filter(p => p.x < 0).length, split.length / 2);
  assert.ok(split.every(p => Math.abs(p.x) >= 0.6 && p.z === 2));
  assert.ok(strip.some(p => Math.abs(p.x) < 0.2));
});

test('dark lenses and reverse-facing back plates do not emit into the road behind the car', () => {
  const reversed = panel(0.8, -0.8);
  assert.equal(flux(sampleLenses([...reversed, ...panel(-0.8, 0.8, 0)])), 0);
});
