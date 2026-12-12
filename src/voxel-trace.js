import { traceFunction } from './trace-function.js';
import { Box3, Data3DTexture, LinearFilter, RedFormat, Triangle, Vector3 } from 'three/webgpu';
import { Break, float, If, Loop, mix, step, texture3D, vec3, vec4 } from 'three/tsl';

const SIZE = 64, EXTENT = 64, CELL = EXTENT * 2 / SIZE;
const LEVELS = Math.log2(SIZE) + 1;
const WIDTH = SIZE * 2 - 1;
const HDR_RANGE = 4;
const volumeBytes = () => new Uint8Array(WIDTH * SIZE * SIZE * 4);
const index = (x, y, z) => (x + WIDTH * (y + SIZE * z)) * 4;

// Pack the 3D mip chain side by side: both Three backends upload level zero of Data3DTexture.
export function bakeVoxels(triangles, data = volumeBytes(), { solids, treeStart = Infinity } = {}) {
  if (triangles.length % 12) throw new RangeError('Expected 12 floats per tracing triangle');
  data.fill(0);
  const counts = new Uint16Array(SIZE ** 3);
  solids?.fill(0);
  const triangle = new Triangle(), normal = new Vector3(), bounds = new Box3(), cell = new Box3();
  const vertices = [triangle.a, triangle.b, triangle.c], strides = [1, SIZE, SIZE * SIZE];
  for (let i = 0; i < triangles.length; i += 12) {
    triangle.a.fromArray(triangles, i);
    triangle.b.fromArray(triangles, i + 3);
    triangle.c.fromArray(triangles, i + 6);
    triangle.getNormal(normal);
    const nx = Math.abs(normal.x), ny = Math.abs(normal.y), nz = Math.abs(normal.z);
    if (Math.max(nx, ny, nz) === 0) continue;
    // Rasterize along the dominant normal. A steep triangle can span most of the cube,
    // but its plane intersects at most three depth cells per projected texel.
    const v = ny >= nx && ny >= nz ? 1 : nx >= nz ? 0 : 2;
    const u = (v + 2) % 3, w = (v + 1) % 3;
    const slopeX = -normal.getComponent(u) / normal.getComponent(v);
    const slopeZ = -normal.getComponent(w) / normal.getComponent(v);
    const halfSpan = (Math.abs(slopeX) + Math.abs(slopeZ)) * 0.5 + 1e-8;
    for (const point of vertices) {
      point.set(point.getComponent(u), point.getComponent(v), point.getComponent(w)).addScalar(EXTENT).divideScalar(CELL);
    }
    bounds.makeEmpty().expandByPoint(triangle.a).expandByPoint(triangle.b).expandByPoint(triangle.c);
    bounds.min.floor().clampScalar(0, Infinity);
    bounds.max.floor().clampScalar(-Infinity, SIZE - 1);
    for (let z = bounds.min.z; z <= bounds.max.z; z++) {
      for (let x = bounds.min.x; x <= bounds.max.x; x++) {
        const h = triangle.a.y + slopeX * (x + 0.5 - triangle.a.x) + slopeZ * (z + 0.5 - triangle.a.z);
        const lo = Math.max(bounds.min.y, Math.floor(h - halfSpan));
        const hi = Math.min(bounds.max.y, Math.floor(h + halfSpan));
        for (let y = lo; y <= hi; y++) {
          cell.min.set(x, y, z);
          cell.max.set(x + 1, y + 1, z + 1);
          if (!cell.intersectsTriangle(triangle)) continue;
          const id = x * strides[u] + y * strides[v] + z * strides[w];
          const p = (id + Math.floor(id / SIZE) * (WIDTH - SIZE)) * 4;
          const count = ++counts[id];
          for (let c = 0; c < 3; c++) {
            const lit = Math.min(255, Math.max(0, triangles[i + 9 + c] * (255 / HDR_RANGE)));
            data[p + c] += Math.round((lit - data[p + c]) / count);
          }
          data[p + 3] = 255;
          if (solids && i < treeStart * 12) solids[p / 4] = 255;
        }
      }
    }
  }

  for (let size = SIZE / 2; size >= 1; size /= 2) {
    const parentX = 2 * (SIZE - size), childX = 2 * (SIZE - 2 * size);
    for (let z = 0; z < size; z++) {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const base = index(childX + 2 * x, 2 * y, 2 * z);
          const p = index(parentX + x, y, z);
          let r = 0, g = 0, b = 0, a = 0, solidAlpha = 0;
          for (let n = 0; n < 8; n++) {
            const q = base + index(n & 1, n >> 1 & 1, n >> 2);
            if (solids) solidAlpha += solids[q / 4];
            r += data[q]; g += data[q + 1]; b += data[q + 2]; a += data[q + 3];
          }
          // A parent cell spans twice the optical path: its transmission is the child's squared.
          const factor = (2 - a / (8 * 255)) / 8;
          if (solids) solids[p / 4] = Math.round(solidAlpha * (2 - solidAlpha / (8 * 255)) / 8);
          data[p] = Math.round(r * factor);
          data[p + 1] = Math.round(g * factor);
          data[p + 2] = Math.round(b * factor);
          data[p + 3] = Math.round(a * factor);
        }
      }
    }
  }
  return data;
}

export const solidOpacityBytes = () => new Uint8Array(WIDTH * SIZE * SIZE);

export function makeVoxelTrace(splitTreeShadows = false) {
  const volume = new Data3DTexture(volumeBytes(), WIDTH, SIZE, SIZE);
  volume.magFilter = volume.minFilter = LinearFilter;
  volume.needsUpdate = true;
  const solids = splitTreeShadows ? new Data3DTexture(solidOpacityBytes(), WIDTH, SIZE, SIZE) : null;
  if (solids) {
    solids.format = RedFormat;
    solids.magFilter = solids.minFilter = LinearFilter;
    solids.needsUpdate = true;
  }
  const sampleLevel = (uv, level, skipTrees) => {
    const size = float(SIZE).mul(level.negate().exp2());
    // Clamp to texel centers so filtering cannot bleed into a neighboring packed level.
    const local = uv.mul(size).clamp(0.5, size.sub(0.5));
    const packed = local.add(vec3(float(SIZE).sub(size).mul(2), 0, 0));
    const coord = packed.div(vec3(WIDTH, SIZE, SIZE));
    const all = texture3D(volume, coord).level(0);
    if (!skipTrees) return all;
    const value = vec4(0).toVar();
    // An expression-bodied assignment becomes a return from the enclosing TSL
    // function, ending the entire march at the first texel.
    If(skipTrees, () => {
      value.a.assign(texture3D(solids, coord).level(0).r);
    }).Else(() => {
      value.assign(all);
    });
    return value;
  };
  const makeQuery = forSun => traceFunction(([origin, direction, aperture, maxDistance, skipTrees]) => {
    const inv = step(0, direction).mul(2).sub(1).div(direction.abs().max(1e-7));
    const a = vec3(-EXTENT).sub(origin).mul(inv);
    const b = vec3(EXTENT).sub(origin).mul(inv);
    const entry = a.min(b), exit = a.max(b);
    const end = exit.x.min(exit.y).min(exit.z).min(maxDistance).toVar();
    const t = entry.x.max(entry.y).max(entry.z).max(CELL * 1.25).toVar();
    const result = vec4(0).toVar();
    Loop(150, () => {
      If(t.greaterThanEqual(end).or(result.a.greaterThan(0.985)), () => { Break(); });
      const width = aperture.mul(t).max(CELL).toVar();
      const lod = width.div(CELL).log2().clamp(0, LEVELS - 1);
      const uv = origin.add(direction.mul(t)).add(EXTENT).div(2 * EXTENT);
      const sample = mix(sampleLevel(uv, lod.floor(), forSun && skipTrees), sampleLevel(uv, lod.ceil(), forSun && skipTrees), lod.fract()).toVar();
      const stride = width.mul(0.75).min(end.sub(t)).toVar();
      const alpha = sample.a.oneMinus().max(0.0001).pow(stride.div(width)).oneMinus();
      const weight = result.a.oneMinus().mul(alpha).toVar();
      result.rgb.addAssign(sample.rgb.mul(weight, HDR_RANGE).div(sample.a.max(0.0001)));
      result.a.addAssign(weight);
      t.addAssign(stride);
    });
    return result;
  }, { origin: 'vec3', direction: 'vec3', aperture: 'float', maxDistance: 'float', skipTrees: 'bool', return: 'vec4' });
  function upload(packed, solidData) {
    if (solids) {
      solids.image.data = solidData;
      solids.needsUpdate = true;
    }
    volume.image.data = packed;
    volume.needsUpdate = true;
  }
  return {
    upload,
    update(triangles, treeStart) {
      const mask = solids?.image.data;
      upload(bakeVoxels(triangles, volume.image.data, { solids: mask, treeStart }), mask);
    },
    trace: makeQuery(false),
    sunTrace: splitTreeShadows ? makeQuery(true) : null,
    dispose() { volume.dispose(); solids?.dispose(); },
  };
}
