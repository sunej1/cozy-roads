import test from 'node:test';
import assert from 'node:assert/strict';
import { frameSequence } from '../src/frame-generation.js';

test('one presentation per tick, no invented first frame or repeated endpoint', () => {
  const shown = [];
  const sequence = frameSequence(() => shown.push('real'), () => shown.push('generated'));
  for (let tick = 0; tick < 7; tick++) {
    if (!sequence.present()) sequence.capture();
  }
  assert.deepEqual(shown, ['real', 'generated', 'real', 'generated', 'real', 'generated']);
});

test('cuts discard either pending presentation and immediately display fresh input', () => {
  for (const afterMidpoint of [true, false]) {
    const shown = [];
    const sequence = frameSequence(() => shown.push('real'), () => shown.push('generated'));
    sequence.capture();
    sequence.capture();
    if (afterMidpoint) sequence.present();
    sequence.reset();
    shown.length = 0;
    assert.equal(sequence.present(), false);
    sequence.capture();
    assert.deepEqual(shown, ['real']);
  }
});
