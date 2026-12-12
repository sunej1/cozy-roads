import { Break, Fn, If, Loop, float, getDistanceAttenuation, interleavedGradientNoise, mix, screenCoordinate, smoothstep, uniform, vec3, vec4 } from 'three/tsl';

// The directional light is already divided by pi. This is 4pi times
// Henyey-Greenstein so a unit sphere has mean response one.
function phase(cosine, g) {
  return float(1 - g*g).div(float(1 + g*g).sub(cosine.mul(2*g)).pow(1.5));
}

// Equiangular sampling, Kulla and Fajardo (2012). At the foot of the
// perpendicular to the viewing ray the inverse-square source is brightest.
// Integrating in angle cancels that singularity. A finite aperture makes
// the on-axis case continuous when the eye looks straight into a lamp.
export function rainBeam(weather, eye, ray, reach, jitter, extinction, visibility) {
  const glow = vec3(0).toVar();
  const count = 24;
  for (const { light, origin } of weather.headlights) {
    const source = uniform(light.color.clone().multiplyScalar(light.intensity/(4*Math.PI)));
    const delta = origin.sub(eye).toVar();
    const middle = delta.dot(ray).toVar();
    const perpendicular = delta.sub(ray.mul(middle)).toVar();
    const distance = perpendicular.dot(perpendicular).add(0.10 ** 2).sqrt().toVar();
    const start = middle.negate().div(distance).atan().toVar();
    const step = reach.sub(middle).div(distance).atan().sub(start).div(count).toVar();
    const sum = float(0).toVar();
    const axis = weather.aim.sub(weather.up.mul(0.035)).normalize();
    const cone = Math.cos(light.angle), core = Math.cos(light.angle * (1 - light.penumbra));
    Loop(count, ({ i }) => {
      const angle = start.add(step.mul(float(i).add(jitter)));
      const along = angle.tan().mul(distance).toVar();
      const offset = ray.mul(along).sub(perpendicular).toVar();
      const r = offset.length().max(0.001).toVar();
      const dir = offset.div(r).toVar();
      const beam = weather.lowBeam(offset).mul(smoothstep(cone, core, dir.dot(axis))).toVar();
      If(beam.greaterThan(0.0001).and(r.lessThan(light.distance)), () => {
        const cosine = dir.dot(ray).negate().clamp(-1, 1);
        const scatter = phase(cosine, 0.81).mul(0.82).add(phase(cosine, -0.32).mul(0.18));
        const transmission = r.add(middle, along).mul(extinction).negate().exp();
        const falloff = getDistanceAttenuation({
          lightDistance: r, cutoffDistance: float(light.distance), decayExponent: float(light.decay),
        });
        const jacobian = along.pow2().add(distance.pow2()).div(distance);
        sum.addAssign(visibility(beam, origin, offset).mul(transmission, scatter, falloff, jacobian));
      });
    });
    glow.addAssign(source.mul(sum, step, extinction, 0.91));
  }
  return glow;
}

export function traceAir(landscape, view, viewToWorld, sunRGB, sunOcclusion, rotation, visibility, skyRGB) {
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
    If(weather.rain.greaterThan(0), () => {
      // Local shower with an exponential density envelope. Integrate it to
      // the actual receiver. A distant peak should see only the thickness
      // of this shower. The rolling fog has its own extinction and lamps.
      const extinction = weather.rain.mul(0.0048);
      const length = view.length().mul(-1/86).exp().oneMinus().mul(86);
      rainThrough.assign(length.mul(extinction).negate().exp());
      const ambient = skyRGB.mul(mix(vec3(0.81), vec3(0.116, 0.195, 0.38), landscape.night));
      extra.assign(ambient.mul(rainThrough.oneMinus()));
      If(weather.beam.greaterThan(0), () => {
        const lamps = rainBeam(weather, origin, ray, reach, jitter, extinction, visibility);
        extra.addAssign(lamps.mul(weather.fog.mul(-0.84).add(1)));
      });
    }).ElseIf(landscape.traceEnabled.greaterThan(0), () => {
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
        const density = aerosol.toVar();
        If(weather.fog.greaterThan(0), () => {
          density.addAssign(weather.mistAt(point, clouds.volume).density);
        });
        const transmission = ds.mul(density).negate().exp().toVar();
        const visible = mountainLight.visibilityAt(point).mul(clouds.shadowAt(point)).toVar();
        If(coverage.greaterThan(0).and(visible.greaterThan(0.001)), () => {
          const blocked = sunOcclusion(local, vec3(0), sun, false);
          visible.mulAssign(blocked.mul(coverage).oneMinus());
        });
        // Analytic integral for constant density within a segment. The existing
        // weather pass already attenuates the surface and adds diffuse skylight.
        scatter.addAssign(passed.mul(transmission.oneMinus(), visible));
        passed.mulAssign(transmission);
        near.assign(far);
        If(far.greaterThanEqual(reach).or(passed.lessThan(0.004)), () => { Break(); });
      });
    });
    return vec4(sunRGB.mul(scatter, response, 0.23).add(extra), rainThrough);
  })();
}
