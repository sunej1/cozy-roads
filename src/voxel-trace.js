import { traceFunction } from './trace-function.js';
import { Box3, Data3DTexture, LinearFilter, RedFormat, Triangle, Vector3 } from 'three/webgpu';
import { uniform, Break, ivec3, texture3DLoad, float, If, Loop, mix, smoothstep, step, texture3D, vec3, vec4 } from 'three/tsl';

const SIZE = 64, EXTENT = 64, CELL = EXTENT * 2 / SIZE;
const LEVELS = Math.log2(SIZE) + 1;
// Keep each moving rebase a whole number of cells at every sampled mip.
export const MOVING_TRACE_STEP = CELL * 2 ** 3;
const WIDTH = SIZE * 2 - 1;
const HDR_RANGE = 4;
const volumeBytes = () => new Uint8Array(WIDTH * SIZE * SIZE * 4);
const index = (x, y, z) => (x + WIDTH * (y + SIZE * z)) * 4;

// Clip a face against the cell before mixing its radiance. A convex triangle
// gains at most one vertex per plane. Keep scratch storage across all cells.
function clippedArea() {
  const first = Array.from({ length: 10 }, () => new Vector3());
  const second = first.map(() => new Vector3());
  // Two parallel cuts leave at most five vertices. Keep this polygon
  // separate from the scratch buffers used by the Y and Z cuts.
  const column = Array.from({ length: 5 }, () => new Vector3());
  let input, count, slab, slabCount;
  function clip(axis, plane, side, output = input === first ? second : first) {
    let n = 0, a = input[count - 1], d = side * (a.getComponent(axis) - plane);
    for (let j = 0; j < count; j++) {
      const b = input[j], e = side * (b.getComponent(axis) - plane);
      if (d * e < 0) output[n++].lerpVectors(a, b, d / (d - e));
      if (e >= 0) output[n++].copy(b);
      a = b;
      d = e;
    }
    input = output;
    count = n;
    return n >= 3;
  }
  function beginColumn(vertices, bounds, x) {
    // Start from the triangle itself. Clip only against planes it crosses,
    // in the original order so the area calculation rounds the same way.
    input = vertices;
    count = 3;
    const upper = bounds.max.x > x + 1;
    if (bounds.min.x < x && !clip(0, x, 1, upper ? first : column)) return false;
    if (upper && !clip(0, x + 1, -1, column)) return false;
    slab = input;
    slabCount = count;
    return true;
  }

  function cellArea(bounds, y, z, dominant) {
    input = slab;
    count = slabCount;
    if (bounds.min.y < y && !clip(1, y, 1)) return 0;
    if (bounds.max.y > y + 1 && !clip(1, y + 1, -1)) return 0;
    if (bounds.min.z < z && !clip(2, z, 1)) return 0;
    if (bounds.max.z > z + 1 && !clip(2, z + 1, -1)) return 0;
    // Project onto the dominant plane, then undo foreshortening.
    const a = input[0];
    let twice = 0;
    for (let j = 2; j < count; j++) {
      const b = input[j - 1], c = input[j];
      twice += (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
    }
    return 0.5 * Math.abs(twice) / dominant;
  }
  return { beginColumn, cellArea };
}

// Pack the 3D mip chain side by side: both Three backends upload level zero of Data3DTexture.
export function bakeVoxels(triangles, data = volumeBytes(), { solids, treeStart = Infinity, porousStart = Infinity, panes } = {}) {
  if (triangles.length % 12) throw new RangeError('Expected 12 floats per tracing triangle');
  data.fill(0);
  const { beginColumn, cellArea } = clippedArea();
  const sums = new Float32Array(4 * SIZE ** 3);
  // A post and a crown can share a cell. Accumulate non-tree coverage
  // independently so dropping the crown cannot turn the post into a wall.
  const detailArea = solids && porousStart < treeStart ? new Float32Array(SIZE ** 3) : null;
  // A cone has no single incidence angle. Match the two-interface
  // solution at normal incidence, then add optical depths by covered
  // area so each crossing attenuates once regardless of tessellation.
  const windows = panes?.length ? new Map() : null;
  if (windows) {
    for (const { face, opacity, environment } of panes) {
      const filter = 1 - opacity;
      const through = 0.96**2 * filter / (1 - (0.04*filter)**2);
      const reflection = 0.04 * (1 + filter*through) / (1 - through);
      const light = environment.map((sky, c) => (1-reflection)*triangles[face*12+9+c] + reflection*sky);
      windows.set(face, { light, weight: -2*Math.log(Math.max(1e-6, through)) });
    }
  }
  solids?.fill(0);
  const triangle = new Triangle(), normal = new Vector3(), bounds = new Box3();
  const vertices = [triangle.a, triangle.b, triangle.c], strides = [1, SIZE, SIZE * SIZE];
  for (let i = 0; i < triangles.length; i += 12) {
    const pane = windows?.get(i/12);
    triangle.a.fromArray(triangles, i);
    triangle.b.fromArray(triangles, i + 3);
    triangle.c.fromArray(triangles, i + 6);
    triangle.getNormal(normal);
    const nx = Math.abs(normal.x), ny = Math.abs(normal.y), nz = Math.abs(normal.z);
    const dominant = Math.max(nx, ny, nz);
    if (dominant === 0) continue;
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
    // Clamp the cell loop only. Clipping needs the original triangle
    // bounds even when it crosses the outer wall of the volume.
    const x0 = Math.max(0, Math.floor(bounds.min.x)), x1 = Math.min(SIZE - 1, Math.floor(bounds.max.x));
    const z0 = Math.max(0, Math.floor(bounds.min.z)), z1 = Math.min(SIZE - 1, Math.floor(bounds.max.z));
    const y0 = Math.max(0, Math.floor(bounds.min.y)), y1 = Math.min(SIZE - 1, Math.floor(bounds.max.y));
    if (y0 > y1 || z0 > z1) continue;
    // Reuse the two X cuts across the column. Each triangle still
    // contributes once per cell, in the same order as before.
    for (let x = x0; x <= x1; x++) {
      if (!beginColumn(vertices, bounds, x)) continue;
      for (let z = z0; z <= z1; z++) {
        const h = triangle.a.y + slopeX * (x + 0.5 - triangle.a.x) + slopeZ * (z + 0.5 - triangle.a.z);
        const lo = Math.max(y0, Math.floor(h - halfSpan));
        const hi = Math.min(y1, Math.floor(h + halfSpan));
        for (let y = lo; y <= hi; y++) {
          const area = cellArea(bounds, y, z, dominant);
          if (area <= 1e-10) continue;
          const id = x * strides[u] + y * strides[v] + z * strides[w];
          const p = (id + Math.floor(id / SIZE) * (WIDTH - SIZE)) * 4;
          const weight = pane ? pane.weight*area : area;
          for (let c = 0; c < 3; c++) sums[id*4+c] += weight * (pane ? pane.light[c] : triangles[i+9+c]);
          sums[id*4+3] += weight;
          if (!pane && i < porousStart * 12) data[p + 3] = 255;
          if (solids && i < treeStart * 12) {
            if (i < porousStart * 12) solids[p / 4] = 255;
            else detailArea[id] += area;
          }
        }
      }
    }
  }

  // Thin twigs and leaves only partially obscure a two-metre cell. The
  // average projected area of a randomly oriented plate is half its area.
  for (let id = 0; id < SIZE ** 3; id++) {
    const area = sums[id*4+3];
    if (!area) continue;
    const p = (id + Math.floor(id / SIZE) * (WIDTH - SIZE)) * 4;
    const alpha = data[p+3] || Math.round(255 * -Math.expm1(-0.5 * area));
    if (detailArea && !solids[p/4]) solids[p/4] = Math.round(255 * -Math.expm1(-0.5 * detailArea[id]));
    data[p+3] = alpha;
    for (let c = 0; c < 3; c++) {
      const mean = sums[id*4+c] / area;
      data[p+c] = Math.round(alpha * Math.min(1, Math.max(0, mean / HDR_RANGE)));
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

// Check both opacity fields, ignoring packed mip levels to the right.
// Linear filtering can still read the highest occupied row until the
// centre of the next row. Leave 2 cm for rounding at that boundary.
export function sunCeiling(packed, solids) {
  for (let y = SIZE - 1; y >= 0; y--) {
    for (let z = 0; z < SIZE; z++) {
      const start = index(0, y, z) / 4;
      for (let i = start; i < start + SIZE; i++) {
        if (packed[i * 4 + 3] || solids[i]) return (y + 1.5) * CELL - EXTENT + 0.02;
      }
    }
  }
  return -EXTENT;
}

// Project the base level along the sun onto the plane through the
// volume centre. Use the dominant horizontal axis so the shear is
// bounded by one. Vertical lights keep the ordinary ceiling test.
export function bakeSunBounds(packed, solids, direction) {
  const sun = Array.from(direction, Math.fround);
  const alongX = Math.abs(sun[0]) >= Math.abs(sun[2]);
  const major = alongX ? sun[0] : sun[2];
  if (Math.abs(major) < 0.5 || Math.abs(sun[1]) > Math.abs(major)) return null;
  const du = (alongX ? sun[2] : sun[0]) / major, dv = sun[1] / major;
  // A trilinear sample reaches one cell either side of its centre.
  // Include that support on both axes and 2 cm for rounding.
  const ru = CELL * (1 + Math.abs(du)) + 0.02, rv = CELL * (1 + Math.abs(dv)) + 0.02;
  for (let z = 0; z < SIZE; z++) {
    for (let y = 0; y < SIZE; y++) {
      let i = index(0, y, z) / 4;
      for (let x = 0; x < SIZE; x++, i++) {
        if (!packed[4*i+3] && !solids[i]) continue;
        const axis = alongX ? x : z;
        const w = (axis + 0.5) * CELL - EXTENT;
        const u = ((alongX ? z : x) + 0.5) * CELL + EXTENT - w * du;
        const v = (y + 0.5) * CELL + EXTENT - w * dv;
        const far = major > 0 ? axis + 1 : SIZE - axis;
        // The mip atlas leaves x=65..96, y=32..63 unused in every
        // slice. Tile the projection there, reserving zero for empty.
        const left = Math.max(0, Math.floor(u - ru)), right = Math.min(255, u + ru);
        for (let b = Math.max(0, Math.floor(v - rv)); b <= Math.min(255, v + rv); b++) {
          for (let a = left; a <= right; a++) {
            const p = index(65 + (a & 31), 32 + (b & 31), 8 * (b >> 5) + (a >> 5));
            packed[p] = Math.max(packed[p], far);
            packed[p+1] = Math.max(packed[p+1], SIZE + 1 - far);
          }
        }
      }
    }
  }
  return sun;
}

// The packed volume is contiguous, including the coarser levels. Write
// all depth slices together when the worker supplies a new lighting bake.
function uploadVolume(texture, backend) {
  if (!backend?.isWebGPUBackend) return;
  const bytesPerRow = WIDTH * (texture.format === RedFormat ? 1 : 4);
  texture.source.dataReady = false;
  texture.onUpdate = () => {
    backend.device.queue.writeTexture({ texture: backend.get(texture).texture },
      texture.image.data, { bytesPerRow, rowsPerImage: SIZE }, [WIDTH, SIZE, SIZE]);
  };
}

export function makeVoxelTrace(splitTreeShadows = false, drivingCombined = null, backend = null) {
  const volume = new Data3DTexture(volumeBytes(), WIDTH, SIZE, SIZE);
  volume.magFilter = volume.minFilter = LinearFilter;
  volume.needsUpdate = true;
  const solids = splitTreeShadows ? new Data3DTexture(solidOpacityBytes(), WIDTH, SIZE, SIZE) : null;
  if (solids) {
    solids.format = RedFormat;
    solids.magFilter = solids.minFilter = LinearFilter;
    solids.needsUpdate = true;
  }
  uploadVolume(volume, backend);
  if (solids) uploadVolume(solids, backend);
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
  // A fixed wide cone for diffuse light on a resolved needle. Each step
  // covers one cell at the next coarser level, so the stored premultiplied
  // radiance and optical depth need no stride correction.
  const crownCone = (origin, direction) => {
    const hit = vec4(0).toVar();
    for (let level = 0; level <= 3; level++) {
      const width = CELL * 2 ** level;
      const point = origin.add(direction.mul(1.5 * width - CELL * 0.75)).toVar();
      const uv = point.add(EXTENT).div(2 * EXTENT);
      const sample = sampleLevel(uv, float(level), false).toVar();
      const edge = point.abs();
      const inside = smoothstep(EXTENT - width, EXTENT, edge.x.max(edge.y, edge.z)).oneMinus();
      hit.addAssign(sample.mul(hit.a.oneMinus(), inside));
    }
    return vec4(hit.rgb.mul(HDR_RANGE), hit.a);
  };
  const ceiling = uniform(EXTENT), boundSun = uniform(new Vector3());
  const layout = { origin: 'vec3', direction: 'vec3', aperture: 'float', maxDistance: 'float', skipTrees: 'bool', return: 'vec4' };
  const makeQuery = (forSun, air, narrow = false) => traceFunction(([origin, direction, aperture, maxDistance, skipTrees]) => {
    const inv = step(0, direction).mul(2).sub(1).div(direction.abs().max(1e-7));
    const a = vec3(-EXTENT).sub(origin).mul(inv);
    const b = vec3(EXTENT).sub(origin).mul(inv);
    const entry = a.min(b), exit = a.max(b);
    const end = exit.x.min(exit.y).min(exit.z).min(maxDistance).toVar();
    const t = entry.x.max(entry.y).max(entry.z).max(CELL * 1.25).toVar();
    const result = vec4(0).toVar();
    const moment = air ? float(0).toVar() : null;
    // End only the empty tail of upward, base-level rays. Keep 'end'
    // for the final stride so its opacity stays identical.
    const stop = narrow ? direction.y.greaterThan(1e-6).select(
      ceiling.sub(origin.y).mul(inv.y).min(end), end).toVar() : end;
    if (narrow) {
      // A jittered disk sample or a different light must use the full
      // interval. The projection only bounds rays parallel to this bake.
      If(direction.equal(boundSun).all().and(boundSun.y.greaterThan(0)), () => {
        const alongX = boundSun.x.abs().greaterThanEqual(boundSun.z.abs());
        const major = alongX.select(boundSun.x, boundSun.z).toVar();
        const w = alongX.select(origin.x, origin.z).toVar();
        const minor = alongX.select(origin.z, origin.x);
        const shear = alongX.select(boundSun.z, boundSun.x).div(major);
        const u = minor.sub(w.mul(shear)).add(128).floor().clamp(0, 255).toInt().toVar();
        const v = origin.y.sub(w.mul(boundSun.y.div(major))).add(128).floor().clamp(0, 255).toInt().toVar();
        const address = ivec3(u.bitAnd(31).add(65), v.bitAnd(31).add(32), v.shiftRight(5).mul(8).add(u.shiftRight(5)));
        const limits = texture3DLoad(volume, address).level(0).rg.mul(255).round().toVar();
        const start = major.greaterThan(0).select(w, w.negate()).toVar();
        const margin = EXTENT - CELL * 0.5 - 0.02;
        const far = limits.x.mul(CELL).sub(margin).sub(start).div(major.abs());
        stop.assign(limits.x.equal(0).select(0, stop.min(far)));
        // Only skip whole strides from the standard start. Leave rays
        // entering from outside the volume on their original sample grid.
        If(t.equal(CELL * 1.25), () => {
          const near = float(margin).sub(limits.y.mul(CELL)).sub(start).div(major.abs());
          const step = CELL * 0.75;
          t.addAssign(near.sub(t).div(step).floor().max(0).mul(step));
        });
      });
    }
    Loop(150, () => {
      If(t.greaterThanEqual(stop).or(result.a.greaterThan(0.985)), () => { Break(); });
      // A wider mip would regroup the ground on a half-cell shift.
      // Limit the march stride with the footprint to avoid skipping cells.
      const footprint = aperture.mul(t).max(CELL);
      const width = narrow ? float(CELL) : (drivingCombined
        ? footprint.min(drivingCombined.select(MOVING_TRACE_STEP, 2 * EXTENT))
        : footprint).toVar();
      const lod = width.div(CELL).log2().clamp(0, LEVELS - 1);
      const uv = origin.add(direction.mul(t)).add(EXTENT).div(2 * EXTENT);
      const sample = narrow ? sampleLevel(uv, float(0), skipTrees)
        : mix(sampleLevel(uv, lod.floor(), forSun && skipTrees), sampleLevel(uv, lod.ceil(), forSun && skipTrees), lod.fract()).toVar();
      const stride = width.mul(0.75).min(end.sub(t)).toVar();
      const alpha = sample.a.oneMinus().max(0.0001).pow(stride.div(width)).oneMinus();
      const weight = result.a.oneMinus().mul(alpha).toVar();
      result.rgb.addAssign(sample.rgb.mul(weight, HDR_RANGE).div(sample.a.max(0.0001)));
      if (air) moment.addAssign(weight.mul(t));
      result.a.addAssign(weight);
      t.addAssign(stride);
    });
    if (air) {
      // The mip cone has no unique surface. Put its accumulated radiance
      // at the opacity-weighted range. Sky continues on its own path.
      If(result.a.greaterThan(0), () => {
        result.rgb.assign(air(origin, direction, moment.div(result.a.max(1e-8)), result.rgb, result.a));
      });
    }
    return result;
  }, layout);
  // At 84 m the sun spans only 0.78 m, inside the 2 m base cell.
  // Decide once per ray. Every step then uses the same stride and
  // opacity as the general filter with both mip indices equal to zero.
  let sunTrace = null;
  if (splitTreeShadows) {
    const narrow = makeQuery(true, null, true), wide = makeQuery(true);
    sunTrace = traceFunction(([origin, direction, aperture, reach, skipTrees]) => {
      const result = vec4(0).toVar();
      If(aperture.mul(reach).lessThanEqual(CELL), () => {
        result.assign(narrow(origin, direction, aperture, reach, skipTrees));
      }).Else(() => {
        result.assign(wide(origin, direction, aperture, reach, skipTrees));
      });
      return result;
    }, layout);
  }
  function upload(packed, solidData, top, projection) {
    if (solids) {
      if (projection) boundSun.value.fromArray(projection);
      else boundSun.value.set(0, 0, 0);
      ceiling.value = top ?? sunCeiling(packed, solidData);
      solids.image.data = solidData;
      solids.needsUpdate = true;
    }
    volume.image.data = packed;
    volume.needsUpdate = true;
  }
  return {
    upload,
    update(triangles, treeStart, panes) {
      const mask = solids?.image.data;
      upload(bakeVoxels(triangles, volume.image.data, { solids: mask, treeStart, panes }), mask);
    },
    crownCone,
    trace: makeQuery(false),
    reflection: air => makeQuery(false, air),
    sunTrace,
    dispose() { volume.dispose(); solids?.dispose(); },
  };
}
