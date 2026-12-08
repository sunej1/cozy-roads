import { mix, ROAD_EDGE, smooth } from './route.js';

const vertexAttributes = [['position', 3], ['normal', 3], ['relief', 4], ['groundOffsets', 4]];

// Cut an oblique joint through adjoining terrain triangles. Only the new crease sinks,
// so the surveyed ridges and the surrounding bedding planes keep their vertices.
export function cutCliffJoints(tile, columns) {
  const { position, normal, groundOffsets, index } = tile;
  const n = position.length / 3;
  const phase = new Float64Array(n), depth = new Float32Array(n);
  const extra = { position: [], normal: [], relief: [], groundOffsets: [] };
  const edges = new Map(), splits = new Uint16Array(index.length / 3), triangles = [];
  for (let i = 0; i < n; i++) {
    const x = position[i * 3], z = position[i * 3 + 2], offset = i * 4;
    phase[i] = (0.81 * x - 0.53 * z) / 37 + 0.27 * Math.sin(z * 0.018 + x * 0.007)
      + 0.16 * Math.sin(x * 0.029 + z * 0.012);
    const slope = 1 - smooth(0.45, 0.70, normal[i * 3 + 1]);
    if (!slope || Math.abs(groundOffsets[offset]) < ROAD_EDGE + Math.abs(groundOffsets[offset + 3]) + 14 ||
        groundOffsets[offset + 1] > -54 || position[i * 3 + 1] < groundOffsets[offset + 2] + 8) continue;
    const cut = slope * (1.05 + 0.79 * Math.sin(0.029 * x + 0.042 * z));
    if (cut > 0.18) depth[i] = cut;
  }

  function splitEdge(a, b, joint) {
    if (a > b) [a, b] = [b, a];
    const key = a * n + b;
    if (edges.has(key)) return edges.get(key);
    const t = (joint - phase[a]) / (phase[b] - phase[a]);
    const id = n + extra.position.length / 3;
    const rim = (a < columns && b < columns) || (a >= n - columns && b >= n - columns) ||
      (a % columns === 0 && b % columns === 0) || (a % columns === columns - 1 && b % columns === columns - 1);
    for (const [name, size] of vertexAttributes) {
      const source = tile[name];
      for (let k = 0; k < size; k++) extra[name].push(mix(source[a * size + k], source[b * size + k], t));
    }
    // Mountain LOD pages and adjacent driving tiles both meet the original boundary.
    if (!rim) {
      const span = Math.hypot(position[b * 3] - position[a * 3], position[b * 3 + 2] - position[a * 3 + 2]);
      extra.position[extra.position.length - 2] -= Math.min(mix(depth[a], depth[b], t), span * Math.min(t, 1 - t));
    }
    edges.set(key, id);
    return id;
  }

  for (let k = 0; k < index.length; k += 3) {
    let a = index[k], b = index[k + 1], c = index[k + 2];
    if (!(depth[a] || depth[b] || depth[c])) continue;
    const joint = Math.floor(Math.min(phase[a], phase[b], phase[c])) + 1;
    if (joint >= Math.max(phase[a], phase[b], phase[c])) continue;
    // Put the lone corner first and preserve winding around both halves.
    const side = phase[a] < joint;
    if ((phase[b] < joint) === side) [a, b, c] = [c, a, b];
    else if ((phase[c] < joint) === side) [a, b, c] = [b, c, a];
    const ab = splitEdge(a, b, joint), ac = splitEdge(a, c, joint);
    index.set([a, ab, ac], k);
    splits[k / 3] = 1 + triangles.length / 6;
    triangles.push(ab, b, c, ab, c, ac);
  }
  if (!triangles.length) return tile;
  for (const [name, added] of Object.entries(extra)) {
    const values = new Float32Array(tile[name].length + added.length);
    values.set(tile[name]);
    values.set(added, tile[name].length);
    tile[name] = values;
  }
  const indices = new Uint16Array(index.length + triangles.length);
  indices.set(index);
  indices.set(triangles, index.length);
  return { ...tile, index: indices, splits };
}

// Evaluate the actual three triangles cut out of one original grid face.
export function jointHeight(tile, face, extra, x, z) {
  const p = tile.position, indices = tile.index;
  let best = -Infinity, height;
  for (const first of [face, extra, extra + 3]) {
    const a = indices[first] * 3, b = indices[first + 1] * 3, c = indices[first + 2] * 3;
    const bx = p[b] - p[a], bz = p[b + 2] - p[a + 2];
    const cx = p[c] - p[a], cz = p[c + 2] - p[a + 2];
    const dx = x - p[a], dz = z - p[a + 2], det = bx * cz - bz * cx;
    if (!det) continue;
    const u = (dx * cz - dz * cx) / det, v = (bx * dz - bz * dx) / det;
    const inside = Math.min(u, v, 1 - u - v);
    if (inside > best) {
      best = inside;
      height = p[a + 1] + u * (p[b + 1] - p[a + 1]) + v * (p[c + 1] - p[a + 1]);
    }
    if (inside >= 0) break;
  }
  return height;
}
