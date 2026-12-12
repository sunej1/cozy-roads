import { DataUtils, Vector3 } from 'three/webgpu';
import { CLOUD_BOTTOM, CLOUD_SCALE_X, CLOUD_SCALE_Z, CLOUD_WIDTH } from './cloud-field.js';
import { mix, smooth } from './route.js';
import { packTraceBVH } from './software-trace.js';
import { bakeVoxels, solidOpacityBytes } from './voxel-trace.js';

// Sample the same texel-centered, linearly filtered visibility fields as the primary pass.
function bilinear(map, u, v, width, repeat) {
  const x = Math.floor(u), y = Math.floor(v);
  function sample(i, j) {
    if (repeat) return map[(i & (width - 1)) + (j & (width - 1)) * width] / 255;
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
  if (clouds) {
    const t = (CLOUD_BOTTOM - y) / Math.max(0.10, direction[1]);
    const u = (x + direction[0]*t + clouds.time*3.8) * CLOUD_SCALE_X;
    const v = (z + direction[2]*t + clouds.time*1.3) * CLOUD_SCALE_Z;
    visible *= bilinear(clouds.mask, u*CLOUD_WIDTH - 0.5, v*CLOUD_WIDTH - 0.5, CLOUD_WIDTH, true);
  }
  return visible;
}

// Traverse the GPU's threaded BVH once per path segment during streaming. Return the
// packed float offset, so later bounces can follow the same link without retracing.
export function intersect(mesh, origin, direction, reach, anyHit = false) {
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
      hit = p;
      reach = distance;
    }
  }
  return hit;
}

const RAYS = 8;
// Equal-area disk strata projected onto the hemisphere give cosine-weighted directions.
// Keep them fixed in the face frame so rebasing the cache never changes the sequence.
const samples = Array.from({ length: RAYS }, (_, i) => {
  const r2 = (i + 0.5) / RAYS, angle = Math.PI * (3 - Math.sqrt(5)) * i;
  return [Math.sqrt(r2)*Math.cos(angle), Math.sqrt(r2)*Math.sin(angle), Math.sqrt(1-r2)];
});

export function bakeTraceScene({ triangles, treeStart, leafStart = Infinity, riverStart = Infinity, porousStart = treeStart, grassStart = treeStart, light }) {
  const count = triangles.length / 12;
  const addresses = new Uint32Array(count);
  const mesh = packTraceBVH(triangles, treeStart, addresses);
  // Append material data after the BVH in the same texture. Every triangle
  // spans three texels, so floor(address / 3) is unique even across headers.
  const materials = new Float32Array(4 * Math.ceil(mesh.length / 12));
  const sun = new Vector3().fromArray(light.direction);
  const point = new Vector3(), normal = new Vector3(), ray = new Vector3();
  const tangent = new Vector3(), bitangent = new Vector3();
  const source = new Float32Array(count * 3), next = new Float32Array(count * 3);
  const links = new Int32Array(count * RAYS);
  for (let i = 0; i < count; i++) {
    const p = addresses[i];
    tangent.fromArray(mesh, p+4);
    bitangent.fromArray(mesh, p+8);
    normal.crossVectors(tangent, bitangent).normalize();
    // Leaf cards scatter on both sides. Sample the upper hemisphere so a
    // downward winding cannot turn a sunlit leaf black in a reflection.
    const leaf = i >= leafStart || (i >= grassStart && i < treeStart);
    const slot = 4 * Math.floor(p / 12);
    for (let c = 0; c < 3; c++) materials[slot+c] = triangles[i*12+9+c];
    // Positive flags scatter on both sides. The negative flag selects
    // the same stone texture above and below the river surface.
    materials[slot+3] = i >= riverStart && i < porousStart ? -1 : Number(leaf);
    if (leaf && normal.y < 0) normal.negate();
    point.fromArray(mesh, p).addScaledVector(tangent, 1/3).addScaledVector(bitangent, 1/3)
      .addScaledVector(normal, 0.012);
    tangent.normalize();
    bitangent.crossVectors(normal, tangent);
    const incidence = normal.dot(sun);
    let direct = Math.max(0, incidence);
    if (leaf && incidence < 0) {
      point.addScaledVector(normal, -0.024);
      direct = -incidence * 0.48;
    }
    if (direct > 0) {
      direct *= skyVisibility(light, point);
      if (direct && intersect(mesh, point, sun, 100, true) >= 0) direct = 0;
    }
    if (leaf && incidence < 0) point.addScaledVector(normal, 0.024);
    let sky = 0, ground = 0;
    for (let j = 0; j < RAYS; j++) {
      const [x, y, z] = samples[j];
      ray.copy(normal).multiplyScalar(z).addScaledVector(tangent, x).addScaledVector(bitangent, y);
      const hit = intersect(mesh, point, ray, 48);
      links[i*RAYS+j] = hit;
      if (hit < 0) {
        const above = smooth(-0.14, 0.14, ray.y);
        sky += above / RAYS;
        ground += (1 - above) / RAYS;
      }
    }
    for (let c = 0; c < 3; c++) {
      const value = triangles[12*i+9+c] * (light.sun[c]*direct + light.sky[c]*sky + light.ground[c]*ground);
      source[3*i+c] = mesh[p+3+c*4] = value;
    }
  }
  // Jacobi iterations read the complete previous field. A closed black box stays
  // black and a surface cannot reflect more than its albedo permits.
  for (let bounce = 0; bounce < 2; bounce++) {
    for (let i = 0; i < count; i++) {
      let r = 0, g = 0, b = 0;
      for (let j = i*RAYS; j < (i+1)*RAYS; j++) {
        const p = links[j];
        if (p < 0) continue;
        r += mesh[p+3]; g += mesh[p+7]; b += mesh[p+11];
      }
      const k = i*12 + 9;
      next[3*i] = source[3*i] + triangles[k] * r / RAYS;
      next[3*i+1] = source[3*i+1] + triangles[k+1] * g / RAYS;
      next[3*i+2] = source[3*i+2] + triangles[k+2] * b / RAYS;
    }
    for (let i = 0; i < count; i++) {
      const p = addresses[i];
      mesh[p+3] = next[3*i]; mesh[p+7] = next[3*i+1]; mesh[p+11] = next[3*i+2];
    }
  }
  for (let i = 0; i < count; i++) {
    const k = i*12 + 9;
    triangles[k] = next[3*i]; triangles[k+1] = next[3*i+1]; triangles[k+2] = next[3*i+2];
  }
  for (let i = treeStart; i < count; i++) mesh[addresses[i]+3] = -1 - mesh[addresses[i]+3];
  const solids = solidOpacityBytes();
  const voxels = bakeVoxels(triangles, undefined, { solids, treeStart, porousStart });
  return { mesh, materials, voxels, solids };
}
