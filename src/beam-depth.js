import { StorageBufferAttribute } from 'three/webgpu';
import { Fn, float, instanceIndex, int, mix, smoothstep, storage, vec2 } from 'three/tsl';

// Share the first hit along each direction of a dipped beam between
// pavement, rain streaks and fog samples. Use slopes in the moving car's
// frame so a banked corner preserves the cutoff and the lamp separation.
const width = 192, height = 96, area = width * height;
const left = -0.53, bottom = -0.40, dx = 1.06 / width, dy = 0.45 / height;

export function beamDepths(mesh, weather, center) {
  const buffer = new StorageBufferAttribute(area * 2, 1);
  const write = storage(buffer, 'float', area * 2);
  const read = storage(buffer, 'float', area * 2).toReadOnly();
  const { right, up, aim, headlights } = weather;
  const a = headlights[0].origin, b = headlights[1].origin;
  const build = Fn(() => {
    const i = int(instanceIndex);
    const u = float(i.mod(width)).add(0.5).mul(dx).add(left);
    const v = float(i.mod(area).div(width)).add(0.5).mul(dy).add(bottom);
    const direction = aim.add(right.mul(u), up.mul(v)).normalize().toVar();
    const start = i.lessThan(area).select(a, b).sub(center);
    const depth = mesh.firstDistance(start, direction, 70);
    write.element(instanceIndex).assign(depth.mul(direction.dot(aim)));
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
  return { build, blocked };
}
