import { Vector4 } from 'three/webgpu';
import { If, Loop, float, getDistanceAttenuation, int, smoothstep, uniform, uniformArray, vec3 } from 'three/tsl';
import { traceFunction } from './trace-function.js';
import { sampleLenses } from './trace-rear.js';

const COUNT = 16;

// Stratify a single headlamp using the actual contributing lens faces.
// The left and right dipped beams have equal total power. Offsets on the
// opposite side mirror those of the positive-X mount, including light bars.
export function frontSamples(faces, mount) {
  const points = sampleLenses(faces, COUNT);
  if (points[0].w === 0) {
    for (const p of points) p.set(mount.x, mount.y, mount.z, 0);
  }
  return points;
}

export function makeFrontLighting(weather, visibility) {
  const positions = Array.from({length: 2*COUNT}, () => new Vector4());
  const lenses = uniformArray(positions, 'vec4');
  const { light } = weather.headlights[0];
  const intensity = uniform(light.color.clone().multiplyScalar(light.intensity / COUNT));
  const cone = Math.cos(light.angle), core = Math.cos(light.angle * (1-light.penumbra));
  const count = uniform(2*COUNT, 'int');
  const shade = traceFunction(([point, normal, eye, albedo, roughness]) => {
    const sum = vec3(0).toVar();
    const nV = normal.dot(eye).clamp(0.0001,1).toVar();
    const axis = weather.aim.sub(weather.up.mul(0.035)).normalize();
    If(weather.beam.greaterThan(0).and(point.distance(lenses.element(0).xyz).lessThan(light.distance+3)), () => {
      Loop({ start: int(0), end: count, type: 'int' }, ({ i }) => {
        const lens = lenses.element(i).toVar();
        const ray = point.sub(lens.xyz).toVar();
        const distance = ray.length().max(0.001).toVar();
        const incoming = ray.div(distance).toVar();
        const nL = normal.dot(incoming).negate().clamp(0,1).toVar();
        const beam = weather.lowBeam(ray).mul(smoothstep(cone, core, incoming.dot(axis))).toVar();
        If(nL.greaterThan(0).and(beam.greaterThan(0.0001)), () => {
          const h = eye.sub(incoming).normalize().toVar();
          const nH = normal.dot(h).clamp(0,1);
          // Broaden the microfacet distribution by the solid angle of
          // this part of the lens. Total intensity stays fixed.
          const a2 = roughness.pow4().add(lens.w.div(distance.pow2().mul(Math.PI))).max(0.00004).toVar();
          const d = a2.div(nH.pow2().mul(a2.sub(1)).add(1).pow2().mul(Math.PI));
          const mask = cos => a2.mul(cos.pow2().oneMinus()).add(cos.pow2()).sqrt();
          const g = float(0.5).div(nL.mul(mask(nV)).add(nV.mul(mask(nL))).max(0.00001));
          const f = eye.dot(h).clamp(0,1).oneMinus().pow(5).mul(0.96).add(0.04);
          const brdf = albedo.div(Math.PI).add(f.mul(d,g));
          const attenuation = getDistanceAttenuation({
            lightDistance: distance, cutoffDistance: float(light.distance), decayExponent: float(light.decay),
          });
          sum.addAssign(brdf.mul(nL, attenuation, visibility(beam, lens.xyz, ray)));
        });
      });
    });
    return sum.mul(intensity);
  }, { point: 'vec3', normal: 'vec3', eye: 'vec3', albedo: 'vec3', roughness: 'float', return: 'vec3' });
  let offsets;
  return {
    shade,
    update(model, faces, phase = null) {
      if (faces) offsets = frontSamples(faces, model.lensCenter);
      if (!weather.beam.value) return;
      // Interleave opposing strata across the lens. Over eight temporal
      // samples each physical source has the same projected area and flux.
      const perLamp = phase === null ? COUNT : 2;
      const stride = COUNT / perLamp;
      count.value = 2 * perLamp;
      intensity.value.copy(light.color).multiplyScalar(light.intensity / perLamp);
      for (let i = 0; i < count.value; i++) {
        const { x,y,z,w } = offsets[(i%perLamp)*stride + ((phase ?? 0)*5)%stride];
        const spot = positions[i];
        spot.set(i < perLamp ? x : -x, y, z, 1).applyMatrix4(model.root.matrixWorld);
        spot.w = w;
      }
    },
  };
}
