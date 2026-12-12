import { skyDistribution } from '../src/sky-radiance.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataUtils, Vector3 } from 'three/webgpu';
import { intersect, bakeTraceScene, skyVisibility } from '../src/trace-radiance.js';
import { packTraceBVH } from '../src/software-trace.js';
import { CLOUD_WIDTH } from '../src/cloud-field.js';

const black = [0, 0, 0], white = [1, 1, 1];
const light = { origin: black, direction: [0, 1, 0], sun: white, sky: black, ground: black };
function floor(y, rgb) {
  return [-10, y, -10, 0, y, 20, 10, y, -10, ...rgb];
}

test('threaded CPU ray finds the closest face on either side and respects finite segments', () => {
  const mesh = packTraceBVH(new Float32Array([9, 8, 7, 6, 5, 4, 3, 2].flatMap(y => floor(y, [y, 0, 0]))));
  const ray = new Vector3(0, 1, 0);
  const origin = new Vector3();
  assert.equal(intersect(mesh, origin, ray, 1.99), -1);
  assert.equal(mesh[intersect(mesh, origin, ray, 20)+3], 2);
  assert.equal(mesh[intersect(mesh, origin.setY(15), ray.negate(), 20)+3], 9);
  assert.equal(intersect(mesh, origin.setX(45), ray, 20), -1);
});

test('closed canopy blocks solar injection and the tree tag survives radiance baking', () => {
  const triangles = new Float32Array([...floor(0, white), ...floor(1, black)]);
  const { mesh } = bakeTraceScene({ triangles, treeStart: 1, light });
  assert.deepEqual([...triangles.slice(9,12)], black);
  assert.equal(mesh[23], -1);
  assert.ok(mesh.every(Number.isFinite));
});

test('the unlit underside receives red bounce and returns it to the floor without channel leakage', () => {
  const lower = floor(0, [0.5, 0, 0]);
  const upper = [-10, 1, -10, 10, 1, -10, 0, 1, 20, ...white];
  // Low sun reaches the lower face through the side. All eight diffuse rays hit the opposite face.
  const direction = new Vector3(1, 0.05, 0).normalize().toArray();
  for (const reversed of [false, true]) {
    const triangles = new Float32Array(reversed ? [...upper, ...lower] : [...lower, ...upper]);
    bakeTraceScene({ triangles, treeStart: 2, light: { ...light, direction } });
    const bottom = reversed ? 21 : 9, top = reversed ? 9 : 21;
    // The white ceiling returns all red energy. The floor reflects
    // half on each cycle, so 1/2 + 1/4 + ... tends to one.
    assert.ok(Math.abs(triangles[bottom] - direction[1]) < 1e-6);
    assert.ok(Math.abs(triangles[top] - direction[1]) < 1e-6);
    assert.equal(triangles[top+1] + triangles[top+2], 0);
  }
});

test('opposing bright surfaces converge even when repeated bounces dominate', () => {
  const direction = new Vector3(1, 0.05, 0).normalize().toArray();
  const reflectance = [0.8, 0.6, 0.25];
  const upper = [-10, 1, -10, 10, 1, -10, 0, 1, 20, ...reflectance];
  const triangles = new Float32Array([...floor(0, reflectance), ...upper]);
  bakeTraceScene({ triangles, light: { ...light, direction } });
  for (const [channel, r] of reflectance.entries()) {
    const expected = r/(1-r*r);
    assert.ok(Math.abs(triangles[9+channel]/direction[1] - expected) < 2e-5);
    assert.ok(Math.abs(triangles[21+channel]/direction[1] - expected*r) < 2e-5);
  }
});

test('a ridge and wrapping cloud mask attenuate secondary light in world coordinates', () => {
  const heights = new Uint16Array(32*32).fill(DataUtils.toHalfFloat(20));
  const mountain = { heights, x: -16, s: -16, step: 1, size: 32 };
  const clouds = { mask: new Uint8Array(CLOUD_WIDTH ** 2).fill(102), time: 0 };
  const scene = { ...light, clouds, mountain };
  assert.equal(skyVisibility(scene, new Vector3()), 0);
  assert.equal(skyVisibility(scene, new Vector3(0, 50, 0)), 0.4);
  assert.equal(skyVisibility({ ...scene, origin: [-5000, 0, -7100] }, new Vector3(5000, 50, 7100)), 0.4);
});

test('material lookup by packed triangle address preserves dark paint and foliage through BVH sorting', () => {
  const faces = [7, 2, 8, 4, 5, 1, 9, 3, 6].flatMap(y => floor(y, [y/10, 0.5, 1]));
  const { mesh, materials } = bakeTraceScene({
    triangles: new Float32Array(faces), treeStart: 5, leafStart: 6, light: { ...light, sun: black },
  });
  const origin = new Vector3(), up = new Vector3(0, 1, 0);
  for (let y = 1; y <= 9; y++) {
    const p = intersect(mesh, origin.setY(y - 0.5), up, 1);
    const slot = 4 * Math.floor(p / 12);
    assert.ok(Math.abs(materials[slot] - y/10) < 1e-6);
    assert.equal(materials[slot+3] > 0, [9, 3, 6].includes(y));
    assert.equal(mesh[p+7], 0);
  }
});

test('a leaf divides white sunlight between reflection and transmission in either winding', () => {
  for (const reverse of [false, true]) {
    const face = reverse ? [-10,1,-10, 10,1,-10, 0,1,20, ...white] : floor(1, white);
    const triangles = new Float32Array(face);
    const { mesh, materials } = bakeTraceScene({ triangles, treeStart: 0, leafStart: 0, light });
    const front = -1 - mesh[11], back = materials[4*materials[3]];
    assert.ok(Math.abs(front + back - 1) < 1e-6);
    assert.ok(Math.abs((reverse ? front : back) - 0.48/1.48) < 1e-6);
    assert.equal(triangles[9], 0.5);
    // Every floor ray sees the underside, including when the authored face is reversed.
    const pair = new Float32Array([...floor(0, [0.5,0,0]), ...face]);
    bakeTraceScene({ triangles: pair, treeStart: 1, leafStart: 1, light });
    const first = 0.5*0.48/1.48, roundTrip = 0.5/1.48;
    assert.ok(Math.abs(pair[9] - first/(1-roundTrip)) < 1e-6);
    assert.equal(pair[10]+pair[11], 0);
  }
});

test('bank extinction applies on the solar leg and separately to each diffuse link', () => {
  const bank = {
    x: -32, z: -32, time: 0, size: 2, cell: 32, ground: new Float32Array(8),
    volume: { width: 1, height: 1, depth: 1, data: new Uint8Array([0,255]) },
  };
  // The two planes are inside uniform fog. The sun grazes the underside
  // of the upper one. Every diffuse ray reaches the opposing plane.
  const direction = new Vector3(1, 0.05, 0).normalize().toArray();
  const upper = [-10, 1, -10, 10, 1, -10, 0, 1, 20, ...white];
  const triangles = new Float32Array([...floor(0, [0.5,0,0]), ...upper]);
  bakeTraceScene({ triangles, treeStart: 2, light: { ...light, bank, direction } });
  const first = 0.5*direction[1]*Math.exp(-0.028*360);
  let passed = 0;
  for (let i = 0; i < 8; i++) {
    const distance = (1-0.012) / Math.sqrt(1-(i+0.5)/8);
    passed += Math.exp(-0.028*distance)/8;
  }
  const gain = 1/(1-0.5*passed**2);
  assert.ok(Math.abs(triangles[21]/first - passed*gain) < 1e-5);
  assert.ok(Math.abs(triangles[9]/first - gain) < 1e-5);
  assert.equal(triangles[22]+triangles[23], 0);
});

test('diffuse escape picks up directional sky colour without moving the grey point', () => {
  // A colour split across the east and west cube faces. A neutral field
  // should reproduce the existing grey hemisphere on either side.
  const faces = [2,0.5,1,null,1,1].map(r => {
    if (!r) return null;
    const data = new Uint16Array(64*64*4);
    for (let i=0; i<data.length; i+=4) {
      data[i] = DataUtils.toHalfFloat(r);
      data[i+1] = DataUtils.toHalfFloat(1);
      data[i+2] = DataUtils.toHalfFloat(1/r);
    }
    return data;
  });
  const probe = skyDistribution(faces,false);
  const wall = (sign,probe) => {
    const triangles = new Float32Array([0,-10*sign,-10, 0,10*sign,-10, 0,0,20, ...white]);
    bakeTraceScene({ triangles, light: { ...light, sky: white, sun: black, probe } });
    return triangles.slice(9);
  };
  for (const sign of [1,-1]) {
    const [r,g,b] = wall(sign,probe);
    assert.ok((r-b)*sign>0.01);
    assert.equal(g,wall(sign,null)[1]);
  }
  assert.equal(skyDistribution(faces.map(face => face?.fill(0)),false),null);
});
