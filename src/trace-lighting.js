import { DrivingInputBudget, pacingTrial } from './timing.js';
import { mistColumns } from './weather.js';
import { bladeHeight, pressedBladeNormal } from './forest.js';
import { captureVehicle } from './trace-vehicle.js';
import { followTraceBounds, reflectionCoverage, traceCoverage, viewCoverage } from './trace-range.js';
import { beamDepths } from './beam-depth.js';
import { distantShading, warmLake } from './distant-shading.js';
import { plateLight } from './plate-light.js';
import { SOLAR_RADIUS, solarOffset } from './solar-disc.js';
import { throughBead, windowBeads } from './rain-surface.js';
import { makeFrontLighting } from './trace-front.js';
import { iceGlints, snowVisibility } from './snow-optics.js';
import { detailQuery } from './trace-detail.js';
import { terrainReflections } from './trace-horizon.js';
import { glossyLobe, paneGloss, paneOptics, vehicleReflection } from './trace-gloss.js';
import { makeTracePass } from './trace-pass.js';
import { waterLighting } from './trace-water.js';
import { makeRearLighting } from './trace-rear.js';
import { frontEmission, headlightBounce } from './trace-lamps.js';
import { SCATTER_RANGE, fogTransmission, reflectionAir, solarDepth, traceAir } from './trace-air.js';
import { PAVEMENT_LAYER, SNOW_LAYER, SMALL_PROP_LAYER, BARK_LAYER, BROADLEAF_LAYER, barkLighting, treeReceiver, CONIFER_LAYER, TERRAIN_LAYER, terrainLayer, bladeHeightCode, bladeLayer, bladeStops, petalLighting, pressedFlowerCorrection, coatCode, packDiffuse, unpackDiffuse, packResponse, unpackResponse, railFoldCode, railOcclusion, remainingSkyLoss } from './trace-material.js';
import { cameraResponse, makeExposure } from './exposure.js';
import { smooth } from './route.js';
import { daylight } from './climate.js';
import { traceFunction } from './trace-function.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { UnsignedIntType, RGBAIntegerFormat, FloatType, AdditiveBlending, AgXToneMapping, Color, HalfFloatType, LinearMipmapLinearFilter, Matrix4, NearestFilter, NodeUpdateType, RenderPipeline, RenderTarget, Vector2, Vector3, Vector4 } from 'three/webgpu';
import { packHalf2x16, unpackHalf2x16, Break, countTrailingZeros, floatBitsToUint, uintBitsToFloat, uint, uvec4, F_Schlick, Fn, If, Loop, attribute, bool, cameraViewMatrix, clearcoat, clearcoatNormalView, clearcoatRoughness, context, diffuseColor, float, getViewPosition, int, metalness, mix, mrt, normalGeometry, normalWorld, normalWorldGeometry, output, pass, positionGeometry, positionView, positionViewDirection, positionWorld,
  reflect, renderGroup, roughness, rtt, screenSize, screenUV, smoothstep, texture, uniform, varying, vec2, vec3, vec4, velocity } from 'three/tsl';
import { bakeTraceScene } from './trace-radiance.js';
import { makeSoftwareTrace } from './software-trace.js';
import { makeVoxelTrace, MOVING_TRACE_STEP } from './voxel-trace.js';
import { acceptTraceCenter, buildTraceScene, collectTraceScene, motionBakeSeconds, nearbyTraceChunks, predictTraceCenter, predictWaterReturn, vehicleTraceTriangles, CAR_TRACE_SCALE } from './trace-scene.js';
import { makeFrameGenerator } from './frame-generation.js';
import { cinematicFinish, powderPipeline } from './cinematic.js';

// Octahedral packing leaves two full half-float channels for the material response.
function fold(v) {
  return v.yx.abs().oneMinus().mul(v.lessThan(0).select(vec2(-1), vec2(1)));
}
function encodeNormal(n) {
  const unit = n.xy.div(n.abs().dot(vec3(1)).max(1e-6));
  return n.z.lessThan(0).select(fold(unit), unit);
}
function decodeNormal(v) {
  const z = v.abs().dot(vec2(1)).oneMinus();
  return vec3(z.lessThan(0).select(fold(v), v), z).normalize();
}

// Evaluate the visible tree surface in world space. At grazing angles a
// hard normal flip would swap both hemispheres in a single frame.
export function treeIndirect(point, normal, eye, paint, indirect, transmission, ground, sky, cone, leaf) {
  // Use one tangent frame for both sides. Orient it toward the upper
  // pole to avoid the singularity on downward-facing branches.
  const up = normal.y.lessThan(0).select(normal.negate(), normal).toVar();
  const inv = up.y.add(1).reciprocal();
  const u = vec3(up.x.pow2().mul(inv).oneMinus(), up.x.negate(), up.x.mul(up.z, inv).negate()).toVar();
  const v = up.cross(u).toVar();
  const back = smoothstep(-0.35, 0.35, up.dot(eye)).toVar();
  const change = vec3(0).toVar();
  const reflectance = paint.mul(0.96).add(leaf.select(0, 0.04 * 0.88)).toVar();
  const transmittance = paint.pow(1.16).mul(0.42).toVar();
  for (const [side, weight] of [[up, back.oneMinus()], [up.negate(), back]]) {
    If(leaf.or(weight.greaterThan(0)), () => {
      // Broad leaves use the same offset as their sparse cone query.
      // Stay inside the partially occupied cell of the fir needles.
      const origin = point.add(side.mul(leaf.select(1.25, 0.45))).toVar();
      const ambient = vec3(0).toVar(), blocked = vec3(0).toVar(), bounce = vec3(0).toVar();
      for (const axis of [u, u.negate(), v, v.negate()]) {
        const dir = side.add(axis).mul(Math.SQRT1_2).toVar();
        const hit = cone(origin, dir).toVar();
        const hemi = mix(ground, sky, smoothstep(-0.25, 0.25, dir.y)).toVar();
        ambient.addAssign(hemi);
        blocked.addAssign(hemi.mul(hit.a));
        bounce.addAssign(hit.rgb);
      }
      const loss = indirect.mul(blocked.div(ambient.max(0.00001)).min(1));
      const returned = bounce.mul(0.25, reflectance, transmission);
      change.addAssign(returned.sub(loss).mul(weight));
      // The other side of a thin leaf transmits both reflected light
      // and unobstructed sky. Direct sunlight is already in the base.
      If(leaf, () => {
        const through = bounce.add(ambient.sub(blocked)).mul(0.25, transmittance, transmission);
        change.addAssign(through.mul(weight.oneMinus()));
      });
    });
  }
  return change;
}

// Secondary rays use local coordinates in both the static scenery and the moving car's frame.
export function sceneQuery(worldTrace, vehicle, toCar, boundsMin, boundsMax, worldBias, carBias, air, hitCoverage) {
  const trace = traceFunction(([surface, normal, dir, spread, reach, skipTrees, stratum]) => {
    const origin = surface.add(normal.mul(worldBias)).toVar();
    const inv = dir.lessThan(0).select(vec3(-1), vec3(1)).div(dir.abs().max(1e-7));
    const wall = dir.lessThan(0).select(vec3(-64), vec3(64)).sub(origin).mul(inv);
    const end = wall.x.min(wall.y, wall.z, reach).max(0);
    const p = toCar.mul(vec4(surface.add(normal.mul(carBias)), 1)).xyz.toVar();
    const d = toCar.mul(vec4(dir, 0)).xyz.toVar();
    const carInv = d.lessThan(0).select(vec3(-1), vec3(1)).div(d.abs().max(1e-7));
    const t0 = boundsMin.sub(p).mul(carInv), t1 = boundsMax.sub(p).mul(carInv);
    const lo = t0.min(t1), hi = t0.max(t1);
    const entry = lo.x.max(lo.y, lo.z, 0), exit = hi.x.min(hi.y, hi.z, reach);
    if (vehicle.occlusion) {
      // Any opaque hit along the segment blocks the sun, even behind
      // glass. Only trace the cabin when scenery leaves the path open.
      const blocked = worldTrace(origin, dir, end, skipTrees).toVar();
      If(blocked.equal(0).and(entry.lessThan(exit.min(end))), () => {
        blocked.assign(vehicle.occlusion(p.mul(CAR_TRACE_SCALE), d, end.mul(CAR_TRACE_SCALE), stratum).a);
      });
      return vec4(0, 0, 0, blocked);
    }
    if (vehicle.cabin) {
      // A rail can pass through the vehicle bounds. Limit every glass
      // crossing to the actual first world hit, not the box entrance.
      const world = worldTrace(origin, dir, spread, end, skipTrees).toVar();
      const found = world.a.greaterThan(0);
      const limit = found.select(world.a, end).toVar();
      const body = vec4(0).toVar();
      If(entry.lessThan(exit.min(limit)), () => {
        body.assign(vehicle.cabin(p.mul(CAR_TRACE_SCALE), d, limit.mul(CAR_TRACE_SCALE), stratum));
      });
      if (air) {
        If(found.and(body.a.lessThan(1)), () => {
          world.rgb.assign(air(origin, dir, world.a, world.rgb, 1));
        });
      }
      // The cabin remains live. Fade only the premultiplied scenery
      // behind it, leaving the remaining share for the planar mirror.
      const scenery = vec4(world.rgb, found.select(1, 0));
      const covered = hitCoverage ? scenery.mul(hitCoverage(origin.add(dir.mul(world.a)))) : scenery;
      return body.add(covered.mul(body.a.oneMinus()));
    }
    const body = vec4(0).toVar();
    const limit = end.toVar();
    If(entry.lessThan(exit), () => {
      body.assign(vehicle.trace(p.mul(CAR_TRACE_SCALE), d, spread, reach.mul(CAR_TRACE_SCALE), false));
      If(body.a.greaterThan(0.001), () => { limit.assign(entry.min(end)); });
    });
    const hit = worldTrace(origin, dir, spread, limit, skipTrees).toVar();
    If(body.a.greaterThan(0.001), () => {
      hit.addAssign(body.mul(hit.a.oneMinus()));
      If(hit.a.lessThan(0.985).and(exit.lessThan(end)), () => {
        const behind = worldTrace(origin.add(dir.mul(exit)), dir, spread, end.sub(exit), skipTrees);
        hit.addAssign(behind.mul(hit.a.oneMinus()));
      });
    });
    return hit;
  }, { surface: 'vec3', normal: 'vec3', dir: 'vec3', spread: 'float', reach: 'float', skipTrees: 'bool', stratum: 'float', return: 'vec4' });
  return (p, n, dir, spread, reach, skipTrees, stratum = 0) => trace(p, n, dir, spread, reach, skipTrees, stratum);
}

// A normal-map bump seen from below its local horizon must not flip the
// ambient hemisphere through the pavement. Limit only the slope facing
// away from the eye, retaining the relief of a wet film.
export function pavementNormal(geometric, bump, eye) {
  const height = geometric.dot(eye).max(0);
  const tilt = height.sub(bump.dot(eye)).max(0.0001);
  return mix(geometric, bump, height.mul(0.75).div(tilt).min(1)).normalize();
}

// A smoothed normal at the silhouette can point slightly past the eye.
// On an opaque vehicle keep the tangential component on the exterior.
// Flipping the entire normal sends a cell of rays through the bodywork.
export function traceFacing(normal, incident, exterior) {
  const back = exterior.select(reflect(normal, incident), normal.negate());
  return normal.dot(incident).greaterThan(0).select(back, normal);
}

// The static voxel field cannot see a moving headlight. Allow for
// both lamp offsets and for a ground hit beside the receiving blade.
// Taper the additional paths before they leave the local light pool.
export function headlightFootprint(local) {
  const forward = local.z.negate();
  const margin = local.x.abs().sub(forward.mul(0.5));
  return smoothstep(0, 3, forward).mul(smoothstep(15, 24, forward).oneMinus(),
    smoothstep(1, 3, margin).oneMinus(), smoothstep(2, 5, local.y.abs()).oneMinus());
}

// Near triangles approximate a cluster of leaves with opaque faces.
// Let the filtered volume carry more of their coverage against a low
// sun, especially when the viewer looks through the crown toward it.
export function canopyConeShare(sunY, viewSun, rain) {
  const lowSun = smoothstep(0.22, 0.38, sunY).oneMinus();
  const backlit = smoothstep(0.20, 0.70, viewSun);
  return lowSun.mul(rain.oneMinus(), mix(0.25, 1, backlit));
}

// Sparse diffuse cones overestimate the sky blocked by distant crowns.
// At low sun, preserve more of the filtered sky on rough, dark ground.
// Keep full occlusion at the chassis and on thin or reflective layers.
export function groundSkyShare({ sunY, rain, moving, up, roughness, albedo, gap, excluded }) {
  const lowSun = smoothstep(0.22, 0.38, sunY).oneMinus().mul(rain.oneMinus());
  const ground = smoothstep(0.1, 0.65, up).mul(smoothstep(0.45, 0.8, roughness));
  const support = lowSun.mul(ground, smoothstep(0.25, 1.35, gap), excluded.select(0, 1));
  const dark = smoothstep(0.06, 0.32, albedo.r.max(albedo.g, albedo.b)).oneMinus();
  // A broad lift erases the shadow gradient across the road as the
  // camera passes under a crown. Retain only a small moving fill.
  return support.mul(mix(mix(0.16, 0.275, dark), mix(0.12, 0.21, dark), moving));
}

// A shadow attenuates fine pavement texture with the light. A large
// additive offset would leave bright grains in nearly black shadows.
// Keep the wider range for light added to dark paint, and for stills.
function lightingOffset(change, moving) {
  const shadow = mix(0.035, 0.002, moving);
  return mix(vec3(shadow), vec3(0.035), change.greaterThanEqual(vec3(0)).toVec3());
}

export function lightingStops(base, lit, moving) {
  const offset = lightingOffset(lit.sub(base), moving);
  return lit.add(offset).div(base.add(offset)).log2();
}

export function applyLightingStops(base, stops, moving) {
  const offset = lightingOffset(stops, moving);
  return base.add(offset).mul(stops.exp2()).sub(offset).clamp(0, 65504);
}

// The grass is moving, but the indirect illumination belongs to the patch
// of ground. Reproject just that light, before restoring blade colour,
// height and underside shading. In the last pass only, positive depth
// marks a valid ground cutout. A clear or missing sample stays at zero.
function reprojectGrass(current, size, history) {
  const { projection, clip, data, valid } = history;
  const depth = current.w.negate().toVar();
  current.w.assign(depth);
  If(valid.greaterThan(0), () => {
    const ray = getViewPosition(screenUV, float(0.5), projection).toVar();
    const position = ray.mul(depth.negate().div(ray.z));
    const previous = clip.mul(vec4(position, 1)).toVar();
    const uv = previous.xy.div(previous.w.max(0.01)).mul(vec2(0.5, -0.5)).add(0.5);
    const p = uv.mul(size).sub(0.5).toVar();
    const f = p.fract().toVar();
    const sum = vec3(0).toVar(), support = float(0).toVar();
    // Test depth before interpolation. A road edge or a newly exposed
    // blade must not inherit the shadow on an unrelated surface.
    for (const [x,y] of [[0,0],[1,0],[0,1],[1,1]]) {
      const q = p.floor().add(vec2(x,y)).toVar();
      const tap = data.load(q.clamp(0, size.sub(1)).toIVec2()).toVar();
      const inside = q.greaterThanEqual(0).all().and(q.lessThan(size).all());
      const match = inside.and(previous.w.greaterThan(0.1))
        .and(validLightingTap(vec4(tap.rgb, tap.w.negate())));
      const gap = tap.w.sub(previous.w).abs().div(previous.w.abs().mul(0.046).add(0.045));
      const w = (x ? f.x : f.x.oneMinus()).mul(y ? f.y : f.y.oneMinus(),
        smoothstep(0.3, 2, gap).oneMinus()).toVar();
      support.addAssign(match.select(w, 0));
      sum.addAssign(match.select(tap.rgb.mul(w), vec3(0)));
    }
    // Reject changed light on any channel. Limit reuse to 62% even on
    // stationary ground so moving shadows can catch up in a few frames.
    const estimate = sum.div(support.max(0.0001)).toVar();
    const error = estimate.sub(current.rgb).abs();
    const keep = smoothstep(0.04, 0.58, support).mul(0.62)
      .div(error.x.max(error.y, error.z).div(0.13).pow2().add(1));
    current.rgb.assign(mix(current.rgb, estimate, keep));
  });
}

// At driving resolution this stores one half-float texel per ray cell.
// Keep the actual jittered projections of consecutive completed frames.
function grassHistory(renderer, projection) {
  const target = new RenderTarget(1, 1, { depthBuffer: false, type: HalfFloatType });
  const previous = new Matrix4(), clip = uniform(new Matrix4()), valid = uniform(0);
  let ready = false;
  return {
    projection, clip, valid, data: texture(target.texture),
    invalidate() { ready = false; },
    prepare({ width, height }, camera, reset) {
      valid.value = Number(ready && !reset && width === target.width && height === target.height);
      target.setSize(width, height);
      clip.value.multiplyMatrices(previous, camera.matrixWorld);
      ready = false;
    },
    remember(filtered, camera, projectionMatrix) {
      previous.multiplyMatrices(projectionMatrix, camera.matrixWorldInverse);
      renderer.copyTextureToTexture(filtered.value, target.texture);
      ready = true;
    },
  };
}

// A single ray-grid sample can cover a whole clump of grass. Estimate its
// lighting from compatible neighbours before magnifying it. Filter only
// the change in exposure, leaving the scene colour and view depth intact.
export function filterLightingStops(input, surface, motion, enabled, wideGuide = null, stride = wideGuide ? 2 : 1, history = null, contactAt = null) {
  const coarse = stride === 4;
  return Fn(() => {
    const size = input.size().xy.toVec2().toVar();
    const point = screenUV.mul(size).floor().toVar();
    const center = input.load(point.toIVec2()).toVar();
    const result = center.toVar();
    const meta = motion.sample(screenUV).toVar();
    const material = surface.sample(screenUV).toVar();
    const leaf = material.z.lessThan(0);
    const metal = material.w.greaterThanEqual(1);
    const vehicle = meta.z.lessThan(0);
    // In the packed response, 1 is metalness code 64 and 3 starts
    // roughness code 76. A patch of blades has a broad range of normals
    // even where all the blades receive the same indirect light.
    const matte = vehicle.not().and(meta.w.equal(0)).and(metal.not())
      .and(material.w.greaterThan(0)).and(leaf.or(material.z.greaterThanEqual(3))).toVar();
    // Keep glossy roads, lane markings and reflections on the near pass.
    const grass = wideGuide && leaf.and(wideGuide.sample(screenUV).a.lessThan(0));
    const diffuse = enabled.and(matte).and(meta.z.greaterThan(0));
    const active = coarse ? diffuse.and(grass) : wideGuide ? diffuse : enabled;
    If(active.and(validLightingTap(center)), () => {
      const normal = decodeNormal(material.xy).toVar();
      // Soil visible through a narrow gap may be the only terrain hit.
      // Let nearby blades anchor its indirect light on the second pass.
      // Keep this one-way so the ground never shades a blade or flower.
      const soil = wideGuide && !coarse && leaf.not().and(normal.y.greaterThan(0.60))
        .and(terrainLayer(wideGuide.sample(screenUV).a)).toVar();
      // Flattened blades transmit light that the soil in the chassis
      // shadow cannot receive. Prefer opaque samples near the vehicle.
      const contact = wideGuide && contactAt ? contactAt(screenUV, center.w, coarse).toVar() : float(0);
      const reach = soil && smoothstep(16, 27, center.w.negate()).oneMinus().mul(mix(1.15, 0.18, contact)).toVar();
      // Count the center once. A contrast threshold leaves weak outliers
      // at every ray center, and rejecting the center loses isolated hits.
      const sum = center.rgb.toVar(), support = float(1).toVar();
      // Only the first pass sees independent samples. Reapplying this
      // correction after each blur would brighten a real shadow edge.
      const secondMoment = !wideGuide && contactAt && center.rgb.pow2().toVar();
      // Compare neighbouring exposure changes, with a tighter
      // range on tree crowns so sunlit leaves do not fill their shadows.
      // Negative pigment alpha tags the moving ground cutouts.
      // Four cells along the ground span considerably more depth than
      // adjacent hits. Allow more variation across a tuft in open grass,
      // tightening both tests through the chassis shadow.
      const width = coarse ? mix(0.42, 0.22, contact).toVar()
        : wideGuide ? leaf.and(grass.not()).select(0.095, 0.5).toVar() : null;
      // Successive rows can hit the same roof at quite different
      // depths. Keep the tighter range on glass, trim and side panels.
      const panelRange = meta.w.equal(0).and(metal.not()).select(
        mix(0.025, 0.043, smoothstep(0.65, 0.93, normal.y)), 0.025);
      const matteRange = coarse ? mix(0.17, 0.10, contact) : 0.10;
      const range = center.w.abs().mul(matte.select(matteRange, vehicle.select(panelRange, 0.04))).add(0.055).toVar();
      for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) {
        if (!x && !y) continue;
        const p = point.add(vec2(x * stride, y * stride)).clamp(0, size.sub(1)).toVar();
        const tap = input.load(p.toIVec2()).toVar();
        const uv = p.add(0.5).div(size).toVar();
        const peer = motion.sample(uv).toVar();
        const neighbor = surface.sample(uv).toVar();
        const same = vehicle.equal(peer.z.lessThan(0))
          .and(meta.w.lessThan(0).equal(peer.w.lessThan(0)))
          .and(leaf.equal(neighbor.z.lessThan(0)))
          .and(metal.equal(neighbor.w.greaterThanEqual(1)))
          .and(material.w.lessThan(0).equal(neighbor.w.lessThan(0)));
        const cover = soil && soil.and(peer.z.greaterThan(0)).and(peer.w.equal(0))
          .and(neighbor.z.lessThan(0)).and(wideGuide.sample(uv).a.lessThan(0)).toVar();
        // The leaf flag also covers shrub and canopy geometry. At the
        // widest stride require a ground cutout at both ends.
        const compatible = coarse ? same.and(wideGuide.sample(uv).a.lessThan(0))
          : soil ? same.or(cover) : same;
        const valid = compatible.and(validLightingTap(tap));
        const separation = tap.w.sub(center.w).div(range);
        const alignment = normal.dot(decodeNormal(neighbor.xy)).max(0).pow4();
        const affinity = matte.select(alignment.mul(0.36).add(0.64),
          vehicle.or(metal).select(alignment.pow4(), alignment));
        const similarity = wideGuide ? tap.rgb.sub(center.rgb).dot(vec3(0.2126, 0.7152, 0.0722))
          .div(width).pow2().add(1).reciprocal() : float(1);
        // A contrast test against the lone hit would reject the very
        // samples needed to correct it. Keep the depth and angle tests.
        const confidence = soil ? cover.select(reach, similarity) : similarity;
        const w = affinity.mul(confidence, x && y ? 0.5 : 1, smoothstep(1, 3, separation.abs()).oneMinus())
          .div(separation.pow2().add(1)).toVar();
        sum.addAssign(valid.select(tap.rgb.mul(w), vec3(0)));
        if (secondMoment) secondMoment.addAssign(valid.select(tap.rgb.pow2().mul(w), vec3(0)));
        support.addAssign(valid.select(w, 0));
      }
      result.assign(vec4(sum.div(support), center.w));
      if (secondMoment) {
        If(diffuse.and(leaf.not()).and(center.w.greaterThan(-14)), () => {
          // Averaging log exposure underestimates the light on soil
          // between the wheels. Approximate log2(mean(2^stops)) to
          // second order. A single bounded gain preserves the hue.
          const variance = secondMoment.div(support).sub(result.rgb.pow2()).max(0);
          const bias = variance.dot(vec3(0.2126, 0.7152, 0.0722)).mul(Math.LN2 / 2).min(0.24);
          result.rgb.addAssign(bias.mul(contactAt(screenUV, center.w)));
        });
      }
      if (coarse && history) reprojectGrass(result, size, history);
    });
    return result;
  })();
}

function validLightingTap(tap) {
  return tap.w.lessThan(0).and(tap.w.greaterThanEqual(-65504))
    .and(tap.rgb.abs().lessThanEqual(vec3(65504)).all());
}

const unpackLight = record => vec4(unpackHalf2x16(record.x), unpackHalf2x16(record.y));
const unpackGuide = record => vec4(unpackHalf2x16(record.z), unpackHalf2x16(record.w));

// Transmission is signed for vehicle and scenery. Zero can match either
// in the four-tap filter, but cannot seed a wider search.
const LEAF = 1, PANE = 2, MARKING = 4, METAL = 8, ROUGH = 16, OPAQUE = 32, POSITIVE = 64;
const CAR_SIDE = 128, WORLD_SIDE = 256;
function resolveFlags(s, m) {
  return int(s.z.lessThan(0).select(LEAF, 0).add(m.w.lessThan(0).select(PANE, 0),
    s.w.lessThan(0).select(MARKING, 0), s.w.greaterThanEqual(1).select(METAL, 0),
    s.z.greaterThanEqual(3).select(ROUGH, 0), m.w.equal(0).select(OPAQUE, 0),
    s.w.greaterThan(0).select(POSITIVE, 0),
    m.z.lessThan(0).select(CAR_SIDE, 0), m.z.greaterThan(0).select(WORLD_SIDE, 0)));
}

function lightingGuide(surface, motion, uv) {
  const s = surface.sample(uv).level(0).toVar(), m = motion.sample(uv).level(0).toVar();
  return vec4(decodeNormal(s.xy), float(resolveFlags(s, m)));
}

export function raySurfaceGuide(surface, motion, shift, filtered) {
  return Fn(() => {
    const uv = screenUV.mul(screenSize).floor().add(0.5, shift).div(screenSize);
    // Decode once per ray before the four- and 25-tap filters.
    // All nine layer bits fit exactly in the last half float.
    const guide = lightingGuide(surface, motion, uv).toVar();
    const tap = filtered.load(screenUV.mul(screenSize).floor().toIVec2()).toVar();
    // Keep the sign of grass history. Reserve zero depth and an empty
    // material mask for invalid donors, including incomplete tiles.
    const valid = validLightingTap(vec4(tap.rgb, tap.w.abs().negate()));
    return valid.select(uvec4(packHalf2x16(tap.xy), packHalf2x16(tap.zw),
      packHalf2x16(guide.xy), packHalf2x16(guide.zw)), uvec4(0));
  })();
}

// Each bit corresponds to one tap in the original row-major 5×5 search.
// Keep repeated border taps. Each has its own place in the accumulation.
export function lightingSupport(guide, drivingCombined) {
  return Fn(() => {
    const bits = uvec4(0).toVar();
    If(drivingCombined, () => {
      const anchor = screenUV.mul(screenSize).floor().toVar();
      Loop(25, ({ i }) => {
        const offset = vec2(i.mod(5), i.div(int(5))).sub(2);
        const at = anchor.add(offset).clamp(0, screenSize.sub(1));
        const flags = int(unpackHalf2x16(guide.load(at.toIVec2()).w).y).toVar();
        const opaque = flags.bitAnd(OPAQUE | POSITIVE).equal(OPAQUE | POSITIVE);
        const vehicle = flags.bitAnd(CAR_SIDE).notEqual(0);
        const panel = vehicle.and(flags.bitAnd(METAL).equal(0));
        const type = vehicle.select(ROUGH, METAL);
        // Scenery and paint use disjoint signs. The last word can thus
        // carry metallic scenery and rough vehicle finishes together.
        const mask = uvec4(
          opaque.and(flags.bitAnd(WORLD_SIDE).notEqual(0)).select(uint(1), uint(0)),
          flags.bitAnd(LEAF).notEqual(0).select(uint(1), uint(0)),
          opaque.and(panel).select(uint(1), uint(0)),
          flags.bitAnd(int(type)).notEqual(0).select(uint(1), uint(0)));
        bits.assign(bits.bitOr(mask.mul(uint(1).shiftLeft(uint(i)))));
      });
    });
    // The payload occupies bits 0–24. Set higher exponent bits to keep
    // every bit pattern finite and normal in the RGBA32F attachment.
    return uintBitsToFloat(bits.bitOr(uvec4(0x3c000000)));
  })();
}

// Reconstruct the exposure at the current pixel. A bilinear footprint
// can miss every blade in a tuft of grass, or every face of a thin rail.
export function resolveLightingStops(filtered, surface, motion, shift, viewZ, drivingCombined, weather, groundCutout, terrain = bool(false), contact = float(0), guide = null, masks = null) {
  return Fn(() => {
    const size = filtered.size().xy.toVec2().toVar();
    const p = screenUV.mul(size).sub(0.5, shift).toVar();
    const sum = vec3(0).toVar(), weight = float(0).toVar();
    const n = decodeNormal(surface.xy).toVar();
    // Packed metalness codes 64–127 start at half-float 1.0. Keep
    // exposure on the same metal face instead of crossing the fold.
    const metal = drivingCombined.and(surface.w.greaterThanEqual(1)).and(motion.z.greaterThan(0)).toVar();
    // Beyond the fog march the correction describes the same column
    // of air, even if the next pixel hits a much farther mountain.
    // Bound the filter distance only. Keep the real depth for TAA.
    const limit = weather.fog.greaterThan(0).select(float(-SCATTER_RANGE), float(-65504));
    const z = viewZ.max(limit).toVar();
    // A cluster of leaves can face several ways within one cell. Keep
    // some weight on the other leaves even when one normal lines up.
    const crown = drivingCombined.and(surface.z.lessThan(0)).and(groundCutout.not())
      .and(motion.z.greaterThan(0)).toVar();
    const floor = crown.select(0.14, 0.04);
    const vehicle = motion.z.lessThan(0).and(motion.w.equal(0)).toVar();
    // On a shallow roof slope, adjacent rows can be several centimetres
    // apart in view depth. Keep glass, metallic trim and doors tight.
    const panel = drivingCombined.and(vehicle).and(surface.w.greaterThan(0)).and(surface.w.lessThan(1)).toVar();
    const panelRange = mix(0.025, 0.052, smoothstep(0.65, 0.93, n.y));
    const localRange = z.abs().mul(panel.select(panelRange, 0.025)).add(0.035).toVar();
    const soil = terrain.and(drivingCombined).and(motion.z.greaterThan(0)).and(motion.w.equal(0))
      .and(surface.z.greaterThanEqual(3)).and(surface.w.greaterThan(0)).and(surface.w.lessThan(1))
      .and(n.y.greaterThan(0.60)).toVar();
    const nearBody = float(0).toVar();
    const blades = drivingCombined.and(groundCutout).and(surface.z.lessThan(0))
      .and(motion.z.greaterThan(0)).and(motion.w.equal(0));
    If(soil.or(blades), () => { nearBody.assign(contact); });
    // Use the original ray centre including its jitter. Only the response
    // of the receiving pixel needs to be evaluated at full scene resolution.
    const recordAt = at => guide && guide.load(at.toIVec2()).toVar();
    const lightAt = (at, record) => record ? unpackLight(record) : filtered.load(at.toIVec2());
    const guideAt = (at, record) => record ? unpackGuide(record)
      : lightingGuide(surface, motion, at.add(0.5, shift).div(size));
    const flags = resolveFlags(surface, motion).toVar();
    // Keep panes separate inside the vehicle and paint separate in rain.
    // A zero mask preserves the transmission-only test in other modes.
    const mask = int(drivingCombined.select(motion.z.lessThan(0).select(LEAF | PANE, LEAF)
      .add(weather.rain.equal(0).select(0, MARKING), vehicle.select(METAL, 0)), 0)).toVar();
    If(metal.not(), () => {
      // A patch smaller than a ray cell may have no ground hit at all.
      // Positive depth marks filtered light on a ground cutout. Reuse
      // just the exposure on nearby soil, never its colour or blade detail.
      const reach = smoothstep(16, 27, viewZ.negate()).oneMinus().mul(mix(1.2, 0.13, nearBody)).toVar();
      const f = p.fract();
      for (const [x,y] of [[0,0],[0,1],[1,0],[1,1]]) {
        const at = p.floor().add(vec2(x,y)).clamp(0, size.sub(1));
        const record = recordAt(at);
        const raw = lightAt(at, record).toVar();
        const tap = vec4(raw.rgb, raw.w.abs().negate());
        const valid = guide ? tap.w.lessThan(0) : validLightingTap(tap);
        const data = guideAt(at, record).toVar();
        const diff = int(data.w).bitXor(flags).toVar();
        const slope = tap.w.max(limit).sub(z).abs().div(localRange);
        const alignment = n.dot(data.xyz).max(0).pow4().toVar();
        const normalWeight = mix(floor, float(1), alignment);
        // Both sign bits differ only when the two nonzero signs are opposite.
        const sameLayer = diff.bitAnd(CAR_SIDE | WORLD_SIDE).notEqual(CAR_SIDE | WORLD_SIDE)
          .and(diff.bitAnd(mask).equal(0));
        // Downweight rough trim here and exclude it from the wider search.
        const finish = vehicle.and(drivingCombined).and(diff.bitAnd(ROUGH).notEqual(0)).select(0.20, 1);
        const ordinary = normalWeight.mul(finish, sameLayer.select(1, 0)).div(slope.pow2().add(1));
        const gap = tap.w.sub(viewZ).abs().div(viewZ.abs().mul(0.07).add(0.06)).toVar();
        const cover = reach.mul(smoothstep(0.8, 2, gap).oneMinus()).div(gap.pow2().add(1));
        const confidence = soil.and(raw.w.greaterThan(0)).select(cover, ordinary);
        const w = (x ? f.x : f.x.oneMinus()).mul(y ? f.y : f.y.oneMinus(), confidence).toVar();
        sum.addAssign(valid.select(tap.rgb.mul(w), vec3(0)));
        weight.addAssign(valid.select(w, 0));
      }
    });
    // Fade out the larger search once the original four taps have
    // sufficient support. Metals need the larger footprint throughout
    // because even one matching ray can overpower an entire fold.
    // A gap between tree layers often reveals sky. Restrict the
    // foliage search to blades and flowers near the ground.
    const matte = surface.z.lessThan(0).and(groundCutout).or(surface.z.greaterThanEqual(3))
      .and(surface.w.greaterThan(0)).and(surface.w.lessThan(1))
      .and(motion.z.greaterThan(0)).and(motion.w.equal(0));
    // A sliver of bodywork may disappear between ray columns. Fade
    // in the wider search before one stray reflection dominates it.
    // Flattened grass can also have just one weak hit near the wheels.
    // Seek more samples across the shadow edge on the same layer.
    // A whole cell can hit a single clump. Near the chassis even a
    // full bilinear footprint (weight 1) needs independent samples.
    // Keep blades and opaque soil separate in the wider search.
    const threshold = panel.select(0.22, mix(0.05, groundCutout.select(3.5, 2.5), nearBody)).toVar();
    If(metal.or(drivingCombined.and(matte.or(panel)).and(weight.lessThan(threshold))), () => {
      const anchor = p.add(0.5).floor().toVar();
      const fill = metal.select(float(1), smoothstep(0, threshold, weight).oneMinus().mul(threshold)).toVar();
      const range = panel.select(localRange, z.abs().mul(metal.select(0.04, 0.065)).add(0.035)).toVar();
      // All receivers on one unjittered ray cell share these material tests.
      // Depth, position and normal weights still depend on the exact receiver.
      const remaining = uint(0x1ffffff).toVar();
      if (masks) {
        const group = floatBitsToUint(masks.load(anchor.toIVec2())).toVar();
        const subset = panel.select(group.z, group.x);
        const leaf = flags.bitAnd(LEAF).notEqual(0).select(group.y, group.y.bitNot());
        const finish = panel.select(flags.bitAnd(ROUGH).notEqual(0), metal).select(group.w, group.w.bitNot());
        // Only the corner toward the receiver can be inside the 2.5-cell
        // radius. Each other corner is at least 2 cells away on one axis
        // and 1.5 on the other. Keep all clamped duplicates at the border.
        const inner = anchor.greaterThanEqual(vec2(2)).all().and(anchor.lessThan(size.sub(2)).all());
        const quadrant = p.sub(anchor);
        const nearCorner = quadrant.x.greaterThan(0).select(uint(16), uint(1))
          .mul(quadrant.y.greaterThan(0).select(uint(1 << 20), uint(1)));
        const corners = uint((1 << 0) | (1 << 4) | (1 << 20) | (1 << 24));
        const footprint = inner.select(corners.bitNot().bitOr(nearCorner), uint(0x1ffffff));
        remaining.assign(remaining.bitAnd(subset).bitAnd(leaf).bitAnd(finish).bitAnd(footprint));
      }
      // Visit set bits from low to high to preserve the order of additions.
      Loop(25, ({ i: index }) => {
        if (masks) If(remaining.equal(uint(0)), () => { Break(); });
        const i = masks ? int(countTrailingZeros(remaining)).toVar() : index;
        if (masks) remaining.assign(remaining.bitAnd(remaining.sub(uint(1))));
        const d = vec2(i.mod(5), i.div(int(5))).sub(2);
        const at = anchor.add(d).clamp(0, size.sub(1)).toVar();
        const offset = at.sub(p).toVar();
        // Zero weight at 2.5 cells so moving to the next grid point
        // does not replace a nonzero column of the kernel in one step.
        const kernel = offset.dot(offset).div(2.5 ** 2).oneMinus().max(0).pow2().toVar();
        // Reject zero contributions before reading full-resolution
        // guides. Both bounds are the exact cutoffs of the weights.
        If(kernel.greaterThan(0), () => {
          const record = recordAt(at);
          const raw = lightAt(at, record).toVar();
          const tap = vec4(raw.rgb, raw.w.abs().negate());
          const slope = tap.w.max(limit).sub(z).abs().div(range).toVar();
          // Every enabled bit already has valid lighting.
          If(guide && masks ? slope.lessThan(3) : slope.lessThan(3).and(validLightingTap(tap)), () => {
            const data = guideAt(at, record).toVar();
            const other = int(data.w).toVar();
            const diff = other.bitXor(flags).toVar();
            const valid = masks ? bool(true) : panel.select(
              other.bitAnd(CAR_SIDE).notEqual(0).and(diff.bitAnd(ROUGH).equal(0)), other.bitAnd(WORLD_SIDE).notEqual(0))
              .and(other.bitAnd(OPAQUE | POSITIVE).equal(OPAQUE | POSITIVE))
              .and(diff.bitAnd(LEAF).equal(0))
              .and(other.bitAnd(METAL).notEqual(0).equal(metal));
            // Half-float rounding can change a vector's length. Restore
            // it before the high exponent on paint and metal.
            const alignment = n.dot(guide ? data.xyz.normalize() : data.xyz).max(0).pow4().toVar();
            const affinity = metal.or(panel).select(alignment.pow4(), alignment.mul(0.36).add(0.64));
            // Favor the same row to avoid dragging the contact shadow
            // down the foreshortened ground behind the rear wheels.
            const row = offset.y.mul(0.85).pow2().mul(nearBody).add(1).reciprocal();
            const w = kernel.mul(fill, affinity, row, smoothstep(1, 3, slope).oneMinus())
              .div(slope.pow2().add(1)).toVar();
            sum.addAssign(valid.select(tap.rgb.mul(w), vec3(0)));
            weight.addAssign(valid.select(w, 0));
          });
        });
      });
    });
    // A weak, isolated metal hit should approach the scene's own
    // fold shading continuously as support falls to zero.
    return sum.div(metal.select(weight.pow2().add(1.15 ** 2).sqrt(), weight.max(0.008)));
  })();
}

// Visit every eighth of both axes exactly once per cycle. Keep each
// sample strictly inside its stratum, including along the viewport edge.
export function traceOffset(frame, target) {
  return target.set(((frame * 3) % 8 - 3.5) / 8, ((frame + 2) % 8 - 3.5) / 8);
}

// Fixed scenery and rooted plants reproject the current drawn shape.
// Share the world position already used for lighting instead of interpolating
// two more positions and transforming each through the same model matrix.
export const sceneVelocity = Fn((_, builder) => {
  if (!builder.material.userData.cameraOnlyMotion) return velocity;
  // Keep Three's camera history and unjittered projection up to date
  // even when fixed scenery is the first object in the camera pass.
  builder.addNode(velocity);
  builder.addSequentialNode(velocity);
  const p = vec4(positionWorld, 1);
  const current = velocity.currentProjectionMatrix.mul(cameraViewMatrix).mul(p).toVar();
  const previous = velocity.previousProjectionMatrix.mul(velocity.previousCameraViewMatrix).mul(p).toVar();
  return current.xy.div(current.w).sub(previous.xy.div(previous.w));
}, 'vec2')();

// Three's perspective lighting already interpolates the unnormalized
// vector to the eye. Reuse its named varying for the headlights instead
// of also interpolating view position. Orthographic rays are parallel.
export function receiverViewPosition(camera) {
  return camera.isPerspectiveCamera ? varying(positionView.negate(), 'v_positionViewDirection').negate() : positionView;
}

export function makeTraceLighting(renderer, scene, camera, landscape, requestFrame, invalidated = () => false, precompile = false) {
  const method = uniform(0, 'int'); // 0 software, 1 voxel, 2 combined
  const drivingCombined = method.equal(2).and(landscape.traceMotion.greaterThan(0));
  const mesh = makeSoftwareTrace(renderer.backend.isWebGPUBackend, true), voxels = makeVoxelTrace(true, drivingCombined, renderer.backend);
  const carMesh = makeSoftwareTrace(renderer.backend.isWebGPUBackend), carVoxels = makeVoxelTrace(false, null, renderer.backend);
  const toCar = uniform(new Matrix4());
  const min = uniform(new Vector3()), max = uniform(new Vector3());
  const rearMount = uniform(new Vector3()), rearPower = uniform(0);
  const meshShadow = sceneQuery(mesh.blocked, { occlusion: carMesh.cabin }, toCar, min, max, 0.025, 0.025);
  const coneQuery = sceneQuery(voxels.trace, carVoxels, toCar, min, max, 1.25, 0.07);
  const coneSun = sceneQuery(voxels.sunTrace, carVoxels, toCar, min, max, 1.25, 0.07);
  const projection = uniform(camera.projectionMatrixInverse.clone()), viewToWorld = uniform(camera.matrixWorld).setGroup(renderGroup);
  const clip = uniform(camera.projectionMatrix.clone());
  const center = landscape.traceCenter;
  const beauty = pass(scene, camera, { samples: 0 });
  // Freeze one G-buffer across all command submissions for a frame.
  beauty.updateBeforeType = NodeUpdateType.NONE;
  const fromCar = uniform(new Matrix4());
  const beads = Fn(() => {
    const local = toCar.mul(vec4(positionWorld.sub(center), 1)).xyz;
    const n = toCar.mul(vec4(normalWorld, 0)).xyz;
    const water = windowBeads(local, n, landscape.weather.clock, landscape.weather.rain).toVar();
    return vec4(fromCar.mul(vec4(water.xyz, 0)).xyz, water.w.mul(landscape.traceEnabled));
  }, 'vec4')();
  const traceNormal = Fn((_, { material }) => {
    if (material.userData.cabinGlass) return mix(normalWorld, beads.xyz, beads.w).normalize();
    if (material.userData.pavement) {
      const eye = viewToWorld.mul(vec4(positionViewDirection, 0)).xyz;
      return pavementNormal(normalWorldGeometry, normalWorld, eye);
    }
    if (material.userData.traceBlade) return drivingCombined.select(pressedBladeNormal(normalWorld), normalWorld);
    return material.traceNormal ?? normalWorld;
  }, 'vec3');
  const fog = landscape.weather.transmission;
  const sunDiffuse = vec3(0).toVar('traceDirectDiffuse');
  const sunSpecular = vec3(0).toVar('traceDirectSpecular');
  const lamps = vec3(0).toVar('tracePriorLights');
  const coat = vec3(0).toVar('traceCoatDirect'), priorCoat = vec3(0).toVar('tracePriorCoat');
  const specularSky = vec3(0).toVar('traceSpecularSky'), coatSky = vec3(0).toVar('traceCoatSky');
  const physical = material => material.isMeshStandardMaterial || material.isMeshStandardNodeMaterial;
  // Glass transmits a distinct surface behind it. The snow skirt instead
  // blends two representations of the same ground and writes its depth.
  const transparent = material => material.transparent && !material.depthWrite && physical(material);
  const coatTransmission = () => {
    const dotVH = clearcoatNormalView.dot(positionViewDirection).clamp(0, 1);
    return F_Schlick({ f0: vec3(0.04), f90: float(1), dotVH }).mul(clearcoat).oneMinus();
  };
  const paneWeights = Fn(() => {
    const eye = viewToWorld.mul(vec4(positionViewDirection, 0)).xyz;
    const cosine = normalWorld.dot(eye).toVar();
    const pane = paneOptics(cosine, diffuseColor.a).toVar();
    const edge = traceCoverage(positionWorld.sub(center), landscape).mul(landscape.traceEnabled);
    return mix(vec3(diffuseColor.a), vec3(pane.z, paneGloss(cosine, pane.x), pane.y.oneMinus()), edge);
  }, 'vec3')();
  const lensHeight = uniform(0), plate = uniform(new Vector4());
  const glossEnd = 0.82;
  // Geometry roughness can only raise the material minimum. When the
  // whole gloss ramp is below it, the base pass keeps the entire probe.
  const keepsProbe = material => material.roughnessNode?.isConstNode &&
    material.roughnessNode.value >= glossEnd && !material.clearcoat;
  const glossWeight = r => smoothstep(0.55, glossEnd, r).oneMinus();
  // At high roughness part of the probe remains in the base colour.
  // Share the cosine visibility rays with that broad reflection. Leave
  // a small tail for directions outside the cosine lobe at grazing angles.
  // A thin leaf already gathers a separate hemisphere on the reverse.
  const broadWeight = (r, leaf, material) => {
    const weight = leaf ? leaf.select(0, 0.88) : float(0.88);
    return material && keepsProbe(material) ? weight : glossWeight(r).oneMinus().mul(weight);
  };
  // Remove only the actual environment reflection, leaving analytic lights
  // and emission intact. The ray integral supplies both hits and misses.
  // Combined uses extra glossy samples on the vehicle. Replace the entire
  // probe contribution there so it cannot light the cabin through the
  // rear window. Other modes retain a filtered environment in motion.
  const localGloss = method.equal(2).select(float(1), landscape.traceMotion.mul(-0.64).add(1));
  // Preserve raindrop rings that are much narrower than a lighting cell.
  // Fade out the fine reflection between five and eight metres from the car.
  const rearHighlight = (pos, n, view, rough, full) => {
    const light = vec3(0).toVar();
    If(drivingCombined.and(landscape.weather.rain.greaterThan(0)).and(rear.power.greaterThan(0)), () => {
      const local = toCar.mul(vec4(pos, 1)).xyz.toVar();
      const d2 = local.dot(local).toVar();
      If(local.z.greaterThan(1).and(d2.lessThan(64)), () => {
        const fade = smoothstep(25, 64, d2).oneMinus();
        light.assign(rear.pavementSpecular(pos, n, view, rough, full).mul(fade));
      });
    });
    return light;
  };
  // A side window can be narrower than one ray cell. Keep part of its
  // filtered sky reflection at grazing angles, removing the same share
  // from the traced reflection so a missing cell never doubles the light.
  const paneSkyShare = cosine => drivingCombined.select(
    smoothstep(0.05, 0.26, cosine.abs()).oneMinus().mul(0.45), 0);
  // The two inner faces of a guardrail can fit in one ray cell. Keep
  // their local occlusion at scene resolution, even between ray hits.
  const foldLayer = Fn((_, { material }) => {
    const fold = material.userData.railFold;
    if (!fold) return float(0);
    // The material is shared with the flat posts and the back of the beam.
    const slope = fold.run / Math.hypot(fold.run, fold.rise);
    const inside = normalGeometry.z.lessThan(0).and(normalGeometry.y.abs().sub(slope).abs().lessThan(0.001));
    const code = railFoldCode(positionGeometry.y.abs().div(fold.rise), fold);
    // On opaque metal, 1 tags the outer faces and posts. Codes 4–15
    // additionally describe the occlusion inside the fold.
    return drivingCombined.select(inside.select(code, 1), 0);
  }, 'float')();
  // The narrow top lip can fall between successive ray rows. Leave
  // part of its filtered sky in the base pass, taking the same share
  // out of the traced reflection. Suppress that approximation in
  // the crease where the opposing face hides most of the sky.
  const railSkyShare = (up, layer) => smoothstep(0.08, 0.75, up)
    .mul(railOcclusion(layer).oneMinus().pow4(), 0.22);
  // A ray cell may miss an entire strip of trim. Keep a fraction of
  // filtered specular sky there and deduct it from both traced lobes.
  // Keep grazing rays on polished paint. On rough trim, retain
  // filtered sky even at grazing angles to bridge missing samples.
  const bodySkyShare = (r, cosine) => smoothstep(0.05, 0.16, r)
    .mul(smoothstep(0.58, 0.82, r).oneMinus(),
      mix(smoothstep(0.06, 0.35, cosine.abs()).mul(0.28), float(0.15), smoothstep(0.47, 0.64, r)));
  // Resolve individual needles only on nearby cards. Distant crowns
  // have few background samples and already integrate entire branches.
  const firWeight = smoothstep(38, 68, positionView.z.negate()).oneMinus().mul(landscape.traceMotion);
  const withoutProbe = Fn((_, { material }) => {
    if (!physical(material)) return output;
    let probe = specularSky.mul(glossWeight(roughness));
    if (material.clearcoat > 0) probe = probe.mul(coatTransmission()).add(coatSky.mul(clearcoat));
    const edge = traceCoverage(positionWorld.sub(center), landscape).mul(landscape.traceEnabled);
    if (material.userData.vehicle) {
      probe = probe.mul(localGloss);
      if (!transparent(material)) {
        const eye = viewToWorld.mul(vec4(positionViewDirection, 0)).xyz;
        probe = probe.mul(drivingCombined.select(bodySkyShare(roughness, normalWorld.dot(eye)).oneMinus(), 1));
      }
    }
    if (material.userData.railFold) {
      probe = probe.mul(drivingCombined.select(railSkyShare(normalWorld.y, foldLayer).oneMinus(), 1));
    }
    let radiance = (keepsProbe(material) ? output.rgb : output.rgb.sub(probe.mul(fog, edge))).max(0);
    if (material.userData.railFold) {
      const ambient = diffuseSky.add(specularSky.mul(broadWeight(roughness)));
      radiance = radiance.sub(ambient.mul(fog, railOcclusion(foldLayer), edge)).max(0);
    }
    if (material.userData.plate) {
      const local = toCar.mul(vec4(positionWorld.sub(center), 1)).xyz;
      const lit = plateLight(local, plate).mul(diffuseColor.rgb, landscape.weather.beam);
      radiance = radiance.add(lit.mul(fog));
    }
    const lens = material.userData.lensReference;
    if (lens) {
      const local = toCar.mul(vec4(positionWorld.sub(center), 1)).xyz;
      const eye = viewToWorld.mul(vec4(positionViewDirection, 0)).xyz;
      const emission = frontEmission(landscape.weather, local, eye, diffuseColor.rgb.div(lens), lensHeight);
      radiance = radiance.add(emission.mul(fog));
    }
    if (material.userData.pavement) {
      const eye = viewToWorld.mul(vec4(positionViewDirection, 0)).xyz;
      const lit = front.shade(positionWorld, normalWorld, eye, diffuseColor.rgb, roughness);
      const n = pavementNormal(normalWorldGeometry, normalWorld, eye);
      const tail = rearHighlight(positionWorld.sub(center), n, eye, roughness, true);
      radiance = radiance.add(lit.mul(fog), tail.mul(edge, fog));
    }
    const retro = material.userData.retro;
    if (retro) {
      const mask = retro === 'sheet' ? attribute('retro', 'float') : float(1);
      const eye = viewToWorld.mul(vec4(positionViewDirection, 0)).xyz;
      const pigment = vec4(diffuseColor.rgb.mul(mask), 0);
      const returned = lampReturn(positionWorld.sub(center), normalWorld, pigment, eye.negate(), retro);
      radiance = radiance.add(returned.mul(fog));
    }
    if (material.userData.cabinGlass) {
      // Blend the background by transmission. Only absorbed light can
      // pick up the tint. Keep the direct glint independent of opacity.
      const weights = paneWeights.toVar();
      const glint = sunSpecular.mul(fog, weights.y.sub(weights.x));
      const eye = viewToWorld.mul(vec4(positionViewDirection, 0)).xyz;
      const sky = specularSky.mul(glossWeight(roughness), weights.y, edge, fog, paneSkyShare(normalWorld.dot(eye)));
      const light = radiance.mul(weights.x).add(glint, sky).toVar();
      const alpha = weights.z.toVar();
      const local = positionWorld.sub(center);
      // Replace the straight-through contribution only over a resolved
      // drop. Keep the dry pane at total internal reflection or on a miss.
      If(beads.w.greaterThan(0).and(eye.dot(beads.xyz).greaterThan(0)), () => {
        const ray = throughBead(eye.negate(), beads.xyz, normalWorld).toVar();
        If(ray.dot(normalWorld).lessThan(-0.02), () => {
          const hit = query(local, normalWorld.negate(), ray, 0.012, 80, method.equal(1)).toVar();
          const weight = weights.z.oneMinus().mul(beads.w);
          light.addAssign(hit.rgb.mul(weight, fog));
          alpha.addAssign(hit.a.mul(weight));
        });
      });
      return vec4(light.div(alpha.max(1e-5)), alpha);
    }
    if (temporal && material.firFeather) {
      // The opaque pass has already discarded the cutout alpha. Reuse the
      // atlas sample, keeping the original cutoff at half coverage.
      const width = material.firFeather;
      const coverage = smoothstep(material.alphaTest - width, material.alphaTest + width, material.colorNode.a);
      return vec4(radiance, firWeight.greaterThan(0).select(coverage.sub(2), output.a));
    }
    return vec4(radiance, output.a);
  }, 'vec4')();
  const materialResponse = Fn((_, { material }) => {
    if (physical(material)) {
      let sunlight = sunDiffuse.add(sunSpecular).sub(lamps).max(0);
      const groundLayer = material.userData.snow ? SNOW_LAYER : material.userData.pavement ? PAVEMENT_LAYER : 0;
      const small = material === landscape.rockMaterial || material.userData.retro === 'sheet';
      let code = material.userData.railFold ? foldLayer : float(small ? SMALL_PROP_LAYER : groundLayer);
      if (material === landscape.terrainMaterial || material === landscape.lowTerrainMaterial) {
        code = drivingCombined.select(TERRAIN_LAYER, code);
      }
      if (material.userData.broadleaf) {
        const part = material.leafCoverage.greaterThan(0.5).select(BROADLEAF_LAYER, BARK_LAYER);
        code = drivingCombined.select(part, code);
      }
      const fir = landscape.treeImpostors.fir;
      if (material === fir.material || material === fir.meshMaterial) code = drivingCombined.select(CONIFER_LAYER, code);
      if (material.userData.traceBlade) code = drivingCombined.select(bladeHeightCode(bladeHeight), code);
      if (material.clearcoat > 0) {
        sunlight = sunlight.mul(coatTransmission()).add(coat.sub(priorCoat).mul(clearcoat));
        code = coatCode(clearcoat, clearcoatRoughness);
      }
      if (transparent(material)) code = diffuseColor.a.clamp(0, 1).mul(127).round();
      if (material.userData.cabinGlass) {
        // The car never receives its own spotlights in the traced pass.
        sunlight = sunlight.mul(paneWeights.x).add(sunSpecular.mul(paneWeights.y.sub(paneWeights.x)));
      } else if (!material.userData.snow) sunlight = sunlight.mul(diffuseColor.a);
      const share = sunlight.mul(fog).div(withoutProbe.rgb.max(0.00001));
      const stripe = material.userData.retro === 'stripe';
      const packed = packResponse(roughness, metalness, share, material.leafCoverage?.greaterThan(0.5), code, stripe);
      return material.userData.traceDetail ? vec3(packed.xy, packed.z.negate()) : packed;
    }
    // Unlit layers such as puddles and the contact decal have already been composited.
    return vec3(1, -1, 0);
  }, 'vec3')();
  // A windscreen writes its normal but leaves the opaque depth behind it. Store the
  // glass fragment's own negative view Z in the same lane as positive rain coverage.
  const layer = Fn((_, { material }) => {
    if (material.userData.rainStreak) return diffuseColor.a.mul(2).min(1);
    if (transparent(material)) return positionView.z;
    return float(0);
  }, 'float');
  // The sign of transmission tags opaque vehicle paint and cabin glazing separately from
  // other transparent surfaces without reducing depth or tint precision.
  const transmissionFlag = Fn((_, { material }) => material.userData.distant ? float(1) : material.userData.cabinGlass || (material.userData.vehicle && !transparent(material)) ? fog.negate() : fog, 'float');
  const temporal = renderer.backend.isWebGPUBackend;
  // Preserve the actual cloud, mountain and canopy attenuation seen by this fragment.
  // The fourth buffer also carries weather on WebGL, which has no motion history.
  const diffuseSky = vec3(0).toVar('traceDiffuseSky');
  // Account for coating and fog before taking the ratio, so even
  // a grazing glint on dark paint has a bounded skylight fraction.
  const materialLight = Fn((_, { material }) => {
    if (transparent(material) || !physical(material)) return packDiffuse(diffuseColor.rgb, diffuseSky);
    const broad = broadWeight(roughness, material.leafCoverage?.greaterThan(0.5), material);
    const ambient = diffuseSky.add(specularSky.mul(broad));
    const sky = material.clearcoat > 0 ? ambient.mul(coatTransmission()) : ambient;
    if (material.userData.railFold) {
      const edge = traceCoverage(positionWorld.sub(center), landscape).mul(landscape.traceEnabled);
      const open = railOcclusion(foldLayer).mul(edge).oneMinus();
      return packDiffuse(diffuseColor.rgb, sky.mul(fog, open), withoutProbe.rgb);
    }
    return packDiffuse(diffuseColor.rgb, sky.mul(fog), withoutProbe.rgb);
  }, 'vec3');
  const targets = {
    output: withoutProbe, surface: vec4(encodeNormal(traceNormal()), materialResponse.xy),
    pigment: vec4(materialLight(), materialResponse.z),
  };
  targets[temporal ? 'velocity' : 'weather'] = vec4(temporal ? sceneVelocity : vec2(0), transmissionFlag(), layer());
  beauty.setMRT(mrt(targets));
  const motion = beauty.getTextureNode(temporal ? 'velocity' : 'weather');
  const base = beauty.getTextureNode(), surface = beauty.getTextureNode('surface');
  const pigment = beauty.getTextureNode('pigment'), depth = beauty.getTextureNode('depth');
  // Read a single surface at depth discontinuities, never an average of two octahedral normals.
  for (const attachment of [surface, pigment, motion]) {
    attachment.value.minFilter = attachment.value.magFilter = NearestFilter;
  }
  beauty.setup({ renderer });
  const opaque = getViewPosition(screenUV, depth.r, projection);
  const view = opaque.mul(motion.w.lessThan(0).select(motion.w.div(opaque.z), float(1)));
  const sun = landscape.sunDirection;
  const sunRGB = uniform(new Color()), skyRGB = uniform(new Color()), groundRGB = uniform(new Color());
  const rayCount = uniform(4, 'int'), diskCount = uniform(1, 'int'), glossCount = uniform(2, 'int'), phase = uniform(0);
  const radial = uniform(0.5);
  const airSteps = uniform(32, 'int'), reconstruct = uniform(0);
  let driving = false, sceneScale = 1, viewScale = 1, lightingScale = 1;
  // Cast toward the receiving surface, omitting the chassis that houses each lamp.
  // Rays stop just before the receiver to avoid a road face blocking its own light.
  const beams = temporal ? beamDepths(mesh, landscape.weather, center) : null;
  const beamQuery = traceFunction(([beam, source, offset], builder) => {
    const result = float(beam).toVar();
    const local = source.sub(center).toVar();
    const distance = offset.length().toVar();
    If(beam.greaterThan(0.0001).and(distance.greaterThan(0.15)).and(distance.lessThan(70))
      .and(landscape.traceEnabled.greaterThan(0)), () => {
      const end = local.add(offset).abs();
      const coverage = smoothstep(50, 63, end.x.max(end.y, end.z, local.x.abs(), local.y.abs(), local.z.abs())).oneMinus();
      const blocker = float(0).toVar();
      const exact = () => { blocker.assign(mesh.blocked(local, offset.div(distance), distance.sub(0.10))); };
      if (beams && !builder.context.headlightsOff) {
        const { aim, headlights, beam: power } = landscape.weather;
        const forward = offset.dot(aim);
        const fromFront = source.sub(headlights[0].origin).dot(aim).abs().lessThan(0.5);
        If(landscape.traceMotion.greaterThan(0).and(power.greaterThan(0)).and(fromFront)
          .and(forward.greaterThan(3)).and(distance.lessThan(65)), () => {
          blocker.assign(beams.blocked(source, source.add(offset)));
        }).Else(exact);
      } else exact();
      result.mulAssign(blocker.mul(coverage).oneMinus());
    });
    if (builder.context.clearAir || builder.context.dryWeather) return result;
    If(landscape.weather.fog.greaterThan(0).and(result.greaterThan(0.0001)), () => {
      const densityAt = p => landscape.weather.mistAt(p, landscape.clouds.volume).density;
      result.mulAssign(fogTransmission(source, offset, densityAt, landscape.traceMotion.greaterThan(0).and(distance.lessThan(24)).select(int(4), int(8))));
    });
    return result;
  }, { beam: 'float', source: 'vec3', offset: 'vec3', return: 'float' });
  const rear = makeRearLighting(toCar, center, beamQuery);
  const front = makeFrontLighting(landscape.weather, beamQuery);
  const lampReturn = headlightBounce(landscape.weather, center, beamQuery);
  const sunDepth = traceFunction(([point]) => {
    const densityAt = p => landscape.weather.mistAt(p, landscape.clouds.volume).density;
    return solarDepth(point, sun, densityAt);
  }, { point: 'vec3', return: 'float' });
  // Sharp solar visibility for reflected pavement and the moving car.
  // Use the original visibility query to avoid recursive relighting.
  const secondarySun = traceFunction(([local], builder) => {
    const world = local.add(center);
    const visible = landscape.mountainLight.visibilityAt(world).mul(landscape.clouds.shadowAt(world)).toVar();
    If(visible.greaterThan(0.001), () => {
      const blocked = meshShadow(local, sun, sun, 0, 84, false).a;
      visible.mulAssign(blocked.oneMinus());
      if (!builder.context.dryWeather) If(landscape.weather.fog.greaterThan(0), () => {
        visible.mulAssign(sunDepth(world).negate().exp());
      });
    });
    return visible.clamp(0, 1);
  }, { local: 'vec3', return: 'float' });
  const illuminated = mesh.relitHit((point, normal, material, direction) => {
    // The water pass bakes the active light set into its shader. Keep
    // the compute kernel dynamic so it can be reused after a time change.
    const light = Fn((_, { context }) => context.headlightsOff
      ? vec3(0) : lampReturn(point, normal, material, direction), 'vec3')().toVar();
    light.addAssign(rear.bounce(point, normal, material, direction));
    If(material.w.lessThan(-1), () => {
      light.addAssign(material.rgb.mul(sunRGB, normal.dot(sun).max(0), secondarySun(point)));
    });
    return light;
  });
  const shadowLoss = traceFunction(([point, direct]) => {
    const local = fromCar.mul(vec4(point.div(CAR_TRACE_SCALE), 1)).xyz;
    return direct.mul(secondarySun(local).oneMinus());
  }, { point: 'vec3', direct: 'vec3', return: 'vec3' });
  const vehicle = { cabin: carMesh.relitCabin(shadowLoss) };
  const meshQuery = sceneQuery(illuminated, vehicle, toCar, min, max, 0.025, 0.025);
  const chooseQuery = (triangles, volume = coneQuery) => {
    const lookup = traceFunction(([p, n, dir, spread, reach, cones, stratum]) => {
      const hit = vec4(0).toVar();
      If(cones, () => { hit.assign(volume(p, n, dir, spread, reach, false)); })
        .Else(() => { hit.assign(triangles(p, n, dir, spread, reach, false, stratum)); });
      return hit;
    }, { p: 'vec3', n: 'vec3', dir: 'vec3', spread: 'float', reach: 'float', cones: 'bool', stratum: 'float', return: 'vec4' });
    return (p, n, dir, spread, reach, cones, stratum = 0) => lookup(p, n, dir, spread, reach, cones, stratum);
  };
  const query = chooseQuery(meshQuery);
  // Wide cones already have a multi-metre footprint. Use the prefiltered
  // field for these paths in motion, keeping triangle hits on sharp lobes.
  const broadCones = method.equal(1).or(method.equal(2).and(landscape.traceMotion.greaterThan(0)));
  const sunVisibilityQuery = traceFunction(([p, n, direction, skipTrees, cones]) => {
    const blocked = float(0).toVar();
    If(cones, () => { blocked.assign(coneSun(p, n, direction, 2*SOLAR_RADIUS, 84, skipTrees).a); })
      .Else(() => { blocked.assign(meshShadow(p, n, direction, 2*SOLAR_RADIUS, 84, skipTrees).a); });
    return blocked;
  }, { p: 'vec3', n: 'vec3', direction: 'vec3', skipTrees: 'bool', cones: 'bool', return: 'float' });
  const sunOcclusion = (p, n, direction, skipTrees) => sunVisibilityQuery(p, n, direction, skipTrees, broadCones);
  const transfer = reflectionAir(landscape, viewToWorld.mul(vec4(0,0,0,1)).xyz, skyRGB, sunRGB, sunDepth, sunOcclusion);
  const localAir = (p, d, t, rgb, share) => transfer(p.add(center), d, t, rgb, share);
  const cabinAir = (p, d, t, rgb, share) => localAir(
    fromCar.mul(vec4(p.div(CAR_TRACE_SCALE), 1)).xyz, fromCar.mul(vec4(d, 0)).xyz, t.div(CAR_TRACE_SCALE), rgb, share);
  const reflectionQuery = (finish, hitCoverage) => sceneQuery(illuminated, { cabin: carMesh.relitCabin(shadowLoss, finish, cabinAir) },
    toCar, min, max, 0.025, 0.025, localAir, hitCoverage);
  const terminal = reflectionQuery();
  const glossyCones = sceneQuery(voxels.reflection(localAir), { trace: carVoxels.reflection(cabinAir) },
    toCar, min, max, 1.25, 0.07);
  const waterTerminal = reflectionQuery(undefined, p => reflectionCoverage(p, landscape, MOVING_TRACE_STEP));
  const waterQuery = chooseQuery(waterTerminal, glossyCones);
  const columns = temporal ? mistColumns(landscape.weather, landscape.clouds.volume, viewToWorld, projection, clip) : null;
  const filmMist = uniform(0);
  beauty.contextNode = context({
    positionView: receiverViewPosition(camera),
    mistColumns: columns, filmMist, traceMotion: landscape.traceMotion,
    firWeight: temporal ? firWeight : null,
    traceWater: waterLighting(landscape, mesh, sunRGB, skyRGB, sunOcclusion, drivingCombined),
    traceBeam: (beam, origin, offset) => beamQuery(beam, origin, offset),
    traceRain: (p, toEye) => {
      // Broad sky reflection plus the nearby rear lenses, in linear HDR.
      const sky = landscape.skyProbe.sample(vec3(toEye.x, toEye.y.abs().add(0.32), toEye.z).normalize());
      const local = toCar.mul(vec4(p.sub(center), 1)).xyz.toVar();
      const rear = vec3(local.x.abs(), local.yz).sub(rearMount).toVar();
      const red = rearPower.mul(smoothstep(-0.15, 0.35, rear.z), 0.12).div(rear.dot(rear).add(0.12));
      // A narrow highlight from the upper sky survives the exposure even when
      // the lens resolves only a fraction of a drop. Compress the daylight peak.
      const incident = sky.mul(1.45).add(skyRGB.mul(2.6));
      return incident.div(incident.mul(0.65).add(1)).add(vec3(1, 0.012, 0.004).mul(red));
    },
    getShadow(light, builder) {
      // Three sets up direct lights before evaluating indirect lighting.
      // Share its diffuse accumulator with the final material attachment.
      let incident = light.shadowColorNode;
      const reflected = builder.context.reflectedLight;
      reflected.indirectDiffuse = diffuseSky;
      reflected.indirectSpecular = specularSky;
      if (light.light === landscape.sun || light.light === landscape.lowSun) {
        // Weather creates both headlights before the sun. Three processes
        // lights by creation ID, so the directional light is the last one.
        sunDiffuse.assign(reflected.directDiffuse);
        sunSpecular.assign(reflected.directSpecular);
        lamps.assign(sunDiffuse.add(sunSpecular));
        // A fully shadowed fragment receives no sun through the fog.
        // Test the actual incident light before the 24-step light path.
        // The camera path and the headlamps remain independent.
        incident = incident.toVar();
        if (!builder.context.clearAir) {
          const direct = float(1).toVar();
          If(landscape.weather.fog.greaterThan(0).and(incident.rgb.greaterThan(vec3(0)).any()), () => {
            direct.assign(sunDepth(positionWorld).negate().exp());
          });
          incident = incident.mul(direct);
        }
        if (builder.material.userData.snow) {
          const eye = viewToWorld.mul(vec4(positionViewDirection, 0)).xyz;
          const loose = attribute('snowCover', 'vec3').z.max(0).oneMinus();
          const glints = iceGlints(positionWorld.xz, normalWorld, sun, eye);
          // No amount of local snow occlusion can change a fully shaded pixel.
          // Keep the glint derivatives outside the divergent branch.
          const visibility = float(1).toVar();
          If(incident.rgb.greaterThan(vec3(0)).any(), () => {
            visibility.assign(snowVisibility(landscape.snow, positionWorld, sun, builder.renderer.backend.isWebGPUBackend));
          });
          incident = incident.mul(visibility);
          sunSpecular.addAssign(incident.mul(glints, loose));
        }
        const leaf = builder.material.leafCoverage;
        if (leaf) {
          // Add transmission after recording the lamps so the same solar
          // visibility and contact-shadow resolve apply to both leaf faces.
          const opposite = normalWorld.dot(sun).negate().max(0);
          const forward = viewToWorld.mul(vec4(positionViewDirection, 0)).xyz.dot(sun).negate().max(0);
          const scatter = forward.pow(5).mul(0.67).add(0.48);
          const filter = diffuseColor.rgb.clamp(0, 1).pow(1.16);
          sunDiffuse.addAssign(incident.mul(filter, leaf, opposite, scatter, 1/Math.PI));
        }
        reflected.directDiffuse = sunDiffuse;
        reflected.directSpecular = sunSpecular;
        const physical = builder.context.lightingModel;
        if (physical.clearcoat) {
          priorCoat.assign(physical.clearcoatSpecularDirect);
          coat.assign(priorCoat);
          physical.clearcoatSpecularDirect = coat;
          physical.clearcoatSpecularIndirect = coatSky;
        }
      }
      return incident;
    },
    traceReflection: (fallback, position, normal, direction, share) => Fn(() => {
      const local = position.sub(center).toVar();
      const edge = traceCoverage(local, landscape).mul(landscape.traceEnabled);
      const reflection = fallback.toVar();
      If(edge.greaterThan(0).and(share.greaterThan(0)), () => {
        const hit = waterQuery(local, normal, direction, 0.055, 80, method.equal(1)).toVar();
        // The water material applies its own Fresnel factor after this query.
        const eye = reflect(direction, normal).negate();
        const lens = rear.shade(local, normal, eye, vec3(0), vec3(1), 0.16);
        reflection.assign(fallback.mul(hit.a.mul(edge).oneMinus()).add(hit.rgb.add(lens).mul(edge)));
      });
      return reflection;
    })(),
  });
  const distant = terrainReflections(landscape, sunRGB, skyRGB, groundRGB, localAir);
  const finishHit = vehicleReflection({
    terminal, distant, toWorld: fromCar, scale: CAR_TRACE_SCALE, phase, radial,
    sun, sunlight: sunRGB, visible: secondarySun, sky: skyRGB, ground: groundRGB,
  });
  const glossy = chooseQuery(reflectionQuery(finishHit), glossyCones);
  const integrateGloss = glossyLobe(glossy, distant, method, radial, broadCones);
  const detail = detailQuery(base, pigment, depth, clip, projection, viewToWorld);
  const shift = uniform(new Vector2());
  // Filter the lighting left after removing the root-to-tip gradient.
  // Restore that gradient and the visible side at scene resolution.
  const bladeDetail = (face, alpha, meta, z, point) => {
    const detail = float(0).toVar();
    // Both the height and underside correction fade fully by 30 m.
    If(drivingCombined.and(face.z.lessThan(0)).and(alpha.lessThan(0)).and(z.greaterThan(-30))
      .and(meta.z.greaterThan(0)).and(meta.w.equal(0)), () => {
      const normal = point && decodeNormal(face.xy);
      const eye = point && viewToWorld.mul(vec4(point, 0)).xyz.normalize();
      const near = smoothstep(6, 16, z.negate()).oneMinus();
      detail.assign(bladeStops(alpha, normal, eye, near).mul(meta.z, smoothstep(18, 30, z.negate()).oneMinus()));
    });
    return detail;
  };

  const compute = (fullResolution, pixel, grid) => Fn(() => {
    // Select one actual G-buffer pixel per stratum. A filtered HDR
    // colour paired with another surface's packed material produces
    // large, square corrections around glints and silhouette edges.
    const size = base.size().xy.toVec2();
    const uv = grid ? pixel.div(grid).add(shift.div(grid)) : screenUV.add(shift.div(screenSize));
    const at = uv.mul(size).floor().add(0.5).div(size).toVar();
    const sampleBase = fullResolution ? base.sample(at).level(0) : base;
    const sampleMotion = fullResolution ? motion.sample(at).level(0) : motion;
    const sampleSurface = fullResolution ? surface.sample(at).level(0) : surface;
    const samplePigment = fullResolution ? pigment.sample(at).level(0) : pigment;
    const point = getViewPosition(at, depth.sample(at).level(0).r, projection);
    const sampleView = fullResolution ? point.mul(sampleMotion.w.lessThan(0)
      .select(sampleMotion.w.div(point.z), 1)).toVar() : view;
    const delta = vec3(0).toVar();
    const pos = viewToWorld.mul(vec4(sampleView, 1)).xyz.sub(center).toVar();
    const edge = traceCoverage(pos, landscape).mul(landscape.traceEnabled);
    If(edge.greaterThan(0).and(sampleMotion.z.abs().greaterThan(0.01)).and(sampleMotion.w.lessThan(0.5)).and(sampleSurface.w.greaterThan(-1)), () => {
      const n = decodeNormal(sampleSurface.xy).toVar();
      const eye = viewToWorld.mul(vec4(sampleView, 0)).xyz.normalize().toVar();
      const layered = sampleMotion.w.lessThan(0);
      const painted = drivingCombined.and(sampleMotion.z.lessThan(0)).and(layered.not());
      const response = unpackResponse(vec3(sampleSurface.zw, samplePigment.a.abs()));
      const contact = drivingCombined.and(sampleMotion.z.greaterThan(0));
      const foliage = contact.and(response.leaf);
      const tuft = foliage.and(samplePigment.a.lessThan(0));
      // A grazing blade can swap the eight front rays and two back
      // rays for its entire cell. Keep the larger set facing the sky.
      const blade = tuft.and(layered.not()).and(bladeLayer(response.layer));
      const up = n.y.lessThan(0).select(n.negate(), n);
      const facing = blade.select(up, traceFacing(n, eye, painted)).toVar();
      // Form a tangent frame without dividing by a near-zero component of the normal.
      const sign = facing.z.greaterThanEqual(0).select(float(1), float(-1));
      const a = sign.add(facing.z).reciprocal().negate();
      const tangent = vec3(sign.mul(facing.x.pow2(), a).add(1), sign.mul(facing.x, facing.y, a), sign.mul(facing.x).negate());
      const bitangent = facing.cross(tangent);
      const { paint, indirect } = unpackDiffuse(samplePigment.rgb, sampleBase.rgb, layered);
      const metal = response.metalness.greaterThan(0.5);
      const albedo = paint.mul(response.metalness.oneMinus()).toVar();
      const local = toCar.mul(vec4(pos, 1)).xyz.toVar();
      const gap = min.sub(local).max(local.sub(max)).max(0).length().toVar();
      // Two broad cones can both hit the chassis and remove all sky
      // behind the wheels. Add a separate stratum of short mesh rays.
      // Fade only the extra samples so the original directions stay fixed.
      const contactRays = 4;
      const chassis = contact.select(smoothstep(0.45, 1.8, gap).oneMinus()
        .mul(smoothstep(0.25, 0.65, facing.y)), float(0)).toVar();
      // Stones and reflector posts may have no compatible neighbors. Two
      // directions can both hit the ground, or the same fold of a rail.
      const snow = landscape.winter.greaterThan(0).and(response.layer.equal(SNOW_LAYER));
      const rail = contact.and(metal).and(layered.not()).and(response.layer.greaterThan(0)).toVar();
      const extra = contact.and(layered.not()).and(snow.or(response.layer.equal(SMALL_PROP_LAYER)).or(metal));
      // A broad upward cone can see the same flat ground that launched
      // it. Narrow dry, rough ground samples as the surface levels out.
      const ground = contact.and(layered.not()).and(response.leaf.not()).and(metal.not());
      const flat = smoothstep(0.55, 0.95, facing.y).mul(smoothstep(0.60, 0.70, response.roughness),
        landscape.weather.rain.oneMinus());
      // Leave more coverage on the shoulder where grass meets gravel.
      const dryWidth = response.layer.equal(PAVEMENT_LAYER).select(0.50, 0.55);
      const aperture = ground.select(mix(0.60, dryWidth, flat), 0.60).toVar();
      const crown = foliage.and(samplePigment.a.greaterThanEqual(0));
      const coneShare = crown.select(canopyConeShare(sun.y, eye.dot(sun), landscape.weather.rain), 0).toVar();
      // Against the daytime sky, one missed canopy opening can change
      // the light on a whole cluster. Keep the low-sun sequence intact.
      const highSun = sun.y.greaterThan(0.35).and(landscape.night.equal(0));
      // Fir cards use opaque shading. Two pavement-style directions
      // can both miss the gaps in a cluster of needles.
      const fir = ground.and(response.layer.equal(CONIFER_LAYER)).toVar();
      // A single sample can shade the entire width of a narrow rail.
      // Spend the extra directions only on the tagged beam and posts.
      const dense = tuft.or(crown.and(highSun)).or(fir).or(rail);
      const diffuseCount = dense.select(rail.select(int(6), int(8)),
        extra.or(foliage).select(int(4), rayCount)).toVar();
      // A ground ray near a tuft can hit any of several moving blades.
      // Add a pair of directions over the same range as the fine geometry
      // query. Fade the pair out before the chassis contact rays start.
      const terrain = ground.and(response.layer.equal(TERRAIN_LAYER));
      const cover = terrain.select(smoothstep(16, 27, sampleView.z.negate()).oneMinus()
        .mul(smoothstep(1.8, 2.35, gap)), 0);
      const detailLevel = chassis.max(cover).toVar();
      // Soil in the gaps between pressed blades has very few donors.
      // Spend the extra directions only inside the contact footprint.
      const extraCount = chassis.greaterThan(0).select(terrain.select(int(18), int(contactRays)), int(2)).toVar();
      const sampleCount = diffuseCount.add(detailLevel.greaterThan(0).select(extraCount, int(0))).toVar();
      const totalWeight = float(diffuseCount).add(detailLevel.mul(float(extraCount))).toVar();
      // Integrate a cosine-weighted hemisphere. A hit replaces the corresponding
      // part of the sky and hemisphere lights, including when the hit is black.
      const reflectedSky = vec3(0).toVar();
      const bounce = vec3(0).toVar(), open = vec3(0).toVar(), occluded = vec3(0).toVar();
      Loop({ start: int(0), end: sampleCount, type: 'int' }, ({ i }) => {
        const additional = i.greaterThanEqual(diffuseCount);
        const share = additional.select(detailLevel, float(1)).toVar();
        const r2 = additional.select(float(i.sub(diffuseCount)).add(radial).div(float(extraCount)),
          float(i).add(radial).div(float(diffuseCount))).toVar();
        const angle = float(i).mul(2.39996323).add(phase).toVar();
        const dir = facing.mul(r2.oneMinus().sqrt()).add(
          tangent.mul(angle.cos()).add(bitangent.mul(angle.sin())).mul(r2.sqrt())).normalize().toVar();
        const hit = vec4(0).toVar();
        // A broad cone alone misses nearby blockers. Using only mesh hits
        // treats the simplified crown as solid. Trace nearby geometry for
        // three of four grass directions and every other broadleaf ray.
        // The fir proxy is a solid cone. Limit it to one intermediate
        // direction so it cannot black out the interior of the tree.
        const nearLeaf = tuft.select(i.mod(4).greaterThan(0), crown.and(i.mod(2).equal(1)))
          .or(fir.and(i.equal(2)));
        If(method.equal(2).and(landscape.traceMotion.equal(0).or(additional.and(chassis.greaterThan(0))).or(metal).or(nearLeaf.and(coneShare.lessThan(1)))), () => {
          // Split the path: triangle detail for nearby contacts, filtered radiance further away.
          hit.assign(meshQuery(pos, facing, dir, 0, 5, false));
          If(hit.a.lessThan(0.001), () => {
            hit.assign(coneQuery(pos.add(dir.mul(2.5)), facing, dir, 0.60, 45.5, false));
          }).ElseIf(hit.a.lessThan(1), () => {
            // The near path already crossed the car. Gather only the
            // remaining scenery so a window never filters the cone twice.
            const behind = voxels.trace(pos.add(dir.mul(2.5)), dir, 0.60, 45.5, false);
            hit.addAssign(behind.mul(hit.a.oneMinus()));
          });
          // Blend estimates of the same direction. Changing the relative
          // weights of the four directions biases the hemisphere integral.
          If(coneShare.greaterThan(0).and(additional.not()), () => {
            const volume = coneQuery(pos, facing, dir, 0.60, 48, false);
            hit.assign(mix(hit, volume, coneShare));
          });
        }).Else(() => {
          hit.assign(query(pos, facing, dir, aperture, 48, broadCones));
        });
        if (fullResolution) {
          const fragment = detail(sampleView, dir, radial.add(float(i).mul(0.618034)).fract()).toVar();
          hit.assign(mix(hit, vec4(fragment.rgb, 1), fragment.a));
        }
        const hemi = mix(groundRGB, skyRGB, smoothstep(-0.25, 0.25, dir.y));
        const sky = landscape.skyProbe.sample(dir).mul(0.48).toVar();
        const ambient = hemi.add(sky);
        reflectedSky.addAssign(sky.mul(hit.a.oneMinus(), share));
        open.addAssign(ambient.mul(share));
        occluded.addAssign(ambient.mul(hit.a, share));
        bounce.addAssign(hit.rgb.mul(share));
      });
      // Weight the fraction of blocked sky per channel. Only the diffuse
      // environment term can be removed, even on glowing or directly lit paint.
      const blockedSky = occluded.div(open.max(0.00001)).min(1).toVar();
      // Contact rays contribute to every lobe that shares this hemisphere.
      // Normalize once so the rough reflection cannot gain energy as the
      // extra ground and contact samples fade in.
      const meanBounce = bounce.div(totalWeight).toVar();
      delta.addAssign(meanBounce.mul(albedo, 0.96));
      If(response.leaf, () => {
        // Integrate the reverse hemisphere separately. An occluding twig can
        // block the skylight behind a leaf while its camera side stays open.
        const through = vec3(0).toVar();
        const reverse = facing.negate().toVar();
        // A static cone misses the moving pool of light under grass.
        // In the transition band keep the original directions and blend
        // the two estimates, so no ring travels ahead of the car.
        const pool = tuft.select(headlightFootprint(local).mul(landscape.weather.beam), 0).toVar();
        const regular = pool.lessThan(1).select(rayCount, int(0)).toVar();
        const count = regular.add(pool.greaterThan(0).select(int(4), int(0))).toVar();
        Loop({ start: int(0), end: count, type: 'int' }, ({ i }) => {
          const extra = i.greaterThanEqual(regular);
          const index = extra.select(i.sub(regular), i);
          const samples = extra.select(int(4), rayCount);
          const weight = extra.select(pool, pool.oneMinus()).div(float(samples));
          const r2 = float(index).add(radial).div(float(samples)).toVar();
          const angle = float(index).mul(2.39996323).add(phase, Math.PI).toVar();
          const dir = reverse.mul(r2.oneMinus().sqrt()).add(
            tangent.mul(angle.cos()).add(bitangent.mul(angle.sin())).mul(r2.sqrt())).normalize().toVar();
          const hit = query(pos, reverse, dir, 0.6, 48, broadCones.and(extra.not())).toVar();
          const hemi = mix(groundRGB, skyRGB, smoothstep(-0.25, 0.25, dir.y));
          const ambient = hemi.add(landscape.skyProbe.sample(dir).mul(0.48));
          through.addAssign(hit.rgb.add(ambient.mul(hit.a.oneMinus())).mul(weight));
        });
        // Keep the sampled hemispheres fixed while exchanging their
        // reflected and transmitted weights on a back-facing blade.
        const transmission = albedo.pow(1.16).mul(0.42);
        const back = smoothstep(-0.16, 0.16, facing.dot(eye)).mul(pool);
        delta.addAssign(through.mul(transmission),
          through.sub(meanBounce).mul(albedo.mul(0.96).sub(transmission), back));
      });
      const direct = sampleBase.rgb.mul(response.sun).toVar();
      const shadowed = vec3(0).toVar();
      // Preserve the original solar visibility test on paint and cabin
      // glass. In motion only the vehicle pays for this surface ray.
      const tracedSun = landscape.traceMotion.equal(0).or(sampleMotion.z.lessThan(0));
      If(direct.dot(vec3(1)).greaterThan(0.00001).and(tracedSun), () => {
        const cover = landscape.treeShadowCoverage(pos.add(center)).toVar();
        const blocked = float(0).toVar();
        Loop({ start: int(0), end: diskCount, type: 'int' }, ({ i }) => {
          // The sun subtends about 0.53 degrees. Blocker separation sets the penumbra.
          const radius = solarOffset(float(i).add(radial.mul(diskCount.greaterThan(1))).div(float(diskCount)));
          const angle = float(i).mul(2.39996323).add(phase);
          const direction = sun.add(landscape.shadowRight.mul(angle.cos(), radius),
            landscape.shadowUp.mul(angle.sin(), radius)).normalize().toVar();
          const shadow = sunVisibilityQuery(pos, facing, direction, cover.greaterThan(0), method.equal(1)).toVar();
          If(cover.greaterThan(0).and(cover.lessThan(1)), () => {
            shadow.assign(mix(sunVisibilityQuery(pos, facing, direction, false, method.equal(1)), shadow, cover));
          });
          if (fullResolution) {
            const fine = detail(sampleView, direction, radial.add(float(i).mul(0.618034)).fract());
            shadow.assign(shadow.max(fine.a));
          }
          blocked.addAssign(shadow);
        });
        // Direct already includes the path's fog attenuation.
        shadowed.assign(direct.mul(blocked).div(float(diskCount)));
      });
      // Reuse the cosine integral for light redistributed between facets.
      // The hemisphere fill does not belong to the specular environment.
      const irradiance = meanBounce.add(reflectedSky.div(totalWeight)).toVar();
      const glass = sampleMotion.z.lessThan(0).and(layered);
      const fresnel = mix(vec3(0.04), paint, glass.select(0, response.metalness));
      // The broad lobe returns incident bounce in place of blocked sky.
      // Glass has a distinct transmission path and carries no such probe.
      const broad = broadWeight(response.roughness, response.leaf.or(layered));
      delta.addAssign(meanBounce.mul(fresnel, broad));
      const visibility = layered.select(response.opacity, 1).toVar();
      const glossLayer = visibility.toVar();
      If(glass, () => {
        const c = facing.dot(eye.negate()).clamp(0, 1);
        const pane = paneOptics(c, response.opacity).toVar();
        visibility.assign(pane.z);
        glossLayer.assign(paneGloss(c, pane.x).mul(paneSkyShare(c).oneMinus()));
      });
      const coating = layered.select(0, response.coat).toVar();
      const v = eye.negate();
      const wetRoad = contact.and(layered.not()).and(landscape.weather.rain.greaterThan(0))
        .and(response.layer.equal(PAVEMENT_LAYER));
      // A single sky hit replacing a dark reflection can flash across
      // a fold. Sample the glossy lobe more densely on the rail.
      const reflective = contact.and(metal).or(drivingCombined.and(glass));
      const glossySamples = painted.select(int(2),
        reflective.select(rail.select(int(12), int(6)), glossCount));
      const top = vec3(0).toVar();
      const transmission = float(1).toVar();
      If(coating.greaterThan(0), () => {
        const dotVH = facing.dot(v).clamp(0, 1);
        const f = F_Schlick({ f0: vec3(0.04), f90: float(1), dotVH });
        transmission.assign(f.x.mul(coating).oneMinus());
        const glossy = integrateGloss(pos, facing, v, tangent, bitangent, response.coatRoughness, vec3(0.04), phase, irradiance, glossySamples);
        top.assign(glossy.mul(coating));
      });
      const specular = vec3(0).toVar();
      If(response.roughness.lessThan(0.82), () => {
        const glossy = integrateGloss(pos, facing, v, tangent, bitangent, response.roughness, fresnel, phase.add(1.618034), irradiance, glossySamples, wetRoad);
        const lip = rail.select(railSkyShare(n.y, response.layer), 0);
        specular.assign(glossy.mul(glossWeight(response.roughness), glossLayer, lip.oneMinus()));
      });
      // Apply the same share to incoming bounce and displaced skylight.
      // Preserve directional lights, rear lamps and sharp reflections.
      const confidence = groundSkyShare({
        sunY: sun.y, rain: landscape.weather.rain, moving: landscape.traceMotion,
        up: facing.y, roughness: response.roughness, albedo, gap,
        excluded: response.leaf.or(sampleMotion.z.lessThan(0)).or(layered),
      }).oneMinus().toVar();
      delta.mulAssign(confidence);
      delta.addAssign(rear.shade(pos, facing, v, albedo, fresnel, response.roughness));
      // Cancel just the unshadowed term from these same lens strata. Keep
      // diffuse bounce, lens shadowing and the fog on each visibility ray.
      If(wetRoad, () => {
        delta.subAssign(rearHighlight(pos, facing, v, response.roughness, false));
      });
      // Rounding a fully occluded surface must never erase independent
      // glossy paths or double-subtract the part shadowed by the sun.
      const attenuation = visibility.mul(transmission, sampleMotion.z.abs()).toVar();
      const fold = contact.and(metal).and(layered.not()).select(railOcclusion(response.layer), 0).toVar();
      const lost = remainingSkyLoss(indirect, blockedSky.mul(confidence), fold, edge);
      const removed = lost.mul(layered.select(attenuation, 1)).min(sampleBase.rgb.sub(shadowed).max(0));
      const glossScale = sampleMotion.z.lessThan(0).select(localGloss, 1)
        .mul(painted.select(bodySkyShare(response.roughness, n.dot(v)).oneMinus(), 1));
      delta.assign(delta.mul(attenuation).sub(removed).add(
        specular.mul(transmission).add(top).mul(sampleMotion.z.abs(), glossScale)).sub(shadowed).mul(edge));
    });
    if (fullResolution) {
      const air = traceAir(landscape, sampleView, viewToWorld, sunRGB, sunOcclusion, phase, beamQuery, skyRGB, voxels.trace, sunDepth, rear, fromCar, airSteps, pixel).toVar();
      const lit = sampleBase.rgb.add(delta).mul(air.a).add(air.rgb).clamp(0, 65504).toVar();
      const relative = lightingStops(sampleBase.rgb, lit, landscape.traceMotion)
        .sub(bladeDetail(sampleSurface, samplePigment.a, sampleMotion, sampleView.z));
      return reconstruct.greaterThan(0).select(vec4(relative, sampleView.z), vec4(lit, 1));
    }
    // Upsample the relative change in lighting. A bright leaf must not dye an adjacent dark pixel.
    return vec4(delta.div(sampleBase.rgb.add(0.035)).clamp(-1, 3), sampleView.z);
  })();
  const half = makeTracePass(compute(false), 0.5);
  const light = half.output;
  // Reject half-resolution samples on the opposite side of a depth edge.
  const correction = Fn(() => {
    const sum = vec3(0).toVar(), weight = float(0).toVar();
    const size = light.size().xy.toVec2();
    const pixel = screenUV.mul(size).sub(0.5), f = pixel.fract();
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const tap = light.load(pixel.floor().add(vec2(x, y)).clamp(0, size.sub(1)).toIVec2()).toVar();
      const w = (x ? f.x : f.x.oneMinus()).mul(y ? f.y : f.y.oneMinus())
        .div(tap.w.sub(view.z).abs().mul(12).add(1));
      sum.addAssign(tap.rgb.mul(w)); weight.addAssign(w);
    }
    return sum.div(weight.max(0.001));
  });
  const shaded = base.rgb.add(correction().mul(base.rgb.add(0.035))).max(0);
  const exposure = makeExposure(renderer, base, landscape.night);
  // Night views can be dominated by foreground scatter absent from the
  // opaque pass. Meter that same lit image after all trace bands finish.
  // Group leaf and metallic surfaces, which trace extra directions.
  // This read chooses execution order only. Each sample still looks up
  // its original surface and writes to its own pixel in the ray grid.
  const faces = temporal && texture(beauty.getTexture('surface'));
  const groupFirst = (cell, grid) => {
    const pixel = vec2(cell).add(0.5).div(grid).mul(vec2(faces.size())).toIVec2();
    const face = faces.load(pixel).toVar();
    return face.z.lessThan(0).or(face.w.greaterThanEqual(1));
  };
  const full = temporal ? makeTracePass(compute(true), 1, (pixel, grid) => compute(true, pixel, grid), groupFirst) : null;
  // Use the same vehicle bounds at both resolutions, including in
  // freecam. A screen-space radius would move with the camera.
  const viewToCar = uniform(new Matrix4());
  const chassisProximity = (point, coarse = false) => {
    const local = viewToCar.mul(vec4(point, 1)).xyz;
    const gap = min.sub(local).max(local.sub(max)).max(0).length();
    // The four-cell kernel reaches beyond the pressed blades, so
    // protect the transitions on both sides of the shadow as well.
    return coarse ? smoothstep(1.25, 2.6, gap).oneMinus() : smoothstep(0.04, 0.55, gap).oneMinus();
  };
  const contactAt = (uv, z, coarse) => {
    const ray = getViewPosition(uv, float(0.5), projection).toVar();
    return chassisProximity(ray.mul(z.div(ray.z)), coarse);
  };
  // À-trous filtering on the ray grid. The final, four-cell pass only
  // smooths the residual lighting on moving ground cutouts.
  const soilContact = (uv, z) => terrainLayer(pigment.sample(uv).level(0).a).select(
    contactAt(uv, z).mul(landscape.night.oneMinus(), smoothstep(10, 14, z.negate()).oneMinus()), 0);
  const near = full && rtt(filterLightingStops(full.output, surface, motion, drivingCombined, null, 1, null, soilContact),
    null, null, { depthBuffer: false });
  const wide = full && rtt(filterLightingStops(near, surface, motion, drivingCombined, pigment, 2, null, contactAt),
    null, null, { depthBuffer: false });
  const grass = full && grassHistory(renderer, projection);
  const filtered = full && rtt(filterLightingStops(wide, surface, motion, drivingCombined, pigment, 4, grass, contactAt),
    null, null, { depthBuffer: false });
  // A ray sample belongs to one surface. Resolve depth and normal edges
  // from the current camera before accumulating with motion vectors.
  const guide = full && rtt(raySurfaceGuide(surface, motion, shift, filtered), null, null, {
    depthBuffer: false, format: RGBAIntegerFormat, type: UnsignedIntType, minFilter: NearestFilter, magFilter: NearestFilter,
  });
  const masks = full && rtt(lightingSupport(guide, drivingCombined), 1, 1, {
    depthBuffer: false, type: FloatType, minFilter: NearestFilter, magFilter: NearestFilter,
  });
  const resolved = full && rtt(Fn(() => {
    const result = vec3(0).toVar(), ground = float(0).toVar();
    If(reconstruct.greaterThan(0), () => {
      const cutout = pigment.a.lessThan(0), terrain = terrainLayer(pigment.a);
      const stops = resolveLightingStops(filtered, surface, motion, shift, view.z,
        drivingCombined, landscape.weather, cutout, terrain, chassisProximity(view), guide, masks);
      // Carry ground coverage to the detail pass in the spare alpha channel.
      // Only rough soil and grass need the close-range filter. Protect paint,
      // road markings, rain, transparent layers and metallic rail folds.
      const turf = cutout.and(surface.z.lessThan(0));
      const soil = terrain.and(surface.z.greaterThanEqual(3));
      ground.assign(drivingCombined.and(turf.or(soil)).and(motion.z.greaterThan(0)).and(motion.w.equal(0))
        .and(surface.w.greaterThan(0)).and(surface.w.lessThan(1)).select(1, 0));
      const estimate = stops.add(bladeDetail(surface, pigment.a, motion, view.z, view)).toVar();
      const daylightPetals = smoothstep(0.23, 0.39, sun.y)
        .mul(landscape.night.oneMinus(), landscape.weather.rain.oneMinus(), landscape.weather.fog.oneMinus());
      // Flattened blades darken in the material already. A sparse
      // occluder can darken the whole tuft again. Only relax negative
      // exposure on the actual track, preserving contact at the tires.
      If(turf.and(drivingCombined).and(motion.w.equal(0)).and(motion.z.greaterThan(0))
        .and(landscape.night.lessThan(1)).and(view.z.greaterThan(-14))
        .and(landscape.tracks.active.greaterThan(0).or(daylightPetals.greaterThan(0))), () => {
        const position = viewToWorld.mul(vec4(view, 1));
        const pressure = landscape.tracks.plantPressure(position.xz);
        const blade = bladeLayer(unpackResponse(vec3(surface.zw, pigment.a.abs())).layer);
        const mean = stops.dot(vec3(0.2126, 0.7152, 0.0722)).toVar();
        const contact = chassisProximity(view).toVar();
        const fade = smoothstep(10, 14, view.z.negate()).oneMinus();
        const weight = pressure.mul(motion.z, landscape.night.oneMinus(), fade).toVar();
        const gain = mean.negate().mul(0.30).clamp(0, 0.27);
        estimate.addAssign(gain.mul(weight, blade.select(1, 1.4), contact.oneMinus()));
        If(blade.not().and(weight.greaterThan(0)), () => {
          estimate.addAssign(pressedFlowerCorrection(stops, mean, pigment.rgb, contact).mul(weight));
        });
        If(blade.not().and(daylightPetals.greaterThan(0)), () => {
          const sky = landscape.canopy.ambientAt(position.xz).mul(motion.z, daylightPetals, fade);
          const { paint } = unpackDiffuse(pigment.rgb, base.rgb, bool(false));
          estimate.assign(petalLighting(estimate, paint, sky, contact, pressure));
        });
      });
      result.assign(applyLightingStops(base.rgb, estimate, landscape.traceMotion));
      const leaf = treeReceiver(surface, pigment.a, motion, BROADLEAF_LAYER).toVar();
      const fir = treeReceiver(surface, pigment.a, motion, CONIFER_LAYER);
      const bark = treeReceiver(surface, pigment.a, motion, BARK_LAYER).toVar();
      If(drivingCombined.and(fir.or(leaf).or(bark)), () => {
        const point = viewToWorld.mul(vec4(view, 1)).xyz.sub(center).toVar();
        const normal = decodeNormal(surface.xy).toVar();
        const { paint, indirect } = unpackDiffuse(pigment.rgb, base.rgb, bool(false));
        const eye = viewToWorld.mul(vec4(view, 0)).xyz.normalize();
        const light = treeIndirect(point, normal, eye, paint, indirect, motion.z, groundRGB, skyRGB, voxels.crownCone, leaf)
          .mul(traceCoverage(point, landscape), landscape.traceEnabled);
        const occlusion = (local, n, direction) => voxels.crownCone(local, direction).a;
        const air = traceAir(landscape, view, viewToWorld, sunRGB, occlusion, phase, beamQuery, skyRGB,
          voxels.crownCone, sunDepth, rear, fromCar, int(4)).context({ treeAir: true }).toVar();
        result.assign(base.rgb.add(light).mul(air.a).add(air.rgb).clamp(0, 65504));
      });
      // The bark prior starts at four metres. Closer pixels keep the traced value.
      If(drivingCombined.and(bark).and(view.z.lessThan(-4)), () => {
        const position = viewToWorld.mul(vec4(view, 1)).xyz;
        const sky = landscape.canopy.ambientAt(position.xz);
        const { paint, indirect } = unpackDiffuse(pigment.rgb, base.rgb, bool(false));
        // The canopy map follows the world independently of the local
        // ray volume. Fade with view depth to avoid jumps at cache swaps.
        const depth = view.z.negate();
        const coverage = viewCoverage(depth, 0).mul(landscape.traceEnabled);
        const normal = decodeNormal(surface.xy);
        result.assign(barkLighting(base.rgb, result, indirect, normal.y, sky, depth, coverage));
        // The static field misses the headlight pool. Reuse live beam
        // hits only for nearby night bark, preserving the dusk palette.
        const local = viewToCar.mul(vec4(view, 1)).xyz;
        const pool = headlightFootprint(local).mul(landscape.night, coverage);
        If(pool.greaterThan(0), () => {
          result.addAssign(beams.reflected(position, normal).mul(paint, pool, motion.z));
        });
      });
    }).Else(() => {
      result.assign(full.output.level(0).rgb);
    });
    // Negative values encode fir coverage. Preserve the positive ground mask.
    return vec4(result, base.a.lessThan(-0.5).and(motion.w.equal(0)).select(base.a, ground));
  })(), null, null, { depthBuffer: false, generateMipmaps: true, minFilter: LinearMipmapLinearFilter });
  const filmExposure = full ? makeExposure(renderer, mix(base.rgb, resolved.rgb, landscape.night.max(landscape.weather.fog)), landscape.night) : null;
  const finalColor = fxaa(vec4(cameraResponse(shaded, exposure.gain, landscape.night), 1));
  const main = new RenderPipeline(renderer, finalColor);
  let powder, cinematic, generator, lakeVehicle, lakeSeason;
  let shrubReady = false, grassReady = false, flowersReady = false;
  let sampleIndex = 0;
  const background = temporal ? distantShading(renderer, scene, camera, landscape, true) : null;
  const atmosphere = beauty.contextNode;
  // A shower still attenuates reflections even when the fog marches
  // are off. Specialize the water shader only for the active weather.
  const clearAir = dryWeather => {
    const data = { ...atmosphere.getFlowContextData(), clearAir: true, dryWeather };
    return { night: context(data), day: context({ ...data, headlightsOff: true }) };
  };
  const dryAir = temporal ? clearAir(true) : null;
  const rainAir = temporal ? clearAir(false) : null;
  const horizonContext = temporal ? context({ ...atmosphere.getFlowContextData(), distantTerrain: true }) : null;
  const draw = async (useCinematic, reset, generate, upscaling, vehicle) => {
    if (reset) sampleIndex = 0;
    // Omit the camera, sunlight and headlight fog marches from clear
    // WebGPU scene shaders. PassNode caches its merged context by version.
    const dry = !landscape.weather.fog.value && !landscape.weather.rain.value;
    const clear = dry ? dryAir : rainAir;
    const air = !clear || landscape.weather.fog.value ? atmosphere
      : landscape.weather.beam.value ? clear.night : clear.day;
    if (beauty.contextNode !== air) {
      beauty.contextNode = air;
      beauty.needsUpdate = true;
    }
    filmMist.value = Number(useCinematic && temporal && landscape.traceEnabled.value);
    rayCount.value = driving ? 2 : useCinematic ? 12 : 4;
    airSteps.value = driving ? 6 : 32;
    diskCount.value = useCinematic && !driving ? 5 : 1;
    glossCount.value = driving ? 1 : useCinematic ? 6 : 2;
    // Shift radial strata independently of the golden-angle rotation to
    // reach the spaces between sample rings in still views.
    // One glossy ray with a shared rotating phase makes the entire car
    // change colour at once. Keep the motion quadrature coherent in
    // the surface frame. Paused accumulation still explores all strata.
    radial.value = useCinematic && !driving ? (0.5 + sampleIndex * Math.SQRT2) % 1 : 0.5;
    phase.value = useCinematic && !driving ? (sampleIndex * 2.39996323) % (2 * Math.PI) : 0;
    if (useCinematic) sampleIndex++;
    if (useCinematic && temporal) {
      if (!cinematic) {
        cinematic = cinematicFinish(renderer, camera, landscape, beauty, resolved.rgb, motion, { source: resolved, exposure: filmExposure.gain });
      }
      if (reset) cinematic.resetHistory();
      cinematic.setScale(sceneScale, driving ? upscaling : 'taau', inputBudget.reduced);
      resolved.setResolutionScale(sceneScale);
      near.setResolutionScale(lightingScale);
      wide.setResolutionScale(lightingScale);
      filtered.setResolutionScale(lightingScale);
      guide.setResolutionScale(lightingScale);
      reconstruct.value = Number(lightingScale < 1);
      if (reconstruct.value && !driving) traceOffset(sampleIndex - 1, shift.value);
      else shift.value.set(0, 0);
      cinematic.setProjection(viewScale, driving);
    }
    // Combined rays diverge more with headlamps. Sort a wider tile there,
    // retaining the smaller ungrouped path for the other lighting modes.
    const groupWidth = method.value === 2 ? (landscape.weather.beam.value ? 16 : 8) : 0;
    // The first understory draw can stall Metal for hundreds of milliseconds
    // at a chunk crossing. Submit one active batch on the start screen even
    // if it's behind the camera. The GPU still clips offscreen triangles.
    const warm = !driving && temporal && useCinematic;
    const warmLeaves = warm && landscape.season === 'autumn';
    const flight = warmLeaves ? landscape.seasonalGround.warmFlight(camera) : null;
    const litter = warmLeaves ? landscape.seasonalGround.warmLitter() : null;
    const shrub = !shrubReady && warm
      ? [...landscape.chunks.values()].find(({ shrubs: s }) => s?.visible && s.count && s.instanceColor)?.shrubs
      : null;
    // Starting immediately can supersede the preview before its first draw.
    const needGrass = !grassReady || (!flowersReady && landscape.meadow.showFlowers);
    const clearGrass = needGrass && temporal && useCinematic && !landscape.winter.value
      ? landscape.meadow.warmGrass(camera) : null;
    const clearCrowns = temporal && useCinematic ? background.warmCrowns() : null;
    let clearLake, clearReturn, clearLitter;
    let rendered = false;
    const culling = shrub?.frustumCulled;
    if (shrub) shrub.frustumCulled = false;
    try {
      if (warm && (lakeVehicle !== vehicle.id || lakeSeason !== landscape.season)) {
        clearLake = warmLake(scene, camera, landscape, vehicle);
      }
      // Use the exact view offset applied to this frame and its lake mirror.
      landscape.updateTreeShadows(camera);
      projection.value.copy(camera.projectionMatrixInverse);
      clip.value.copy(camera.projectionMatrix);
      if (driving && filmMist.value && landscape.weather.fog.value) renderer.compute(columns.build);
      if (driving && landscape.traceEnabled.value && landscape.weather.beam.value) renderer.compute(beams.build);
      if (driving) background.begin(Math.floor(renderer.domElement.width * viewScale),
        Math.floor(renderer.domElement.height * viewScale), climateKey() + '/' + landscape.haze.value, horizonContext);
      // A cached preview can still have cold shaders for the four scene
      // attachments. Compile them together on the first traced preview.
      // Input or a finished bake can supersede that preview.
      const prepare = precompile && warm;
      precompile = false;
      if (prepare) {
        full.prepare(renderer, groupWidth, dry);
        await beauty.compileAsync(renderer);
        if (invalidated()) return false;
      }
      if (driving && landscape.season === 'autumn') clearLitter = landscape.seasonalGround.warmReturn();
      if (driving && !landscape.winter.value) clearReturn = landscape.meadow.warmReturn();
      beauty.updateBefore({ renderer });
      rendered = true;
      if (shrub) shrubReady = true;
      if (clearGrass) {
        grassReady = true;
        flowersReady ||= landscape.meadow.showFlowers;
      }
      if (clearLake) {
        lakeVehicle = vehicle.id;
        lakeSeason = landscape.season;
      }
    } finally {
      clearLitter?.(rendered);
      clearReturn?.();
      clearLake?.();
      clearGrass?.();
      clearCrowns?.(rendered);
      litter?.removeFromParent();
      if (flight) flight.count = 0;
      if (shrub) shrub.frustumCulled = culling;
      if (driving) background.end();
      if (useCinematic && temporal) {
        camera.clearViewOffset();
        velocity.setProjectionMatrix(null);
      }
    }
    if (useCinematic && temporal) {
      if (!await full.render(renderer, invalidated, lightingScale, reconstruct.value === 0, driving, groupWidth, dry)) return false;
      const reuse = driving && method.value === 2 && reconstruct.value;
      // Only moving Combined frames run the wider search. Use the exact
      // ray target dimensions, including the last partial workgroup.
      const { width, height } = full.output.value.image;
      masks.setSize(reuse ? width : 1, reuse ? height : 1);
      if (reuse) grass.prepare(full.output.value.image, camera, reset);
      else grass.invalidate();
      if (generate && driving) {
        generator ??= makeFrameGenerator(renderer, beauty.getTexture('velocity'));
        if (reset) generator.reset();
        generator.capture(() => cinematic.render());
      } else cinematic.render();
      if (reuse) grass.remember(filtered, camera, clip.value);
      return true;
    }
    if (!await half.render(renderer, invalidated)) return false;
    if (landscape.seasonalGround.puffs.count) {
      powder ??= powderPipeline(renderer, camera, beauty, finalColor, landscape, exposure.gain);
      powder.render();
    } else main.render();
    return true;
  };

  const snapped = new Vector3(), inverse = new Matrix4(), translate = new Matrix4();
  let bakedClimate, key = '', pending = null, bakedCar, carLight, entries = [], version = -1;
  let detailedStones = [], lastReturnJob = -Infinity;
  let worker, completed, spareTriangles, vehicleState, buildSeconds = 0, lastTime, cloudTime = -Infinity;
  const aim = new Vector3(), lastEye = new Vector3(), speed = new Vector3(), step = new Vector3();
  // One queued car solve must never hold up the terrain forecast.
  let vehicleWorker, vehicleJob, vehicleKey;
  try {
    vehicleWorker = new Worker(new URL('./trace-worker.js', import.meta.url), { type: 'module' });
    vehicleWorker.onmessage = ({ data }) => { vehicleJob.result = data.vehicle; };
    vehicleWorker.onerror = () => {
      vehicleWorker.terminate();
      vehicleWorker = vehicleJob = null;
      requestFrame();
    };
  } catch { vehicleWorker = null; }

  function startWorker() {
    try {
      worker = new Worker(new URL('./trace-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }) => {
        // A frame can span several submissions. Swap both light caches and
        // the origin together at the start of the next frame.
        completed = data;
        spareTriangles = data.spareTriangles;
        pending.ready = performance.now();
        // Full stationary solves have a different cost. Never use their
        // latency to predict a moving cache hundreds of metres ahead.
        if (pending.moving && !pending.recovery) buildSeconds = motionBakeSeconds(buildSeconds, (pending.ready - pending.start) / 1000);
        requestFrame();
      };
      worker.onerror = () => {
        worker.terminate(); worker = null; pending = null; key = '';
        requestFrame();
      };
    } catch { worker = null; } // Synchronous fallback.
  }
  startWorker();

  function climateKey() {
    return [landscape.season, landscape.timeOfDay, landscape.cozy.value,
      landscape.weather.rain.value, landscape.weather.fog.value].join('/');
  }
  async function update(model) {
    if (landscape.winter.value) landscape.snow.updateShadowHeights();
    const climate = climateKey();
    const now = performance.now(), dt = (now - lastTime) / 1000;
    if (worker && pending && !completed && (pending.climate !== climate || (driving && !pending.moving))) {
      // A paused solve may take longer than the entire traversal of
      // the light volume. Don't let it block a resume or climate change.
      worker.onmessage = worker.onerror = null;
      worker.terminate();
      pending = null;
      key = '';
      startWorker();
    }
    if (completed) {
      // A speculative road bake must never replace the lighting at the
      // shore, even if a free camera flies over the predicted origin.
      const usable = pending.recovery
        ? pending.returned && driving && now - pending.start < 500 &&
          camera.position.distanceToSquared(pending.origin) < 32 ** 2
        : bakedClimate !== climate || acceptTraceCenter(camera.position, center.value, pending.origin);
      // A forecast may arrive early. Keep it staged while approaching,
      // but release the worker immediately on a stop, reversal or new climate.
      const approaching = camera.position.distanceToSquared(pending.origin) < lastEye.distanceToSquared(pending.origin);
      const hold = pending.climate === climate && !usable && (pending.recovery
        ? driving && !pending.returned && now - pending.start < 380
        : approaching && now - pending.ready < 2200);
      if (pending.climate === climate && usable) {
        const data = completed;
        mesh.upload(data.mesh, data.materials, data.rangeOffset);
        voxels.upload(data.voxels, data.solids, data.ceiling, data.projection);
        center.value.copy(pending.origin);
        bakedClimate = pending.climate;
        // Recheck geometry, sky and cloud light from the actual road pose.
        if (pending.recovery) key = '';
      } else if (!hold) {
        key = '';
      }
      if (!hold) completed = pending = null;
    }
    camera.updateMatrixWorld();
    // Measure ground covered per second of real time. At low frame
    // rates the drive advances less than the nominal vehicle speed.
    // Bound the weight of a single GPU stall in the speed estimate.
    step.subVectors(camera.position, lastEye);
    if (dt > 0 && step.lengthSq() > 1e-8 && step.lengthSq() < 24 ** 2) {
      speed.lerp(step.divideScalar(dt), 1 - Math.exp(-Math.min(dt, 0.12) * 5));
    } else speed.setScalar(0);
    lastTime = now;
    lastEye.copy(camera.position);
    const anchor = driving && method.value === 2 && bakedClimate === climate ? center.value : null;
    predictTraceCenter(camera.position, camera.getWorldDirection(aim), speed, driving ? buildSeconds : 0,
      snapped, landscape.world, driving ? MOVING_TRACE_STEP : 24, anchor);
    // A varying bake estimate can otherwise move the origin backward
    // one cell and forward again while the driver travels straight.
    if (driving && bakedClimate === climate && speed.lengthSq() > 1 &&
        step.subVectors(center.value, camera.position).dot(speed) > 0 &&
        step.subVectors(snapped, center.value).dot(speed) < 0 &&
        center.value.distanceToSquared(camera.position) < 32 ** 2) snapped.copy(center.value);
    // Use only an idle worker between ordinary forecasts. Limit retries
    // if a driver stays in water or turns back towards the bank.
    const recovery = !!(anchor && worker && !pending && snapped.equals(anchor) &&
      now - lastReturnJob > 1200 && speed.lengthSq() > 1 &&
      predictWaterReturn(model.root.position, camera.position, landscape.world, anchor, MOVING_TRACE_STEP, snapped));
    if (recovery) lastReturnJob = now;
    const next = [snapped.x, snapped.y, snapped.z, landscape.low, driving, climate].join('/');
    // The visible stone batches can change at a chunk crossing before the
    // stationary cache origin changes. Compare against the recorded flags,
    // since the streaming system mutates its existing mesh instances.
    const refresh = key !== next || landscape.clouds.clock.value - cloudTime >= 6 ||
      (!driving && entries.some((entry, i) => entry.nearStones?.visible !== detailedStones[i]));
    if (!pending && (refresh || version !== landscape.terrainRevision)) {
      const nearby = nearbyTraceChunks(landscape, snapped);
      const changed = refresh || entries.length !== nearby.length || nearby.some((v, i) => v !== entries[i]);
      if (changed) {
        cloudTime = landscape.clouds.clock.value;
        const probe = landscape.skyProbe.distribution(renderer);
        if (worker && driving && bakedClimate === climate) {
          const job = { origin: snapped.clone(), climate, start: now, moving: true, recovery };
          const low = landscape.low;
          pending = job;
          const stale = () => pending !== job || climateKey() !== climate || low !== landscape.low;
          // Claim the storage before yielding. A cancelled job can still
          // be winding down when the next extraction starts.
          const extract = collectTraceScene(landscape, job.origin, nearby, stale, true, spareTriangles);
          spareTriangles = undefined;
          const discard = () => {
            if (pending !== job) return;
            pending = null;
            key = '';
            requestFrame();
          };
          Promise.all([extract, probe]).then(([data, sky]) => {
            if (!data || stale()) return discard();
            data.light.probe = sky;
            worker.postMessage(data, [data.triangles.buffer]);
          }).catch(error => {
            console.warn('Lighting update interrupted', error);
            discard();
          });
        } else if (worker) {
          const data = buildTraceScene(landscape, snapped, nearby, driving);
          data.light.probe = await probe;
          pending = { origin: snapped.clone(), climate, start: now, moving: driving };
          worker.postMessage(data, [data.triangles.buffer]);
        } else {
          const data = buildTraceScene(landscape, snapped, nearby, driving);
          data.light.probe = await probe;
          const result = bakeTraceScene(data);
          mesh.upload(result.mesh, result.materials, result.rangeOffset); voxels.upload(result.voxels, result.solids, result.ceiling, result.projection);
          center.value.copy(snapped); bakedClimate = climate;
        }
      }
      detailedStones = nearby.map(entry => entry.nearStones?.visible);
      key = next; entries = nearby; version = landscape.terrainRevision;
    }
    landscape.traceEnabled.value = Number(bakedClimate === climate);
    followTraceBounds(landscape.traceMin.value, landscape.traceMax.value, center.value,
      pending && !pending.recovery ? pending.origin : center.value, camera.position, dt, driving);
    const power = landscape.sun.intensity * (1 - landscape.weather.rain.value) / Math.PI;
    skyRGB.value.copy(landscape.skyLight.color).multiplyScalar(landscape.skyLight.intensity / Math.PI);
    groundRGB.value.copy(landscape.skyLight.groundColor).multiplyScalar(landscape.skyLight.intensity / Math.PI);
    sunRGB.value.copy(landscape.sun.color).multiplyScalar(power);
    // The reflection cube only needs the terrain, sky and light uniforms.
    // Capture it while the first local bake runs. Otherwise a quick start
    // can compile both horizon shaders and draw six faces mid-drive.
    if (landscape.traceEnabled.value || (temporal && !driving && !bakedClimate)) {
      distant.update(renderer, camera.position, climate, driving, model.root.position);
    }
    lensHeight.value = model.lensCenter.y;
    plate.value.copy(model.plate);
    rearMount.value.copy(model.rearMount);
    rearPower.value = model.rearPower;
    const { rotation } = model.root;
    // Rigid motion is continuous. Refresh the lighting and wheel pose on substantial
    // turns and suspension changes. The lens emission stays live every frame.
    const pose = [power > 0 ? Math.round(rotation.y * 8) : 0,
      ...model.tires.flatMap(({ pivot }) => [Math.round(pivot.rotation.y * 8), Math.round(pivot.position.y * 12)])].join('/');
    const headlamps = model !== bakedCar ? { height: model.lensCenter.y, faces: [] } : null;
    if (vehicleJob?.result) {
      if (driving && vehicleJob.model === model && vehicleJob.climate === climate && !vehicleJob.cancelled) {
        const data = vehicleJob.result;
        min.value.copy(data.min); max.value.copy(data.max);
        carMesh.upload(data.mesh, data.materials);
        carVoxels.upload(data.voxels);
        vehicleState = vehicleJob.pose;
      }
      vehicleJob = null;
    }
    const light = {
      plate: landscape.weather.beam.value ? model.plate : null,
      direction: sun.value, sun: sunRGB.value, sky: skyRGB.value, ground: groundRGB.value,
    };
    if (driving && vehicleWorker && model === bakedCar && carLight === climate) {
      // Keep just one pose in flight. Changes during the bake coalesce
      // into the next snapshot, keeping the vehicle queue bounded.
      if (pose !== vehicleState && !vehicleJob) {
        const vehicle = captureVehicle(model.root, light, vehicleKey);
        vehicleWorker.postMessage({ vehicle });
        vehicleKey = vehicle.key;
        vehicleJob = { model, climate, pose };
      }
    } else if (model !== bakedCar || carLight !== climate || pose !== vehicleState) {
      if (vehicleJob) vehicleJob.cancelled = true;
      const lenses = [], panes = [], direct = [], finish = [];
      const triangles = vehicleTraceTriangles(model.root, { ...light, direct, finish, unitRear: true }, lenses, panes, headlamps);
      rear.update(lenses);
      min.value.set(Infinity, Infinity, Infinity); max.value.set(-Infinity, -Infinity, -Infinity);
      const vertex = new Vector3();
      for (let i = 0; i < triangles.length; i += 12) {
        for (let j = i; j < i+9; j += 3) {
          vertex.fromArray(triangles, j).divideScalar(CAR_TRACE_SCALE);
          min.value.min(vertex); max.value.max(vertex);
        }
      }
      carMesh.updateVehicle(triangles, panes, direct, finish); carVoxels.update(triangles, undefined, panes);
      bakedCar = model; carLight = climate; vehicleState = pose;
    }
    model.root.updateMatrixWorld();
    rear.intensity(model.brakeIntensity);
    rear.interleave(driving ? sampleIndex : null);
    front.update(model, headlamps?.faces, driving ? sampleIndex : null);
    inverse.copy(model.root.matrixWorld).invert();
    viewToCar.value.multiplyMatrices(inverse, camera.matrixWorld);
    toCar.value.multiplyMatrices(inverse, translate.makeTranslation(center.value.x, center.value.y, center.value.z));
    fromCar.value.copy(toCar.value).invert();
  }
  const inputBudget = new DrivingInputBudget();
  let previousMode, submitted, oldest;
  // Keep two submissions in flight. Interactive driving can retire
  // the oldest before reading controls. Other modes drain it at render.
  function takeFrameSlot() {
    const slot = oldest;
    oldest = undefined;
    return slot;
  }
  return {
    takeFrameSlot,
    get scale() { return sceneScale; },
    get rayScale() { return lightingScale; },
    resetGeneration() { generator?.reset(); },
    get generatedLastSecond() { return generator?.generatedLastSecond ?? 0; },
    resetHistory(options) {
      if (options?.waterReturn && pending?.recovery) pending.returned = true;
      inputBudget.reset(options);
      previousMode = null;
      lastTime = undefined;
      generator?.reset();
    },
    async render(mode, model, useCinematic = false, moving = false, generate = false, upscaling = 'native') {
      if (!generate) generator?.reset();
      if (oldest) await takeFrameSlot();
      driving = moving && useCinematic && temporal;
      landscape.traceMotion.value = Number(driving);
      landscape.canopyPhase.value = driving ? 2 : -1;
      const pixels = Math.max(1, renderer.domElement.width * renderer.domElement.height);
      const precipitation = landscape.weather.rain.value || landscape.weather.fog.value;
      // Only scale the scene input. Keep the lighting grid and display fixed.
      if (driving && mode === 'hybrid' && upscaling === 'fsr1-aa' && !generate &&
          !precipitation && pixels > 1380000) {
        if (previousMode) {
          if (pacingTrial) pacingTrial.observe(inputBudget, performance.now());
          else inputBudget.update(performance.now());
        }
      } else inputBudget.reset();
      const sceneBudget = precipitation ? 1240000 : 1380000;
      const pathBudget = precipitation ? 11200 : 12800;
      // The backdrop and projection stay at nominal detail. Resizing
      // either would invalidate the cached horizon and lake mirror.
      viewScale = driving && upscaling !== 'native' ? Math.min(1, Math.sqrt(sceneBudget / pixels)) : 1;
      sceneScale = inputBudget.reduced ? Math.sqrt(1110000 / pixels) : viewScale;
      lightingScale = Math.min(1, Math.sqrt((driving ? pathBudget : 951000) / pixels));
      if (!useCinematic) beauty.setResolutionScale(1);
      method.value = mode === 'software' ? 0 : mode === 'voxel' ? 1 : 2;
      await update(model);
      const next = [mode, useCinematic, driving, upscaling, carLight, model.root.id, landscape.traceEnabled.value,
        landscape.weather.fog.value, landscape.haze.value, landscape.low].join('/');
      // Streaks scatter light along a transparent path. Keep the opaque scene's
      // contribution under them and restore the ordinary pass's blend state.
      const rain = landscape.weather.shower.material;
      const blending = rain.blending;
      // The fallback decal covers the very pavement whose indirect
      // lighting the rays replace. Retain it outside the local field.
      const shadow = model.contactShadow;
      const showShadow = shadow.visible, strength = model.shadowStrength.value;
      const mapping = renderer.toneMapping;
      renderer.toneMapping = AgXToneMapping;
      rain.blending = AdditiveBlending;
      const meter = useCinematic && temporal ? filmExposure : exposure;
      meter.prepare(daylight[landscape.timeOfDay].ambient, next !== previousMode);
      try {
        if (landscape.traceEnabled.value && method.value !== 1) {
          const p = model.root.position, c = center.value;
          const range = Math.max(Math.abs(p.x-c.x), Math.abs(p.y-c.y), Math.abs(p.z-c.z));
          shadow.visible = showShadow && range > 44;
          model.shadowStrength.value = strength * smooth(44, 62, range);
        }
        // Puddle cameras can sample lake strips outside the driver's view.
        const cropLake = driving && mode === 'hybrid' && !landscape.puddles.material.visible;
        landscape.water.setMotion(driving ? next : null, cropLake ? landscape.waterStrips : null, background?.waterScreen);
        landscape.puddles.setMotion(driving ? next : null);
        if (!await draw(useCinematic, next !== previousMode, generate, upscaling, model.root)) {
          generator?.reset();
          previousMode = null;
          return false;
        }
        meter.remember();
        oldest = submitted;
        submitted = driving ? renderer.backend.device.queue.onSubmittedWorkDone() : undefined;
        pacingTrial?.track(submitted);
      } finally {
        landscape.water.setMotion(null);
        landscape.puddles.setMotion(null);
        shadow.visible = showShadow;
        model.shadowStrength.value = strength;
        renderer.toneMapping = mapping;
        rain.blending = blending;
      }
      previousMode = next;
      return true;
    },
  };
}
