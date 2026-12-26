import { MOVING_TRACE_STEP } from './voxel-trace.js';
import { traceCoverage, viewCoverage } from './trace-range.js';
import { If, Loop, float, mix, positionView, smoothstep, texture, vec2, vec3, vec4 } from 'three/tsl';
import { riverStoneAlbedo } from './trace-scene.js';
import { traceFunction } from './trace-function.js';

const eta = 1 / 1.333;
const up = vec3(0, 1, 0);

// The horizontal lake mirror reverses the view's vertical direction and
// the virtual camera reverses screen X. Project the actual outgoing ray,
// including the current jitter, instead of offsetting screen coordinates.
export function mirrorProjection(ray, worldToView, projection) {
  const direction = vec4(ray.x, ray.y.negate(), ray.z, 0);
  const clip = projection.mul(worldToView.mul(direction)).toVar();
  const uv = clip.xy.div(clip.w.max(0.00001)).mul(-0.5).add(0.5).toVar();
  const border = uv.min(uv.oneMinus());
  const coverage = smoothstep(0.005, 0.065, border.x.min(border.y)).mul(smoothstep(0.01, 0.08, clip.w));
  return vec3(uv, coverage);
}

// A shared differentiable slope field for reflected, transmitted and incident
// rays. Wave numbers in radians per metre, deep-water gravity dispersion.
export const waterWaves = [
  [1.4, 1.9, 0.045], [-3.2, 2.8, 0.039], [7.2, 3.1, 0.032],
  [5.1, -11.3, 0.027], [-17.1, 7.9, 0.021], [14.6, 22.2, 0.017],
  [-28.3, -16.1, 0.012], [37.4, -11.4, 0.008],
  [1.8, -18.6, 0.016], [8.9, 19.5, 0.014], [-13.2, -24.5, 0.012],
];
function waveField(point, time, strength, { dx, dy, slopes } = {}) {
  const slope = vec2(0).toVar(), variance = float(0).toVar();
  for (const [x, z, amplitude] of waterWaves) {
    const k = Math.hypot(x, z);
    // Slowly varying phase across the wave front breaks up long parallel
    // caustic lines without introducing discontinuities in the derivative.
    const phase = point.dot(vec2(-z, x)).mul(0.17).add(time.mul(0.63)).toVar();
    const angle = point.dot(vec2(x, z)).sub(time.mul(Math.sqrt(9.81*k))).add(phase.sin().mul(1.2)).toVar();
    const scale = vec2(x, z).mul(amplitude/k);
    const wave = scale.mul(angle.sin());
    if (dx || slopes) {
      // Both the projected footprint and the refraction solver need
      // the derivative of the phase modulation along the crest.
      const gradient = vec2(x, z).add(vec2(-z, x).mul(phase.cos(), 0.17*1.2)).toVar();
      if (slopes) {
        const derivative = scale.mul(angle.cos()).toVar();
        slopes.x.addAssign(derivative.mul(gradient.x));
        slopes.z.addAssign(derivative.mul(gradient.y));
        slope.addAssign(wave);
        continue;
      }
      // Approximate the projected pixel box with a Gaussian.
      const weight = gradient.dot(dx).pow2().add(gradient.dot(dy).pow2()).mul(-1/24).exp().toVar();
      slope.addAssign(wave.mul(weight));
      variance.addAssign(weight.pow2().oneMinus().mul(amplitude*amplitude*0.5));
    } else slope.addAssign(wave);
  }
  const n = slope.mul(strength);
  return vec4(vec3(n.x, 1, n.y).normalize(), variance.mul(strength.pow2()));
}

export const waveNormal = traceFunction(([point, time, strength]) => waveField(point, time, strength).xyz,
  { point: 'vec2', time: 'float', strength: 'float', return: 'vec3' });

export const filteredWave = traceFunction(([point, time, strength, dx, dy]) => waveField(point, time, strength, { dx, dy }),
  { point: 'vec2', time: 'float', strength: 'float', dx: 'vec2', dy: 'vec2', return: 'vec4' });

const bend = (source, n) => source.negate().refract(n, eta);
const offset = ray => ray.xz.div(ray.y.negate().max(0.25));

// Solve for the entry point connecting a bed sample to the sun. Work in
// offsets from the bed so the Jacobian stays accurate far along the route.
export function connectSun(floor, depth, sun, time, strength, drift = vec2(0)) {
  depth = float(depth);
  time = float(time);
  strength = float(strength);
  const bed = floor.sub(drift).toVar();
  const cosine = float(0).toVar();
  const entry = offset(bend(sun, up)).mul(depth).negate().toVar();
  const gain = float(1).toVar(), length = float(0).toVar();
  Loop(4, ({ i }) => {
    const q = bed.add(entry).toVar();
    // Differentiate the waves at the current point in the same pass as
    // the normal, avoiding two more evaluations per Newton step.
    const slopes = { x: vec2(0).toVar(), z: vec2(0).toVar() };
    const n = waveField(q, time, strength, { slopes }).xyz.toVar();
    const ray = bend(sun, n).toVar();
    const slope = offset(ray).toVar();
    const c = sun.dot(n).mul(eta).toVar();
    const root = c.pow2().add(1 - eta*eta).sqrt().toVar();
    const beta = c.sub(root).toVar();
    const column = (axis, change) => {
      // Differentiate normalize(), Snell refraction (-eta*sun + beta*n),
      // then the horizontal displacement per metre of depth.
      const v = vec3(change.x, 0, change.y);
      const dn = v.sub(n.mul(n.dot(v))).mul(strength, n.y).toVar();
      const dr = dn.sub(n.mul(sun.dot(dn), eta).div(root)).mul(beta).toVar();
      const vertical = ray.y.lessThan(-0.25).select(dr.y, 0);
      const ds = dr.xz.add(slope.mul(vertical)).div(ray.y.negate().max(0.25));
      return axis.add(ds.mul(depth));
    };
    const dx = column(vec2(1, 0), slopes.x).toVar();
    const dz = column(vec2(0, 1), slopes.z).toVar();
    const error = entry.add(slope.mul(depth)).toVar();
    const det = dx.x.mul(dz.y).sub(dx.y.mul(dz.x)).toVar();
    If(i.lessThan(3), () => {
      // Damped inverse near a fold. Prevent a singular step from jumping to
      // an unrelated crest on the other side of the footprint.
      const adj = vec2(dz.y.mul(error.x).sub(dz.x.mul(error.y)), dx.x.mul(error.y).sub(dx.y.mul(error.x)));
      const step = adj.mul(det).div(det.pow2().add(0.0025)).toVar();
      entry.subAssign(step.div(step.length().mul(6).max(1)));
    }).Else(() => {
      const focused = det.pow2().add(0.026).sqrt().reciprocal();
      const valid = smoothstep(0.004, 0.025, error.length()).oneMinus();
      cosine.assign(sun.dot(n));
      gain.assign(mix(1, focused, valid));
      length.assign(depth.div(ray.y.negate().max(0.25)));
    });
  });
  // The last Newton step leaves entry unchanged. On still water its
  // normal is exactly the one needed for Fresnel transmission. In a
  // current, preserve the original order of the two offsets because
  // changing it can shift a crest far from the world origin.
  const point = floor.add(entry).toVar();
  If(drift.x.notEqual(0).or(drift.y.notEqual(0)), () => {
    cosine.assign(sun.dot(waveNormal(point.sub(drift), time, strength)));
  });
  return { entry, point, gain, length, cosine };
}

function fresnel(cosine) {
  const c = cosine.clamp(0, 1);
  const t = c.pow2().oneMinus().mul(eta*eta).oneMinus().sqrt();
  const power = (a, b) => a.sub(b).div(a.add(b)).pow2();
  return power(c.mul(eta), t).add(power(t.mul(eta), c)).mul(0.5);
}

// During a drive the cache can jump by a full cell. Keep the wave
// field and Fresnel reflection steady across that swap. Only the
// measured riverbed and occluders follow the cache. In still views
// the original outer fade already attenuates the entire solution.
export function waterCoverage(depth, cache, drivingCombined) {
  const surface = viewCoverage(depth, MOVING_TRACE_STEP);
  return drivingCombined.select(vec2(surface, cache), vec2(cache, 1));
}

export function waterLighting(landscape, mesh, sunRGB, skyRGB, shadow, drivingCombined) {
  const { traceCenter, sunDirection: sun, mountainLight, clouds } = landscape;
  return ({ fallback, position, view, depth, clock, flow, current, wind, normal, reflection, gravelMap, rockAt, foam }) => {
    const local = position.sub(traceCenter).toVar();
    const cache = traceCoverage(local, landscape);
    const weights = waterCoverage(positionView.z.negate(), cache, drivingCombined).toVar();
    const edge = weights.x.mul(landscape.traceEnabled), geometry = weights.y;
    const strength = wind.mul(0.57).add(0.78).toVar();
    const drift = flow.mul(clock.mul(0.41).sin(), 0.45);
    const point = position.xz.sub(drift).toVar();
    const ripple = filteredWave(point, clock, strength, point.dFdx(), point.dFdy()).toVar();
    const other = current.mul(0.44).add(0.12);
    const n = mix(ripple.xyz, normal, other).normalize().toVar();
    // Unresolved wave slopes broaden both the sun and the reflected sky.
    const variance = ripple.w.mul(other.oneMinus().pow2()).toVar();
    // Keep derivative-dependent wave and mirror samples outside branches.
    // Only launch the two reflection rays together inside the transition.
    const reflected = reflection(n, variance.sqrt(), edge).toVar();
    const result = fallback(edge.oneMinus()).toVar();
    const gravel = texture(gravelMap);
    const footprint = position.xz.fwidth().length().toVar();
    const lod = footprint.mul(gravelMap.image.width*0.5).max(1).log2().toVar();
    const extinction = vec3(-0.45, -0.18, -0.135);
    If(edge.greaterThan(0), () => {
      const ray = bend(view, n).toVar();
      // Follow the interpolated bed outside the mesh. Fade the depth
      // and slope together so the transmitted light follows the bed.
      const path = depth.div(ray.y.negate().max(0.25)).toVar();
      const surface = vec3(0, 1, 0).toVar(), material = vec4(0).toVar();
      If(geometry.greaterThan(0), () => {
        const hit = mesh.surfaceHit(local, ray, 17, path);
        If(hit.distance.greaterThan(0), () => {
          path.assign(mix(path, hit.distance, geometry));
          surface.assign(mix(up, hit.normal, geometry).normalize());
          material.assign(hit.material);
        });
      });
      const drop = path.mul(ray.y.negate()).max(0).toVar();
      const floor = position.add(ray.mul(path)).toVar();
      const bed = gravel.sample(floor.xz.mul(0.5)).level(lod).rgb.mul(0.87).toVar();
      If(material.a.equal(-1), () => {
        const tint = material.rgb.div(vec3(...riverStoneAlbedo.toArray()));
        bed.assign(mix(bed, rockAt(floor, surface, footprint).mul(tint), geometry));
      });
      const direct = vec3(0).toVar();
      // At depths below 10 m the flat-interface entry is within
      // 10 * eta / sqrt(1 - eta²) of the floor. Three 1/6 m updates
      // keep the final entry within 12 m. Allow another 4 m for rounding.
      const dark = mountainLight.inShadow(floor.xz, position.y, 16);
      If(drop.lessThan(10).and(sunRGB.r.greaterThan(0.001)).and(dark.not()), () => {
        const link = connectSun(floor.xz, drop, sun, clock, strength, drift);
        const entry = vec3(link.point.x, position.y, link.point.y).toVar();
        const focus = mix(1, link.gain, smoothstep(1.3, 4.5, drop).oneMinus());
        // Project the horizontal footprint onto the sloping bed. Trace the
        // submerged leg separately so a rock can occlude a neighbouring shoal.
        const toward = entry.sub(floor).div(link.length.max(0.0001)).toVar();
        const slope = toward.dot(surface).max(0).div(toward.y.max(0.25));
        const obstruction = float(0).toVar(), shade = float(0).toVar();
        const entryLight = mountainLight.visibilityAt(entry).toVar();
        If(geometry.greaterThan(0).and(entryLight.greaterThan(0)), () => {
          obstruction.assign(mesh.blocked(floor.sub(traceCenter).add(surface.mul(0.006)),
            toward, link.length.sub(0.01).max(0)).mul(geometry));
          shade.assign(shadow(entry.sub(traceCenter), up, sun, false).mul(geometry));
        });
        const visible = entryLight.mul(clouds.shadowAt(entry), shade.oneMinus());
        direct.assign(sunRGB.mul(visible, obstruction.oneMinus(), slope, sun.y.max(0), fresnel(link.cosine).oneMinus(), focus,
          extinction.mul(link.length).exp(), smoothstep(8, 10, drop).oneMinus()));
      });
      const ambient = skyRGB.mul(surface.y.mul(0.5).add(0.5), extinction.mul(drop, 1.32).exp());
      const shade = float(0).toVar();
      const daylight = mountainLight.visibilityAt(position).toVar();
      If(geometry.greaterThan(0).and(daylight.greaterThan(0)), () => {
        shade.assign(shadow(local, up, sun, false).mul(geometry));
      });
      const visible = daylight.mul(clouds.shadowAt(position), shade.oneMinus()).toVar();
      const light = skyRGB.add(sunRGB.mul(visible, sun.y.max(0))).toVar();
      const haze = mix(vec3(0.035, 0.19, 0.21), vec3(0.12, 0.20, 0.14), current).mul(light);
      const diffuse = mix(haze, bed.mul(ambient.add(direct)), extinction.mul(path).exp());
      const half = sun.add(view).normalize().toVar();
      const a2 = variance.add(0.028 ** 2);
      const lobe = a2.div(half.dot(n).clamp(0, 1).pow2().mul(a2.sub(1)).add(1).pow2());
      const sparkle = sunRGB.mul(lobe, visible, fresnel(half.dot(view))).div(n.dot(view).max(0.07).mul(4));
      const water = mix(diffuse, reflected, fresnel(n.dot(view))).add(sparkle);
      result.assign(mix(result, mix(water, light.mul(0.78), foam), edge));
    });
    return result;
  };
}
