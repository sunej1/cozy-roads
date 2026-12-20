import * as THREE from 'three/webgpu';
import { mix, positionWorld, smoothstep, texture, uniform, vec2 } from 'three/tsl';

const SIZE = 320;
const STEP = 48;

// Sweep toward the lee side from the sun-facing edge. The running envelope
// stores the highest upstream blocker projected down to each point.
export function mountainLight(world, sun) {
  const data = new Uint16Array(SIZE * SIZE);
  const map = new THREE.DataTexture(data, SIZE, SIZE, THREE.RedFormat, THREE.HalfFloatType);
  map.minFilter = map.magFilter = THREE.LinearFilter;
  const origin = uniform(new THREE.Vector2());
  function visibilityAt(point) {
    const uv = vec2(point.x, point.z.negate())
      .sub(origin)
      .div(SIZE * STEP);
    const blocker = texture(map, uv).level(0).r;
    const border = uv.min(uv.oneMinus());
    const interior = border.x.min(border.y);
    return mix(1, smoothstep(-8, 24, point.y.sub(blocker)), smoothstep(0.025, 0.09, interior));
  }
  let activeX, activeS, pending;
  const back = new Uint16Array(SIZE * SIZE);
  function sweep(car, eager) {
    const x = Math.round(car.x / 1536) * 1536 - (SIZE * STEP) / 2;
    const s = Math.round(car.s / 1536) * 1536 - (SIZE * STEP) / 2;
    if (x === activeX && s === activeS) {
      pending = null;
      return;
    }
    if (!pending || pending.x !== x || pending.s !== s) {
      pending = {
        x,
        s,
        column: 0,
        previous: new Float32Array(SIZE).fill(-2000),
        next: new Float32Array(SIZE),
        rows: Array.from({ length: SIZE }, (_, j) => world.section(s + (j + 0.5) * STEP)),
      };
    }
    const { rows } = pending;
    // Map S increases toward negative world Z. Sweep along the dominant
    // component so the upstream sample always lies between adjacent cells.
    const along = Math.abs(sun.z) > Math.abs(sun.x);
    const major = along ? -sun.z : sun.x;
    const minor = along ? sun.x : -sun.z;
    const stride = Math.max(0.00001, Math.abs(major));
    const drift = minor / stride, drop = (STEP * sun.y) / stride;
    const end = eager || activeX === undefined ? SIZE : Math.min(SIZE, pending.column + 4);
    for (let i = pending.column; i < end; i++) {
      const { previous, next } = pending;
      const line = major < 0 ? i : SIZE - 1 - i;
      for (let j = 0; j < SIZE; j++) {
        const column = along ? j : line;
        const row = along ? line : j;
        const wx = x + (column + 0.5) * STEP;
        const height = world.sampleTerrain(rows[row], wx - rows[row].x);
        const source = Math.max(0, Math.min(SIZE - 1, j + Math.sign(drift)));
        const upstream = previous[j] + (previous[source] - previous[j]) * Math.abs(drift) - drop;
        back[row * SIZE + column] = THREE.DataUtils.toHalfFloat(upstream);
        next[j] = Math.max(height, upstream);
      }
      pending.previous = next;
      pending.next = previous;
    }
    pending.column = end;
    if (end < SIZE) return;
    data.set(back);
    origin.value.set(x, s);
    activeX = x;
    activeS = s;
    pending = null;
    map.needsUpdate = true;
  }
  // The 5 × 5 texel centres around the car span four complete bilinear
  // cells on each axis. Their minimum bounds every interpolated height
  // in that square, provided we stay inside the map's edge fade.
  const shade = uniform(new THREE.Vector3(0, -65504, 0));
  function update(car, eager = false) {
    sweep(car, eager);
    const x = Math.floor((car.x - origin.value.x) / STEP);
    const s = Math.floor((car.s - origin.value.y) / STEP);
    const inset = Math.ceil(0.09 * SIZE) + 2;
    let lowest = -65504;
    if (Math.min(x, s, SIZE - 1 - x, SIZE - 1 - s) >= inset) {
      lowest = Infinity;
      for (let j = s - 2; j <= s + 2; j++) {
        for (let i = x - 2; i <= x + 2; i++) {
          lowest = Math.min(lowest, THREE.DataUtils.fromHalfFloat(data[j * SIZE + i]));
        }
      }
    }
    shade.value.set(origin.value.x + (x + 0.5) * STEP, lowest, -origin.value.y - (s + 0.5) * STEP);
  }
  function inShadow(xz, height, radius) {
    const delta = xz.sub(shade.xz).abs();
    // Visibility reaches zero 8 m below the blocker. Leave an extra
    // metre at the threshold for filtered half-float rounding.
    return delta.x.max(delta.y).lessThan(2 * STEP - radius).and(height.add(9).lessThan(shade.y));
  }
  const snapshot = () => ({ heights: data, x: origin.value.x, s: origin.value.y, size: SIZE, step: STEP });
  return { visibility: visibilityAt(positionWorld), visibilityAt, inShadow, snapshot, update, invalidate() { activeX = undefined; pending = null; } };
}
