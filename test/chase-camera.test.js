import assert from 'node:assert/strict';
import test from 'node:test';
import { ChaseMotion } from '../src/chase-camera.js';

const dt = 1 / 120;

test('chase follows acceleration and braking, then settles without drifting at constant speed', () => {
  const rig = new ChaseMotion();
  const car = { speed: 0, heading: 0 };
  function accelerate(a, steps) {
    for (let i = 0; i < steps; i++) {
      const previous = { ...car };
      car.speed += a * dt;
      rig.step(previous, car, dt);
    }
  }
  accelerate(12, 1);
  assert.ok(rig.surge > 0 && rig.surge < .02);
  accelerate(12, 59);
  assert.ok(rig.surge > .7 && rig.surge < 1);
  accelerate(-12, 60);
  assert.ok(rig.surge < -.7 && rig.surge > -1);
  accelerate(0, 180);
  assert.ok(Math.abs(rig.surge) < 1e-6);
  assert.equal(rig.turn, 0);
});

test('cornering survives heading wrap, mirrors left and right, and responds to signed speed', () => {
  function corner(speed, direction, wrapped = false) {
    const rig = new ChaseMotion();
    const heading = (Math.PI - .003) * direction;
    const next = heading + (.006 - (wrapped ? 2 * Math.PI : 0)) * direction;
    for (let i = 0; i < 60; i++) rig.step({ speed, heading }, { speed, heading: next }, dt);
    return rig.turn;
  }
  const right = corner(20, 1);
  assert.ok(right > .6 && right < 1);
  assert.ok(Math.abs(right - corner(20, 1, true)) < 1e-10);
  assert.equal(right, -corner(20, -1));
  assert.equal(corner(0, 1), 0);
  assert.equal(corner(-6, -1), corner(6, 1));
});

test('camera cuts clear both damped stages even after abrupt speed and heading changes', () => {
  const rig = new ChaseMotion();
  const car = { speed: 54, heading: 0 };
  for (let i = 0; i < 120; i++) rig.step({ speed: 0, heading: -1 }, car, dt);
  assert.ok(rig.turn > 0 && rig.turn <= 1 && rig.surge > 0 && rig.surge <= 1);
  rig.reset();
  rig.step(car, car, dt);
  assert.equal(rig.surge, 0);
  assert.equal(rig.turn, 0);
});
