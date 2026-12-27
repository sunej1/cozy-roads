import assert from 'node:assert/strict';
import test from 'node:test';
import { incompleteRows, makeTracePass } from '../src/trace-pass.js';

test('only interrupted or nonfinite HDR rows need a retry, including right and bottom tails', () => {
  const w = 37, h = 15;
  const pixels = new Uint16Array(w*h*4);
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0x3c00;
  assert.deepEqual(incompleteRows(pixels,w,true), []);
  pixels[(w-1)*4] = 0x7c00;
  pixels[w*4*3+1] = 0xfc00;
  pixels[w*4*3+2] = 0x7fff;
  pixels[pixels.length-1] = 0;
  assert.deepEqual(incompleteRows(pixels,w,true), [0,3,h-1]);
});

test('half resolution keeps negative corrections and finite negative view depth', () => {
  const pixels = new Uint16Array(4*5*3).fill(0xc000);
  assert.deepEqual(incompleteRows(pixels,5,false), []);
  pixels[3] = 0x8000;
  pixels[5*4+3] = 0x3c00;
  pixels[pixels.length-1] = 0xfc80;
  assert.deepEqual(incompleteRows(pixels,5,false), [0,1,2]);
});

test('motion checks ignore padding and stale rows after the grid shrinks', () => {
  const width = 140, height = 91, pitch = 1280 / 2;
  const pixels = new Uint16Array(pitch * (height + 1));
  for (let y = 0; y < height; y++) pixels.fill(0xbc00, y * pitch, y * pitch + width * 4);
  const active = pixels.subarray(0, height * pitch);
  assert.deepEqual(incompleteRows(active, width, false, pitch), []);
  active[pitch + 3] = 0;
  active[(height - 1) * pitch + (width - 1) * 4] = 0x7c00;
  assert.deepEqual(incompleteRows(active, width, false, pitch), [1, height - 1]);
});

test('preview and driving share pending compute work by weather and ray ordering', async t => {
  const pass = makeTracePass(null, 1, () => null, () => null);
  t.after(() => pass.dispose());
  const pending = new Map();
  const renderer = {
    initRenderTarget(target) { assert.equal(target.texture, pass.output.value); },
    compileComputeAsync(kernel) {
      assert.ok(!pending.has(kernel));
      return new Promise(done => pending.set(kernel, done));
    },
  };
  const first = pass.prepare(renderer, 16, true);
  assert.equal(pass.prepare(renderer, 16, true), first);
  assert.equal(pending.size, 1);
  assert.equal(first.ready, false);
  const wet = pass.prepare(renderer, 16, false);
  const day = pass.prepare(renderer, 8, true);
  const direct = pass.prepare(renderer, 0, true);
  assert.equal(pending.size, 4);
  assert.deepEqual([first, wet, day, direct].map(p => [p.groupX, p.groupY]),
    [[16, 8], [16, 8], [8, 8], [4, 8]]);
  pending.get(first.kernel)();
  await Promise.resolve();
  assert.equal(pass.prepare(renderer, 16, true).ready, true);
  assert.equal(wet.ready, false);
  assert.equal(day.ready, false);
  pending.get(wet.kernel)();
  pending.get(day.kernel)();
  pending.get(direct.kernel)();
  await Promise.resolve();
});

test('motion readback recovers after consecutive clean driving frames', async t => {
  let readyKernel, activeKernel, clears = 0, draws = 0;
  const dispatches = [];
  const pass = makeTracePass(null, 1, () => null);
  t.after(() => pass.dispose());
  const pixels = new Uint16Array(140 * 91 * 4).fill(0xc000);
  let missing = true, failRead = false, ready, reads;
  const renderer = {
    backend: { device: { queue: { async onSubmittedWorkDone() {} } } },
    getDrawingBufferSize: size => size.set(140, 91),
    getRenderTarget() {}, getActiveCubeFace() {}, getActiveMipmapLevel() {},
    getRenderObjectFunction() {}, getPixelRatio() {}, getMRT() {}, getClearColor() {},
    getClearAlpha() {}, getScissorTest() {}, setMRT() {}, setRenderObjectFunction() {},
    setClearColor() {}, setRenderTarget() {}, setPixelRatio() {}, setScissorTest() {}, render() { draws++; },
    initRenderTarget(target) {
      assert.equal(target.texture.isStorageTexture, true);
      assert.equal(target.texture.renderTarget, target);
    },
    compileComputeAsync(kernel) {
      assert.equal(activeKernel, undefined);
      activeKernel = kernel;
      return new Promise(resolve => { readyKernel = resolve; });
    },
    clear() { clears++; },
    compute(kernel, groups) {
      assert.equal(kernel, activeKernel);
      assert.equal(clears, dispatches.length + 1);
      dispatches.push(groups);
    },
    async readRenderTargetPixelsAsync() {
      reads++;
      await Promise.resolve();
      if (failRead) {
        failRead = false;
        throw new Error('Lost the staging buffer');
      }
      pixels[3] = missing ? 0 : 0xc000;
      missing = false;
      ready = true;
      return pixels;
    },
  };
  async function frame(moving = true) {
    ready = false;
    reads = 0;
    let waited;
    const invalidated = () => { waited = ready; return false; };
    assert.equal(await pass.render(renderer, invalidated, 1, false, moving), true);
    await new Promise(resolve => setImmediate(resolve)); // Finish any concurrent check.
    assert.ok(reads > 0);
    return waited;
  }
  missing = false;
  assert.equal(await frame(), false);
  assert.equal(draws, 1, 'the first frame can render while compute compiles');
  assert.equal(dispatches.length, 0);
  readyKernel();
  await Promise.resolve();
  missing = true;
  assert.equal(await frame(), false);
  assert.deepEqual(dispatches, [[35, 12, 1]], 'the bottom partial group must be included');
  for (let i = 0; i < 15; i++) assert.equal(await frame(), true);
  assert.equal(await frame(false), true);
  assert.equal(await frame(), true, 'stationary frames do not count toward recovery');
  assert.equal(dispatches.length, 1, 'stationary frames and recovery use the quad');
  missing = true;
  assert.equal(await frame(), false, 'motion readback should be concurrent again');

  for (let i = 0; i < 15; i++) assert.equal(await frame(), true);
  missing = true;
  assert.equal(await frame(), true);
  assert.equal(reads, 2, 'the failed row was retried');
  // Two budget reductions now require two complete clean streaks.
  for (let i = 0; i < 32; i++) assert.equal(await frame(), true);
  assert.equal(await frame(), false);
  assert.equal(dispatches.length, 3, 'compute resumes after recovery');

  failRead = true;
  const before = draws;
  assert.equal(await frame(), false);
  assert.equal(await frame(), true, 'the next dispatch must finish validation before presentation');
  assert.equal(await frame(), false, 'a clean grid restores concurrent checks immediately');
  assert.equal(dispatches.length, 6);
  assert.equal(draws, before, 'losing a readback alone must not compile the fragment fallback');

  failRead = true;
  assert.equal(await frame(), false);
  missing = true;
  assert.equal(await frame(), true);
  assert.equal(reads, 2, 'a confirmed bad row must still be retried');
  assert.equal(draws, before + 1);
});
