import { SOLAR_RADIUS } from './solar-disc.js';
import { Break, Fn, If, Loop, cameraViewMatrix, float, hash, int, mix, smoothstep, texture, vec2, vec3, vec4 } from 'three/tsl';

function seed(cell) {
  const grid = cell.toIVec2();
  return grid.x.toUint().mul(11939).bitXor(grid.y.toUint().mul(15313));
}

// Analytic derivatives of a smooth random height field. Filter each band
// before applying its slope so subpixel ridges do not shimmer on the move.
function slope(point, frequency, height, footprint) {
  const p = point.mul(frequency).toVar();
  const grid = p.floor();
  const a = hash(seed(grid)), b = hash(seed(grid.add(vec2(1, 0))));
  const c = hash(seed(grid.add(vec2(0, 1)))), d = hash(seed(grid.add(1)));
  const t = p.fract();
  const w = smoothstep(0, 1, t);
  const gradient = vec2(mix(b.sub(a), d.sub(c), w.y), mix(c.sub(a), d.sub(b), w.x));
  const resolved = smoothstep(0.25, 0.94, frequency.mul(footprint)).oneMinus();
  return gradient.mul(t, t.oneMinus(), 6, frequency, height, resolved);
}

export const driftNormal = Fn(([point, normal, loose]) => {
  const size = point.fwidth();
  const dune = slope(point, vec2(1.7, 4.8), 0.006, size);
  const crust = slope(point, vec2(19, 13), 0.0019, size);
  const grains = slope(point, vec2(110, 115), 0.00057, size);
  const change = dune.add(crust, grains).mul(loose);
  const gradient = cameraViewMatrix.mul(vec4(change.x, 0, change.y, 0)).xyz;
  return normal.sub(gradient.sub(normal.mul(gradient.dot(normal)))).normalize();
}, 'vec3');

// World-anchored ice facets. Filter the footprint in both screen directions
// using the local Jacobian, conserving each glint's energy as its image shrinks.
export const iceGlints = Fn(([point, normal, sun, eye]) => {
  const pitch = 0.026;
  const p = point.div(pitch).toVar();
  const dx = p.dFdx().mul(0.54), dy = p.dFdy().mul(0.54);
  const radius2 = (0.0018 / pitch) ** 2;
  const width = dx.pow2().add(dy.pow2(), radius2).toVar();
  const cross = dx.x.mul(dx.y).add(dy.x.mul(dy.y));
  const det = width.x.mul(width.y).sub(cross.pow2()).max(radius2 ** 2).toVar();
  const resolved = smoothstep(0.19, 0.38, width.x.max(width.y).sqrt()).oneMinus();
  const lit = normal.dot(sun).max(0);
  const gain = float(0).toVar();
  If(lit.mul(resolved).greaterThan(0), () => {
    const h = sun.add(eye).normalize().toVar();
    Loop({ start: int(0), end: int(9), type: 'int' }, ({ i }) => {
      const step = vec2(float(i.mod(3)), float(i.div(3))).sub(1);
      const key = seed(p.floor().add(step)).toVar();
      // Cosine-distributed facet normals, including at grazing angles.
      const r2 = hash(key).toVar();
      const angle = hash(key.add(83)).mul(2 * Math.PI);
      const m = vec3(angle.cos().mul(r2.sqrt()), r2.oneMinus().sqrt(), angle.sin().mul(r2.sqrt()));
      const alignment = m.dot(h).sub(1).min(0).mul(800);
      const q = p.fract().sub(step, vec2(hash(key.add(53)), hash(key.add(271)))).toVar();
      const radial = q.pow2().dot(width.yx).sub(q.x.mul(q.y, cross, 2)).div(det).max(0);
      gain.addAssign(alignment.sub(radial.mul(0.5)).exp());
    });
  });
  return gain.mul(3.8, lit, resolved, radius2).div(det.sqrt());
}, 'float');

// Trace the displaced surface through the same two triangles used in
// SnowSurface.tile. Bilinear filtering would fill in the narrowest ruts.
export function snowVisibility(snow, point, sun, gather = false) {
  const map = texture(snow.shadowHeights);
  const grid = point.xz.sub(snow.shadowOrigin).div(snow.shadowStep).toVar();
  const visibility = float(1).toVar();
  const limit = snow.shadowHeights.image.width - 1;
  Loop(40, ({ i }) => {
    const distance = float(i).add(1).mul(0.05);
    const q = grid.add(sun.xz.mul(distance.div(snow.shadowStep))).toVar();
    If(q.x.min(q.y).lessThan(0).or(q.x.max(q.y).greaterThanEqual(limit)), () => { Break(); });
    const t = q.fract();
    const upper = t.x.add(t.y).greaterThan(1);
    let right, top, corner;
    if (gather) {
      // Aim between the four texel centers. WGSL returns (01, 11, 10, 00).
      // Only the diagonal corner changes across the triangle boundary.
      const h = map.gather().sample(q.floor().add(1).div(limit + 1)).toVar();
      right = h.z;
      top = h.x;
      corner = upper.select(h.y, h.w);
    } else {
      // WebGL would emulate gather with four separate reads.
      const cell = q.floor().toIVec2();
      right = map.load(cell.add(vec2(1,0).toIVec2())).r;
      top = map.load(cell.add(vec2(0,1).toIVec2())).r;
      corner = map.load(cell.add(upper.select(1,0).toInt())).r;
    }
    const weight = upper.select(t.yx.oneMinus(), t);
    const height = corner.add(right.sub(corner).mul(weight.x), top.sub(corner).mul(weight.y));
    const clearance = point.y.add(distance.mul(sun.y), 0.003).sub(height);
    const penumbra = distance.mul(SOLAR_RADIUS).add(0.002);
    visibility.assign(visibility.min(smoothstep(penumbra.negate(), penumbra, clearance)));
    If(visibility.lessThanEqual(0), () => { Break(); });
  });
  return visibility;
}
