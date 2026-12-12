import { If, float, getDistanceAttenuation, smoothstep, uniform, vec3 } from 'three/tsl';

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
  return (point, normal, material, direction) => {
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
          outgoing.addAssign(intensity.mul(visibility(beam, origin, ray), falloff));
        });
      }
    });
    return outgoing.mul(material.rgb);
  };
}
