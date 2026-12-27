import { captureLake, lakeFootprint } from './terrain-screen.js';
import { skyDistribution } from './sky-radiance.js';
import * as THREE from 'three/webgpu';
import { solarProfile } from './solar-disc.js';
import { mirrorProjection } from './trace-water.js';
import { RIVER_REACH } from './terrain.js';
import { RELIEF_SIZE } from './highlands.js';
import { randomFor, ROAD_EDGE } from './route.js';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import {
  attribute, cameraPosition, cameraProjectionMatrix, color, cubeTexture, dot, float, Fn, fog, If, Loop, luminance, mix, normalViewGeometry, normalWorldGeometry, positionView, positionWorld, reflector,
  screenUV, smoothstep, texture, uniform, vec2, vec3, vec4,
} from 'three/tsl';

import { SUN_DIRECTION, CLOUD_BOTTOM, CLOUD_TOP, WIND_X, WIND_Z } from './cloud-field.js';

export const SUN = new THREE.Vector3(...SUN_DIRECTION).normalize();

export function atmosphere(scene, visibilityAt, skyRadiance, enabled) {
  const far = uniform(13280);
  const ray = positionWorld.sub(cameraPosition);
  const distance = ray.length();
  const first = cameraPosition.y.max(0);
  const last = positionWorld.y.max(0);
  const lower = first.min(last);
  const heightDelta = first.sub(last).abs().mul(0.022);
  const lowAir = lower.mul(-0.022).exp()
    .mul(heightDelta.lessThan(0.001).select(1, heightDelta.negate().exp().oneMinus().div(heightDelta.max(0.001))));
  const clearAir = first.add(last).mul(-0.5 / 6000).exp().mul(0.00027);
  const extinction = distance.mul(clearAir.add(lowAir.mul(0.00014)));
  const aerial = extinction.negate().exp().oneMinus();
  const cover = smoothstep(far.mul(0.87), far, ray.xz.length());
  // Sample above the horizon even when the driver is looking down into the valley.
  const sight = ray.normalize();
  const haze = skyRadiance(vec3(sight.x, sight.y.max(0.015), sight.z).normalize());
  const litAir = visibilityAt(cameraPosition.add(ray.mul(0.6)));
  const shade = mix(1, litAir.mul(0.28).add(0.72), lowAir);
  // Diffuse skylight cools and desaturates successive ridges before they meet the sky.
  const skyLuma = luminance(haze);
  const airlight = mix(vec3(skyLuma), haze, 0.5).mul(vec3(0.60, 0.74, 0.95), shade)
    .div(skyLuma.mul(0.58).add(1)).mul(aerial.mul(0.75).add(0.35));
  scene.fogNode = fog(mix(airlight, haze, cover), mix(aerial.mul(enabled), 1, cover));
  return far;
}

export function makeSky() {
  const sky = new SkyMesh();
  sky.scale.setScalar(2500);
  sky.sunPosition.value.copy(SUN).multiplyScalar(8000);
  const sight = positionWorld.sub(cameraPosition).normalize();
  sky.solarVisibility = sky.showSunDisc;
  sky.showSunDisc = solarProfile(sight, sky.sunPosition.normalize()).mul(sky.solarVisibility);
  sky.turbidity.value = 2.2;
  sky.rayleigh.value = 1.85;
  sky.mieCoefficient.value = 0.004;
  sky.mieDirectionalG.value = 0.83;
  sky.cloudCoverage.value = 0.54;
  sky.cloudDensity.value = 0.79;
  sky.cloudScale.value = 0.00083;
  sky.cloudElevation.value = 0.31;
  sky.cloudSpeed.value = 0.000012;
  sky.material.fog = false;
  sky.frustumCulled = false;
  sky.renderOrder = 100;
  return sky;
}

// Three r187 filters the six roughness levels of a 256px PMREM from
// the same source cube. Schedule the expensive sharp levels separately
// from the small rough levels. Never sample a partially filtered cube.
class StagedSky extends THREE.PMREMGenerator {
  constructor(renderer, size) {
    super(renderer);
    this._setSize(size);
    this.live = this._allocateTarget();
    this.pending = this._allocateTarget();
    this.region = new THREE.Box3(new THREE.Vector3(), new THREE.Vector3());
    this.phase = 0;
  }

  _renderCube(target, lod, material) {
    // Leave source conversion and synchronous updates entirely to Three.
    if (target === this.pending && this.phase !== Math.floor(lod / 2) + 1) return;
    super._renderCube(target, lod, material);
  }

  capture(raw, moving) {
    // A new capture supersedes unfinished work. On jumps, climate changes
    // and the first frame, publish all levels before drawing the scene.
    if (!moving || this.phase || !this.raw) {
      this.phase = 0;
      this.fromCubemap(raw, this.live);
    } else {
      this.phase = 1;
    }
    this.raw = raw;
  }

  advance(moving) {
    if (!this.phase) return;
    if (this.phase === 1) this._textureToCubemap(this.raw);
    const last = moving ? this.phase : 3;
    for (; this.phase <= last; this.phase++) this._applyPMREM(this.pending);
    if (this.phase <= 3) return;

    // All materials keep their original texture binding. Copy all six
    // faces at each level on the same queue before any consumer runs.
    for (const [lod, { width, height }] of this.pending.texture.mipmaps.entries()) {
      this.region.max.set(width, height, 6);
      this._renderer.copyTextureToTexture(this.pending.texture, this.live.texture, this.region, null, lod, lod);
    }
    this.phase = 0;
  }

  dispose() {
    this.live.dispose();
    this.pending.dispose();
    super.dispose();
  }
}

export function skyEnvironment(sky, renderer) {
  const size = 64;
  const filtered = renderer?.backend?.isWebGPUBackend && THREE.REVISION === '187'
    ? new StagedSky(renderer, size) : null;
  const target = new THREE.CubeRenderTarget(size, {
    type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter,
  });
  const capture = new THREE.Scene();
  const camera = new THREE.CubeCamera(0.1, 10000, target);
  const material = sky.material.clone();
  const dome = new THREE.Mesh(sky.geometry, material);
  dome.scale.copy(sky.scale);
  dome.frustumCulled = false;
  capture.add(dome);
  const ground = uniform(new THREE.Color());
  const sight = positionWorld.sub(cameraPosition).normalize();
  const radiance = sky.material.colorNode.rgb;
  // The direct light supplies the sharp solar highlight. Limit its energy in the low-resolution probe.
  const broadLight = radiance.div(radiance.r.max(radiance.g).max(radiance.b).div(3).max(1));
  material.colorNode = mix(ground, broadLight, smoothstep(-0.14, -0.015, sight.y));
  let capturedAt = -Infinity, distribution;
  return {
    dome, texture: target.texture, environment: filtered?.live.texture ?? target.texture,
    dispose() {
      filtered?.dispose();
      target.dispose();
      dome.material.dispose();
    },
    sample: (direction, lod = 2) => cubeTexture(target.texture, direction).level(lod).rgb,
    distribution(renderer) {
      // Read once per captured sky, only when a worker bake asks for it.
      // The bottom face contains only the analytic ground term.
      distribution ??= Promise.all([0,1,2,null,4,5].map(face => face === null ? null :
        renderer.readRenderTargetPixelsAsync(target,0,0,size,size,0,face)))
        .then(faces => skyDistribution(faces, renderer.coordinateSystem === THREE.WebGPUCoordinateSystem));
      return distribution;
    },
    follow(renderer, position, time, spread = false) {
      // Measure movement in cloud coordinates. Refresh after a quarter
      // of a central cubemap texel at the nearest cloud altitude. Wind
      // can move the field even when the driver is looking around in place.
      const dt = time - capturedAt;
      const distance = Math.hypot(position.x-camera.position.x + WIND_X*dt,
        position.y-camera.position.y, position.z-camera.position.z + WIND_Z*dt);
      const altitude = Math.max(CLOUD_BOTTOM-position.y, position.y-CLOUD_TOP, 0);
      const limit = Math.max(1, altitude / (2 * size));
      if (distance < limit) {
        // Cap additional travel at 18% of the probe spacing (about
        // 0.045 texel at road level). Pausing also finishes immediately.
        filtered?.advance(spread && distance < limit * 0.18 && dt >= 0 && dt <= 0.15);
        return;
      }
      this.update(renderer, position, ground.value, 1, time, spread && distance <= limit * 1.15);
    },
    update(renderer, position, groundColor, intensity, time = 0, spread = false) {
      ground.value.copy(groundColor).multiplyScalar(intensity);
      camera.position.copy(position);
      dome.position.copy(position);
      camera.update(renderer, capture);
      filtered?.capture(target.texture, spread);
      capturedAt = time;
      distribution = undefined;
    },
  };
}

// Sample reflections before water transmission and transparent puddle blending.
const surfaceReflection = Fn(([fallback, normal, direction, share], builder) =>
  builder.context.traceReflection?.(fallback, positionWorld, normal, direction, share) ?? fallback, 'vec3');

export function followPlane(mirror, clock) {
  // Reproject the outgoing wave ray into the view that last rendered
  // this plane. The near bank and car still use live local intersections.
  const mirrorView = uniform(new THREE.Matrix4()), mirrorClip = uniform(new THREE.Matrix4());
  const lastEye = new THREE.Vector3(), lastRotation = new THREE.Quaternion();
  const capture = mirror.updateBefore.bind(mirror);
  const scissor = new THREE.Box2();
  const approach = { step: 0 };
  const footprint = lakeFootprint(scissor, approach);
  let prepared = 0;
  let strips, capturedArea, waterScreen;
  let capturedAt = -Infinity, motionKey, lastKey, reuse = 0;
  mirror.updateBefore = frame => {
    const { camera, renderer } = frame;
    const key = motionKey && [motionKey, camera.id, camera.fov, camera.aspect,
      renderer.domElement.width, renderer.domElement.height].join('/');
    const reusable = key && lastKey === key && mirror.hasOutput && !mirror.forceUpdate &&
        reuse < 6 && Math.abs(clock.value - capturedAt) < 0.20 &&
        camera.position.distanceToSquared(lastEye) < 9 &&
        camera.quaternion.angleTo(lastRotation) < 0.034;
    // A full capture already contains every possible sample.
    const demand = strips && (!reusable || capturedArea) &&
      footprint(camera, strips, frame.material, reusable && mirrorClip.value, mirrorView.value, waterScreen?.(camera));
    if (demand && demand.isEmpty() && mirror.hasOutput && !mirror.forceUpdate) {
      // Capture again when the first water pixel comes back into view.
      lastKey = undefined;
      return;
    }
    const clipped = demand && !scissor.isEmpty();
    if (reusable && (!capturedArea || (demand && capturedArea.containsBox(clipped ? scissor : demand)))) {
      reuse++;
      return;
    }
    // Leave room for several frames of camera motion. Revalidate the
    // actual sampled area on every reuse, including at the near boundary.
    let area = null;
    if (demand && !demand.isEmpty()) {
      const fullHeight = demand.min.y === 0 && demand.max.y === 1;
      area = demand.clone().expandByScalar(fullHeight ? 0.075 : 0.055);
      // Near the bank, turning into the lake can move the edge quickly.
      // Keep the motion margin, but skip even modest unused strips.
      // They can contain dense terrain and trees on the opposite bank.
      if (fullHeight && Math.min(1, area.max.x) - Math.max(0, area.min.x) >= 0.94) area = null;
    }
    // Keep the projection stable. Shrinking the viewport shifts
    // subpixel edges in the mirror, even with the same pixel centres.
    const painted = area && clipped && scissor.clone().expandByScalar(0.055);
    // Widen once per approach step, never on a reused capture.
    const step = area && !painted ? approach.step : 0;
    const widen = step > prepared ? step / 3 : 0;
    const result = area ? captureLake(mirror, frame, capture, area, painted, widen) : capture(frame);
    if (result === false) return false;
    prepared = step ? Math.max(prepared, step) : 0;
    capturedArea = painted || area;
    mirrorView.value.copy(camera.matrixWorldInverse);
    mirrorClip.value.copy(camera.projectionMatrix);
    lastEye.copy(camera.position);
    lastRotation.copy(camera.quaternion);
    capturedAt = clock.value;
    lastKey = key;
    reuse = 0;
  };
  const setMotion = (key, water, screen) => { motionKey = key; strips = water; waterScreen = screen; };
  return { mirrorView, mirrorClip, setMotion };
}

export function makeWater(sunVisibility, gravelMap, bedrock, skyRadiance, sunlight, airTint) {
  const clock = uniform(0);
  const anchor = new THREE.Object3D();
  anchor.rotation.x = -Math.PI / 2;
  const planar = reflector({ target: anchor, resolutionScale: 0.50, bounces: false, samples: 0 });
  const { mirrorView, mirrorClip, setMotion } = followPlane(planar.reflector, clock);
  const stream = attribute('flow', 'vec3');
  const flow = stream.xy;
  const p = positionWorld.xz;
  // Crossfade two short drifts so bends never stretch the ripples over a long drive.
  const phase = clock.mul(0.27).fract();
  const phaseOffset = phase.add(0.5).fract();
  const phaseBlend = phase.mul(2).sub(1).abs();
  const drift = t => texture(mineralNoise, p.sub(flow.mul(t).mul(4.2)).mul(0.031)).gb;
  const eddies = mix(drift(phase), drift(phaseOffset), phaseBlend);
  const current = flow.length().clamp(0, 1);
  const view = cameraPosition.sub(positionWorld).normalize();
  const distance = cameraPosition.sub(positionWorld).length();
  const depth = attribute('waterDepth', 'float').max(0);
  // Broad wind lanes modulate short capillary waves; sheltered shoals stay quieter.
  const gust = texture(mineralNoise, p.mul(0.0052).add(clock.mul(vec2(-0.0009, 0.0004)))).rg;
  const wind = smoothstep(0.22, 0.76, gust.r);
  const reach = smoothstep(0, 4, depth).mul(0.55).add(0.45);
  const longWave = dot(p, vec2(0.27, 0.39)).sub(clock.mul(0.85)).add(gust.g.mul(8));
  const chop = dot(p, vec2(-0.74, 0.43)).add(clock.mul(1.35), longWave.sin().mul(1.2));
  const fine = texture(mineralNoise, p.mul(vec2(0.077, 0.113)).add(clock.mul(vec2(-0.018, 0.011)), gust.mul(0.57))).gb;
  const waveFalloff = smoothstep(45, 360, distance).oneMinus();
  const ripple = vec2(longWave.cos().mul(0.044).add(chop.cos().mul(0.037)),
    longWave.cos().mul(0.065).sub(chop.cos().mul(0.024)))
    .add(fine.sub(0.5).mul(0.24, waveFalloff))
    .mul(wind.mul(0.95).add(0.38), reach, waveFalloff.mul(0.72).add(0.28));
  const axis = flow.div(current.max(0.01));
  // Advect short, irregular crests in the local current. Projecting a world
  // position onto a changing tangent makes the texture shear around bends.
  const crossAxis = vec2(axis.y.negate(), axis.x);
  const shoalChop = smoothstep(0.12, 2.1, depth).oneMinus().mul(current, waveFalloff, stream.z);
  const riffleSlope = eddies.sub(0.5).mul(waveFalloff);
  const disturbance = ripple.mul(current.mul(-0.78).add(1))
    .add(axis.mul(riffleSlope.x, shoalChop.mul(0.44).add(current.mul(0.12))),
      crossAxis.mul(riffleSlope.y, current, 0.08)).toVar();
  const channel = attribute('channel', 'vec2'), obstacle = attribute('obstacle', 'vec3');
  const downstream = flow.y.sign();
  const along = p.y.mul(downstream);
  const cellStation = p.y.negate().div(RIVER_REACH).fract().mul(RIVER_REACH);
  const aft = obstacle.x.sub(cellStation).mul(downstream);
  const radius = obstacle.z.max(0.1), cross = channel.x.sub(obstacle.y);
  const stoneInfluence = smoothstep(0.4, 0.85, obstacle.z);
  const split = smoothstep(radius.mul(0.45), radius.mul(2.8), cross.abs()).oneMinus()
    .mul(smoothstep(radius, radius.mul(4.2), aft.abs()).oneMinus(), stoneInfluence);
  const lane = channel.x.sub(cross.div(radius).clamp(-1, 1).mul(radius, split, 0.92));
  const travel = along.sub(clock.mul(1.8));
  const strands = t => texture(mineralNoise, vec2(lane.mul(0.047),
    travel.sub(t.mul(6, current.sub(0.58), 2.4)).mul(0.013))).rg;
  const cycle = clock.div(6).fract();
  const seam = mix(strands(cycle), strands(cycle.add(0.5).fract()), cycle.mul(2).sub(1).abs());
  const around = vec2(cross, aft.mul(1.14)).length();
  const bow = smoothstep(0.08, 0.57, around.sub(radius.mul(1.12)).abs()).oneMinus()
    .mul(smoothstep(-0.3, 0.8, aft.div(radius)).oneMinus());
  const wakeLength = radius.mul(6.8);
  const fan = radius.mul(0.87).add(aft.max(0).mul(0.23), seam.r.sub(0.5).mul(0.8));
  const arms = smoothstep(0.05, 0.66, cross.abs().sub(fan).abs()).oneMinus()
    .mul(smoothstep(-0.6, 0.65, aft), smoothstep(radius, wakeLength, aft).oneMinus());
  const packets = smoothstep(0.18, 0.78, seam.g);
  const wake = bow.mul(0.74).add(arms.mul(packets.mul(0.70).add(0.30)))
    .mul(stoneInfluence);
  // Thin foam collects on converging strands. Break their edges at a second
  // scale in the same moving frame so flecks keep their shape through a bend.
  const streakUV = vec2(lane.mul(0.073), along.sub(clock.mul(2.45)).mul(0.034));
  const froth = texture(mineralNoise, streakUV).rgb;
  const bubbles = texture(mineralNoise, streakUV.mul(2.7).add(froth.rg.mul(0.21))).b;
  const contour = froth.g.add(froth.b.sub(0.5).mul(0.25)).sub(0.54).abs();
  const filament = smoothstep(0.015, contour.fwidth().min(0.07).add(0.070), contour).oneMinus();
  const patch = filament.mul(smoothstep(0.45, 0.72, froth.r), smoothstep(0.21, 0.68, froth.b), bubbles.mul(0.74).add(0.26));
  const thread = smoothstep(0.65, 0.84, seam.r).mul(packets);
  const currentFoam = thread.mul(stream.z.mul(0.17).add(0.055), channel.y.mul(-0.28).add(1))
    .add(wake.mul(bubbles.mul(0.52).add(0.18)), patch.mul(seam.g.mul(0.36).add(0.17),smoothstep(0.04,0.35,depth))).mul(current, smoothstep(105, 330, distance).oneMinus()).clamp(0, 0.85);
  const movingSlope = axis.mul(froth.b.sub(0.5),0.17).add(crossAxis.mul(bubbles.sub(0.5),0.11))
    .mul(current, waveFalloff);
  const slopes = disturbance.add(movingSlope);
  const waterNormal = vec3(slopes.x, 1, slopes.y).normalize();
  const fresnel = dot(waterNormal, view).clamp(0, 1).oneMinus().pow(5).mul(0.97).add(0.025);
  const opticalPath = depth.div(dot(view, waterNormal).clamp(0.36, 1));
  const transmission = opticalPath.mul(vec3(-0.54, -0.24, -0.15)).exp();
  const bed = texture(gravelMap, p.mul(0.5).add(disturbance.mul(depth.min(3), 0.7))).rgb.mul(0.62);
  // shortcut: Project onto the interpolated bed until per-fragment bed geometry is available.
  const causticDay = uniform(1);
  const refractedOffset = ray => {
    const underwater = ray.negate().refract(vec3(0, 1, 0), 0.75);
    return underwater.xz.mul(depth.min(3).div(underwater.y.abs().max(0.66)));
  };
  const causticPosition = p.add(refractedOffset(view), disturbance.mul(1.6)).sub(refractedOffset(sunlight));
  const causticSample = t => texture(mineralNoise, causticPosition.sub(flow.mul(t, 2.6)).mul(0.045)).gb;
  const causticNoise = mix(causticSample(phase), causticSample(phaseOffset), phaseBlend);
  const causticContour = causticNoise.x.add(causticNoise.y.sub(0.5).mul(0.42)).sub(0.53);
  const footprint = causticContour.fwidth();
  const causticLines = smoothstep(0.014, footprint.min(0.045).add(0.046), causticContour.abs()).oneMinus()
    .mul(smoothstep(0.05, 0.20, footprint).oneMinus());
  const edgeDepth = depth.sub(depth.fwidth().mul(2));
  const causticLight = causticLines.mul(smoothstep(0.025, 0.27, edgeDepth),
    smoothstep(0.6, 2.35, opticalPath).oneMinus(), smoothstep(60, 155, distance).oneMinus(),
    sunVisibility, smoothstep(0.02, 0.52, sunlight.y), causticDay);
  const litBed = bed.add(color('#fff2cc').mul(causticLight, 0.40));
  const shoal = mix(color('#428c83'), color('#61796d'), current);
  const deep = mix(shoal, mix(color('#245b66'), color('#4a685c'), current), smoothstep(0.5, 9, opticalPath));
  const body = mix(deep, litBed, transmission).mul(sunVisibility.mul(0.26).add(0.74));

  const glint = dot(waterNormal, sunlight.add(view).normalize()).max(0).pow(155).mul(0.64, sunVisibility);
  const distortion = disturbance.mul(vec2(0.105, 0.17), smoothstep(0, 2.5, depth));
  const reflectionUV = screenUV.flipX().add(distortion);
  const spread = wind.mul(0.008).add(0.004);
  // The planar target has one level. Sample it explicitly so the
  // fallback mirror can be skipped independently on each pixel.
  const sampleReflection = uv => planar.sample(uv.clamp(0.004, 0.996)).level(0).rgb;
  const reflected = sampleReflection(reflectionUV).mul(0.48).add(
    sampleReflection(reflectionUV.add(vec2(0.6, 1).mul(spread))).mul(0.26),
    sampleReflection(reflectionUV.sub(vec2(0.6, 1).mul(spread))).mul(0.26));
  // A grazing reflection can sample the clipped sky behind the far bank.
  const bankCoverage = smoothstep(0, depth.fwidth().mul(2).add(0.35), depth);
  // Unresolved wavelets mix reflected scenery with light scattered through the water.
  const direction = waterNormal.mul(dot(waterNormal, view).mul(2)).sub(view);
  const banks = attribute('banks', 'vec2');
  const bankTint = mix(color('#415449'), color('#838879'), gust.g).mul(airTint);
  const environment = ray => {
    const horizon = mix(banks.x, banks.y, smoothstep(-0.12, 0.12, ray.x)).mul(ray.x.abs());
    return mix(bankTint, skyRadiance(ray), smoothstep(-0.08, 0.11, ray.y.sub(horizon)));
  };
  // Outside the triangle field, the reflected bank misses the stone
  // sitting in front of it. Approximate that silhouette with the same
  // obstacle used by the wake. Undo the bend in the channel coordinates
  // and work in radii, with the rock centre 0.32 radii below the water.
  const dz = obstacle.x.sub(cellStation);
  const dx = cross.add(dz.mul(flow.x, downstream).div(flow.y.abs().max(0.1)));
  const offset = vec3(dx.div(radius), 0.32, dz.div(radius));
  const ray = direction.normalize();
  const alongRay = dot(offset, ray).negate().max(0);
  const miss = offset.add(ray.mul(alongRay)).length();
  // Soften the irregular rim and bound the approximation to the local
  // reach. At grazing angles the far bank can still show through a wave.
  const stoneCover = smoothstep(0.65, 1.25, miss).oneMinus().mul(stoneInfluence,
    smoothstep(1.05, 3.2, alongRay).oneMinus(), smoothstep(0.32, 0.65, view.y).oneMinus(), 0.76);
  const cheapReflection = environment(direction);
  // The reflected sky contains an HDR solar disc. Resolve its highlight once through the wave normal.
  const limitDisc = light => light.div(light.r.max(light.g).max(light.b).sub(0.9).max(0).mul(0.62).add(1));
  const softReflection = limitDisc(reflected);
  const reflectionWeight = fresnel.mul(bankCoverage, wind.mul(-0.16).add(0.48));
  // Reflections on moving reaches sample the local banks as the stream descends.
  const scenery = mix(softReflection, cheapReflection, current.mul(0.72).add(0.28).clamp(0, 1));
  const material = new THREE.MeshBasicNodeMaterial();
  const lowMaterial = new THREE.MeshBasicNodeMaterial();
  for (const [surface, reflection] of [[material, scenery], [lowMaterial, cheapReflection]]) {
    surface.userData.waterReflection = 0.08;
    surface.traceNormal = waterNormal;
    const fallback = (share, motion) => {
      // Keep the mipmapped bed, shoreline width and foam derivatives
      // outside the branch, even on quads crossing the transition.
      const base = body.mul(airTint).toVar();
      const weight = reflectionWeight.toVar();
      const foam = currentFoam.toVar();
      const shade = () => {
        const mirror = surfaceReflection(reflection, waterNormal, direction, share);
        return mix(mix(base, mirror, weight), color('#cfdbcf').mul(airTint), foam)
          .add(color('#ffdfb4').mul(glint, airTint));
      };
      if (!motion) return shade();
      const result = vec3(0).toVar();
      If(share.greaterThan(0), () => {
        result.assign(shade().mul(stoneCover.mul(motion).oneMinus()));
      });
      return result;
    };
    surface.colorNode = Fn((_, { context }) => context.traceWater?.({
      // The water solver fades out this fallback as live hits take over.
      fallback: share => fallback(share, context.traceMotion),
      position: positionWorld, view, depth, clock, flow, current, wind,
      normal: waterNormal, gravelMap, foam: currentFoam,
      rockAt: (p, n, footprint) => boulderColor(p, n, bedrock, footprint.mul(0.57 * bedrock.image.width).max(1).log2()),
      reflection: (n, width, share) => {
        const ray = view.negate().reflect(n).toVar();
        const distant = environment(ray);
        if (surface === lowMaterial) return surfaceReflection(distant, n, ray, share);
        const sample = mirrorProjection(ray, mirrorView, mirrorClip);
        const capture = vec3(0).toVar();
        const radius = width.mul(vec2(cameraProjectionMatrix.element(0).x.abs().mul(n.dot(view).abs()),
          cameraProjectionMatrix.element(1).y.abs())).max(0.001);
        Loop(12, ({ i }) => {
          const angle = float(i).mul(2.39996323);
          const disk = vec2(angle.cos(), angle.sin()).mul(float(i).add(0.5).div(12).sqrt());
          capture.addAssign(limitDisc(sampleReflection(sample.xy.add(disk.mul(radius)))).div(12));
        });
        // The lake mirror stays at sea level. Sloping streams use their
        // own banks and above-horizon sky when local triangle rays miss.
        const coverage = sample.z.mul(smoothstep(0, 1, current).oneMinus());
        return surfaceReflection(mix(distant, capture, coverage), n, ray, share);
      },
    }) ?? fallback(float(1)), 'vec3')();
  }

  return { anchor, clock, causticDay, material, lowMaterial, setMotion, reflector: planar.reflector };
}

// Four seamless, band-limited noise fields. Hardware mipmaps filter the grain
// at distance, and world-space projections carry continuously across terrain rows.
function groundNoise() {
  const size=256, pixels=new Uint8Array(size*size*4), random=randomFor(92048);
  for(const [channel,frequency] of [5,17,43,128].entries()) {
    const values=Float32Array.from({length:frequency*frequency},()=>random());
    const value=(x,y)=>values[(y%frequency)*frequency+(x%frequency)];
    for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
      const u=x*frequency/size, v=y*frequency/size, i=Math.floor(u), j=Math.floor(v);
      const a=u-i, b=v-j, fx=a*a*(3-2*a), fy=b*b*(3-2*b);
      const top=THREE.MathUtils.lerp(value(i,j),value(i+1,j),fx);
      const bottom=THREE.MathUtils.lerp(value(i,j+1),value(i+1,j+1),fx);
      pixels[(y*size+x)*4+channel]=Math.round(255*THREE.MathUtils.lerp(top,bottom,fy));
    }
  }
  const map=new THREE.DataTexture(pixels,size,size);
  map.wrapS=map.wrapT=THREE.RepeatWrapping;
  map.generateMipmaps=true;
  map.minFilter=THREE.LinearMipmapLinearFilter;
  map.magFilter=THREE.LinearFilter;
  map.anisotropy=4;
  map.needsUpdate=true;
  return map;
}

const mineralNoise=groundNoise();

export function poolCoverage() {
  const lateral = attribute('roadOffset', 'float');
  const p = vec2(lateral, positionWorld.z);
  const field = texture(mineralNoise, p.mul(vec2(0.067, 0.028))).rgb;
  const distance = lateral.abs();
  const rut = smoothstep(0.18, 1.2, distance.sub(2.35).abs()).oneMinus();
  const gutter = smoothstep(0.12, 0.86, distance.sub(ROAD_EDGE + 0.53).abs()).oneMinus();
  const basin = field.r.mul(0.73).add(field.g.mul(0.23), field.b.mul(0.04), rut.mul(0.20), gutter.mul(0.42));
  // Broad depressions split each gutter into stretches. The finer field shapes pools within them.
  const depression = texture(mineralNoise, positionWorld.xz.mul(vec2(0.031, 0.014))).r;
  const shoulder = smoothstep(ROAD_EDGE - 0.33, ROAD_EDGE, distance);
  return smoothstep(0.64, 0.72, basin.mul(mix(1, smoothstep(0.47, 0.75, depression), shoulder)))
    .mul(smoothstep(ROAD_EDGE + 0.85, ROAD_EDGE + 1.35, distance).oneMinus(),
      smoothstep(0.92, 0.99, normalWorldGeometry.y),
      smoothstep(40, 75, positionWorld.distance(cameraPosition)).oneMinus());
}

export function makePuddles(clock) {
  const mirror = reflector({ resolutionScale: 0.33, bounces: false, samples: 0 });
  const { mirrorView, mirrorClip, setMotion } = followPlane(mirror.reflector, clock);
  const pools = poolCoverage();
  const ripple = texture(mineralNoise, positionWorld.xz.mul(0.64).add(clock.mul(vec2(0.045, -0.072)))).gb.sub(0.5);
  // The distant scene tracks camera rotation, while the local ray
  // follows the current road surface and vehicle independently.
  const sight = positionWorld.sub(cameraPosition);
  const clip = mirrorClip.mul(mirrorView.mul(vec4(sight, 0)));
  const projected = clip.xy.div(clip.w.max(0.001)).mul(-0.5).add(0.5);
  const reflected = mirror.sample(projected.add(ripple.mul(0.0024)).clamp(0.002, 0.998));
  const grazing = dot(cameraPosition.sub(positionWorld).normalize(), normalWorldGeometry).abs().oneMinus();
  // Ben Houston's wet asphalt demo keeps the darkened road grain under a separate reflection.
  // https://threejs.org/examples/webgpu_materials_retroreflection.html
  const reflectance = mix(0.02, 0.36, grazing.pow(5));
  // The water absorbs 12% of the light that would otherwise reach the ground.
  const opacity = mix(0.12, 1, reflectance);
  const material = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, alphaTest: 0.01 });
  const poolNormal = normalWorldGeometry.add(vec3(ripple.x, 0, ripple.y).mul(0.025)).normalize();
  material.traceNormal = poolNormal;
  const direction = positionWorld.sub(cameraPosition).normalize().reflect(poolNormal);

  // On traced pavement the water film is part of the opaque surface. A
  // transparent overlay there would erase its material and motion record.
  material.opacityNode = Fn((_, { context }) => {
    if (!context.traceReflection) return pools.mul(opacity);
    const shoulder = smoothstep(ROAD_EDGE - 0.11, ROAD_EDGE + 0.11, attribute('roadOffset', 'float').abs());
    return pools.mul(opacity, shoulder);
  }, 'float')();
  material.colorNode = Fn(() => {
    // Early rejection uses the same cutoff as the material's alpha test.
    // Otherwise a dry lane can launch one reflection ray per road pixel.
    material.opacityNode.lessThan(material.alphaTest).discard();
    return surfaceReflection(reflected.rgb, poolNormal, direction, float(1)).mul(reflectance.div(opacity));
  })();
  material.visible = false;
  return { material, mirror, setMotion };
}

export function makeReliefTexture(elevations) {
  // Encode slopes directly. Differentiating a filtered kilometre-high elevation
  // in a fragment shader can turn half-float rounding into visible contour lines.
  const size = RELIEF_SIZE;
  const smooth = new Float32Array(elevations.length);
  const residual = new Float32Array(elevations.length);
  const index = (x, y) => Math.max(0, Math.min(size - 1, y)) * size + Math.max(0, Math.min(size - 1, x));
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let sum = 0;
      for (let k = -6; k <= 6; k++) sum += elevations[index(x + k, y)] * (7 - Math.abs(k));
      smooth[y * size + x] = sum / (4 * 49);
    }
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let sum = 0;
      for (let k = -6; k <= 6; k++) sum += smooth[index(x, y + k)] * (7 - Math.abs(k));
      residual[y * size + x] = elevations[y * size + x] * 0.25 - sum / 49;
    }
  const directions = [[25, 0], [-25, 0], [0, 25], [0, -25], [18, 18], [-18, 18], [18, -18], [-18, -18]];
  const data = new Uint8Array(elevations.length * 4);
  const encode = (value, range) => Math.round(255 * THREE.MathUtils.clamp(0.5 + value / (2 * range), 0, 1));
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      data[i] = encode((residual[index(x + 1, y)] - residual[index(x - 1, y)]) * 0.5, 40);
      data[i + 1] = encode((residual[index(x, y + 1)] - residual[index(x, y - 1)]) * 0.5, 40);
      data[i + 2] = encode(residual[index(x, y)], 90);
      // A cirque collects snow and receives less skylight than an exposed crest.
      let enclosure = 0;
      for (const [dx, dy] of directions) {
        enclosure += elevations[index(x + dx, y + dy)] - elevations[index(x, y)];
      }
      data[i + 3] = encode(enclosure / (8 * 4), 185);
    }
  const map = new THREE.DataTexture(data, size, size);
  map.generateMipmaps = true;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.magFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  return map;
}

function surveyDetail(map) {
  const basis = attribute('reliefField', 'vec4');
  const uv = basis.xy;
  const rotated = vec2(uv.y.mul(0.71).sub(uv.x.mul(0.53)).add(279), uv.y.mul(0.53).add(uv.x.mul(0.71)).sub(374));
  function residual(point) {
    const half = RELIEF_SIZE - 1;
    const mirrored = point
      .div(2 * half)
      .fract()
      .mul(2)
      .sub(1)
      .abs()
      .oneMinus()
      .mul(half)
      .toVar();
    const sample = texture(map, mirrored.add(0.5).div(RELIEF_SIZE)).sub(0.5);
    const slope = sample.rg.mul(80);
    return vec4(dot(slope, mirrored.dFdx()), dot(slope, mirrored.dFdy()), sample.b.mul(180), sample.a.mul(370));
  }
  return mix(residual(uv), residual(rotated), basis.z).mul(basis.w, 0.67).toVar();
}

function triplanar(p, weights, map, lod) {
  const sample = uv => lod === undefined ? texture(map, uv) : texture(map, uv).level(lod);
  return sample(p.zy).mul(weights.x).add(sample(p.xz).mul(weights.y), sample(p.xy).mul(weights.z)).toVar();
}

function boulderColor(p, normal, bedrock, lod) {
  const axes = normal.abs().pow(3);
  const weights = axes.div(axes.x.add(axes.y, axes.z));
  const face = triplanar(p.mul(0.57), weights, bedrock, lod);
  return mix(color('#958e82'), color('#f1efe1'), face.r).mul(face.g.mul(0.73).add(0.61));
}

export function makeBoulderMaterial(bedrock) {
  const material = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.89 });
  material.colorNode = boulderColor(positionWorld, normalWorldGeometry, bedrock);
  return material;
}

export function makeTerrainMaterial(reliefMap, { turf, bedrock, gravel: gravelMap }, rain, tracks, cozy, canopyCover, winter, meadowColor, low = false, litterRelief = 0) {
  const material = new THREE.MeshStandardNodeMaterial();
  const p = positionWorld,
    nWorld = normalWorldGeometry.normalize();
  const axes = nWorld.abs().pow(4);
  const weights = axes.div(axes.x.add(axes.y, axes.z)).toVar();
  const field = triplanar(p.mul(0.0062), weights, mineralNoise),
    grain = triplanar(p.mul(0.148), weights, mineralNoise);
  const zoom = p.sub(cameraPosition).length();
  const macro = texture(mineralNoise, vec2(p.x.add(p.z.mul(0.34)), p.z.sub(p.x.mul(0.26))).mul(0.00074)).toVar();
  const meadowTint = mix(
    mix(color('#79934e'), color('#829856'), cozy),
    mix(color('#93a960'), color('#9cab6c'), cozy),
    field.r.mul(0.52).add(field.g.mul(0.36), field.b.mul(0.12)),
  );
  const sod = texture(turf, p.xz.mul(0.42).add(field.rg.mul(0.18))).rgb.toVar();
  // Pressed grass exposes the darker ground between stems at the tire contacts.
  const laid = tracks.pressure(p.xz);
  const meadow = meadowTint.mul(meadowColor, sod.g.mul(0.68).add(0.85), laid.mul(winter.oneMinus(), -0.46).add(1));
  const residual = surveyDetail(reliefMap);
  const aspect = dot(nWorld, vec3(0.74, 0, -0.42));
  const offsets = attribute('groundOffsets', 'vec4');
  const roadside = offsets.x.abs().sub(ROAD_EDGE, offsets.w);
  const dryGround = smoothstep(3, 9, roadside).mul(smoothstep(4, 12, offsets.y.negate()));
  const steepFace = smoothstep(0.12, 0.44, nWorld.y.oneMinus());
  const localRock = smoothstep(240, 680, zoom).oneMinus().mul(dryGround).toVar();
  const wall = localRock.mul(steepFace).toVar();
  // Keep metre-scale fractures anchored to the rock as the camera approaches.
  const slip = vec3(field.r, macro.g, field.r.oneMinus()).sub(0.5).mul(9, steepFace, dryGround);
  const outcrop = triplanar(p.add(slip).mul(0.057), weights, bedrock);
  // Project the fractured scan in dipping beds hundreds of metres across.
  // Individual ledges then cover several pixels even on a distant ridge.
  const dip = p.y.add(p.x.mul(0.23), p.z.mul(0.10), macro.r.sub(0.5).mul(92));
  const strike = p.x.add(p.z.mul(0.42));
  const cross = p.z.sub(p.x.mul(0.38));
  const blocks = texture(bedrock, vec2(strike, cross.mul(0.67).add(dip.mul(1.73))).mul(0.0029)).toVar();
  const ledges = texture(bedrock, vec2(cross, strike.mul(0.76).sub(dip.mul(1.21))).mul(0.0093)).toVar();
  const face = blocks.g.mul(0.73).add(ledges.g.mul(0.27)).toVar();
  const mineral = smoothstep(0.26, 0.70, blocks.r.mul(0.65).add(macro.g.mul(0.35)));
  const strata = mix(mix(color('#414d59'), color('#515669'), cozy),
    mix(color('#a6a397'), color('#b8ab9e'), cozy), mineral);
  const recess = smoothstep(0.24, 0.67, face.add(residual.z.mul(0.0028)));
  // Damp fractures run down exposed faces. Their orientation survives steep slopes.
  const seep = texture(mineralNoise, vec2(strike.add(dip.mul(0.12)).mul(0.0017), p.y.mul(0.00064))).g;
  const weathering = smoothstep(0.53, 0.78, seep).mul(smoothstep(0.32, 0.80, nWorld.y).oneMinus(), 0.36);
  const stone = mix(strata, color('#424e55'), weathering).mul(blocks.r.mul(0.86).add(ledges.r.mul(0.49), outcrop.r.mul(0.48), 0.31),
    recess.mul(0.48).add(0.63));
  const high = p.y.add(macro.r.sub(0.5).mul(110));
  // Soil gathers on benches and between ribs. Patch and grain scales break up the edges.
  const bare = nWorld.y.oneMinus().add(smoothstep(145, 510, high).mul(0.23),
    field.r.sub(0.5).mul(0.34), face.sub(0.5).mul(0.29), grain.g.sub(0.5).mul(0.12));
  const exposed = smoothstep(0.19, 0.44, bare);
  const thinSoil = smoothstep(0.09, 0.29, bare);
  const freshFace = mix(color('#525966'), color('#ada797'), smoothstep(0.23, 0.77, field.r.mul(0.45).add(blocks.r.mul(0.55))))
    .mul(outcrop.r.mul(1.35).add(0.48), outcrop.g.mul(0.26).add(0.88));
  const shelter = residual.w.mul(2.7).add(residual.z.negate().clamp(-40, 40).mul(4.8),
    aspect.mul(80), field.r.sub(0.5).mul(115));
  const chute = smoothstep(4, 44, residual.w.add(residual.z.mul(-0.65)));
  const snowline = smoothstep(420, 910, high.add(shelter));
  const adhesion = smoothstep(0.38, 0.84, nWorld.y.add(aspect.mul(0.12), chute.mul(0.21), field.g.sub(0.5).mul(0.14)));
  const ribs = smoothstep(0.46, 0.72, face.add(residual.z.mul(0.004)));
  const steep = smoothstep(0.64, 0.98, nWorld.y).oneMinus();
  const mountainSnow = smoothstep(0.31, 0.64, snowline.mul(adhesion))
    .mul(smoothstep(0.17, 0.69, steep.mul(ribs.mul(0.77).add(0.23), chute.mul(-0.58).add(1))).oneMinus());
  const snow = mountainSnow.max(winter.mul(smoothstep(0.50, 0.86, nWorld.y.add(field.r.sub(0.5).mul(0.23)))));
  const forest = smoothstep(0.28, 0.66, macro.g.mul(0.68).add(field.r.mul(0.32))).mul(
    smoothstep(180, 440, high).oneMinus(),
    smoothstep(0.53, 0.8, nWorld.y),
    smoothstep(1400, 3000, zoom).mul(0.65),
  );
  const canopy = mix(color('#273e38'), color('#566449'), field.b.mul(0.6).add(grain.g.mul(0.4)));
  const drifts = mix(color('#a6bdcf'), color('#fffdf2'), field.g.mul(0.24).add(0.71));
  material.aoNode = chute.mul(-0.3).add(1);
  const duff = mix(color('#514334'), color('#827454'), sod.g.mul(1.6).add(grain.b.mul(0.38)).clamp());
  const litter = smoothstep(0.18, 0.67, canopyCover.add(field.g.sub(0.5).mul(0.16)));
  const turfCover = mix(mix(meadow, duff, litter), canopy, forest);
  const brokenGround = mix(turfCover, stone, outcrop.b.mul(0.52).add(0.16));
  // Scree gathers below the cliffs on concave slopes near the angle of repose.
  const talus = smoothstep(0.71, 0.82, nWorld.y).mul(smoothstep(0.86, 0.95, nWorld.y).oneMinus(),
    chute, smoothstep(190, 430, high));
  const scree = mix(color('#686d74'), color('#aaa49a'), field.b.mul(0.62).add(macro.g.mul(0.38)));
  const bed = mix(mix(turfCover, brokenGround, thinSoil), mix(stone, freshFace, wall), exposed);
  const foot = attribute('footslope', 'float').mul(localRock);
  const apron = smoothstep(0.12, 0.92, foot.mul(field.g.mul(0.95).add(grain.r.mul(0.83), 0.07)))
    .mul(smoothstep(0.47, 0.80, nWorld.y));
  // The two-metre scan carries stone color in RGB and matching surface height in alpha.
  const gravel = texture(gravelMap, p.xz.mul(0.5)).toVar();
  const debris = mix(scree, gravel.rgb.mul(vec3(1.13, 0.99, 0.80)), 0.60)
    .mul(field.g.mul(0.56).add(grain.r.mul(0.34), 0.53), outcrop.r.mul(0.68).add(0.74));
  const coarse = mix(mix(mix(bed, scree, talus), debris, apron), drifts, snow);
  const shoulder = smoothstep(-0.30, 0.31, roadside.add(
    gravel.a.sub(0.65).mul(0.78), field.g.sub(0.5).mul(0.55), grain.r.sub(0.5).mul(0.83))).oneMinus()
    .mul(smoothstep(140, 240, zoom).oneMinus());
  const compacted = smoothstep(0.32, 0.73, grain.b.mul(0.55).add(field.r.mul(0.45)));
  const aggregate = gravel.rgb.mul(mix(vec3(0.90, 0.85, 0.77), vec3(0.64, 0.55, 0.44), compacted),
    rain.mul(-0.38).add(1));
  const strand = smoothstep(-8.0, -2.4, offsets.y.add(field.b.sub(0.5).mul(4.6)))
    .mul(smoothstep(1.8, 5.2, p.y.sub(offsets.z)).oneMinus());
  const wet = smoothstep(-3.8, 0.0, offsets.y);
  const pebbles = gravel.rgb.mul(vec3(0.91, 0.86, 0.77), wet.mul(-0.38).add(1));
  material.colorNode = mix(mix(coarse, pebbles, strand.mul(winter.mul(-0.86).add(1))), aggregate, shoulder.mul(winter.mul(-0.87).add(1))).mul(grain.a.mul(0.14).add(grain.b.mul(0.12), 0.87));
  material.roughnessNode = mix(mix(0.94, 0.47, strand.mul(wet).max(shoulder.mul(rain))), 0.66, snow);

  const near = smoothstep(60, 390, zoom).oneMinus();
  const crag = outcrop.g.mul(1.12).add(field.g.mul(0.36), grain.g.mul(near).mul(0.08));
  const cliffRelief = blocks.g.mul(19).add(ledges.g.mul(4.8)).mul(exposed, talus.mul(-0.82).add(1));
  const detail = low ? float(0) : crag.mul(exposed).add(grain.b.mul(near, 0.038),
    sod.g.mul(near, exposed.oneMinus(), 0.032));
  const gravelCover = shoulder.max(strand);
  const gravelRelief = gravel.a.sub(0.65).mul(0.075, compacted.mul(-0.44).add(1), near);
  const strength = snow.mul(-0.95).add(1).mul(cozy.mul(-0.32).add(1));
  const relief = mix(cliffRelief.add(detail), gravelRelief, gravelCover).add(litterRelief).mul(strength).toVar();
  const dx = positionView.dFdx();
  const dy = positionView.dFdy();
  // On nearby cliffs, let the ledge planes catch light along their actual edges.
  const plane = dx.cross(dy).normalize();
  const facets = smoothstep(0.35, 0.78, nWorld.y.oneMinus()).mul(smoothstep(100, 480, zoom).oneMinus(), 0.59);
  const n = mix(normalViewGeometry, plane.mul(dot(plane, normalViewGeometry).sign()), facets).normalize();
  const across = dy.cross(n);
  const along = n.cross(dx);
  const determinant = dot(dx, across);
  // Surface-gradient bump mapping keeps the relief oriented across all three projections.
  // Blend surface gradients so material boundaries cannot turn into raised seams.
  const slope = mix(mix(vec2(relief.dFdx(), relief.dFdy()).add(residual.xy.mul(0.73)),
    vec2(outcrop.g.dFdx(), outcrop.g.dFdy()).mul(strength, low ? 0.82 : 1.6), wall.max(foot)),
    vec2(gravel.a.dFdx(), gravel.a.dFdy()).mul(strength, 0.08), apron);
  const gradient = across.mul(slope.x).add(along.mul(slope.y))
    .mul(determinant.sign());
  material.normalNode = n.mul(determinant.abs().max(0.0000001)).sub(gradient).normalize();
  return material;
}
