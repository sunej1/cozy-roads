import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Scene } from 'three/webgpu';
import { carveBedrock } from '../src/highlands.js';
import { Horizon, mountainPage } from '../src/horizon.js';
import { buildTerrain } from '../src/terrain.js';
import { createWorld } from '../src/world.js';

const raster = readFileSync(new URL('../assets/shuksan.u16', import.meta.url));
const elevations = carveBedrock(new Uint16Array(raster.buffer, raster.byteOffset, raster.byteLength / 2));
const world = createWorld(83472, elevations);

test('ready mountain pages wait for the normal LOD change and two-page budget, late results stay unpublished', () => {
  // Cover everything except the three central columns of page six.
  const chunks = new Map();
  for (let band = -20; band <= 20; band++)
    for (let id = -112; id < 144; id++)
      if (band || id < 48 || id >= 56) chunks.set(chunks.size, { id, band });
  const horizon = new Horizon(new Scene(), world, undefined, chunks);
  const tick = (s, revision = 0) => horizon.update({ s, x: world.centerX(s) }, false, revision, false);
  const levels = () => Array.from(horizon.pages.values(), entry => entry.divisions);
  const requests = [];
  const worker = { postMessage: message => requests.push(message) };
  tick(520);
  tick(520);
  assert.deepEqual(levels(), [16, 16, 16]);
  const prepared = [];
  for (const col of [-1, 0, 1]) {
    horizon.prefetch(worker);
    horizon.prefetch(worker);
    assert.deepEqual(requests.splice(0), [{ kind: 'horizon', col, p: 6, divisions: 32 }]);
    prepared.push(mountainPage(world, col, 6, 32));
    horizon.receivePage(prepared.at(-1));
  }
  horizon.prefetch(worker);
  assert.equal(requests.length, 0);
  assert.deepEqual(levels(), [16, 16, 16]);
  const released = [];
  for (const [id, { mesh }] of horizon.pages) mesh.addEventListener('dispose', () => released.push(id));
  tick(576);
  assert.deepEqual(released, ['-1:6', '0:6']);
  assert.deepEqual(levels(), [32, 32, 16]);
  tick(576);
  assert.deepEqual(levels(), [32, 32, 32]);
  for (const [i, entry] of Array.from(horizon.pages.values()).entries()) assert.equal(entry.data, prepared[i]);

  tick(2970);
  horizon.prefetch(worker);
  assert.deepEqual(requests, [{ kind: 'horizon', col: -1, p: 6, divisions: 64 }]);
  tick(3072);
  const fallback = horizon.pages.get('-1:6').data;
  const late = mountainPage(world, -1, 6, 64);
  assert.deepEqual(fallback, late);
  horizon.receivePage(late);
  tick(3072);
  assert.equal(horizon.pages.get('-1:6').data, fallback);
  assert.deepEqual(levels(), [64, 64, 64]);
  assert.equal(requests.length, 1);

  // Moving away crosses different thresholds. The third prepared
  // page still waits a frame behind the first two.
  requests.length = 0;
  for (const [approach, crossing, from, to] of [[2600, 2500, 64, 32], [245, 130, 32, 16]]) {
    tick(approach);
    const pages = [];
    for (const col of [-1, 0, 1]) {
      horizon.prefetch(worker);
      assert.deepEqual(requests.splice(0), [{ kind: 'horizon', col, p: 6, divisions: to }]);
      pages.push(mountainPage(world, col, 6, to));
      horizon.receivePage(pages.at(-1));
    }
    assert.deepEqual(levels(), [from, from, from]);
    tick(crossing);
    assert.deepEqual(levels(), [to, to, from]);
    tick(crossing);
    for (const [i, entry] of Array.from(horizon.pages.values()).entries()) assert.equal(entry.data, pages[i]);
  }
  for (let id = 48; id < 56; id++) chunks.set(chunks.size, { id, band: 0 });
  tick(520, 1);
  for (const { mesh } of horizon.pages.values()) assert.equal(mesh.visible, false);
  horizon.prefetch(worker);
  assert.equal(requests.length, 0);
});

test('summer water recovery prefetches the road-facing skyline without publishing it early', () => {
  // The car crosses from 116 m left of the road to the lane near
  // station 4304. The last prefetch before that cut ran at 4242.
  const chunks = new Map(), scene = new Scene();
  const exposed = new Set(['5:8', '6:7', '13:13']);
  for (let band = -22; band <= 22; band++)
    for (let id = -120; id < 160; id++)
      if (!exposed.has(band + ':' + Math.floor(id / 8))) chunks.set(chunks.size, { id, band });
  const horizon = new Horizon(scene, world, undefined, chunks);
  const tick = (s, offset) => horizon.update({ s, x: world.centerX(s) + offset }, false, 0, false);
  tick(4242.6, -96.25);
  const requests = [];
  const worker = { postMessage: message => requests.push(message) };
  const prepared = [];
  for (const [col, p, divisions] of [[6, 8, 32], [7, 7, 32], [14, 13, 16]]) {
    horizon.prefetch(worker);
    assert.deepEqual(requests.splice(0), [{ kind: 'horizon', col, p, divisions }]);
    prepared.push(mountainPage(world, col, p, divisions));
    horizon.receivePage(prepared.at(-1));
  }
  assert.deepEqual([...horizon.pages.values()].map(v => v.divisions), [16, 16]);
  tick(4304.35, 2.2);
  assert.equal(horizon.pages.get('6:8').data, prepared[0]);
  assert.equal(horizon.pages.get('7:7').data, prepared[1]);
  assert.equal(horizon.pages.has('14:13'), false);
  tick(4304.35, 2.2);
  assert.equal(horizon.pages.get('14:13').data, prepared[2]);
});

test('nearer terrain upgrades take priority over a queued skyline extension', () => {
  const horizon = new Horizon(new Scene(), world, undefined, new Map());
  const sky = { col: -4, p: 20, divisions: 16 };
  const near = { col: 0, p: 10, divisions: 64 };
  horizon.upgrades.set('-4:20', sky);
  horizon.upgrades.set('0:10', near);
  const requests = [];
  const worker = { postMessage: message => requests.push(message) };
  horizon.prefetch(worker);
  assert.deepEqual(requests.splice(0), [{ kind: 'horizon', ...near }]);
  horizon.receivePage(mountainPage(world, near.col, near.p, near.divisions));
  horizon.prefetch(worker);
  assert.deepEqual(requests, [{ kind: 'horizon', ...sky }]);
});

test('skyline prefetch stays outside the scene until in range and survives the two-page limit', () => {
  const chunks = new Map(), scene = new Scene();
  for (let band = -20; band <= 20; band++)
    for (let id = -120; id < 144; id++)
      if (band || id < 112 || id >= 120) chunks.set(chunks.size, { id, band });
  const horizon = new Horizon(scene, world, undefined, chunks);
  const tick = s => horizon.update({ s, x: world.centerX(s) }, false, 0, false);
  const requests = [];
  const worker = { postMessage: message => requests.push(message) };
  tick(680);
  const prepared = [];
  for (const col of [-1, 0, 1]) {
    horizon.prefetch(worker);
    assert.deepEqual(requests.splice(0), [{ kind: 'horizon', col, p: 14, divisions: 16 }]);
    prepared.push(mountainPage(world, col, 14, 16));
    horizon.receivePage(prepared.at(-1));
  }
  assert.equal(scene.children.length, 0);
  tick(768);
  assert.equal(scene.children.length, 2);
  tick(768);
  assert.equal(scene.children.length, 3);
  for (const [i, entry] of Array.from(horizon.pages.values()).entries()) assert.equal(entry.data, prepared[i]);
  let released = 0;
  for (const mesh of scene.children) mesh.addEventListener('dispose', () => released++);
  tick(680);
  assert.equal(released, 3);
  assert.equal(scene.children.length, 0);
  horizon.prefetch(worker);
  assert.deepEqual(requests, []);
  tick(576);
  assert.equal(horizon.upgrades.size, 0);
});

test('terrain worker transfers exact page fields without detaching shared LODs or changing nearby tiles', async t => {
  let handle, result;
  globalThis.self = {
    addEventListener: (_, listener) => { handle = listener; },
    postMessage: (message, transfer) => { result = structuredClone(message, { transfer }); },
  };
  t.after(() => { delete globalThis.self; });
  await import('../src/terrain-worker.js');
  handle({ data: { seed: world.seed, elevations } });
  for (const divisions of [16, 32, 64]) {
    for (const p of [6, -2]) {
      handle({ data: { kind: 'horizon', col: 0, p, divisions } });
      assert.equal(result.kind, 'horizon');
      assert.ok(result.page.lod[0][0].length > 0);
      assert.deepEqual(result.page, mountainPage(world, 0, p, divisions));
    }
  }
  handle({ data: { id: 2, band: 1 } });
  assert.deepEqual(result, { id: 2, band: 1, tile: buildTerrain(world, 2, 1) });
});
