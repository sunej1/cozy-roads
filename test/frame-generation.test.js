import test from 'node:test';
import assert from 'node:assert/strict';
import { frameSequence } from '../src/frame-generation.js';

function playback() {
  const shown = [], callbacks = new Map();
  let time = 0, id = 0, frame = 0;
  const clock = {
    performance: { now: () => time },
    requestAnimationFrame(fn) { callbacks.set(id, fn); return id++; },
    cancelAnimationFrame(key) { callbacks.delete(key); },
  };
  const sequence = frameSequence(older => shown.push(frame - Number(older)), () => shown.push(frame - 0.5), clock);
  return {
    sequence, shown,
    tick(ms = 16) {
      time += ms;
      for (const [key, fn] of [...callbacks]) {
        if (callbacks.delete(key)) fn(time);
      }
    },
    capture() { frame++; sequence.capture(); },
  };
}

test('real frames keep advancing while an endpoint is pending', () => {
  const { sequence, shown, capture, tick } = playback();
  capture();
  for (let i = 0; i < 5; i++) { tick(); capture(); }
  tick();
  tick();
  tick();
  assert.deepEqual(shown, [1, 1.5, 2, 3, 4, 5, 5.5, 6]);
  assert.equal(sequence.generatedLastSecond, 2);
  tick(940);
  assert.equal(sequence.generatedLastSecond, 1);
  tick(100);
  assert.equal(sequence.generatedLastSecond, 0);
});

test('a slow producer gets one midpoint and endpoint without repeats', () => {
  const { shown, capture, tick } = playback();
  capture();
  tick();
  tick();
  capture();
  tick();
  tick();
  tick();
  tick();
  assert.deepEqual(shown, [1, 1.5, 2]);
});

test('a cut cancels either pending presentation and resets the counter', () => {
  for (const afterMidpoint of [true, false]) {
    const { sequence, shown, capture, tick } = playback();
    capture();
    tick();
    capture();
    if (afterMidpoint) tick();
    sequence.reset();
    shown.length = 0;
    tick();
    capture();
    tick();
    assert.deepEqual(shown, [3]);
    assert.equal(sequence.generatedLastSecond, 0);
  }
});
