import test from 'node:test';
import assert from 'node:assert/strict';
import { moveFreecam } from '../src/freecam.js';

test('flight follows the view heading, normalizes diagonals and clears land and water', () => {
  const view = { x: 10, s: 20, y: 100, heading: Math.PI / 2, pitch: 0 };
  const input = { throttle: 1, brake: 0, left: 0, right: 1, up: 0, down: 0,
    lookUp: 0, lookDown: 0, lookLeft: 0, lookRight: 0 };
  moveFreecam(view, input, 1, () => 0, () => 0);
  assert.ok(view.x > 10 && view.s < 20);
  assert.ok(Math.abs(Math.hypot(view.x - 10, view.s - 20) - 48) < 1e-9);
  const start = { ...view };
  Object.assign(input, { up: 1, fast: true });
  moveFreecam(view, input, 1, () => 0, () => 0);
  assert.ok(view.y > start.y);
  assert.ok(Math.abs(Math.hypot(view.x - start.x, view.s - start.s, view.y - start.y) - 144) < 1e-9);
  Object.assign(input, { throttle: 0, right: 0, up: 0, down: 1, lookUp: 1, lookRight: 1 });
  moveFreecam(view, input, 2, () => 8, () => 20);
  assert.equal(view.y, 21);
  assert.equal(view.pitch, -1.54);
  assert.equal(view.heading, start.heading - 3.2);
  moveFreecam(view, input, 1, () => 25, () => 20);
  assert.equal(view.y, 26);
});
