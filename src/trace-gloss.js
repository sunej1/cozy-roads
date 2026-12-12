import { If, Loop, float, int, mix, reflect, vec3 } from 'three/tsl';
import { traceFunction } from './trace-function.js';

// Integrate the same radiance field for substrate and coating. Sample the
// visible distribution instead of discarding facets hidden from the eye.
// Dupuy & Benyoub, Sampling Visible GGX Normals with Spherical Caps (HPG 2023).
export function glossyLobe(query, distant, method, count, radial) {
  return traceFunction(([pos, n, v, tangent, bitangent, rough, f0, rotation, irradiance]) => {
    const nv = n.dot(v).clamp(0.0001, 1).toVar();
    const alpha = rough.pow2().max(0.001).toVar();
    const stretched = v.mul(alpha).add(n.mul(nv, alpha.oneMinus())).normalize().toVar();
    const height = stretched.dot(n).add(1).toVar();
    const masking = cosine => alpha.pow2().mul(cosine.pow2().oneMinus()).add(cosine.pow2()).sqrt();
    const gloss = vec3(0).toVar();
    const escaped = float(0).toVar(), single = vec3(0).toVar();
    Loop({ start: int(0), end: count, type: 'int' }, ({ i }) => {
      const z = float(i).add(radial).div(float(count)).mul(height).oneMinus().toVar();
      const angle = float(i).mul(2.39996323).add(rotation);
      const cap = tangent.mul(angle.cos()).add(bitangent.mul(angle.sin()))
        .mul(z.pow2().oneMinus().max(0).sqrt()).add(n.mul(z));
      const h = stretched.add(cap).toVar();
      const micro = h.mul(alpha).add(n.mul(h.dot(n), alpha.oneMinus())).normalize().toVar();
      const dir = reflect(v.negate(), micro).toVar();
      const nl = n.dot(dir).toVar();
      If(nl.greaterThan(0.0001), () => {
        const weight = nl.mul(nv.add(masking(nv))).div(nl.mul(masking(nv)).add(nv.mul(masking(nl))));
        const fresnel = mix(f0, vec3(1), v.dot(micro).clamp(0, 1).oneMinus().pow(5));
        const hit = query(pos, n, dir, alpha.mul(0.25).add(0.009), 80, method.equal(1)).toVar();
        const incoming = hit.rgb.add(distant.sample(dir, rough.mul(3), pos).mul(hit.a.oneMinus()));
        const energy = fresnel.mul(weight).toVar();
        gloss.addAssign(incoming.mul(energy));
        single.addAssign(energy);
        escaped.addAssign(weight);
      });
    });
    // Fdez-Agüera (JCGT 2019). Estimate the white-furnace escape
    // probability and Fresnel-weighted energy from the same visible
    // normals. A sample below the surface contributes zero to both.
    const trapped = escaped.div(float(count)).clamp(0, 1).oneMinus().toVar();
    const average = f0.add(f0.oneMinus().div(21));
    const recycle = trapped.mul(average).toVar();
    const multiple = single.div(float(count)).mul(recycle).div(recycle.oneMinus().max(1e-6));
    // In an ideal conductor every trapped path eventually escapes, even
    // when a small stratum set contains no single-bounce direction.
    const compensation = f0.greaterThanEqual(1).select(vec3(trapped), multiple);
    return gloss.div(float(count)).add(irradiance.mul(compensation));
  }, { pos: 'vec3', n: 'vec3', v: 'vec3', tangent: 'vec3', bitangent: 'vec3',
    rough: 'float', f0: 'vec3', rotation: 'float', irradiance: 'vec3', return: 'vec3' });
}

// Air / tinted glass / air with locally parallel faces. Treat the asset opacity
// as absorption on one normal crossing. Sum the internal paths as
// a geometric series, with the longer refracted path at grazing angles.
export const paneOptics = traceFunction(([cosine, opacity]) => {
  const c = cosine.abs().clamp(0, 1).toVar();
  const t = c.pow2().oneMinus().mul(4/9).oneMinus().sqrt().toVar();
  const power = (a, b) => a.sub(b).div(a.add(b)).pow2();
  const r = power(c, t.mul(1.5)).add(power(c.mul(1.5), t)).mul(0.5).toVar();
  const through = opacity.clamp(0, 1).oneMinus().pow(t.reciprocal()).toVar();
  const transmitted = r.oneMinus().pow2().mul(through).div(r.mul(through).pow2().oneMinus().max(1e-6)).toVar();
  const reflected = r.mul(through.mul(transmitted).add(1)).toVar();
  return vec3(reflected, transmitted, reflected.add(transmitted).oneMinus().max(0));
}, { cosine: 'float', opacity: 'float', return: 'vec3' });

// Both glossy integrals already include one Schlick reflection. Replace
// its smooth-surface weight with the response of the two interfaces.
export function paneGloss(cosine, reflection) {
  return reflection.div(cosine.abs().clamp(0, 1).oneMinus().pow(5).mul(0.96).add(0.04));
}
