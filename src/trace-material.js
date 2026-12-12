import { float, packHalf2x16, unpackHalf2x16, vec2, vec3 } from 'three/tsl';

// Store two 7-bit values per half float. Reserve exponent codes 7 through 22
// so every result is finite and normal even on hardware that flushes subnormals.
// These payloads must be sampled with nearest filtering and without blending.
function pair(a, b) {
  const bits = a.mul(128).add(b, 7 * 1024).toUint();
  return unpackHalf2x16(bits).x;
}

export function packDiffuse(paint, indirect) {
  // Quantize in square-root space to retain the dark end of the scale.
  const a = paint.clamp(0, 1).sqrt().mul(127).round().toVar();
  const b = indirect.div(2).clamp(0, 1).sqrt().mul(127).round().toVar();
  return vec3(pair(a.x, b.x), pair(a.y, b.y), pair(a.z, b.z));
}

export function unpackDiffuse(data) {
  const channel = x => float(packHalf2x16(vec2(x, 0))).sub(7 * 1024).max(0);
  const bits = vec3(channel(data.x), channel(data.y), channel(data.z)).toVar();
  return {
    paint: bits.div(128).floor().div(127).pow2(),
    indirect: bits.mod(128).div(127).pow2().mul(2),
  };
}
