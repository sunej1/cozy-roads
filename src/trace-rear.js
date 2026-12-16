import { Vector4 } from 'three/webgpu';
import { If, Loop, float, int, smoothstep, uniform, uniformArray, vec3, vec4 } from 'three/tsl';
import { traceFunction } from './trace-function.js';

const COUNT = 16;

// Stratify the rear-facing luminous area of the actual imported lenses.
// A continuous light bar spreads samples across the vehicle, while two
// separate lights leave a gap. W is radiance times projected area in m².
export function sampleLenses(faces, count = COUNT) {
  const points = [];
  let total = 0;
  for (const { a, b, c, red } of faces) {
    const area = ((b.x-a.x)*(c.y-a.y) - (b.y-a.y)*(c.x-a.x)) * 0.5;
    if (!(area > 0 && red > 0)) continue;
    const weight = area * red / 16;
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        let u = (i + 1/3) / 4, v = (j + 1/3) / 4;
        if (u+v > 1) { u = 1-u; v = 1-v; }
        const point = a.clone().multiplyScalar(1-u-v).addScaledVector(b, u).addScaledVector(c, v);
        points.push({ point, weight });
      }
    }
    total += area * red;
  }
  points.sort((a, b) => a.point.x - b.point.x);
  const result = Array.from({ length: count }, () => new Vector4(0,0,0,0));
  if (!total) return result;
  const energy = total / count;
  let j = 0, end = points[0].weight;
  for (let i = 0; i < count; i++) {
    const target = energy * (i + 0.5);
    while (end < target && j+1 < points.length) end += points[++j].weight;
    const { x, y, z } = points[j].point;
    result[i].set(x, y, z, energy);
  }
  return result;
}

export function makeRearLighting(toCar, center, visibility) {
  const samples = sampleLenses([]);
  let calibration;
  const step = uniform(1, 'int'), start = uniform(0, 'int');
  const lenses = uniformArray(samples, 'vec4');
  // Split the unoccluded lobe from its visibility correction on wet roads.
  // The scene pass evaluates all lens positions against the local ripple
  // normal. Only the coarser correction pass needs to trace blockers.
  const integral = (stride, first, shadowed) => traceFunction(([pos, n, view, albedo, f0, rough, glossy]) => {
    const local = toCar.mul(vec4(pos, 1)).xyz.toVar();
    const light = vec3(0).toVar();
    const tint = vec3(1, 0.012, 0.004);
    If(lenses.element(0).w.greaterThan(0).and(local.z.greaterThan(1)).and(local.length().lessThan(18)), () => {
      const normal = toCar.mul(vec4(n, 0)).xyz.toVar();
      const eye = toCar.mul(vec4(view, 0)).xyz.toVar();
      const nv = normal.dot(eye).clamp(0.001, 1).toVar();
      Loop({ start: int(0), end: int(COUNT).div(stride), type: 'int' }, ({ i }) => {
        const lens = lenses.element(i.mul(stride).add(first)).toVar();
        const offset = lens.xyz.sub(local).toVar();
        const r2 = offset.dot(offset).max(0.0025).toVar();
        const toward = offset.div(r2.sqrt()).toVar();
        const nl = normal.dot(toward).clamp(0, 1).toVar();
        const projected = toward.z.negate().max(0).toVar();
        If(nl.mul(projected).greaterThan(0.0001), () => {
          const brdf = albedo.div(Math.PI).toVar();
          If(glossy, () => {
            const h = toward.add(eye).normalize().toVar();
            const nh = normal.dot(h).clamp(0, 1);
            // Filter the GGX lobe by the finite angular footprint of each
            // stratum, avoiding singular pinpoints in polished asphalt.
            const a2 = rough.pow4().add(projected.mul(0.00065).div(r2)).max(0.00004).toVar();
            const d = a2.div(nh.pow2().mul(a2.sub(1)).add(1).pow2().mul(Math.PI));
            const mask = c => a2.mul(c.pow2().oneMinus()).add(c.pow2()).sqrt();
            const g = float(0.5).div(nl.mul(mask(nv)).add(nv.mul(mask(nl))).max(0.0001));
            const f = f0.add(f0.oneMinus().mul(eye.dot(h).clamp(0, 1).oneMinus().pow(5)));
            brdf.addAssign(f.mul(d, g));
          });
          // Work from the lens toward the receiver, using the same finite
          // segment and inhomogeneous fog as the dipped beam.
          let visible = float(1);
          if (shadowed) {
            // Bound the entire diffuse return before tracing this stratum.
            // Each lens represents stride / COUNT of this estimate. Even if
            // every ray is skipped, the total omitted linear light in any
            // channel stays below twice the cutoff. Keep direct and glossy
            // lighting exact, including partial shadows across the lens.
            const tinted = brdf.mul(tint);
            const peak = tinted.r.max(tinted.g, tinted.b)
              .mul(lens.w, COUNT, projected, nl).div(r2.add(0.003));
            const cutoff = 1 / 65536;
            const weight = glossy.or(stride.equal(1)).select(1, smoothstep(cutoff, 2 * cutoff, peak)).toVar();
            visible = float(0).toVar();
            If(weight.greaterThan(0), () => {
              const delta = toCar.transpose().mul(vec4(offset, 0)).xyz.toVar();
              visible.assign(weight.mul(visibility(float(1), pos.add(center, delta), delta.negate())));
            });
          }
          light.addAssign(brdf.mul(lens.w, float(stride), projected, nl, visible).div(r2.add(0.003)));
        });
      });
    });
    return light.mul(tint);
  }, { pos: 'vec3', n: 'vec3', view: 'vec3', albedo: 'vec3', f0: 'vec3', rough: 'float', glossy: 'bool', return: 'vec3' });
  const integrate = integral(step, start, true);
  const fullLens = integral(int(1), int(0), false);
  const sampledLens = integral(step, start, false);
  return {
    pavementSpecular(pos, n, view, rough, full) {
      const lobe = full ? fullLens : sampledLens;
      return lobe(pos, n, view, vec3(0), vec3(0.04), rough, true);
    },
    shade: (pos, n, view, albedo, f0, rough) => integrate(pos, n, view, albedo, f0, rough, true),
    // The secondary atlas stores pigment and orientation but no gloss.
    // Its diffuse return can illuminate a reflection or another surface.
    bounce(pos, n, material, direction) {
      const reverse = material.a.greaterThan(0.5).and(n.dot(direction).greaterThan(0));
      return integrate(pos, reverse.select(n.negate(), n), direction.negate(), material.rgb, vec3(0), 1, false);
    },
    power: lenses.element(0).w,
    // Transform the same projected lens samples used on wet pavement
    // to world coordinates for the camera's participating medium.
    lens(index, fromCar, center) {
      const point = lenses.element(index).toVar();
      return vec4(fromCar.mul(vec4(point.xyz,1)).xyz.add(center),point.w);
    },
    // Preserve area and flux over a four-frame cycle. Keep the complete
    // lens table available to the independent fog sampling sequence.
    interleave(phase) {
      step.value = phase === null ? 1 : 4;
      start.value = phase === null ? 0 : phase % 4;
    },
    update(faces) {
      calibration = sampleLenses(faces);
      for (let i = 0; i < COUNT; i++) samples[i].copy(calibration[i]);
    },
    intensity(value) {
      for (let i = 0; i < COUNT; i++) samples[i].w = calibration[i].w * value;
    },
  };
}
