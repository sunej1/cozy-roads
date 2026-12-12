import { Break, Fn, If, Loop, float, interleavedGradientNoise, screenCoordinate, smoothstep, vec3, vec4 } from 'three/tsl';

// The directional light is already divided by pi. This is 4pi times
// Henyey-Greenstein so a unit sphere has mean response one.
function phase(cosine, g) {
  return float(1 - g*g).div(float(1 + g*g).sub(cosine.mul(2*g)).pow(1.5));
}

export function traceAir(landscape, view, viewToWorld, sunRGB, sunOcclusion, rotation) {
  const { weather, mountainLight, clouds, sunDirection: sun, traceCenter } = landscape;
  return Fn(() => {
    const scatter = float(0).toVar(), passed = float(1).toVar();
    const origin = viewToWorld.mul(vec4(0, 0, 0, 1)).xyz.toVar();
    const ray = viewToWorld.mul(vec4(view, 0)).xyz.normalize().toVar();
    const reach = view.length().min(88).toVar();
    const cos = ray.dot(sun).clamp(-1, 1).toVar();
    const response = phase(cos, 0.73).mul(0.76).add(phase(cos, -0.18).mul(0.24));
    If(landscape.traceEnabled.greaterThan(0).and(weather.rain.lessThan(1)), () => {
      // Interleaved gradient noise moves the sample within each segment.
      // TAA combines neighbouring visibility estimates as the sequence rotates.
      const jitter = interleavedGradientNoise(screenCoordinate.xy).add(rotation.div(2*Math.PI)).fract().toVar();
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
    return sunRGB.mul(scatter, response, 0.23);
  })();
}
