import { paneOptics } from './trace-gloss.js';
import { traceFunction } from './trace-function.js';
import { DataTexture, FloatType, RGBAFormat, StorageBufferAttribute } from 'three/webgpu';
import { Break, If, Loop, bvec2, bvec3, bvec4, float, int, ivec2, renderGroup, storage, texture, uniform, vec2, vec3, vec4 } from 'three/tsl';

const WIDTH = 512;
const LEAF_SIZE = 4;

// Every point of a five-metre segment is within 2.5 m of its midpoint.
// Bound the DFS interval by the first and last leaf that could touch a
// segment in each midpoint cell. Retain the original order, including ties.
// Short rays mostly hit the ground or nearby objects. Index the full
// vertical column so each metre of horizontal travel gets its own cell.
// Stacked geometry can only widen the candidate interval.
const GRID = 128;
export const SHORT_RAY_FLOATS = 2 * GRID * GRID;
// The destination is the zero-filled suffix of a fresh material buffer.
export function shortRayRanges(mesh, ranges) {
  // Count interior box overlaps with two updates per row.
  // A decrement just beyond the last column cancels the increment
  // before the next row. The sentinel also closes the final row.
  const interior = new Int32Array(GRID * GRID + 1);
  const low = v => Math.max(0, Math.floor(v + 64 - 2.51));
  const high = v => Math.min(GRID - 1, Math.floor(v + 64 + 2.51));
  for (let p = 0; p < mesh.length;) {
    const x0 = low(mesh[p]), x1 = high(mesh[p+4]);
    const z0 = low(mesh[p+2]), z1 = high(mesh[p+6]);
    const leaf = mesh[p+7], escape = mesh[p+3];
    if (x0 <= x1) {
      const width = x1 - x0 + 1;
      for (let z = z0; z <= z1; z++) {
        const start = x0 + GRID * z;
        if (leaf) {
          for (let i = 2 * start; i < 2 * (start + width); i += 2) {
            if (!ranges[i+1]) ranges[i] = p / 4;
            ranges[i+1] = escape;
          }
        } else {
          interior[start]++;
          interior[start + width]--;
        }
      }
    }
    p = leaf ? 4 * escape : p + 8;
  }
  // A visited interior can expose up to four children. Preserve the
  // original 1024-iteration cutoff wherever exhaustion is possible.
  let count = 0;
  for (let i = 0; i < GRID * GRID; i++) {
    count += interior[i];
    if (count < 256) continue;
    ranges[2*i] = 0;
    ranges[2*i+1] = mesh.length / 4;
  }
}

function surfacePartition(order, bounds, packed) {
  // Minimise the projected surface area visited per ray. The coarse
  // bins avoid sorting hundreds of thousands of triangles for each split.
  const bins = 8;
  const sizes = new Int32Array(bins);
  const boxes = new Float32Array(bins * 6), costs = new Float64Array(bins);
  const extent = new Float32Array(6);
  function clear(box, p) {
    box[p] = box[p+1] = box[p+2] = Infinity;
    box[p+3] = box[p+4] = box[p+5] = -Infinity;
  }
  function expand(box, p, source, k) {
    for (let j = 0; j < 3; j++) {
      box[p+j] = Math.min(box[p+j], source[k+j]);
      box[p+j+3] = Math.max(box[p+j+3], source[k+j+3]);
    }
  }
  function area() {
    const x = extent[3] - extent[0], y = extent[4] - extent[1], z = extent[5] - extent[2];
    return x*y + y*z + z*x;
  }
  return function partition(start, end, header) {
    let cost = Infinity, axis = 0, split = 0;
    for (let a = 0; a < 3; a++) {
      const low = 2*packed[header+a], range = 2*packed[header+a+4] - low;
      if (range <= 0.001) continue;
      const factor = bins / range;
      sizes.fill(0);
      for (let i = 0; i < bins; i++) clear(boxes, i*6);
      for (let i = start; i < end; i++) {
        const p = order[i]*6;
        const b = Math.min(bins-1, Math.max(0, Math.floor((bounds[p+a] + bounds[p+a+3] - low) * factor)));
        sizes[b]++;
        expand(boxes, b*6, bounds, p);
      }
      clear(extent, 0);
      let n = 0;
      for (let b = 0; b < bins-1; b++) {
        n += sizes[b];
        expand(extent, 0, boxes, b*6);
        costs[b] = n ? n * area() : Infinity;
      }
      n = 0;
      clear(extent, 0);
      for (let b = bins-1; b > 0; b--) {
        n += sizes[b];
        expand(extent, 0, boxes, b*6);
        const candidate = costs[b-1] + n*area();
        if (n && candidate < cost) {
          cost = candidate;
          axis = a;
          split = low + b / factor;
        }
      }
    }
    return { axis, split };
  };
}

// Nodes store two box corners, a forward escape address and a triangle count.
// A leaf packs three texels per triangle: origin, edges, and RGB in their spare W lanes.
export function packTraceBVH(triangles, treeStart = Infinity, addresses, staticScene = false) {
  const count = triangles.length / 12;
  if (!Number.isInteger(count)) throw new RangeError('Expected 12 floats per tracing triangle');
  if (!count) return new Float32Array();
  const order = new Uint32Array(count);
  const bounds = new Float32Array(count * 6);
  for (let i = 0; i < count; i++) {
    order[i] = i;
    for (let axis = 0; axis < 3; axis++) {
      const p = i * 12 + axis;
      const a = triangles[p], b = triangles[p + 3], c = triangles[p + 6];
      bounds[i * 6 + axis] = Math.min(a, b, c);
      bounds[i * 6 + 3 + axis] = Math.max(a, b, c);
    }
  }

  const packed = new Float32Array((count * 3 + (2 * count - 1) * 2) * 4);
  // Scenery uses surface area splits. Vehicles rebuild as the wheels
  // move, so collect face centres during the existing bounds pass.
  const partition = staticScene && surfacePartition(order, bounds, packed);
  let next = 0;
  function build(start, end, parentArea = Infinity) {
    const header = next;
    next += 8;
    let axis = 0, split = 0, width = 0;
    for (let dim = 0; dim < 3; dim++) {
      let lo = Infinity, hi = -Infinity, lowCenter = Infinity, highCenter = -Infinity;
      for (let i = start; i < end; i++) {
        const p = order[i] * 6 + dim;
        lo = Math.min(lo, bounds[p]);
        hi = Math.max(hi, bounds[p + 3]);
        if (!staticScene) {
          const twiceCenter = bounds[p] + bounds[p + 3];
          lowCenter = Math.min(lowCenter, twiceCenter);
          highCenter = Math.max(highCenter, twiceCenter);
        }
      }
      // Long panels can span the entire box while all their centres
      // coincide on that axis. Split across the centres' widest span.
      if (highCenter - lowCenter > width) {
        width = highCenter - lowCenter;
        axis = dim;
        split = (lowCenter + highCenter) * 0.5;
      }
      // Keep a parallel ray lying on a box face inside the slab.
      packed[header + dim] = lo - 0.0001;
      packed[header + 4 + dim] = hi + 0.0001;
    }

    if (end - start <= LEAF_SIZE) {
      packed[header + 7] = end - start;
      for (let i = start; i < end; i++) {
        if (addresses) addresses[order[i]] = next;
        const p = order[i] * 12;
        for (let axis = 0; axis < 3; axis++) {
          packed[next + axis] = triangles[p + axis];
          packed[next + 4 + axis] = triangles[p + 3 + axis] - triangles[p + axis];
          packed[next + 8 + axis] = triangles[p + 6 + axis] - triangles[p + axis];
        }
        // A signed red channel tags mapped tree casters without another texture lookup.
        packed[next + 3] = order[i] >= treeStart ? -1 - triangles[p + 9] : triangles[p + 9];
        packed[next + 7] = triangles[p + 10];
        packed[next + 11] = triangles[p + 11];
        next += 12;
      }
    } else {
      if (partition) ({ axis, split } = partition(start, end, header));
      let middle = start;
      for (let i = start; i < end; i++) {
        const id = order[i], p = id * 6 + axis;
        if (bounds[p] + bounds[p + 3] < split) {
          order[i] = order[middle];
          order[middle++] = id;
        }
      }
      if (Math.min(end - middle, middle - start) < (end - start) / 16) middle = (end + start) >>> 1;
      // An internal child costs one box test plus two more on a hit.
      // If its area predicts a hit more than half the time, skip its
      // header and visit its children directly, in the same order.
      // Keep the next level to limit the fanout to four.
      const dx = packed[header + 4] - packed[header];
      const dy = packed[header + 5] - packed[header + 1];
      const dz = packed[header + 6] - packed[header + 2];
      const area = dx * dy + dy * dz + dz * dx;
      const promote = area > 0.5 * parentArea;
      if (promote) next = header;
      const limit = promote ? Infinity : area;
      // In vehicle coordinates most rays arrive from outside the car.
      // Visit the outboard child first so a nearby hit can prune the rest.
      if (!staticScene && split > 0) {
        build(middle, end, limit);
        build(start, middle, limit);
      } else {
        build(start, middle, limit);
        build(middle, end, limit);
      }
      if (promote) return;
    }
    packed[header + 3] = next / 4;
  }
  build(0, count);
  return packed.subarray(0, next);
}

function makeAtlas(rows) {
  const map = new DataTexture(new Float32Array(WIDTH * rows * 4), WIDTH, rows, RGBAFormat, FloatType);
  map.name = 'Software ray BVH';
  map.needsUpdate = true;
  return map;
}

export function makeSoftwareTrace(useBuffer = false, shortRays = false) {
  // Nodes, triangles and materials share the same linear vec4 addresses.
  // Read them directly on WebGPU. WebGL 2 maps each address to a texel.
  const allocate = rows => useBuffer ? new StorageBufferAttribute(WIDTH * rows, 4) : makeAtlas(rows);
  let capacity = 1;
  const records = useBuffer ? storage(allocate(capacity), 'vec4').toReadOnly() : texture(allocate(capacity));
  const end = uniform(0, 'int');
  const ranges = uniform(0, 'int');
  // The scene BVH is fixed for a pass. A new bake can change both
  // offsets at once, even when hundreds of terrain pages use them.
  if (useBuffer && shortRays) {
    end.setGroup(renderGroup);
    ranges.setGroup(renderGroup);
  }
  const load = useBuffer
    ? address => records.element(address)
    : address => records.load(ivec2(address.bitAnd(WIDTH - 1), address.shiftRight(9))).setUpdateMatrix(false);

  const layout = { origin: 'vec3', direction: 'vec3', aperture: 'float', maxDistance: 'float', skipTrees: 'bool' };
  const traverse = traceFunction(([origin, direction, aperture, maxDistance, skipTrees, anyHit]) => {
    const address = int(0).toVar();
    // Escapes can legitimately jump past the local interval. Keep validating
    // headers and looking up materials against the full geometry length.
    const stop = int(end).toVar();
    if (useBuffer && shortRays) {
      If(ranges.greaterThan(0).and(maxDistance.lessThanEqual(5)).and(maxDistance.greaterThanEqual(0)), () => {
        const finish = origin.add(direction.mul(maxDistance)).toVar();
        const twiceMidpoint = origin.add(finish).toVar();
        If(twiceMidpoint.greaterThanEqual(-128).all().and(twiceMidpoint.lessThan(128).all()), () => {
          // On each axis the box centre can move by the unused half-span
          // while the entire segment stays inside the 2.5 m search box.
          // Both ranges must contain every possible hit, in DFS order.
          const interval = point => {
            const cell = point.xz.clamp(0, GRID - 1).toIVec2().toVar();
            const i = cell.x.add(cell.y.mul(GRID)).toVar();
            const pair = load(ranges.add(i.shiftRight(1))).toVar();
            return i.bitAnd(1).equal(0).select(pair.xy, pair.zw).toVar();
          };
          const lower = interval(origin.max(finish).add(64 - 2.5));
          const upper = interval(origin.min(finish).add(64 + 2.5));
          address.assign(int(lower.x.max(upper.x)));
          stop.assign(int(lower.y.min(upper.y)));
        });
      });
    }
    const closest = float(maxDistance).toVar();
    const face = int(-1).toVar();
    const inverse = direction.lessThan(0).select(vec3(-1), vec3(1)).div(direction.abs().max(1e-8)).toVar();
    // A ray can be visiting a box while its neighbours test triangles.
    // Issue all three loads together. For a box the third vec4 is the
    // start of its child or first triangle, and that lane ignores it.
    // Only headers consume the budget. Finish even the last leaf.
    const maxBoxes = 1024;
    const triangles = int(0).toVar(), budget = int(maxBoxes).toVar();
    Loop(maxBoxes * (LEAF_SIZE + 1), () => {
      If(address.greaterThanEqual(stop), () => { Break(); });
      const low = load(address).toVar(), high = load(address.add(1)).toVar();
      const e2 = load(address.add(2)).toVar();
      If(triangles.greaterThan(0), () => {
        const a = low, e1 = high;
        const h = direction.cross(e2.xyz).toVar();
        // Keep parallel rays finite even when the GPU evaluates both
        // sides of a select. A rejected face must preserve both hit fields.
        const raw = e1.xyz.dot(h).toVar();
        const stable = raw.abs().greaterThan(1e-8).toVar();
        const det = stable.select(raw, 1).toVar();
        const t = origin.sub(a.xyz).toVar(), q = t.cross(e1.xyz).toVar();
        const u = t.dot(h).div(det), v = direction.dot(q).div(det);
        const distance = e2.xyz.dot(q).div(det).toVar();
        // These predicates are independent once the determinant is safe.
        // Evaluate them together so adjacent rays can stay in the same
        // instruction stream even when they miss different triangle edges.
        const visible = bvec2(skipTrees.not(), a.w.greaterThanEqual(0)).any();
        const inside = bvec3(u.greaterThanEqual(0), v.greaterThanEqual(0), u.add(v).lessThanEqual(1)).all();
        const within = bvec2(distance.greaterThan(0.0001), distance.lessThan(closest)).all();
        const accept = bvec4(stable, visible, inside, within).all().toVar();
        closest.assign(accept.select(distance, closest));
        face.assign(accept.select(address, face));
        If(anyHit.and(accept), () => { Break(); });
        address.addAssign(3);
        triangles.subAssign(1);
      }).Else(() => {
        If(budget.equal(0), () => { Break(); });
        budget.subAssign(1);
        const t0 = low.xyz.sub(origin).mul(inverse).toVar(), t1 = high.xyz.sub(origin).mul(inverse).toVar();
        const near = t0.min(t1), far = t0.max(t1);
        const entry = near.x.max(near.y, near.z, 0);
        const exit = far.x.min(far.y, far.z, closest);
        // Misses jump over the whole subtree; an accepted internal node falls through to its first child.
        const first = address.add(2).toVar();
        // A valid subtree includes its header plus at least one child or
        // triangle. Never interpret a missing header as another internal node.
        If(int(low.w).lessThanEqual(first).or(int(low.w).greaterThan(end)).or(high.w.greaterThan(LEAF_SIZE)), () => {
          Break();
        });
        const accepted = entry.lessThanEqual(exit);
        triangles.assign(accepted.select(int(high.w), int(0)));
        address.assign(accepted.select(first, int(low.w)));
      });
    });
    return vec2(float(face), closest);
  }, { ...layout, anyHit: 'bool', return: 'vec2' });
  const intersect = (...args) => traverse(...args, false);

  // Fetch material and radiance only once at the closest hit. A secondary
  // light can trace visibility through intersect() without shader recursion.
  function makeHit(relight) {
    return traceFunction(([origin, direction, aperture, reach, skipTrees]) => {
      const result = intersect(origin, direction, aperture, reach, skipTrees).toVar();
      const hit = vec4(0).toVar();
      If(result.x.greaterThanEqual(0), () => {
        const p = int(result.x).toVar();
        const red = load(p).w.toVar(), e1 = load(p.add(1)).toVar(), e2 = load(p.add(2)).toVar();
        const light = vec3(red.lessThan(0).select(red.negate().sub(1), red), e1.w, e2.w).toVar();
        if (relight) {
          const material = load(end.add(p.div(3))).toVar();
          const normal = e1.xyz.cross(e2.xyz).normalize().toVar();
          If(material.w.greaterThan(0).and(normal.dot(direction).greaterThan(0)), () => {
            light.assign(load(end.add(int(material.w))).rgb);
          });
          const position = origin.add(direction.mul(result.y)).toVar();
          If(material.w.lessThan(-1), () => {
            // Reconstruct barycentrics in the plane of the hit. Use the
            // existing material atlas, including on sampler-limited GPUs.
            const offset = position.sub(load(p).xyz);
            const area = e1.xyz.cross(e2.xyz).length().max(1e-9);
            const u = offset.cross(e2.xyz).dot(normal).div(area).toVar();
            const v = e1.xyz.cross(offset).dot(normal).div(area).toVar();
            const w = u.add(v).oneMinus();
            const start = end.add(int(material.w.negate()).sub(2)).toVar();
            const interpolate = i => load(start.add(i)).rgb.mul(w)
              .add(load(start.add(i+2)).rgb.mul(u), load(start.add(i+4)).rgb.mul(v));
            material.rgb.assign(interpolate(0));
            light.assign(interpolate(1));
          });
          light.addAssign(relight(position, normal, material, direction));
        }
        hit.assign(vec4(light, result.y));
      });
      return hit;
    }, { ...layout, return: 'vec4' });
  }
  // Both refraction and reflected headlight samples use double-sided
  // geometry. Read these attributes only after a valid first hit.
  function hitSurface(address, direction) {
    const p = int(address).toVar();
    const n = load(p.add(1)).xyz.cross(load(p.add(2)).xyz).normalize().toVar();
    return {
      normal: direction.dot(n).greaterThan(0).select(n.negate(), n),
      material: load(end.add(p.div(3))),
    };
  }
  // Refraction needs the bed orientation and distance instead of its dry
  // cached radiance. Orient double-sided triangles towards the incoming ray.
  function surfaceHit(origin, direction, reach, estimate) {
    // The interpolated depth predicts which search to try first. A hit
    // inside the short segment is already the nearest on the full ray.
    // Sloping beds can be deeper than predicted, so retry every miss.
    const near = useBuffer && shortRays && estimate
      ? ranges.greaterThan(0).and(estimate.lessThan(5)).and(float(reach).greaterThan(5)).toVar()
      : null;
    const result = intersect(origin, direction, 0, near ? near.select(5, reach) : reach, true).toVar();
    if (near) {
      If(near.and(result.x.lessThan(0)), () => {
        result.assign(intersect(origin, direction, 0, reach, true));
      });
    }
    const normal = vec3(0, 1, 0).toVar(), material = vec4(0).toVar();
    If(result.x.greaterThanEqual(0), () => {
      const hit = hitSurface(result.x, direction);
      normal.assign(hit.normal);
      material.assign(hit.material);
    });
    return { normal, material, distance: result.x.greaterThanEqual(0).select(result.y, 0) };
  }
  // Follow window crossings in depth order, ending at the first piece of
  // bodywork or at a nearer scenery hit. Return premultiplied radiance and
  // the fraction removed from the background (also the solar shadow).
  function makeCabin(shadowLoss, reflectFinish, air) {
    const follow = traceFunction(([origin, direction, reach, stratum]) => {
      const rgb = vec3(0).toVar(), through = float(1).toVar();
      const travelled = float(0).toVar();
      Loop(6, () => {
        const start = origin.add(direction.mul(travelled));
        const result = intersect(start, direction, 0, reach.sub(travelled), false).toVar();
        If(result.x.lessThan(0), () => { Break(); });
        const p = int(result.x).toVar();
        const e1 = load(p.add(1)).toVar(), e2 = load(p.add(2)).toVar();
        const direct = vec3(0).toVar();
        if (shadowLoss) {
          const sun = load(end.add(p.div(3))).rgb.toVar();
          If(sun.dot(vec3(1)).greaterThan(1e-6), () => {
            direct.assign(shadowLoss(start.add(direction.mul(result.y)), sun));
          });
        }
        // A glossy path can continue once at the vehicle. Keep the
        // terminal cabin query independent to bound the ray depth.
        const finish = vec4(0,0,0,1).toVar();
        let normal = e1.xyz.cross(e2.xyz).normalize();
        if (reflectFinish) {
          const index = end.add(int(load(end.add(p.div(3))).w)).toVar();
          const a = load(index).toVar(), b = load(index.add(1)).toVar(), c = load(index.add(2)).toVar();
          const paint = load(index.add(3)).toVar();
          const point = start.add(direction.mul(result.y)).toVar();
          const d = point.sub(load(p).xyz);
          const area = e1.xyz.cross(e2.xyz).length().max(1e-9);
          const u = d.cross(e2.xyz).dot(normal).div(area).toVar();
          const v = e1.xyz.cross(d).dot(normal).div(area).toVar();
          const smooth = a.xyz.mul(u.add(v).oneMinus()).add(b.xyz.mul(u), c.xyz.mul(v)).toVar();
          normal = smooth.dot(smooth).greaterThan(1e-6).select(smooth, normal).normalize().toVar();
          finish.assign(reflectFinish(point, normal, direction, paint.rgb,
            vec4(a.w,b.w,c.w,paint.w), e1.w.lessThan(0), stratum));
        }
        // Each surface sees a different air path, even through a stack
        // of panes. Weight in-scattering by the terminated path fraction.
        const seen = (rgb, share) => air ? air(origin, direction, travelled.add(result.y), rgb, share) : rgb;
        If(e1.w.greaterThanEqual(0), () => {
          const base = vec3(load(p).w, e1.w, e2.w).sub(direct).max(0);
          rgb.addAssign(seen(base.mul(finish.w).add(finish.rgb), 1).mul(through));
          through.assign(0);
          Break();
        });
        const index = end.add(int(e1.w.negate()).sub(1)).toVar();
        const pane = load(index).toVar();
        const environment = reflectFinish ? finish.rgb : load(index.add(1)).rgb;
        const weights = paneOptics(normal.dot(direction), pane.w).toVar();
        const reflected = pane.rgb.sub(direct).max(0).mul(weights.z).add(environment.mul(weights.x));
        rgb.addAssign(seen(reflected, weights.y.oneMinus()).mul(through));
        through.mulAssign(weights.y);
        // The car BVH is scaled up by 20. Step 0.1 mm beyond coplanar seams.
        travelled.addAssign(result.y.add(0.002));
        If(through.lessThan(0.0001).or(travelled.greaterThanEqual(reach)), () => { Break(); });
      });
      return vec4(rgb, through.oneMinus());
    }, { origin: 'vec3', direction: 'vec3', reach: 'float', stratum: 'float', return: 'vec4' });
    return (origin, direction, reach, stratum = 0) => follow(origin, direction, reach, stratum);
  }

  function updateVehicle(...args) {
    const { mesh, materials } = packVehicle(...args);
    upload(mesh, materials);
  }

  const closestHit = makeHit();
  const opaque = query => (...args) => {
    const hit = query(...args).toVar();
    return vec4(hit.rgb, hit.a.greaterThan(0).select(1, 0));
  };

  function upload(packed, materials, rangeOffset = 0) {
    ranges.value = rangeOffset;
    const length = packed.length + (materials?.length ?? 0);
    const rows = Math.ceil(length / (4 * WIDTH));
    if (rows > capacity) {
      capacity = 2 ** Math.ceil(Math.log2(rows));
      records.value.dispose();
      records.value = allocate(capacity);
    }
    const target = records.value;
    const data = useBuffer ? target.array : target.image.data;
    data.set(packed);
    if (materials) data.set(materials, packed.length);
    if (useBuffer) {
      // Wheel motion replaces the pack frequently. Leave unused capacity
      // untouched, with traversal bounded by the current escape address.
      target.clearUpdateRanges();
      if (length) target.addUpdateRange(0, length);
    }
    target.needsUpdate = true;
    end.value = packed.length / 4;
  }
  return {
    closestHit, surfaceHit, upload, cabin: makeCabin(), relitCabin: makeCabin, updateVehicle, relitHit: makeHit,
    trace: opaque(closestHit),
    relitTrace: relight => opaque(makeHit(relight)),
    hitSurface,
    firstHit(origin, direction, reach) {
      return intersect(origin, direction, 0, reach, false);
    },
    blocked(origin, direction, reach, skipTrees = false) {
      return traverse(origin, direction, 0, reach, skipTrees, true).x.greaterThanEqual(0).select(1, 0);
    },
    update: (triangles, treeStart) => upload(packTraceBVH(triangles, treeStart)),
    dispose() { records.value.dispose(); },
  };
}

export function packVehicle(triangles, panes, direct, finish) {
  if (!panes.length && !direct) return { mesh: packTraceBVH(triangles) };
  const addresses = new Uint32Array(triangles.length / 12);
  const packed = packTraceBVH(triangles, Infinity, addresses);
  // Consecutive triangle origins are at least three texels apart,
  // including across leaf boundaries. Their quotients are unique.
  const offset = direct ? Math.ceil(packed.length / 12) : 0;
  const firstFinish = offset + 2*panes.length;
  const extra = new Float32Array(firstFinish*4 + (finish?.length ?? 0));
  if (finish) extra.set(finish, firstFinish*4);
  if (direct) {
    for (let i = 0; i < addresses.length; i++) {
      const index = Math.floor(addresses[i] / 12) * 4;
      for (let j = 0; j < 3; j++) extra[index+j] = direct[3*i+j];
      if (finish) extra[index+3] = firstFinish + 4*i;
    }
  }
  panes.forEach(({ face, opacity, environment }, i) => {
    const p = addresses[face];
    const slot = offset + 2*i;
    extra.set([packed[p+3], packed[p+7], packed[p+11], opacity], slot*4);
    extra.set(environment, slot*4+4);
    // Green is otherwise nonnegative in a vehicle. Keep the voxel
    // source unmodified and reuse the hierarchy's existing texture.
    packed[p+7] = -1-slot;
  });
  return { mesh: packed, materials: extra };
}
