import { traceCoverage } from './trace-range.js';
import { rainPhase } from './rain-phase.js';
import { traceFunction } from './trace-function.js';
import { Break, Fn, If, Loop, color, float, int, getDistanceAttenuation, interleavedGradientNoise, mix, screenCoordinate, smoothstep, uniform, vec3, vec4 } from 'three/tsl';

// The directional light is already divided by pi. This is 4pi times
// Henyey-Greenstein so a unit sphere has mean response one.
function phase(cosine, g) {
  return float(1 - g*g).div(float(1 + g*g).sub(cosine.mul(2*g)).pow(1.5));
}

// Integrate the inhomogeneous fog along either leg of a light path.
// Terraced banks vary most strongly with height, so a single density
// at the receiver can leave a long beam entirely clear or opaque.
export function fogTransmission(start, offset, densityAt, steps = int(8)) {
  const total = float(0).toVar();
  Loop({ start: int(0), end: steps, type: 'int' }, ({ i }) => {
    const sample = start.add(offset.mul(float(i).add(0.5).div(float(steps))));
    total.addAssign(densityAt(sample));
  });
  return total.mul(offset.length()).div(float(steps)).negate().exp();
}

export const SCATTER_RANGE = 88;

// A point on the 88 m camera march has at least 360 m left in the
// snapped fog field. Follow the slope of the actual bank toward the sun.
// Midpoints of quadratic intervals resolve the layer closest to the eye.
export function solarDepth(point, sun, densityAt) {
  const depth = float(0).toVar(), near = float(0).toVar();
  Loop(24, ({ i }) => {
    const far = float(i).add(1).div(24).pow2().mul(360).toVar();
    const pos = point.add(sun.mul(near.add(far).mul(0.5)));
    depth.addAssign(densityAt(pos).mul(far.sub(near)));
    near.assign(far);
  });
  return depth;
}

// HG + Draine fit for 8 micrometre droplets (Jendersie & d’Eon, 2023).
// The diameter is a choice for the rolling ground fog, separate from rain.
const d = 8;
const narrow = Math.exp(-0.0990567 / (d - 1.67154));
const broad = Math.exp(-2.20679 / (d + 3.91029)) - 0.428934;
const alpha = Math.exp(3.62489 - 8.29288 / (d + 5.52825));
const fraction = Math.exp(-0.599085 / (d - 0.641583)) - 0.665888;
const meanD = broad * (1 + alpha * (3 + 2*broad*broad)/5) / (1 + alpha * (1 + 2*broad*broad)/3);
const mean = narrow * (1 - fraction) + meanD * fraction;

function lobe(cosine, g) {
  // Keep the very small denominator well-conditioned looking into the sun.
  const r = g.oneMinus();
  return r.mul(g.add(1)).div(r.pow2().add(cosine.oneMinus().mul(2, g)).pow(1.5));
}

export function fogSunResponse(cosine, depth) {
  // Approximate collisions on the light leg as two independent Poisson
  // processes. E[g^N] = exp(rate * (g-1)). Keeping paths with no wide
  // deflection separate preserves the halo even in an optically thick bank.
  const collisions = depth.mul(0.97).toVar();
  const rate = collisions.mul(fraction).toVar();
  const zero = rate.negate().exp().toVar();
  const axial = collisions.mul((1 - fraction)*(narrow - 1)).exp().toVar();
  const peak = lobe(cosine, axial.mul(narrow));
  const g = axial.mul(broad).toVar();
  const a = axial.pow2().mul(alpha);
  const draine = lobe(cosine, g).mul(cosine.pow2().mul(a).add(1))
    .div(g.pow2().mul(2).add(1).mul(a, 1/3).add(1));
  // Replace higher orders with a normalized lobe matching the conditional
  // first moment given at least one wide deflection before this parcel.
  const wideMoment = rate.mul(meanD - 1).exp().sub(zero).div(zero.oneMinus().max(1e-6));
  const tail = lobe(cosine, wideMoment.mul(axial, mean));
  const survival = depth.mul(-0.03).exp();
  return mix(tail, mix(peak, draine, fraction), zero).mul(survival);
}

// Clip a camera ray against the five outer planes of the dipped beam.
// The side and elevation limits include the near-field offsets in lowBeam.
// Clipping before the angle transform matters when only a tiny part of the
// line of sight crosses the cutoff. Otherwise a single stratum can carry
// almost the entire integral, especially when looking into the headlights.
function beamInterval(weather, delta, ray, reach) {
  const near = float(0).toVar(), far = float(1).toVar();
  const clip = (plane, margin) => {
    const a = float(margin).sub(delta.dot(plane)).toVar();
    const b = a.add(ray.dot(plane).mul(reach)).toVar();
    const crossing = a.abs().div(a.abs().add(b.abs()).max(1e-8)).toVar();
    near.assign(a.lessThan(0).select(near.max(crossing), near));
    far.assign(b.lessThan(0).select(a.lessThan(0).select(0, far.min(crossing)), far));
  };
  clip(weather.aim, 0);
  const span = weather.aim.mul(0.49);
  clip(span.add(weather.right), 0.11);
  clip(span.sub(weather.right), 0.11);
  clip(weather.aim.mul(0.025).sub(weather.up), 0.025 * 0.3);
  clip(weather.aim.mul(0.38).add(weather.up), 0.38 * 0.3);
  return { near: near.mul(reach), far: far.mul(reach) };
}

function dropletScatter(eye, ray, delta, t, r, cosine, sourceDensity, extinction, densityAt, fog) {
  const scatter = rainPhase(cosine);
  // Both legs travel through the same local shower. The view
  // leg integrates exactly. Simpson's rule follows the density
  // along the oblique segment from the finite lamp to the drop.
  const density = t.mul(-1/86).exp().toVar();
  const midpoint = delta.add(ray.mul(t)).length().mul(-0.5/86).exp();
  const opticalPath = density.oneMinus().mul(86)
    .add(sourceDensity.add(midpoint.mul(4), density).mul(r, 1/6));
  const transmission = opticalPath.mul(extinction).negate().exp().toVar();
  const incident = scatter.mul(extinction, density, 0.91).toVar();
  if (densityAt) {
    If(fog.greaterThan(0), () => {
      // Visibility includes fog between each lens and the
      // parcel. Attenuate its return leg through the same field.
      const segment = ray.mul(t).toVar();
      transmission.mulAssign(fogTransmission(eye, segment, densityAt));
      const mist = densityAt(eye.add(segment));
      const response = phase(cosine, 0.77).mul(0.83).add(0.17);
      incident.addAssign(vec3(mist.mul(response, 0.97)));
    });
  }
  return incident.mul(transmission);
}

// Equiangular sampling, Kulla and Fajardo (2012). At the foot of the
// perpendicular to the viewing ray the inverse-square source is brightest.
// Integrating in angle cancels that singularity. A finite aperture makes
// the on-axis case continuous when the eye looks straight into a lamp.
export function scatteredBeam(weather, eye, ray, reach, jitter, extinction, visibility, densityAt, fog = weather.fog, count = int(48)) {
  const glow = vec3(0).toVar();
  for (const { light, origin } of weather.headlights) {
    const source = uniform(light.color.clone().multiplyScalar(light.intensity/(4*Math.PI)));
    const delta = origin.sub(eye).toVar();
    const sourceDensity = delta.length().mul(-1/86).exp().toVar();
    const middle = delta.dot(ray).toVar();
    const perpendicular = delta.sub(ray.mul(middle)).toVar();
    const distance = perpendicular.dot(perpendicular).add(0.10 ** 2).sqrt().toVar();
    const { near, far } = beamInterval(weather, delta, ray, reach);
    const start = near.sub(middle).div(distance).atan().toVar();
    const step = far.sub(middle).div(distance).atan().sub(start).max(0).div(float(count)).toVar();
    const sum = vec3(0).toVar();
    const axis = weather.aim.sub(weather.up.mul(0.035)).normalize();
    const cone = Math.cos(light.angle), core = Math.cos(light.angle * (1 - light.penumbra));
    If(step.greaterThan(0), () => {
      Loop({ start: int(0), end: count, type: 'int' }, ({ i }) => {
        // Mirror the two offsets in each pair. Their first moment is
        // exact even before temporal accumulation.
        const shift = i.mod(2).equal(0).select(jitter, jitter.oneMinus());
        const angle = start.add(step.mul(float(i).add(shift)));
        const along = angle.tan().mul(distance).toVar();
        const offset = ray.mul(along).sub(perpendicular).toVar();
        const r = offset.length().max(0.001).toVar();
        const dir = offset.div(r).toVar();
        const beam = weather.lowBeam(offset).mul(smoothstep(cone, core, dir.dot(axis))).toVar();
        If(beam.greaterThan(0.0001).and(r.lessThan(light.distance)), () => {
          const cosine = dir.dot(ray).negate().clamp(-1, 1);
          const t = middle.add(along).max(0).toVar();
          const scatter = dropletScatter(eye, ray, delta, t, r, cosine, sourceDensity, extinction, densityAt, fog);
          const falloff = getDistanceAttenuation({
            lightDistance: r, cutoffDistance: float(light.distance), decayExponent: float(light.decay),
          });
          const jacobian = along.pow2().add(distance.pow2()).div(distance);
          sum.addAssign(visibility(beam, origin, offset).mul(scatter, falloff, jacobian));
        });
      });
    });
    glow.addAssign(source.mul(sum, step));
  }
  return glow;
}

// Stratify over the actual projected rear lenses. A continuous light
// bar and two separated lamps cast different halos. In each group of
// four adjacent area samples, choose one per frame and compensate for it.
export function scatteredRear(eye, ray, reach, jitter, extinction, visibility, densityAt, fog, rear, axis, steps = int(12)) {
  const sum = vec3(0).toVar();
  Loop(4, ({ i }) => {
    const shift = jitter.add(float(i).mul(0.618034)).fract();
    const lens = rear(i.mul(4).add(int(shift.mul(4)))).toVar();
    const delta = lens.xyz.sub(eye).toVar();
    const middle = delta.dot(ray).toVar();
    const perp = delta.sub(ray.mul(middle)).toVar();
    const r2 = perp.dot(perp).toVar();
    // Clip to the back half-space of the lens, the receiver and an
    // 18 m light radius. The small source radius regularizes on-axis rays.
    const half = float(18**2).sub(r2).max(0).sqrt();
    const dz = ray.dot(axis).toVar();
    const z = delta.dot(axis);
    const cross = z.div(dz.lessThan(0).select(-1,1).mul(dz.abs().max(1e-7)));
    const near = middle.sub(half).max(0,dz.greaterThanEqual(0).select(cross,0)).toVar();
    const far = middle.add(half).min(reach,dz.lessThan(0).select(cross,reach)).toVar();
    If(far.greaterThan(near).and(lens.w.greaterThan(0)), () => {
      const radius = r2.add(0.045**2).sqrt().toVar();
      const start = near.sub(middle).div(radius).atan().toVar();
      const step = far.sub(middle).div(radius).atan().sub(start).div(float(steps)).toVar();
      const sourceDensity = delta.length().mul(-1/86).exp().toVar();
      const energy = vec3(0).toVar();
      Loop({name:'j', type:'int', start:int(0), end:int(steps)}, ({ j }) => {
        const u = j.mod(2).equal(0).select(jitter,jitter.oneMinus());
        const along = start.add(step.mul(float(j).add(u))).tan().mul(radius).toVar();
        const offset = ray.mul(along).sub(perp).toVar();
        const r = offset.length().max(0.001).toVar();
        const projected = axis.dot(offset).div(r).clamp(0,1);
        const cosine = along.negate().div(r).clamp(-1,1);
        const t = middle.add(along).max(0).toVar();
        const scatter = dropletScatter(eye,ray,delta,t,r,cosine,sourceDensity,extinction,densityAt,fog);
        const visible = visibility(projected, lens.xyz, offset);
        energy.addAssign(scatter.mul(visible, smoothstep(12,18,r).oneMinus()));
      });
      // The equiangular Jacobian cancels the softened inverse-square
      // falloff. lens.w already includes the stratum's projected area.
      sum.addAssign(energy.mul(lens.w,step).div(radius));
    });
  });
  return sum.mul(vec3(1,0.012,0.004),4/(4*Math.PI));
}

// Transfer along one reflected segment. Use world-space positions here
// so a reflected ray can re-enter the local shower or skim a fog bank.
// The caller supplies premultiplied radiance and the share of the path
// ending at this surface. Transmission through glass continues separately.
export function reflectionAir(landscape, eye, skyRGB, sunRGB, sunDepth, sunOcclusion) {
  const { weather, clouds, airTint, traceCenter, sunDirection: sun, mountainLight } = landscape;
  return traceFunction(([start, dir, distance, radiance, share], builder) => {
    if (builder.context.dryWeather) return radiance;
    const result = vec3(radiance).toVar();
    If(weather.fog.add(weather.rain).greaterThan(0).and(share.greaterThan(0)), () => {
      const range = distance.clamp(0, 360).toVar();
      const mistLight = color('#c3d1df').mul(airTint).add(color('#303541'));
      const rainLight = skyRGB.mul(mix(vec3(0.81), vec3(0.116,0.195,0.38), landscape.night));
      const passed = float(1).toVar(), near = float(0).toVar();
      const weight = float(0).toVar(), moment = float(0).toVar();
      const extra = vec3(0).toVar();
      Loop(16, ({ i }) => {
        const far = float(i).add(1).div(16).pow2().mul(range).toVar();
        const t = far.add(near).mul(0.5).toVar();
        const point = start.add(dir.mul(t)).toVar();
        const mist = float(0).toVar(), spill = float(0).toVar();
        If(weather.fog.greaterThan(0), () => {
          const bank = weather.mistAt(point, clouds.volume);
          mist.assign(bank.density);
          spill.assign(bank.spill);
        });
        const rain = point.sub(eye).length().mul(-1/86).exp().mul(weather.rain, 6.9*Math.LN10/10000);
        const density = mist.add(rain).toVar();
        const segment = far.sub(near).mul(density).negate().exp().toVar();
        const lost = passed.mul(segment.oneMinus()).toVar();
        const fogPart = lost.mul(mist.div(density.max(1e-8))).toVar();
        extra.addAssign(rainLight.mul(lost.sub(fogPart)));
        extra.addAssign(mistLight.mul(fogPart, spill.mul(0.64).add(0.83), 0.27));
        weight.addAssign(fogPart);
        moment.addAssign(t.mul(fogPart));
        passed.mulAssign(segment);
        near.assign(far);
        If(passed.lessThan(0.001), () => { Break(); });
      });
      // One lighting evaluation at the mean scattering distance. Resolve
      // the full density integral even for a path under a thin bank.
      If(weight.greaterThan(0.0001), () => {
        const point = start.add(dir.mul(moment.div(weight))).toVar();
        const local = point.sub(traceCenter).toVar();
        const coverage = traceCoverage(local, landscape);
        const visible = mountainLight.visibilityAt(point).mul(clouds.shadowAt(point)).toVar();
        If(visible.greaterThan(0.001).and(coverage.greaterThan(0)), () => {
          visible.mulAssign(sunOcclusion(local, vec3(0), sun, false).mul(coverage).oneMinus());
        });
        If(visible.greaterThan(0.001), () => {
          const phase = fogSunResponse(dir.dot(sun).clamp(-1,1), sunDepth(point));
          extra.addAssign(sunRGB.mul(phase, visible, weight, 0.23));
        });
        extra.addAssign(skyRGB.mul(weight, 0.73));
      });
      result.assign(radiance.mul(passed).add(extra.mul(share)));
    });
    return result;
  }, { start: 'vec3', dir: 'vec3', distance: 'float', radiance: 'vec3', share: 'float', return: 'vec3' });
}

export function traceAir(landscape, view, viewToWorld, sunRGB, sunOcclusion, rotation, visibility, skyRGB, probe, sunDepth, rear, fromCar, steps = int(32), pixel = screenCoordinate.xy) {
  const { weather, mountainLight, clouds, sunDirection: sun, traceCenter } = landscape;
  return Fn((_, { context }) => {
    // Dry air still scatters sunlight through the aerosol layer. Only
    // omit contributions that require a fog bank or a shower.
    const dry = context.dryWeather;
    const scatter = float(0).toVar(), passed = float(1).toVar();
    const origin = viewToWorld.mul(vec4(0, 0, 0, 1)).xyz.toVar();
    const ray = viewToWorld.mul(vec4(view, 0)).xyz.normalize().toVar();
    const reach = view.length().min(SCATTER_RANGE).toVar();
    const cos = ray.dot(sun).clamp(-1, 1).toVar();
    const response = phase(cos, 0.73).mul(0.76).add(phase(cos, -0.18).mul(0.24)).toVar();
    // A fixed sampling phase on the coarse driving grid projects the noise
    // pattern onto the fog. Use segment midpoints for that grid. Stationary
    // refinement still rotates the strata and integrates over the sequence.
    const moving = steps.lessThan(32);
    const noise = interleavedGradientNoise(pixel).add(rotation.div(2*Math.PI)).fract();
    const jitter = moving.select(float(0.5), noise).toVar();
    const extra = vec3(0).toVar(), rainThrough = float(1).toVar();
    // ITU-R P.1817-1 strong rain (25 mm/h), 6.9 dB/km in natural units.
    const extinction = weather.rain.mul(6.9 * Math.LN10 / 10000);
    if (!dry) If(weather.rain.greaterThan(0), () => {
      // Local shower with an exponential density envelope. Integrate it to
      // the actual receiver. A distant peak should see only the thickness
      // of this shower. The rolling fog has its own extinction and lamps.
      const length = view.length().mul(-1/86).exp().oneMinus().mul(86);
      rainThrough.assign(length.mul(extinction).negate().exp());
      const ambient = skyRGB.mul(mix(vec3(0.81), vec3(0.116, 0.195, 0.38), landscape.night));
      extra.assign(ambient.mul(rainThrough.oneMinus()));
    });
    // With haze and fog disabled there are no scattering particles.
    // Rain and lamp transmission are evaluated separately.
    const haze = landscape.haze.greaterThan(0);
    const scatterAir = dry ? haze : weather.rain.lessThan(1).and(haze).or(weather.fog.greaterThan(0));
    If(landscape.traceEnabled.greaterThan(0).and(scatterAir), () => {
      const near = float(0).toVar();
      Loop({ start: int(0), end: steps, type: 'int' }, ({ i }) => {
        const far = float(i).add(1).div(float(steps)).pow2().mul(SCATTER_RANGE).min(reach).toVar();
        const ds = far.sub(near).toVar();
        const point = origin.add(ray.mul(near.add(ds.mul(jitter)))).toVar();
        const local = point.sub(traceCenter).toVar();
        const coverage = traceCoverage(local, landscape).toVar();
        const aerosol = point.y.max(0).mul(-1/170).exp().mul(0.00175, landscape.haze);
        const mist = float(0).toVar();
        if (!dry) If(weather.fog.greaterThan(0), () => {
          mist.assign(weather.mistAt(point, clouds.volume).density);
        });
        const density = aerosol.add(mist).toVar();
        const transmission = ds.mul(density).negate().exp().toVar();
        const weight = passed.mul(transmission.oneMinus()).toVar();
        if (!dry) If(mist.greaterThan(0.0001), () => {
          // Paired directions cover opposite hemispheres. Rotate them
          // through the volume and across temporal samples so a trunk
          // can shelter the bank even if it is behind the camera.
          const y = float(i).mul(0.41421356).add(jitter).fract().toVar();
          const angle = float(i).mul(2.39996323).add(rotation);
          const side = y.pow2().oneMinus().sqrt();
          const axis = vec3(angle.cos().mul(side), y, angle.sin().mul(side)).toVar();
          const incoming = vec3(0).toVar();
          for (const dir of [axis, axis.negate()]) {
            const hit = probe(local, dir, 0.48, 42, false).mul(coverage).toVar();
            // The full-resolution tree pass already binds the surface guides.
            // Reuse the diffuse sky for fog to stay within 16 sampled textures.
            const sky = context.treeAir ? skyRGB : landscape.skyProbe.sample(dir, 3);
            incoming.addAssign(hit.rgb.add(sky.mul(hit.a.oneMinus(), 0.48)));
          }
          extra.addAssign(incoming.mul(weight, mist.div(density.max(0.0001)), 0.365));
        });
        const visible = mountainLight.visibilityAt(point).mul(clouds.shadowAt(point)).toVar();
        If(coverage.greaterThan(0).and(visible.greaterThan(0.001)), () => {
          const blocked = sunOcclusion(local, vec3(0), sun, false);
          visible.mulAssign(blocked.mul(coverage).oneMinus());
        });
        // Analytic integral for constant density within a segment.
        const angular = float(response).toVar();
        if (!dry) If(weather.fog.greaterThan(0).and(visible.greaterThan(0.001)), () => {
          const depth = sunDepth(point).toVar();
          const droplets = fogSunResponse(cos, depth);
          angular.assign(mix(response.mul(depth.negate().exp()), droplets, mist.div(density.max(0.0001))));
        });
        scatter.addAssign(weight.mul(visible, angular));
        passed.mulAssign(transmission);
        near.assign(far);
        If(far.greaterThanEqual(reach).or(passed.lessThan(0.004)), () => { Break(); });
      });
    });
    if (dry) return vec4(sunRGB.mul(scatter, 0.23), 1);
    // Preserve the endpoints and mirrored strata of the lens integrals.
    // Motion history supplies the remaining equiangular samples.
    const litFog = weather.fog.mul(landscape.traceEnabled);
    If(weather.beam.greaterThan(0).and(weather.rain.add(litFog).greaterThan(0)), () => {
      const densityAt = point => weather.mistAt(point, clouds.volume).density;
      extra.addAssign(scatteredBeam(weather, origin, ray, reach, jitter, extinction, visibility, densityAt, litFog, moving.select(int(8), int(48))));
    });
    if (rear) {
      If(rear.power.greaterThan(0).and(weather.rain.add(litFog).greaterThan(0)), () => {
        const densityAt = point => weather.mistAt(point, clouds.volume).density;
        const lens = i => rear.lens(i, fromCar, traceCenter);
        const axis = fromCar.mul(vec4(0,0,1,0)).xyz;
        extra.addAssign(scatteredRear(origin,ray,reach,jitter,extinction,visibility,densityAt,litFog,lens,axis,moving.select(int(2), int(12))));
      });
    }
    return vec4(sunRGB.mul(scatter, 0.23).add(extra), rainThrough);
  })();
}
