import test from 'node:test';
import assert from 'node:assert/strict';
import { AgXToneMapping, NeutralToneMapping, SRGBColorSpace, Texture } from 'three/webgpu';
import { frameSequence, makeFrameGenerator } from '../src/frame-generation.js';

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
    sequence, shown, clock,
    tick(ms = 16) {
      time += ms;
      for (const [key, fn] of [...callbacks]) {
        if (callbacks.delete(key)) fn(time);
      }
    },
    capture() { frame++; sequence.capture(); },
  };
}

test('a camera cut reuses the display pipeline across traced and animation callbacks', () => {
  const { clock, tick } = playback();
  const shown = [];
  const renderer = {
    domElement: { width: 12, height: 8 }, xr: { enabled: false },
    toneMapping: AgXToneMapping, outputColorSpace: SRGBColorSpace,
    getRenderTarget() { return this.target; },
    setRenderTarget(target) { this.target = target; },
    render({ material }) { shown.push([material, material.version]); },
  };
  const generator = makeFrameGenerator(renderer, new Texture(), clock);
  for (let cut = 0; cut < 2; cut++) {
    generator.reset();
    renderer.toneMapping = AgXToneMapping;
    generator.capture(() => assert.equal(renderer.toneMapping, AgXToneMapping));
    generator.capture(() => {});
    assert.equal(renderer.toneMapping, AgXToneMapping);
    renderer.toneMapping = NeutralToneMapping;
    tick(); // midpoint
    tick(); // real endpoint
    assert.equal(renderer.toneMapping, NeutralToneMapping);
    assert.equal(renderer.outputColorSpace, SRGBColorSpace);
  }
  assert.equal(shown.length, 6);
  const [real, midpoint] = shown;
  assert.notEqual(real[0], midpoint[0]);
  for (const [i, [material, version]] of shown.entries()) {
    const expected = i % 3 === 1 ? midpoint : real;
    assert.equal(material, expected[0]);
    assert.equal(version, expected[1]);
  }
});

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
