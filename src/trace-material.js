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

const channel = x => float(packHalf2x16(vec2(x, 0))).sub(7 * 1024).max(0);

export function unpackDiffuse(data) {
  const bits = vec3(channel(data.x), channel(data.y), channel(data.z)).toVar();
  return {
    paint: bits.div(128).floor().div(127).pow2(),
    indirect: bits.mod(128).div(127).pow2().mul(2),
  };
}

// Each channel stores the fraction of HDR output contributed by the sun,
// including specular highlights. Ratios stay bounded even on a mirror.
export function packResponse(roughness, metalness, share, leaf) {
  const response = vec2(roughness, metalness).clamp(0, 1).mul(127).round().toVar();
  const sun = share.clamp(0, 1).toVar();
  // Packed values are always positive, nonzero and finite. The sign bit
  // distinguishes thin foliage without giving up a roughness level.
  const red = pair(response.x, sun.r.mul(127).round());
  return vec3(leaf ? leaf.select(red.negate(), red) : red, pair(response.y, sun.g.mul(127).round()), sun.b);
}

export function unpackResponse(data) {
  const bits = vec2(channel(data.x.abs()), channel(data.y)).toVar();
  const response = bits.div(128).floor().div(127);
  return {
    leaf: data.x.lessThan(0),
    roughness: response.x,
    metalness: response.y,
    sun: vec3(bits.mod(128).div(127), data.z),
  };
}
