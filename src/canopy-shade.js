import * as THREE from 'three/webgpu';
import { positionWorld, smoothstep, texture, uniform } from 'three/tsl';
import { CHUNK_LENGTH, noise } from './route.js';

const SIZE = 192,
  STEP = 1.25,
  SPAN = SIZE * STEP;

export function canopyShade() {
  const data = new Uint8Array(SIZE * SIZE);
  const map = new THREE.DataTexture(data, SIZE, SIZE, THREE.RedFormat);
  map.minFilter = map.magFilter = THREE.LinearFilter;
  const origin = uniform(new THREE.Vector2());
  function coverAt(point) {
    const uv = point.sub(origin).div(SPAN);
    const edge = uv.min(uv.oneMinus());
    return texture(map, uv).level(0).r.mul(smoothstep(0, 0.08, edge.x.min(edge.y)));
  }
  const cover = coverAt(positionWorld.xz);
  let revision;
  function update(car, chunks, terrainRevision) {
    const x = Math.round(car.x / 32) * 32 - SPAN / 2,
      z = Math.round(-car.s / 32) * 32 - SPAN / 2;
    if (revision === terrainRevision && x === origin.value.x && z === origin.value.y) return;
    revision = terrainRevision;
    origin.value.set(x, z);
    data.fill(0);
    for (const chunk of chunks.values()) {
      if (chunk.id * CHUNK_LENGTH > -z + 12 || (chunk.id + 1) * CHUNK_LENGTH < -z - SPAN - 12) continue;
      for (const trees of [chunk.trees, ...chunk.broadleaves]) {
        const broadleaf = trees !== chunk.trees;
        const matrices = trees.instanceMatrix.array;
        for (let i = 0; i < trees.count * 16; i += 16) {
          const u = (matrices[i + 12] - x) / STEP - 0.5,
            v = (matrices[i + 14] - z) / STEP - 0.5;
          const breadth = Math.hypot(matrices[i], matrices[i + 1], matrices[i + 2]);
          const radius = (broadleaf ? trees.geometry.userData.crownRadius : 3.5) * breadth / STEP;
          const lobeX = matrices[i] / breadth * 0.38, lobeZ = matrices[i + 2] / breadth * 0.38;
          if (u + radius < 0 || u - radius >= SIZE || v + radius < 0 || v - radius >= SIZE) continue;
          for (let j = Math.max(0, Math.ceil(v - radius)); j <= Math.min(SIZE - 1, v + radius); j++) {
            for (let k = Math.max(0, Math.ceil(u - radius)); k <= Math.min(SIZE - 1, u + radius); k++) {
              const dx = (k - u) / radius, dz = (j - v) / radius;
              let weight = Math.max(0, 1 - dx * dx - dz * dz);
              if (broadleaf) {
                // Broken aspen crowns leave dappled openings between branch clusters.
                const a = 1 - 2.3 * ((dx - lobeX) ** 2 + (dz - lobeZ) ** 2);
                const b = 0.85 - 2.0 * ((dx + lobeX) ** 2 + (dz + lobeZ) ** 2);
                const dapple = noise((x / STEP + k) * 0.61, (z / STEP + j) * 0.61);
                weight = Math.max(0, a, b) * (0.57 + 0.43 * dapple);
              }
              const index = j * SIZE + k;
              data[index] += Math.round((255 - data[index]) * weight * weight * 0.72);
            }
          }
        }
      }
    }
    map.needsUpdate = true;
  }
  return { ambient: cover.oneMinus(), cover, coverAt, update };
}
