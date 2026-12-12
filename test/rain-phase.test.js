import assert from 'node:assert/strict';
import test from 'node:test';
import { dropDistribution } from '../src/rain-phase.js';

const phase = dropDistribution();

test('scattering by a drop preserves the incident energy in each wavelength band', () => {
  for (const channel of 'xyz') {
    const values = phase.map(v => v[channel]);
    assert.ok(values.every(x => x >= 0 && Number.isFinite(x)));
    assert.ok(Math.abs(values.reduce((a,b) => a+b, 0)/values.length - 1) < 1e-6);
    assert.ok(values[0] > 10 && values[0] < 17);
  }
});

test('the primary and secondary drop caustics disperse in opposite directions', () => {
  function peak(channel, min, max) {
    let value = 0, angle;
    phase.forEach((sample, i) => {
      const theta = Math.acos(1 - (2*i+1)/phase.length)*180/Math.PI;
      if (theta > min && theta < max && sample[channel] > value) {
        angle = theta;
        value = sample[channel];
      }
    });
    return angle;
  }
  const red = peak('x', 134, 146), blue = peak('z', 134, 146);
  assert.ok(Math.abs(red - 138) < 1 && blue > red);
  const second = peak('x', 120, 132);
  assert.ok(Math.abs(second - 129) < 1 && second > peak('z', 120, 132));
});
