import test from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three/webgpu';
import { smooth } from '../src/route.js';
import { linear, pixel, samples } from '../src/trace-sampling.js';
import { roadGeometry, markings } from '../src/world-view.js';
import { ROAD_LIFT, traceRoad } from '../src/trace-road.js';
import { packTraceBVH } from '../src/software-trace.js';
import { intersect } from '../src/trace-radiance.js';

const world = {
  seed: 83472,
  centerX: () => 240,
  roadHeight: (_, x = 0) => 50 + 0.085*(1-(x/4.4)**2),
  turnoutWidth: () => 0,
};
const map = value => ({ width: 1, height: 1, data: new Uint8Array([value,value,value,255]) });
const road = roadGeometry(world, 0), lines = markings(world, 0, 128);
const eye = new Vector3(240,50,-64);
function scene(rain = 0, winter = false) {
  const faces = [];
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  for (const geometry of [road, lines]) {
    traceRoad({geometry}, map(76), map(255), winter, rain, eye, a, b, c, color => {
      faces.push(...a.toArray(), ...b.toArray(), ...c.toArray(), ...color.toArray());
    });
  }
  const mesh = packTraceBVH(new Float32Array(faces));
  return (x, s, height = 1) => {
    const hit = intersect(mesh, new Vector3(x, height, 64-s), new Vector3(0,-1,0), 2);
    assert.ok(hit >= 0);
    return [mesh[hit+3],mesh[hit+7],mesh[hit+11]];
  };
}

test('secondary rays distinguish paint, gaps and the road crown at a nonzero origin', () => {
  const read = scene();
  const [r,g,b] = read(0,2);
  assert.ok(r > g && g > b && r > 0.4);
  assert.ok(read(0,6)[0] < 0.1);
  assert.ok(read(0.12,2)[0] < 0.1);
  assert.ok(read(-3.99,6)[0] > 0.5);
  assert.ok(read(3.99,6)[0] > 0.5);
  const top = world.roadHeight(2) - eye.y + ROAD_LIFT;
  assert.ok(read(0,2,top + 0.001)[0] < 0.1);
  assert.ok(read(0,2,top + 0.006)[0] > 0.4);
});

test('marking wear averages the pavement texture with the interpolated paint colour', () => {
  const geometry = markings(world, 24, 96);
  const { color } = geometry.attributes;
  const pavement = { width: 7, height: 11, data: Uint8Array.from({ length: 7*11*4 }, (_, i) => i % 256) };
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  for (const origin of [eye, new Vector3(237.125, 46, -63.42)]) {
    let i = 0;
    traceRoad({ geometry }, pavement, map(0), true, 1, origin, a, b, c, tint => {
      const expected = new Vector3();
      const corners = [0, 1, 2].map(k => new Vector3().fromBufferAttribute(color, geometry.index.getX(i+k)));
      for (const [u, v, w] of samples) {
        const point = a.clone().multiplyScalar(u).addScaledVector(b, v).addScaledVector(c, w).add(origin);
        const p = pixel(pavement, point.x / 5.8, point.z / 5.8);
        const wear = 0.51 + 0.45 * smooth(0.017, 0.085, linear[pavement.data[p]]);
        const rgb = corners[0].clone().multiplyScalar(u).addScaledVector(corners[1], v).addScaledVector(corners[2], w);
        expected.addScaledVector(rgb, wear);
      }
      assert.deepEqual(tint.toArray(), expected.multiplyScalar(1 / samples.length).toArray());
      i += 3;
    });
    assert.equal(i, geometry.index.count);
  }
});

test('paint is resampled when a change of origin crosses a pavement texel boundary', () => {
  const geometry = markings(world, 0, 4);
  geometry.setIndex([0, 1, 2]);
  // At x = 29 the texture repeats exactly five times. Rounding can
  // move some interpolated points to the previous texel at origin zero.
  for (let i = 0; i < 3; i++) geometry.attributes.position.setX(i, 29);
  const pavement = { width: 2, height: 1, data: Uint8Array.of(0,0,0,255, 255,255,255,255) };
  const sample = x => {
    let red;
    traceRoad({ geometry }, pavement, map(0), false, 0, new Vector3(x, 50, 0),
      new Vector3(), new Vector3(), new Vector3(), tint => { red = tint.r; });
    return red;
  };
  const aligned = sample(29);
  assert.ok(sample(0) > aligned);
  assert.equal(sample(29), aligned);
});

test('overlapping lighting volumes reuse asphalt and refresh its pigment when inputs change', () => {
  const geometry = road.clone();
  const color = geometry.attributes.color;
  let reads = 0;
  const get = color.getComponent;
  color.getComponent = function (...args) {
    reads++;
    return get.apply(this, args);
  };
  const pavement = map(76), rough = map(255);
  const scan = (shape, z, winter = false, rain = 0, base = pavement, grain = rough) => {
    const a = new Vector3(), b = new Vector3(), c = new Vector3(), faces = [];
    traceRoad({ geometry: shape }, { ...base }, { ...grain }, winter, rain,
      new Vector3(240, 50, z), a, b, c, tint => faces.push(...a.toArray(), ...tint.toArray()));
    return faces;
  };
  const first = scan(geometry, -20);
  assert.ok(first.length && reads > 0);
  reads = 0;
  assert.deepEqual(scan(geometry, -20), first);
  assert.equal(reads, 0);
  assert.deepEqual(scan(geometry, -64), scan(road.clone(), -64));
  assert.ok(reads > 0);
  const lighter = map(124);
  for (const settings of [[false, 1], [true, 1], [false, 0], [false, 0, lighter], [false, 0, lighter, map(88)]]) {
    reads = 0;
    assert.deepEqual(scan(geometry, -47.25, ...settings), scan(road.clone(), -47.25, ...settings));
    assert.ok(reads > 0);
  }
});

test('rain darkens the pavement while frost lightens the shoulder and leaves the centre clear', () => {
  const dry = scene(), wet = scene(1), snow = scene(1,true);
  assert.ok(wet(0,6)[0] < dry(0,6)[0]);
  assert.ok(snow(4.25,6)[0] > dry(4.25,6)[0]);
  assert.deepEqual(snow(0,6), dry(0,6));
  assert.deepEqual(wet(0,2), dry(0,2));
});
