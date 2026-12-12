import { If, float, getDistanceAttenuation, smoothstep, uniform, vec3 } from 'three/tsl';

// Visible light on the actual front lens. Reject coloured turn indicators
// and the separate fog lamps. The dipped beam has a sharp vertical cutoff,
// while scattering inside the housing remains visible from higher angles.
export function frontEmission(weather, local, toEye, tint, height) {
  const lens = smoothstep(0.105, 0.135, local.y.sub(height).abs()).oneMinus()
    .mul(smoothstep(1.1, 1.5, local.z.negate()));
  const neutral = tint.r.min(tint.g, tint.b).clamp(0, 1);
  const axis = weather.aim.dot(toEye).clamp(0, 1);
  const intensity = weather.lowBeam(toEye.mul(12)).mul(36).add(axis.pow(14).mul(7), axis.mul(0.35));
  return vec3(1, 0.79, 0.51).mul(neutral.pow(1.5), intensity, weather.beam, lens);
}

// Extra return above the diffuse component. The squared chord between
// surface-to-eye and surface-to-lamp stays accurate at small observation
// angles. These are visual fits, not measured sheeting or paint grades.
export function retroGain(incident, outgoing, stripe, rain) {
  const chord = incident.add(outgoing).toVar();
  const width = stripe ? 0.037 : 0.027;
  const peak = stripe ? rain.mul(-0.76).add(1).mul(42) : float(420);
  return peak.div(chord.dot(chord).div(width * width).add(1).pow2());
}

// Evaluate moving lights at a secondary surface. This contribution follows
// the lamp pose every frame without waiting for a new static radiance bake.
export function headlightBounce(weather, center, visibility) {
  const sources = weather.headlights.map(({ light, origin }) => ({
    origin,
    axis: weather.aim.sub(weather.up.mul(0.035)).normalize(),
    cone: Math.cos(light.angle), core: Math.cos(light.angle * (1 - light.penumbra)),
    intensity: uniform(light.color.clone().multiplyScalar(light.intensity / Math.PI)),
    range: float(light.distance), decay: float(light.decay),
  }));
  return (point, normal, material, direction, retro = null) => {
    const outgoing = vec3(0).toVar();
    If(weather.beam.greaterThan(0), () => {
      const surface = point.add(center).toVar();
      const leaf = material.a.greaterThan(0.5);
      const facing = leaf.and(normal.dot(direction).greaterThan(0)).select(normal.negate(), normal).toVar();
      for (const source of sources) {
        const { origin, axis, cone, core, intensity, range, decay } = source;
        const ray = surface.sub(origin).toVar();
        const distance = ray.length().max(0.001).toVar();
        const incident = ray.div(distance).toVar();
        const spot = smoothstep(cone, core, axis.dot(incident));
        const cos = facing.dot(incident).negate();
        const projected = leaf.select(cos.max(cos.mul(-0.48)), cos.max(0));
        const beam = weather.lowBeam(ray).mul(spot, projected).toVar();
        If(beam.greaterThan(0.0001).and(distance.lessThan(range)), () => {
          const falloff = getDistanceAttenuation({ lightDistance: distance, cutoffDistance: range, decayExponent: decay });
          const gain = retro ? retroGain(incident, direction.negate(), retro === 'stripe', weather.rain) : 1;
          outgoing.addAssign(intensity.mul(visibility(beam, origin, ray), falloff, gain));
        });
      }
    });
    return outgoing.mul(material.rgb);
  };
}
