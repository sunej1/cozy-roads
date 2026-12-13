import { SOLAR_RADIUS } from './solar-disc.js';
import { If, Loop, float, int, mix, reflect, smoothstep, vec3, vec4 } from 'three/tsl';
import { traceFunction } from './trace-function.js';

// Integrate the same radiance field for substrate and coating. Sample the
// visible distribution instead of discarding facets hidden from the eye.
// Dupuy & Benyoub, Sampling Visible GGX Normals with Spherical Caps (HPG 2023).
export function glossyLobe(query, distant, method, radial, broadCones = null) {
  const integrate = traceFunction(([pos, n, v, tangent, bitangent, rough, f0, rotation, irradiance, count, pavement]) => {
    const nv = n.dot(v).clamp(0.0001, 1).toVar();
    const alpha = rough.pow2().max(0.001).toVar();
    const spread = alpha.mul(0.25).add(0.009);
    // A wide cone sees through thin rails. On reflective materials the
    // leaked sky dominates the highlight, so keep the triangle query.
    let cones = method.equal(1);
    if (broadCones) {
      const weak = f0.r.max(f0.g, f0.b).lessThan(0.10);
      cones = cones.or(broadCones.and(spread.greaterThan(0.015)).and(weak).and(pavement.not()));
    }
    const stretched = v.mul(alpha).add(n.mul(nv, alpha.oneMinus())).normalize().toVar();
    const height = stretched.dot(n).add(1).toVar();
    const shift = typeof radial === 'function' ? radial(rotation) : radial;
    // A broad voxel cone can immediately hit the road it came from.
    // For the single wet-road triangle ray, orient the sample along the
    // reflected view. Pull away from the mirror direction at grazing angles
    // to retain the integrated brightness of the smooth wet lobe.
    let stratum = shift;
    let along;
    if (broadCones) {
      const across = n.cross(v).toVar();
      along = across.dot(across).greaterThan(1e-8).select(across.cross(n), tangent).normalize().toVar();
      const grazing = float(0.43).sub(nv).max(0).pow2().mul(2.6, smoothstep(0.30, 0.60, rough).oneMinus());
      stratum = pavement.select(grazing, shift);
    }
    const masking = cosine => alpha.pow2().mul(cosine.pow2().oneMinus()).add(cosine.pow2()).sqrt();
    // A two-ray lobe can miss the sky at a grazing angle. Use opposite
    // azimuths there, returning smoothly to the spiral toward face-on
    // views. Preserve the original sequence for stills and longer lobes.
    const golden = 2.39996323;
    const pair = mix(float(Math.PI), golden, smoothstep(0.24, 0.52, nv));
    const step = broadCones ? broadCones.and(method.equal(2)).and(count.equal(2))
      .select(pair, golden) : golden;
    const gloss = vec3(0).toVar();
    const escaped = float(0).toVar(), single = vec3(0).toVar();
    Loop({ start: int(0), end: count, type: 'int' }, ({ i }) => {
      const z = float(i).add(stratum).div(float(count)).mul(height).oneMinus().toVar();
      const angle = float(i).mul(step).add(rotation);
      const azimuth = tangent.mul(angle.cos()).add(bitangent.mul(angle.sin()));
      const cap = (broadCones ? pavement.select(along, azimuth) : azimuth)
        .mul(z.pow2().oneMinus().max(0).sqrt()).add(n.mul(z));
      const h = stretched.add(cap).toVar();
      const micro = h.mul(alpha).add(n.mul(h.dot(n), alpha.oneMinus())).normalize().toVar();
      const dir = reflect(v.negate(), micro).toVar();
      const nl = n.dot(dir).toVar();
      If(nl.greaterThan(0.0001), () => {
        const weight = nl.mul(nv.add(masking(nv))).div(nl.mul(masking(nv)).add(nv.mul(masking(nl))));
        const fresnel = mix(f0, vec3(1), v.dot(micro).clamp(0, 1).oneMinus().pow(5));
        const hit = query(pos, n, dir, spread, 80, cones, float(i)).toVar();
        const incoming = hit.rgb.toVar();
        If(hit.a.lessThan(1), () => {
          incoming.addAssign(distant.sample(dir, rough.mul(3), pos).mul(hit.a.oneMinus()));
        });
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
    rough: 'float', f0: 'vec3', rotation: 'float', irradiance: 'vec3', count: 'int', pavement: 'bool', return: 'vec3' });
  return (pos, n, v, t, b, rough, f0, rotation, light, count, pavement = false) =>
    integrate(pos, n, v, t, b, rough, f0, rotation, light, count, pavement);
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

// A door viewed through a wing mirror can reflect scenery that is outside
// both the main camera and the mirror frustum. The continuation uses the
// terminal query, which can still cross windows but cannot recurse.
export function vehicleReflection({ terminal, distant, toWorld, scale, phase, radial, sun, sunlight, visible, sky, ground }) {
  // Distribute the continuation samples across the parent rays as well
  // as time. Repeating the same two directions at every mirror tap makes
  // small changes in the reflected normal show up as bands on the door.
  const turn = 2*Math.PI*0.754877666;
  const shift = angle => radial.add(angle.sub(phase).mul(0.569840291/turn)).fract();
  const sample = glossyLobe(terminal, distant, int(0), shift);
  return traceFunction(([point, normal, direction, paint, finish, pane, index]) => {
    const rotation = phase.add(index.mul(turn)).toVar();
    const pos = toWorld.mul(vec4(point.div(scale), 1)).xyz.toVar();
    const v = toWorld.mul(vec4(direction.negate(), 0)).xyz.normalize().toVar();
    const axis = toWorld.mul(vec4(normal, 0)).xyz.normalize().toVar();
    const n = axis.dot(v).lessThan(0).select(axis.negate(), axis).toVar();
    const nv = n.dot(v).clamp(0.0001, 1).toVar();
    const ref = n.y.abs().lessThan(0.95).select(vec3(0,1,0), vec3(1,0,0));
    const tangent = ref.cross(n).normalize().toVar(), bitangent = n.cross(tangent);
    const ambient = mix(ground, sky, n.y.mul(0.5).add(0.5));
    const direct = vec3(0).toVar();
    const nl = n.dot(sun).clamp(0,1).toVar();
    If(nl.greaterThan(0), () => {
      direct.assign(sunlight.mul(nl, visible(pos)));
    });
    const layer = (f0, rough, rotation) => {
      const reflected = sample(pos, n, v, tangent, bitangent, rough, f0, rotation, ambient, int(2));
      // The sun uniform already includes 1/pi. Broaden the GGX peak
      // by the angular radius of the source for smooth trim and mirrors.
      const a2 = rough.pow4().add(SOLAR_RADIUS**2).toVar();
      const sum = v.add(sun);
      const h = sum.div(sum.length().max(1e-6)).toVar();
      const nh = n.dot(h).clamp(0,1);
      const d = a2.div(nh.pow2().mul(a2.sub(1)).add(1).pow2());
      const mask = c => a2.mul(c.pow2().oneMinus()).add(c.pow2()).sqrt();
      const g = float(0.5).div(nl.mul(mask(nv)).add(nv.mul(mask(nl))).max(1e-5));
      const f = mix(f0, vec3(1), v.dot(h).clamp(0,1).oneMinus().pow(5));
      return reflected.add(direct.mul(f, d, g));
    };
    const metal = pane.select(0, finish.y);
    const f0 = mix(vec3(0.04), paint, metal);
    const reflection = layer(f0, finish.x, rotation.add(2.399963)).toVar();
    const remaining = metal.oneMinus().toVar();
    If(pane, () => {
      // makeCabin applies its own two-interface Fresnel response.
      reflection.divAssign(nv.oneMinus().pow(5).mul(0.96).add(0.04));
    }).ElseIf(finish.z.greaterThan(0), () => {
      const passed = nv.oneMinus().pow(5).mul(0.96).add(0.04).mul(finish.z).oneMinus();
      reflection.mulAssign(passed);
      remaining.mulAssign(passed);
      reflection.addAssign(layer(vec3(0.04), finish.w, rotation).mul(finish.z));
    });
    return vec4(reflection, remaining);
  }, { point: 'vec3', normal: 'vec3', direction: 'vec3', paint: 'vec3', finish: 'vec4', pane: 'bool', index: 'float', return: 'vec4' });
}
