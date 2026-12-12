import { rainPhase } from './rain-phase.js';
import { Break, Fn, If, Loop, float, getDistanceAttenuation, interleavedGradientNoise, mix, screenCoordinate, smoothstep, uniform, vec3, vec4 } from 'three/tsl';

// The directional light is already divided by pi. This is 4pi times
// Henyey-Greenstein so a unit sphere has mean response one.
function phase(cosine, g) {
  return float(1 - g*g).div(float(1 + g*g).sub(cosine.mul(2*g)).pow(1.5));
}

// Integrate the inhomogeneous fog along either leg of a light path.
// Terraced banks vary most strongly with height, so a single density
// at the receiver can leave a long beam entirely clear or opaque.
export function fogTransmission(start, offset, densityAt) {
  const total = float(0).toVar();
  Loop(8, ({ i }) => {
    const sample = start.add(offset.mul(float(i).add(0.5).div(8)));
    total.addAssign(densityAt(sample));
  });
  return total.mul(offset.length(), -1/8).exp();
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

// Equiangular sampling, Kulla and Fajardo (2012). At the foot of the
// perpendicular to the viewing ray the inverse-square source is brightest.
// Integrating in angle cancels that singularity. A finite aperture makes
// the on-axis case continuous when the eye looks straight into a lamp.
export function scatteredBeam(weather, eye, ray, reach, jitter, extinction, visibility, densityAt, fog = weather.fog) {
  const glow = vec3(0).toVar();
  const count = 48;
  for (const { light, origin } of weather.headlights) {
    const source = uniform(light.color.clone().multiplyScalar(light.intensity/(4*Math.PI)));
    const delta = origin.sub(eye).toVar();
    const sourceDensity = delta.length().mul(-1/86).exp().toVar();
    const middle = delta.dot(ray).toVar();
    const perpendicular = delta.sub(ray.mul(middle)).toVar();
    const distance = perpendicular.dot(perpendicular).add(0.10 ** 2).sqrt().toVar();
    const { near, far } = beamInterval(weather, delta, ray, reach);
    const start = near.sub(middle).div(distance).atan().toVar();
    const step = far.sub(middle).div(distance).atan().sub(start).max(0).div(count).toVar();
    const sum = vec3(0).toVar();
    const axis = weather.aim.sub(weather.up.mul(0.035)).normalize();
    const cone = Math.cos(light.angle), core = Math.cos(light.angle * (1 - light.penumbra));
    If(step.greaterThan(0), () => {
      Loop(count, ({ i }) => {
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
          const scatter = rainPhase(cosine);
          // Both legs travel through the same local shower. The view
          // leg integrates exactly. Simpson's rule follows the density
          // along the oblique segment from the finite lamp to the drop.
          const t = middle.add(along).max(0).toVar();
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
          const falloff = getDistanceAttenuation({
            lightDistance: r, cutoffDistance: float(light.distance), decayExponent: float(light.decay),
          });
          const jacobian = along.pow2().add(distance.pow2()).div(distance);
          sum.addAssign(visibility(beam, origin, offset).mul(transmission, incident, falloff, jacobian));
        });
      });
    });
    glow.addAssign(source.mul(sum, step));
  }
  return glow;
}

export function traceAir(landscape, view, viewToWorld, sunRGB, sunOcclusion, rotation, visibility, skyRGB, probe) {
  const { weather, mountainLight, clouds, sunDirection: sun, traceCenter } = landscape;
  return Fn(() => {
    const scatter = float(0).toVar(), passed = float(1).toVar();
    const origin = viewToWorld.mul(vec4(0, 0, 0, 1)).xyz.toVar();
    const ray = viewToWorld.mul(vec4(view, 0)).xyz.normalize().toVar();
    const reach = view.length().min(88).toVar();
    const cos = ray.dot(sun).clamp(-1, 1).toVar();
    const response = phase(cos, 0.73).mul(0.76).add(phase(cos, -0.18).mul(0.24));
    const jitter = interleavedGradientNoise(screenCoordinate.xy).add(rotation.div(2*Math.PI)).fract().toVar();
    const extra = vec3(0).toVar(), rainThrough = float(1).toVar();
    // ITU-R P.1817-1 strong rain (25 mm/h), 6.9 dB/km in natural units.
    const extinction = weather.rain.mul(6.9 * Math.LN10 / 10000);
    If(weather.rain.greaterThan(0), () => {
      // Local shower with an exponential density envelope. Integrate it to
      // the actual receiver. A distant peak should see only the thickness
      // of this shower. The rolling fog has its own extinction and lamps.
      const length = view.length().mul(-1/86).exp().oneMinus().mul(86);
      rainThrough.assign(length.mul(extinction).negate().exp());
      const ambient = skyRGB.mul(mix(vec3(0.81), vec3(0.116, 0.195, 0.38), landscape.night));
      extra.assign(ambient.mul(rainThrough.oneMinus()));
    });
    If(landscape.traceEnabled.greaterThan(0).and(weather.rain.lessThan(1).or(weather.fog.greaterThan(0))), () => {
      // Interleaved gradient noise moves the sample within each segment.
      // TAA combines neighbouring visibility estimates as the sequence rotates.
      const near = float(0).toVar();
      Loop(32, ({ i }) => {
        const far = float(i).add(1).div(32).pow2().mul(88).min(reach).toVar();
        const ds = far.sub(near).toVar();
        const point = origin.add(ray.mul(near.add(ds.mul(jitter)))).toVar();
        const local = point.sub(traceCenter).toVar();
        const extent = local.abs();
        const coverage = smoothstep(44, 62, extent.x.max(extent.y, extent.z)).oneMinus().toVar();
        const aerosol = point.y.max(0).mul(-1/170).exp().mul(0.00175, landscape.haze);
        const mist = float(0).toVar();
        If(weather.fog.greaterThan(0), () => {
          mist.assign(weather.mistAt(point, clouds.volume).density);
        });
        const density = aerosol.add(mist).toVar();
        const transmission = ds.mul(density).negate().exp().toVar();
        const weight = passed.mul(transmission.oneMinus()).toVar();
        If(mist.greaterThan(0.0001), () => {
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
            const sky = landscape.skyProbe.sample(dir, 3);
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
        scatter.addAssign(weight.mul(visible));
        passed.mulAssign(transmission);
        near.assign(far);
        If(far.greaterThanEqual(reach).or(passed.lessThan(0.004)), () => { Break(); });
      });
    });
    const litFog = weather.fog.mul(landscape.traceEnabled);
    If(weather.beam.greaterThan(0).and(weather.rain.add(litFog).greaterThan(0)), () => {
      const densityAt = point => weather.mistAt(point, clouds.volume).density;
      extra.addAssign(scatteredBeam(weather, origin, ray, reach, jitter, extinction, visibility, densityAt, litFog));
    });
    return vec4(sunRGB.mul(scatter, response, 0.23).add(extra), rainThrough);
  })();
}
