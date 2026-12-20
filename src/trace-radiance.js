import { accumulateSky } from './sky-radiance.js';
import { DataUtils, Vector3 } from 'three/webgpu';
import { CLOUD_BOTTOM, CLOUD_TOP, CLOUD_LAYERS, CLOUD_SCALE_X, CLOUD_SCALE_Z, WIND_X, WIND_Z, CLOUD_WIDTH } from './cloud-field.js';
import { bankDensity, bankSun } from './trace-mist.js';
import { mix, smooth } from './route.js';
import { packTraceBVH, shortRayRanges, SHORT_RAY_FLOATS } from './software-trace.js';
import { bakeSunBounds, bakeVoxels, solidOpacityBytes, sunCeiling } from './voxel-trace.js';

// Sample the same texel-centered, linearly filtered visibility fields as the primary pass.
function bilinear(map, u, v, width, repeat, layer = -1) {
  const x = Math.floor(u), y = Math.floor(v);
  function sample(i, j) {
    if (repeat) {
      const x = i & (width - 1), z = j & (width - 1);
      if (layer >= 0) return map[((z*CLOUD_LAYERS + layer)*width + x)*2 + 1] / 255;
      return map[z*width + x] / 255;
    }
    return DataUtils.fromHalfFloat(map[i + width * j]);
  }
  return mix(mix(sample(x, y), sample(x+1, y), u-x), mix(sample(x, y+1), sample(x+1, y+1), u-x), v-y);
}

export function skyVisibility({ mountain, clouds, direction, origin }, p) {
  const x = p.x + origin[0], y = p.y + origin[1], z = p.z + origin[2];
  let visible = 1;
  if (mountain) {
    const { heights, size, step } = mountain;
    const u = (x - mountain.x) / step, v = (-z - mountain.s) / step;
    const edge = Math.min(u, v, size-u, size-v) / size;
    if (edge > 0.025) {
      const h = bilinear(heights, u - 0.5, v - 0.5, size, false);
      visible = mix(1, smooth(-8, 24, y - h), smooth(0.025, 0.09, edge));
    }
  }
  if (clouds && y < CLOUD_TOP) {
    const t = Math.max(0,CLOUD_BOTTOM - y) / Math.max(0.10, direction[1]);
    const u = (x + direction[0]*t + clouds.time*WIND_X) * CLOUD_SCALE_X;
    const v = (z + direction[2]*t + clouds.time*WIND_Z) * CLOUD_SCALE_Z;
    const s = u*CLOUD_WIDTH - 0.5, r = v*CLOUD_WIDTH - 0.5;
    if (y > CLOUD_BOTTOM && clouds.layers) {
      const h = (y-CLOUD_BOTTOM)/(CLOUD_TOP-CLOUD_BOTTOM)*(CLOUD_LAYERS-1);
      const i = Math.floor(h);
      const at = layer => bilinear(clouds.layers, s, r, CLOUD_WIDTH, true, layer);
      visible *= mix(at(i),at(i+1),h-i);
    } else visible *= bilinear(clouds.mask, s, r, CLOUD_WIDTH, true);
  }
  return visible;
}

// Traverse the GPU's threaded BVH once per path segment. Return the packed
// float offset, or a directional radiance index when building bounce links.
export function intersect(mesh, origin, direction, reach, anyHit = false, sides = null, segment = null) {
  const { x, y, z } = origin;
  const dx = direction.x, dy = direction.y, dz = direction.z;
  const ix = 1 / (dx || 1e-15), iy = 1 / (dy || 1e-15), iz = 1 / (dz || 1e-15);
  let hit = -1;
  for (let node = 0; node < mesh.length;) {
    const ax = (mesh[node] - x)*ix, bx = (mesh[node+4] - x)*ix;
    const ay = (mesh[node+1] - y)*iy, by = (mesh[node+5] - y)*iy;
    const az = (mesh[node+2] - z)*iz, bz = (mesh[node+6] - z)*iz;
    const entry = Math.max(0, Math.min(ax,bx), Math.min(ay,by), Math.min(az,bz));
    const exit = Math.min(reach, Math.max(ax,bx), Math.max(ay,by), Math.max(az,bz));
    const first = node + 8, count = mesh[node+7];
    node = mesh[node+3] * 4;
    if (entry > exit) continue;
    if (!count) { node = first; continue; }
    for (let p = first; p < node; p += 12) {
      const ex = mesh[p+4], ey = mesh[p+5], ez = mesh[p+6];
      const fx = mesh[p+8], fy = mesh[p+9], fz = mesh[p+10];
      const hx = dy*fz - dz*fy, hy = dz*fx - dx*fz, hz = dx*fy - dy*fx;
      const det = ex*hx + ey*hy + ez*hz;
      if (Math.abs(det) < 1e-8) continue;
      const tx = x - mesh[p], ty = y - mesh[p+1], tz = z - mesh[p+2];
      const u = (tx*hx + ty*hy + tz*hz) / det;
      if (u < 0 || u > 1) continue;
      const qx = ty*ez - tz*ey, qy = tz*ex - tx*ez, qz = tx*ey - ty*ex;
      const v = (dx*qx + dy*qy + dz*qz) / det;
      if (v < 0 || u + v > 1) continue;
      const distance = (fx*qx + fy*qy + fz*qz) / det;
      if (distance <= 0.0001 || distance >= reach) continue;
      if (anyHit) return p;
      // det > 0 enters the front of a triangle. Follow the side that
      // actually sent light down this link, even through multiple bounces.
      hit = sides ? sides[2 * Math.floor(p/12) + Number(det < 0)] : p;
      reach = distance;
    }
  }
  if (segment) segment.length = reach;
  return hit;
}


// Equal-area disk strata projected onto the hemisphere give cosine-weighted directions.
// Keep them fixed in the face frame so rebasing the cache never changes the sequence.
const hemisphere = rays => Array.from({ length: rays }, (_, i) => {
  const r2 = (i + 0.5) / rays, angle = Math.PI * (3 - Math.sqrt(5)) * i;
  return [Math.sqrt(r2)*Math.cos(angle), Math.sqrt(r2)*Math.sin(angle), Math.sqrt(1-r2)];
});

const detailed = hemisphere(8), moving = hemisphere(4);

export function bakeTraceScene({ triangles, treeStart = triangles.length / 12, leafStart = Infinity, roadStart, riverStart = Infinity, porousStart = treeStart, grassStart = treeStart, light }) {
  const samples = light.moving ? moving : detailed;
  const rays = samples.length;
  const count = triangles.length / 12;
  const addresses = new Uint32Array(count);
  const mesh = packTraceBVH(triangles, treeStart, addresses, true);
  // Append material data after the BVH in the same allocation. Every triangle
  // spans three texels, so floor(address / 3) is unique even across headers.
  const slots = Math.ceil(mesh.length / 12);
  const blades = treeStart - grassStart, leaves = Math.max(0, count - leafStart);
  const sides = new Uint32Array(2 * slots);
  const corners = slots + blades + leaves;
  const roads = roadStart === undefined ? 0 : riverStart - roadStart;
  const directRoad = new Float32Array(roads);
  const total = 4 * (corners + 6*roads);
  const materials = new Float32Array(total + (light.moving ? SHORT_RAY_FLOATS : 0));
  const rangeOffset = light.moving ? (mesh.length + total) / 4 : 0;
  if (rangeOffset) shortRayRanges(mesh, materials.subarray(total));
  let size = count;
  for (let i = 0; i < count; i++) {
    const leaf = i >= leafStart || (i >= grassStart && i < treeStart);
    const slot = Math.floor(addresses[i] / 12);
    sides[2*slot] = i;
    sides[2*slot+1] = leaf ? size++ : i;
    for (let c = 0; c < 3; c++) materials[4*slot+c] = triangles[i*12+9+c];
    // A positive tag addresses the reverse radiance at the end of this
    // same material table. -1 identifies submerged stone.
    materials[4*slot+3] = leaf ? slots + sides[2*slot+1] - count : i >= riverStart && i < porousStart ? -1 : 0;
  }
  const sun = new Vector3().fromArray(light.direction);
  const point = new Vector3(), normal = new Vector3(), ray = new Vector3();
  const tangent = new Vector3(), bitangent = new Vector3();
  const axisX = new Vector3(), axisY = new Vector3();
  const source = new Float32Array(size * 3);
  const links = new Int32Array(size * rays);
  const segment = light.bank ? { length: 0 } : null;
  const transmission = light.bank ? new Float32Array(links.length) : null;
  const openSky = new Float64Array(3);
  // The worker budgets 0.42 times the hemisphere light for sky. Retain
  // the analytic Lambert term (1/pi) and distribute just the excess over
  // the measured sky, so a sunlit opening cannot retint the whole forest.
  const directional = light.probe ? 1-1/(Math.PI*0.42) : 0;
  const sunlight = light.sun.some(x => x > 0);
  function gather(p, side) {
    point.fromArray(mesh, p).addScaledVector(tangent, 1/3).addScaledVector(bitangent, 1/3)
      .addScaledVector(normal, 0.012);
    axisX.copy(tangent).normalize();
    axisY.crossVectors(normal, axisX);
    const x = point.x + light.origin[0], y = point.y + light.origin[1], z = point.z + light.origin[2];
    let direct = sunlight ? Math.max(0, normal.dot(sun)) : 0;
    if (direct > 0) {
      direct *= skyVisibility(light, point);
      if (direct && intersect(mesh, point, sun, 100, true) >= 0) direct = 0;
      if (direct && light.bank) direct *= bankSun(light.bank, x, y, z, light.direction);
    }
    if (side >= roadStart && side < riverStart) directRoad[side-roadStart] = direct;
    let sky = 0, ground = 0;
    openSky.fill(0);
    for (let j = 0; j < rays; j++) {
      const [u, v, w] = samples[j];
      ray.copy(axisX).multiplyScalar(u).addScaledVector(axisY, v).addScaledVector(normal, w);
      const hit = intersect(mesh, point, ray, 48, false, sides, segment);
      links[side*rays+j] = hit;
      if (hit < 0) {
        const above = smooth(-0.14, 0.14, ray.y);
        sky += above / rays;
        if (above && light.probe) accumulateSky(light.probe,ray,above/rays,openSky);
        ground += (1 - above) / rays;
      } else if (segment) {
        // Reuse the same transmittance for every bounce. Long links can
        // leave or re-enter the bank between the two surface hits.
        const count = Math.ceil(segment.length/6);
        const step = segment.length/count;
        let optical = 0;
        for (let s = 0; s < count; s++) {
          const t = (s+0.5)*step;
          optical += bankDensity(light.bank, x+t*ray.x, y+t*ray.y, z+t*ray.z);
        }
        transmission[side*rays+j] = Math.exp(-optical*step);
      }
    }
    for (let c = 0; c < 3; c++) {
      const exposed = sky + directional*(openSky[c]-sky);
      source[3*side+c] = light.sun[c]*direct + light.sky[c]*exposed + light.ground[c]*ground;
    }
  }
  for (let i = 0; i < count; i++) {
    const p = addresses[i], other = sides[2*Math.floor(p/12)+1];
    tangent.fromArray(mesh, p+4);
    bitangent.fromArray(mesh, p+8);
    normal.crossVectors(tangent, bitangent).normalize();
    gather(p, i);
    if (other !== i) {
      normal.negate();
      gather(p, other);
    }
  }

  // Each side reflects its own illumination and transmits a fraction
  // of the opposite side's. Split the available energy before applying
  // the pigment so even a perfectly white leaf conserves energy.
  const share = 0.48 / (1 + 0.48);
  const radiance = new Float32Array(3 * size);
  const incident = new Float32Array(3 * size);
  // Iterate the linked surfaces to a stable result. The cap bounds
  // nearly closed white cavities, where a finite set of escape rays may
  // miss every opening. Keep both sides on the same iteration so the
  // solution is independent of BVH order and triangle winding.
  const limit = 64;
  for (let bounce = 0; bounce <= limit; bounce++) {
    let change = 0, peak = 0;
    incident.set(source);
    if (bounce) {
      for (let i = 0; i < size; i++) {
        let r = 0, g = 0, b = 0;
        for (let j = i*rays; j < (i+1)*rays; j++) {
          const k = 3 * links[j];
          if (k < 0) continue;
          const weight = transmission ? transmission[j] : 1;
          r += radiance[k]*weight; g += radiance[k+1]*weight; b += radiance[k+2]*weight;
        }
        incident[3*i] += r/rays;
        incident[3*i+1] += g/rays;
        incident[3*i+2] += b/rays;
      }
    }
    for (let i = 0; i < count; i++) {
      const other = sides[2*Math.floor(addresses[i]/12)+1];
      for (let c = 0; c < 3; c++) {
        const a = 3*i+c, b = 3*other+c, albedo = Math.min(1, triangles[12*i+9+c]);
        const transfer = (incident[b] - incident[a]) * share;
        const front = albedo * (incident[a] + transfer);
        change = Math.max(change, Math.abs(front-radiance[a]));
        peak = Math.max(peak, front);
        radiance[a] = front;
        if (other !== i) {
          const back = albedo * (incident[b] - transfer);
          change = Math.max(change, Math.abs(back-radiance[b]));
          peak = Math.max(peak, back);
          radiance[b] = back;
        }
      }
    }
    if (change <= peak*1e-6) break;
  }
  if (roads) {
    // Reconstruct the slowly varying part at shared vertices. The
    // sharp solar term is evaluated at the hit instead of interpolated.
    const shared = new Map(), vertices = [];
    for (let i = roadStart; i < riverStart; i++) {
      const slot = Math.floor(addresses[i]/12);
      materials[4*slot+3] = -2 - (corners + 6*(i-roadStart));
      for (let j = 12*i; j < 12*i+9; j += 3) {
        const key = triangles[j] + '/' + triangles[j+1] + '/' + triangles[j+2];
        if (!shared.has(key)) shared.set(key, [0,0,0,0,0,0,0]);
        const sum = shared.get(key);
        for (let c = 0; c < 3; c++) {
          const paint = triangles[12*i+9+c];
          sum[c] += paint;
          sum[c+3] += paint * Math.max(0, incident[3*i+c] - light.sun[c]*directRoad[i-roadStart]);
        }
        sum[6]++;
        vertices.push(sum);
      }
    }
    let k = corners*4;
    for (const sum of vertices) {
      for (let c = 0; c < 3; c++) {
        materials[k+c] = sum[c] / sum[6];
        materials[k+4+c] = sum[c+3] / sum[6];
      }
      k += 8;
    }
  }
  for (let i = 0; i < count; i++) {
    const p = addresses[i], slot = Math.floor(p/12), other = sides[2*slot+1];
    for (let c = 0; c < 3; c++) {
      const front = radiance[3*i+c], back = radiance[3*other+c];
      mesh[p+3+4*c] = front;
      if (other !== i) materials[4*materials[4*slot+3]+c] = back;
      // The cone tracer is direction independent.
      triangles[12*i+9+c] = (front + back) * 0.5;
    }
  }
  for (let i = treeStart; i < count; i++) mesh[addresses[i]+3] = -1 - mesh[addresses[i]+3];
  const solids = solidOpacityBytes();
  const voxels = bakeVoxels(triangles, undefined, { solids, treeStart, porousStart });
  const projection = light.moving ? bakeSunBounds(voxels, solids, light.direction) : null;
  return { mesh, materials, voxels, solids, rangeOffset, projection, ceiling: sunCeiling(voxels, solids) };
}
