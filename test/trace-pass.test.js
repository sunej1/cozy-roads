import assert from 'node:assert/strict';
import test from 'node:test';
import { incompleteRows } from '../src/trace-pass.js';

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
