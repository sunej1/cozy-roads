import * as THREE from 'three/webgpu';
import { positionWorld, smoothstep, texture, uniform } from 'three/tsl';
import { CHUNK_LENGTH, noise } from './route.js';

const SIZE = 192,
  STEP = 1.25,
  SPAN = SIZE * STEP,
  // Recenter only by whole texels so the forest floor stays put.
  SNAP = 24 * STEP;

export function canopyShade() {
  // R stores the litter / plant growth mask. G stores the fraction of
  // diffuse sky hidden by the crowns, independent of direct sun shadows.
  const data = new Uint8Array(SIZE * SIZE * 2);
  const map = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGFormat);
  map.minFilter = map.magFilter = THREE.LinearFilter;
  const origin = uniform(new THREE.Vector2());
  function sample(point) {
    const uv = point.sub(origin).div(SPAN);
    const edge = uv.min(uv.oneMinus());
    return texture(map, uv).level(0).rg.mul(smoothstep(0, 0.08, edge.x.min(edge.y)));
  }
  const coverAt = point => sample(point).r;
  const field = sample(positionWorld.xz);
  // Ground cover is static. Reuse the overlap when scrolling the field,
  // and ignore terrain changes that cannot touch it.
  let revision, sources = [];
  const previous = new Uint8Array(data.length);
  function update(car, chunks, terrainRevision) {
    const x = Math.round(car.x / SNAP) * SNAP - SPAN / 2,
      z = Math.round(-car.s / SNAP) * SNAP - SPAN / 2;
    if (revision === terrainRevision && x === origin.value.x && z === origin.value.y) return;
    const dx = (x - origin.value.x) / STEP, dz = (z - origin.value.y) / STEP;
    const active = Array.from(chunks.values()).filter(chunk =>
      chunk.id * CHUNK_LENGTH <= -z + 32 && (chunk.id + 1) * CHUNK_LENGTH >= -z - SPAN - 32);
    const overlap = chunk => chunk.id * CHUNK_LENGTH <= -Math.max(z, origin.value.y) + 32 &&
      (chunk.id + 1) * CHUNK_LENGTH >= -Math.min(z, origin.value.y) - SPAN - 32;
    const reuse = revision !== undefined && Math.abs(dx) < SIZE && Math.abs(dz) < SIZE &&
      (revision === terrainRevision || (sources.every(c => !overlap(c) || active.includes(c)) &&
        active.every(c => !overlap(c) || sources.includes(c))));
    revision = terrainRevision;
    sources = active;
    if (reuse && !dx && !dz) return;
    const left = Math.max(0, -dx), right = Math.min(SIZE, SIZE - dx);
    const top = Math.max(0, -dz), bottom = Math.min(SIZE, SIZE - dz);
    if (reuse) previous.set(data);
    origin.value.set(x, z);
    data.fill(0);
    if (reuse) {
      for (let j = top; j < bottom; j++) {
        const start = ((j + dz) * SIZE + left + dx) * 2;
        data.set(previous.subarray(start, start + (right - left) * 2), (j * SIZE + left) * 2);
      }
    }
    for (const chunk of active) {
      for (const trees of [chunk.trees, ...chunk.broadleaves]) {
        const broadleaf = trees !== chunk.trees;
        const matrices = trees.instanceMatrix.array;
        const count = broadleaf ? trees.count : chunk.treeCount ?? trees.count;
        for (let i = 0; i < count * 16; i += 16) {
          const u = (matrices[i + 12] - x) / STEP - 0.5,
            v = (matrices[i + 14] - z) / STEP - 0.5;
          const breadth = Math.hypot(matrices[i], matrices[i + 1], matrices[i + 2]);
          const radius = (broadleaf ? trees.geometry.userData.crownRadius : 3.5) * breadth / STEP;
          const lobeX = matrices[i] / breadth * 0.38, lobeZ = matrices[i + 2] / breadth * 0.38;
          // The fir mesh extends 2.4 m from its axis and is 8.2 m tall.
          // Project the crown along the tilted trunk. Approximate its
          // cosine-weighted solid angle by a horizontal disc at mid-height.
          const height = broadleaf ? 4.5 : 4;
          const cx = u + matrices[i + 4] * height / STEP;
          const cz = v + matrices[i + 6] * height / STEP;
          const h = Math.max(1, matrices[i + 5] * height / STEP);
          const r = broadleaf ? radius : 2.4 * breadth / STEP;
          const area = h * h + r * r;
          const peak = (broadleaf ? 0.62 : 0.84) * r * r / area;
          const extent = Math.ceil(2 * Math.sqrt(area) + Math.max(Math.abs(cx - u), Math.abs(cz - v)));
          if (u + extent < 0 || u - extent >= SIZE || v + extent < 0 || v - extent >= SIZE) continue;
          if (reuse && u - extent >= left && u + extent < right && v - extent >= top && v + extent < bottom) continue;
          for (let j = Math.max(0, Math.ceil(v - extent)); j <= Math.min(SIZE - 1, v + extent); j++) {
            for (let k = Math.max(0, Math.ceil(u - extent)); k <= Math.min(SIZE - 1, u + extent); k++) {
              if (reuse && j >= top && j < bottom && k >= left && k < right) continue;
              const index = (j * SIZE + k) * 2;
              const d2 = ((k - cx) ** 2 + (j - cz) ** 2) / area;
              if (d2 < 4) {
                const falloff = (1 / (1 + d2) ** 2 - 0.04) / 0.96;
                data[index + 1] += Math.round((255 - data[index + 1]) * peak * falloff);
              }
              if (Math.abs(k - u) > radius || Math.abs(j - v) > radius) continue;
              const dx = (k - u) / radius, dz = (j - v) / radius;
              let weight;
              if (broadleaf) {
                // Broken aspen crowns leave dappled openings between branch clusters.
                const a = 1 - 2.3 * ((dx - lobeX) ** 2 + (dz - lobeZ) ** 2);
                const b = 0.85 - 2.0 * ((dx + lobeX) ** 2 + (dz + lobeZ) ** 2);
                const dapple = noise((x / STEP + k) * 0.61, (z / STEP + j) * 0.61);
                weight = Math.max(0, a, b) * (0.57 + 0.43 * dapple);
              } else {
                // Keep humus close to the trunk, with irregular edges instead
                // of a uniform dark ring extending past the lowest branches.
                const grain = noise((x / STEP + k) * 0.7, (z / STEP + j) * 0.7);
                weight = Math.max(0, 1 - (dx * dx + dz * dz) * (1.35 + grain * 1.6));
              }
              data[index] += Math.round((255 - data[index]) * weight * weight * 0.72);
            }
          }
        }
      }
    }
    map.needsUpdate = true;
  }
  return { ambient: field.g.oneMinus(), cover: field.r, coverAt, update };
}
