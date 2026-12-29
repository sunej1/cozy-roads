import { float, mix, packHalf2x16, smoothstep, unpackHalf2x16, vec2, vec3 } from 'three/tsl';

// Store two 7-bit values per half float. Reserve exponent codes 7 through 22
// so every result is finite and normal even on hardware that flushes subnormals.
// These payloads must be sampled with nearest filtering and without blending.
function pair(a, b) {
  const bits = a.mul(128).add(b, 7 * 1024).toUint();
  return unpackHalf2x16(bits).x;
}

export function packDiffuse(paint, indirect, reference = null) {
  // Quantize in square-root space to retain the dark end of the scale.
  const a = paint.clamp(0, 1).sqrt().mul(127).round().toVar();
  // With a stable HDR reference even a near-black surface gets the full
  // 7 bits. Transparent layers need absolute values because they blend.
  const sky = reference ? indirect.div(reference.max(1e-6)).clamp(0, 1)
    : indirect.div(2).clamp(0, 1).sqrt();
  const b = sky.mul(127).round().toVar();
  return vec3(pair(a.x, b.x), pair(a.y, b.y), pair(a.z, b.z));
}

const channel = x => float(packHalf2x16(vec2(x, 0))).sub(7 * 1024).max(0);

export function unpackDiffuse(data, reference, layered) {
  const bits = vec3(channel(data.x), channel(data.y), channel(data.z)).toVar();
  const sky = bits.mod(128).div(127);
  return {
    paint: bits.div(128).floor().div(127).pow2(),
    indirect: layered.select(sky.pow2().mul(2), sky.mul(reference)),
  };
}

// Each channel stores the fraction of HDR output contributed by the sun,
// including specular highlights. Ratios stay bounded even on a mirror.
export function packResponse(roughness, metalness, share, leaf, layer = float(0), stripe = false) {
  const response = vec2(roughness, metalness).clamp(0, 1).mul(127).round().toVar();
  const sun = share.clamp(0, 1).toVar();
  // Packed values are always positive, nonzero and finite. The sign bit
  // distinguishes thin foliage without giving up a roughness level.
  const red = pair(response.x, sun.r.mul(127).round());
  // Nonmetallic road paint encodes green in (0, 1). Its sign marks the
  // stripe without taking a bit from sunlight or using the unlit code -1.
  const green = pair(response.y, sun.g.mul(127).round());
  return vec3(leaf ? leaf.select(red.negate(), red) : red, stripe ? green.negate() : green,
    pair(sun.b.mul(127).round(), layer));
}

export function unpackResponse(data) {
  const bits = vec2(channel(data.x.abs()), channel(data.y.abs())).toVar();
  const blue = channel(data.z).toVar();
  const layer = blue.mod(128);
  const response = bits.div(128).floor().div(127);
  return {
    layer,
    leaf: data.x.lessThan(0),
    roughness: response.x,
    metalness: response.y,
    sun: vec3(bits.mod(128), blue.div(128).floor()).div(127),
    coat: layer.div(16).floor().div(7),
    coatRoughness: layer.mod(16).div(15).pow2(),
    opacity: layer.div(127),
  };
}

// Opaque surfaces use three bits for coating strength and four for the
// square root of roughness. Transparent glass uses these bits for coverage.
export function coatCode(strength, rough) {
  const coat = strength.clamp(0,1).mul(7).round();
  return coat.greaterThan(0).select(coat.mul(16).add(rough.clamp(0,1).sqrt().mul(15).round()), float(0));
}

// With no coating the low four bits are free. Glass still uses all 128
// codes, so the layer is only interpreted on opaque objects.
export const SNOW_LAYER = 1;
export const PAVEMENT_LAYER = 2;
export const SMALL_PROP_LAYER = 3; // Loose stones and reflective roadside markers.
// Only on opaque, nonmetallic scenery without leaf transmission.
// Grass and rail folds reuse this value in different material classes.
export const CONIFER_LAYER = 4;
export const TERRAIN_LAYER = 5;
export const BARK_LAYER = 6;
export const BROADLEAF_LAYER = 7;

// The roughness sign marks thin leaves. Check the other material flags
// too, since blades, folded metal and windows reuse these layer codes.
export function treeReceiver(surface, alpha, motion, layer) {
  const kind = layer === BROADLEAF_LAYER ? surface.z.lessThan(0) : surface.z.greaterThan(0);
  return motion.z.greaterThan(0).and(motion.w.equal(0))
    .and(kind).and(surface.w.greaterThan(0)).and(surface.w.lessThan(1))
    .and(alpha.greaterThan(0)).and(channel(alpha).mod(128).equal(layer));
}

// A narrow trunk can have only one ray across its width. Estimate
// diffuse access from crown coverage and the cosine-weighted fraction
// of the hemisphere facing the ground. Allow 20% ground return. Keep
// direct light, lamps and surface detail in the full-resolution base.
export function barkLighting(base, traced, indirect, up, sky, depth, coverage) {
  const ground = up.mul(-0.5).add(0.5);
  const access = sky.mul(ground.mul(-0.8).add(1));
  const prior = base.sub(indirect.mul(access.oneMinus(), coverage));
  // Near the camera several rays cover the same trunk. Retain the
  // whole traced solution there and a small contribution farther away.
  return mix(traced, prior, smoothstep(4, 12, depth).mul(0.84));
}

// Use only on opaque, nonmetallic receivers. The sign tags cutouts.
export function terrainLayer(alpha) {
  return alpha.greaterThan(0).and(channel(alpha.abs()).mod(128).equal(TERRAIN_LAYER));
}

// On uncoated grass, codes 4–15 hold the height above the root. The
// renderer distinguishes these from rail folds by the cutout and leaf flags.
export function bladeHeightCode(height) {
  return height.div(0.64).clamp(0, 1).mul(11).round().add(4);
}

export function bladeLayer(code) {
  return code.greaterThanEqual(4).and(code.lessThan(16));
}

// The ray grid estimates illumination on the upward side. Apply the
// underside loss on the visible blade, fading through grazing incidence.
// Flipping a two-sided normal reverses both factors in the product.
export function bladeStops(alpha, normal, incident, near = null) {
  const code = channel(alpha.abs()).mod(128);
  const tip = code.sub(4).div(11);
  let stops = tip.sub(0.5).mul(0.56);
  // Close to the road, retain the stronger root-to-tip contrast of
  // individual blades. Keep the underside term independent of height.
  if (near) stops = stops.mul(near.mul(0.15).add(1));
  if (incident) {
    const underside = smoothstep(-0.05, 0.05, normal.dot(incident).mul(normal.y));
    stops = stops.sub(underside.mul(0.22));
  }
  return bladeLayer(code).select(stops, 0);
}

// Petals project above the grass. A low blade's sky occlusion is less
// representative there than it is on the green stem. Keep the direct
// shadow in the base colour and every positive channel of the bounce.
export function petalLighting(stops, paint, sky, contact, pressure) {
  const petal = smoothstep(-0.01, 0.05, paint.r.max(paint.b).sub(paint.g));
  const amount = petal.mul(0.9, sky, contact.oneMinus(), pressure.oneMinus());
  return mix(stops, stops.max(0), amount);
}

// A grass ray often supplies all three exposure channels for a tiny
// petal. Its dark blue pigment makes that channel unreliable on white
// petals. Use a shared attenuation there, keeping the receiver's colour.
// Packed diffuse codes sort by paint first, then by sky fraction.
export function pressedFlowerCorrection(stops, mean, packed, contact) {
  const weakest = channel(packed.r.min(packed.g, packed.b)).div(128).floor().div(127).pow2();
  const pale = smoothstep(0.06, 0.44, weakest).mul(smoothstep(0, 0.15, mean.negate()));
  // Reduce sensitivity to individual hits under the bumper while
  // retaining the initial shadow and a gradient into deeper shade.
  const gain = mean.negate().mul(contact.mul(0.15).add(0.55)).sub(contact.mul(0.28)).max(0);
  return vec3(mean.add(gain)).sub(stops).mul(pale);
}

// Diffuse view factor from one long flat strip to its opposite fold.
// u runs from the crease to the lip. Integrating over the length leaves
// just the two endpoint directions in the cross section.
export function railFoldCode(u, { rise, run }) {
  const cosine = (run * run - rise * rise) / (run * run + rise * rise);
  const offset = float(cosine).sub(u.clamp(0, 1));
  const projection = offset.div(offset.pow2().add(1 - cosine * cosine).sqrt());
  // Round the blocked fraction (1 + projection) / 2 in steps of 5%.
  return projection.add(1).mul(10).round().clamp(4, 15);
}

export function railOcclusion(layer) {
  return layer.greaterThanEqual(4).and(layer.lessThan(16)).select(layer.mul(0.05), 0);
}

// A ray measures total occlusion, including the fold already shaded in
// the base pass. Restore the original sky term and apply only the difference.
export function remainingSkyLoss(sky, blocked, fold, edge) {
  return sky.mul(blocked.sub(fold)).div(fold.mul(edge).oneMinus());
}
