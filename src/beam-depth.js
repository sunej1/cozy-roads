import { StorageBufferAttribute } from 'three/webgpu';
import { Fn, If, Loop, float, instanceIndex, int, mix, smoothstep, storage, vec2, vec3 } from 'three/tsl';

// Share the first hit along each direction of a dipped beam between
// pavement, rain streaks and fog samples. Use slopes in the moving car's
// frame so a banked corner preserves the cutoff and the lamp separation.
const width = 192, height = 96, area = width * height;
const left = -0.53, bottom = -0.40, dx = 1.06 / width, dy = 0.45 / height;

export function beamDepths(mesh, weather, center) {
  // A 4 × 4 subset per lamp shares first hits with the shadow test.
  // Each sample appends position, reflected flux and normal. The tail
  // costs 1152 bytes and needs no additional dispatch or ray traversal.
  const perLamp = 16, stride = 9, count = area * 2 + 2 * perLamp * stride;
  const buffer = new StorageBufferAttribute(count, 1);
  const write = storage(buffer, 'float', count);
  const read = storage(buffer, 'float', count).toReadOnly();
  const { right, up, aim, headlights } = weather;
  const a = headlights[0].origin, b = headlights[1].origin;
  const build = Fn(() => {
    const i = int(instanceIndex);
    const u = float(i.mod(width)).add(0.5).mul(dx).add(left);
    const v = float(i.mod(area).div(width)).add(0.5).mul(dy).add(bottom);
    const direction = aim.add(right.mul(u), up.mul(v)).normalize().toVar();
    const start = i.lessThan(area).select(a, b).sub(center);
    const hit = mesh.firstHit(start, direction, 70).toVar();
    const depth = hit.y.mul(direction.dot(aim)).toVar();
    write.element(instanceIndex).assign(depth);
    // Skip the upper fringe of the dipped beam. Sample near the centre
    // of each angular cell and overwrite stale samples even on a miss.
    const x = i.mod(width), y = i.mod(area).div(width);
    If(x.mod(48).equal(24).and(y.mod(22).equal(12)), () => {
      const sample = i.div(area).mul(perLamp).add(y.div(22).mul(4), x.div(48));
      const base = sample.mul(stride).add(area * 2);
      const path = direction.mul(hit.y).toVar();
      const flux = vec3(0).toVar(), facing = vec3(0, 1, 0).toVar();
      If(hit.x.greaterThanEqual(0).and(depth.lessThan(24)), () => {
        const { material, normal } = mesh.hitSurface(hit.x, direction);
        const cos = direction.dot(aim);
        const falloff = smoothstep(15, 24, depth).oneMinus();
        // Projected solid angle includes the distance and incidence
        // factors at the first hit. Both diffuse reflections divide by π.
        const solid = cos.pow(3).mul((48 * dx) * (22 * dy));
        const power = headlights[0].light;
        const lamp = vec3(power.color.r, power.color.g, power.color.b).mul(power.intensity / (Math.PI * Math.PI));
        flux.assign(lamp.mul(material.rgb, weather.lowBeam(path), falloff, solid));
        facing.assign(normal);
      });
      const site = start.add(path);
      for (const [k, value] of [site, flux, facing].entries()) {
        write.element(base.add(k * 3)).assign(value.x);
        write.element(base.add(k * 3 + 1)).assign(value.y);
        write.element(base.add(k * 3 + 2)).assign(value.z);
      }
    });
  })().compute(area * 2);

  function blocked(source, point) {
    const first = source.sub(a).length().lessThan(source.sub(b).length());
    const origin = first.select(a, b);
    const ray = point.sub(origin).toVar();
    const distance = ray.dot(aim).max(0.001).toVar();
    const p = vec2(ray.dot(right), ray.dot(up)).div(distance).sub(vec2(left, bottom))
      .div(vec2(dx, dy)).sub(0.5).clamp(vec2(0), vec2(width - 1.001, height - 1.001)).toVar();
    const base = first.select(int(0), int(area)).add(int(p.y).mul(width), int(p.x));
    // The footprint widens with range. Avoid interpreting the road
    // itself as a blocker when a neighbouring ray hits it a little early.
    const bias = distance.mul(0.012).add(0.085);
    const test = i => smoothstep(bias, bias.mul(2), distance.sub(read.element(base.add(i))));
    const f = p.fract();
    return mix(mix(test(0), test(1), f.x), mix(test(width), test(width + 1), f.x), f.y);
  }
  // Approximate one diffuse bounce on narrow trunks missed by the
  // ray grid. Clamp near-field falloff to the width of a lit patch.
  function reflected(point, normal) {
    const sum = vec3(0).toVar();
    const local = point.sub(center).toVar();
    Loop({ start: int(0), end: int(2 * perLamp), type: 'int' }, ({i}) => {
      const index = i.mul(stride).add(area * 2);
      const get = k => vec3(read.element(index.add(k)), read.element(index.add(k + 1)), read.element(index.add(k + 2)));
      const path = local.sub(get(0)).toVar();
      const distance2 = path.dot(path).max(0.64);
      const form = path.dot(normal).negate().max(0).mul(path.dot(get(6)).max(0)).div(distance2.pow2());
      sum.addAssign(get(3).mul(form));
    });
    return sum;
  }
  return { build, blocked, reflected };
}
