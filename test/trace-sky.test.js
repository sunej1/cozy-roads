import assert from 'node:assert/strict';
import test from 'node:test';
import { DataUtils, Vector3 } from 'three/webgpu';
import { CLOUD_BOTTOM, CLOUD_TOP, CLOUD_EXTINCTION, CLOUD_LAYERS, CLOUD_SCALE_X, CLOUD_WIDTH,
  illuminateClouds } from '../src/cloud-field.js';
import { skyVisibility } from '../src/trace-radiance.js';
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

test('the cloud shadow and inner illumination follow the same wrapped ray to the sun', () => {
  const w = CLOUD_WIDTH, h = CLOUD_LAYERS;
  const field = new Uint8Array(w * w * h * 2);
  const offset = (x, y, z) => ((z*h + y)*w + x) * 2;
  const dy = (CLOUD_TOP - CLOUD_BOTTOM) / (h - 1);
  // A single dense sample. The light travels exactly one horizontal cell
  // per layer, crossing the wrapped western edge when viewed from below.
  field[offset(2, 6, 0)] = 255;
  for (const side of [-1, 1]) {
    const sun = new Vector3(side / (w * CLOUD_SCALE_X), dy, 0).normalize();
    const { mask, volume } = illuminateClouds(field, sun);
    const x = (2 - side*6 + w) % w;
    const expected = Math.round(255 * Math.exp(-2 * dy / sun.y * CLOUD_EXTINCTION));
    assert.equal(mask[x], expected);
    assert.equal(volume[offset(x, 0, 0)+1], expected);
    assert.equal(volume[offset(2, 6, 0)], 255);
    assert.equal(volume[offset(2, 7, 0)+1], 255);
    assert.equal(mask[2], 255);
    assert.equal(mask[(x+1)%w], 255);
  }
});

test('a peak only receives shadow from cloud above its elevation', () => {
  const layers = new Uint8Array(CLOUD_WIDTH**2*CLOUD_LAYERS*2);
  for (let i=1; i<layers.length; i+=2) layers[i] = Math.floor(i/2/CLOUD_WIDTH)%CLOUD_LAYERS >= 16 ? 255 : 0;
  const clouds = { mask: new Uint8Array(CLOUD_WIDTH**2), layers, time: 1.5 };
  const scene = { clouds, origin: [0,0,0], direction: [0,1,0] };
  const sun = y => skyVisibility(scene,new Vector3(0,y,0));
  assert.equal(sun(0),0);
  assert.equal(sun((CLOUD_BOTTOM+CLOUD_TOP)/2),0.5);
  assert.equal(sun(CLOUD_TOP-10),1);
  assert.equal(sun(CLOUD_TOP+10),1);
});
