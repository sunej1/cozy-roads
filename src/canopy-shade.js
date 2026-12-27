import * as THREE from 'three/webgpu';
import { positionWorld, renderGroup, smoothstep, texture, uniform } from 'three/tsl';
import { CHUNK_LENGTH, noise } from './route.js';

const SIZE = 192,
  STEP = 1.25,
  SPAN = SIZE * STEP,
  // Recenter only by whole texels so the forest floor stays put.
  SNAP = 24 * STEP;

// Project the tilted trunk and its cosine-weighted sky disc in texels.
// Use the same support for drawing and for invalidating cached texels.
function crown(trees, i, broadleaf) {
  const m = trees.instanceMatrix.array;
  const breadth = Math.hypot(m[i], m[i + 1], m[i + 2]);
  const radius = (broadleaf ? trees.geometry.userData.crownRadius : 3.5) * breadth / STEP;
  // The fir mesh extends 2.4 m from its axis and is 8.2 m tall.
  const height = broadleaf ? 4.5 : 4;
  const offsetX = m[i + 4] * height / STEP, offsetZ = m[i + 6] * height / STEP;
  const h = Math.max(1, m[i + 5] * height / STEP);
  const r = broadleaf ? radius : 2.4 * breadth / STEP;
  const area = h * h + r * r;
  const extent = Math.ceil(2 * Math.sqrt(area) + Math.max(Math.abs(offsetX), Math.abs(offsetZ)));
  return { breadth, radius, offsetX, offsetZ, r, area, extent };
}

// Terrain streams in lateral bands. A band on the same stretch of
// road can be far outside the shared part of the two shade maps.
function touches(chunk, left, right, top, bottom) {
  for (const trees of [chunk.trees, ...chunk.broadleaves]) {
    const broadleaf = trees !== chunk.trees;
    const count = broadleaf ? trees.count : chunk.treeCount ?? trees.count;
    const m = trees.instanceMatrix.array;
    for (let i = 0; i < count * 16; i += 16) {
      const x = m[i + 12], z = m[i + 14];
      const reach = crown(trees, i, broadleaf).extent * STEP;
      if (x + reach >= left && x - reach <= right && z + reach >= top && z - reach <= bottom) return true;
    }
  }
  return false;
}

export function canopyShade() {
  // R stores the litter / plant growth mask. G stores the fraction of
  // diffuse sky hidden by the crowns, independent of direct sun shadows.
  const data = new Uint8Array(SIZE * SIZE * 2);
  const map = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGFormat);
  map.minFilter = map.magFilter = THREE.LinearFilter;
  const origin = uniform(new THREE.Vector2()).setGroup(renderGroup);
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
  // Use the existing scroll buffer while the live field remains unchanged.
  // A return from water moves across the road at the same station.
  let preparedX;
  function prepareReturn(lane) {
    const x = Math.round(lane / SNAP) * SNAP - SPAN / 2;
    const dx = (x - origin.value.x) / STEP;
    if (!dx || Math.abs(dx) >= SIZE || x === preparedX || revision === undefined) return;
    scroll(previous, data, sources, x, origin.value.y, dx, 0, true);
    preparedX = x;
  }

  function update(car, chunks, terrainRevision) {
    const x = Math.round(car.x / SNAP) * SNAP - SPAN / 2,
      z = Math.round(-car.s / SNAP) * SNAP - SPAN / 2;
    if (revision === terrainRevision && x === origin.value.x && z === origin.value.y) return;
    const dx = (x - origin.value.x) / STEP, dz = (z - origin.value.y) / STEP;
    const active = Array.from(chunks.values()).filter(chunk =>
      chunk.id * CHUNK_LENGTH <= -z + 32 && (chunk.id + 1) * CHUNK_LENGTH >= -z - SPAN - 32);
    const overlap = chunk => touches(chunk, Math.max(x, origin.value.x), Math.min(x, origin.value.x) + SPAN,
      Math.max(z, origin.value.y), Math.min(z, origin.value.y) + SPAN);
    const unchanged = intersects => revision === terrainRevision ||
      (sources.every(c => active.includes(c) || !intersects(c)) &&
       active.every(c => sources.includes(c) || !intersects(c)));
    const reuse = revision !== undefined && Math.abs(dx) < SIZE && Math.abs(dz) < SIZE && unchanged(overlap);
    // The new strip must also be clear of added or removed trees.
    const ready = preparedX === x && !dz && reuse &&
      unchanged(chunk => touches(chunk, x, x + SPAN, z, z + SPAN));
    preparedX = undefined;
    revision = terrainRevision;
    sources = active;
    if (reuse && !dx && !dz) return;
    origin.value.set(x, z);
    if (ready) data.set(previous);
    else {
      if (reuse) previous.set(data);
      scroll(data, previous, active, x, z, dx, dz, reuse);
    }
    map.needsUpdate = true;
  }

  function scroll(data, source, active, x, z, dx, dz, reuse) {
    const left = Math.max(0, -dx), right = Math.min(SIZE, SIZE - dx);
    const top = Math.max(0, -dz), bottom = Math.min(SIZE, SIZE - dz);
    data.fill(0);
    if (reuse) {
      for (let j = top; j < bottom; j++) {
        const start = ((j + dz) * SIZE + left + dx) * 2;
        data.set(source.subarray(start, start + (right - left) * 2), (j * SIZE + left) * 2);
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
          const { breadth, radius, offsetX, offsetZ, r, area, extent } = crown(trees, i, broadleaf);
          const lobeX = matrices[i] / breadth * 0.38, lobeZ = matrices[i + 2] / breadth * 0.38;
          const cx = u + offsetX, cz = v + offsetZ;
          const peak = (broadleaf ? 0.62 : 0.84) * r * r / area;
          if (u + extent < 0 || u - extent >= SIZE || v + extent < 0 || v - extent >= SIZE) continue;
          if (reuse && u - extent >= left && u + extent < right && v - extent >= top && v + extent < bottom) continue;
          // Solve 255 * peak * falloff = 0.5. Beyond that radius even
          // an empty sky mask rounds the contribution to zero.
          const reach2 = area * (1 / Math.sqrt(0.04 + 0.5 * 0.96 / (255 * peak)) - 1);
          const first = Math.max(0, Math.ceil(u - extent)), last = Math.min(SIZE - 1, u + extent);
          for (let j = Math.max(0, Math.ceil(v - extent)); j <= Math.min(SIZE - 1, v + extent); j++) {
            // Each shared row exposes only one strip, even on a diagonal shift.
            const shared = reuse && j >= top && j < bottom;
            const lo = shared && !left ? Math.max(first, right) : first;
            const hi = shared && left ? Math.min(last, left - 1) : last;
            if (lo > hi) continue;
            const vertical = (j - cz) ** 2;
            if (vertical <= reach2) {
              const span = Math.sqrt(reach2 - vertical);
              const end = Math.min(hi, Math.ceil(cx + span));
              for (let k = Math.max(lo, Math.floor(cx - span)); k <= end; k++) {
                const index = (j * SIZE + k) * 2 + 1;
                const d2 = ((k - cx) ** 2 + vertical) / area;
                if (d2 >= 4) continue;
                const falloff = (1 / (1 + d2) ** 2 - 0.04) / 0.96;
                data[index] += Math.round((255 - data[index]) * peak * falloff);
              }
            }
            // Ground cover uses the trunk center even for a tilted crown.
            if (Math.abs(j - v) > radius) continue;
            const dz = (j - v) / radius;
            const end = Math.min(hi, u + radius);
            for (let k = Math.max(lo, Math.ceil(u - radius)); k <= end; k++) {
              const index = (j * SIZE + k) * 2;
              const dx = (k - u) / radius;
              let weight;
              if (broadleaf) {
                // Broken aspen crowns leave dappled openings between branch clusters.
                const a = 1 - 2.3 * ((dx - lobeX) ** 2 + (dz - lobeZ) ** 2);
                const b = 0.85 - 2.0 * ((dx + lobeX) ** 2 + (dz + lobeZ) ** 2);
                if (a <= 0 && b <= 0) continue;
                const dapple = noise((x / STEP + k) * 0.61, (z / STEP + j) * 0.61);
                weight = Math.max(0, a, b) * (0.57 + 0.43 * dapple);
              } else {
                // Keep humus close to the trunk, with irregular edges instead
                // of a uniform dark ring extending past the lowest branches.
                if ((dx * dx + dz * dz) * 1.35 >= 1) continue;
                const grain = noise((x / STEP + k) * 0.7, (z / STEP + j) * 0.7);
                weight = Math.max(0, 1 - (dx * dx + dz * dz) * (1.35 + grain * 1.6));
              }
              data[index] += Math.round((255 - data[index]) * weight * weight * 0.72);
            }
          }
        }
      }
    }
  }
  const ambientAt = point => sample(point).g.oneMinus();
  return { ambient: field.g.oneMinus(), ambientAt, cover: field.r, coverAt, update, prepareReturn };
}
