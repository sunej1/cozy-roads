import { bandBounds, bandColumns, gravelWidth, TERRAIN_STEP } from './terrain.js';
import { CHUNK_LENGTH } from './route.js';

export const LENGTH = 1024;
export const STRIPS = LENGTH / CHUNK_LENGTH;
const EDGES = [1, 2, 4];
// Pages with the same regular grid and edge offsets share read-only
// index lists. The renderer copies selected strips to its own buffer.
const layouts = new Map();

export function footprint(column) {
  if (Math.abs(column) <= 1) return { band: 0, left: column * 640 - 320, width: 640 };
  const band = column - Math.sign(column);
  const [left, right] = bandBounds(band);
  return { band, left, width: right - left };
}

// Eight separately selectable clusters share one vertex buffer and one draw.
// Their outlines retain the driveable mesh's exact samples at every detail level.
export function mountainPage(world, column, page, divisions, rows = new Map()) {
  const { left, width, band } = footprint(column);
  const start = page * LENGTH;
  const side = divisions + 1;
  const skyline = divisions === 16;
  const steps = skyline ? [1] : EDGES;
  const positions = [], normals = [], relief = [], groundOffsets = [];
  const edge = bandColumns(band)
    .filter((x) => x >= left && x <= left + width)
    .map((x) => x - left);
  // A skyline peak can split a triangle. Never reuse that topology.
  const layoutKey = skyline ? null : divisions + ':' + edge.join(',');
  const layout = layouts.get(layoutKey);
  const lookup = layout ? null : new Map();
  const extra = layout ? null : [];
  const rowAt = (s) => {
    let row = rows.get(s);
    if (!row) {
      row = world.section(s);
      rows.set(s, row);
    }
    return row;
  };
  const at = (u, v) => world.sampleTerrain(rowAt(start + v), left + u);
  function vertex(u, v) {
    const id = positions.length / 3;
    if (lookup) {
      const key = v * 8192 + Math.round(u * 10);
      const previous = lookup.get(key);
      if (previous !== undefined) return previous;
      lookup.set(key, id);
      if (!skyline && id >= side * side) extra.push(u, v);
    }
    const row = rowAt(start + v);
    const y = world.sampleTerrain(row, left + u);
    positions.push(row.x + left + u, y, -row.s);
    const vergeSide = left + u < 0 ? -1 : 1;
    groundOffsets.push(left + u, Math.max(-128, world.shoreDistance(row, left + u)), row.water?.level ?? 0,
      Math.max(0, row.turnout * vergeSide) + gravelWidth(world.seed, row.s, vergeSide));
    normals.push(0, 1, 0);
    world.reliefCoordinates(row, left + u, relief, id * 4);
    return id;
  }
  const uAt = (i) => (i * width) / divisions;
  const vAt = (j) => (j * LENGTH) / divisions;
  for (let j = 0; j <= divisions; j++) for (let i = 0; i <= divisions; i++) vertex(uAt(i), vAt(j));
  const height = (i, j) => positions[(j * side + i) * 3 + 1];
  const errors = Array.from({ length: STRIPS }, () => steps.map(() => 0));
  for (let level = 1; level < steps.length; level++) {
    const step = steps[level];
    for (let j = 0; j < divisions; j++)
      for (let i = 0; i < divisions; i++) {
        const x = i - (i % step),
          z = j - (j % step);
        const u = (i - x) / step,
          v = (j - z) / step;
        const b = height(x + step, z),
          c = height(x, z + step);
        const a = u + v <= 1 ? height(x, z) : height(x + step, z + step);
        const y = u + v <= 1 ? a + (b - a) * u + (c - a) * v : a + (c - a) * (1 - u) + (b - a) * (1 - v);
        const error = errors[Math.floor((j * STRIPS) / divisions)];
        error[level] = Math.max(error[level], Math.abs(height(i, j) - y));
      }
  }

  // Replay the additional edge vertices in their original index order.
  // Heights, normals and LOD errors are still sampled on this page.
  if (layout) {
    const points = layout.extra;
    for (let i = 0; i < points.length; i += 2) vertex(points[i], points[i + 1]);
  }
  const lod = layout?.lod ?? errors.map((_, strip) =>
    steps.map((step) => {
      const indices = [];
      const first = (divisions * strip) / STRIPS,
        end = first + divisions / STRIPS;
      // Each strip is eight times wider than it is tall. Walk the short
      // dimension first so neighbours reuse the same transformed edge.
      for (let i = 0; i < divisions; i += step)
        for (let row = first; row < end; row += step) {
          // The tallest strips also reuse the last edge on the way back.
          const reverse = divisions === 64 && i % 2 === 1;
          const j = reverse ? end - step - (row - first) : row;
          const u = uAt(i),
            v = vAt(j),
            w = uAt(i + step),
            t = vAt(j + step);
          // The full regular grid is inserted first, in row-major order.
          // Only the extra edge and peak samples need coordinate lookups.
          const a = j * side + i, b = a + step;
          const c = a + step * side, d = c + step;
          const south = j === (skyline ? 0 : first);
          const north = j + step === (skyline ? divisions : end);
          // A narrow peak or notch can fall between all four skyline samples.
          const split = skyline && Math.abs(at((u + w) / 2, (v + t) / 2)
            - (positions[b * 3 + 1] + positions[c * 3 + 1]) / 2) > 12;
          if (!split && i && !south && i + step < divisions && !north) {
            indices.push(a, b, c, b, d, c);
            continue;
          }
          const ring = [a];
          if (south) for (const x of edge) if (x > u && x < w) ring.push(vertex(x, v));
          ring.push(b);
          if (i + step === divisions)
            for (let z = v + TERRAIN_STEP; z < t; z += TERRAIN_STEP) ring.push(vertex(w, z));
          ring.push(d);
          if (north)
            for (let k = edge.length - 1; k >= 0; k--)
              if (edge[k] > u && edge[k] < w) ring.push(vertex(edge[k], t));
          ring.push(c);
          if (i === 0) for (let z = t - TERRAIN_STEP; z > v; z -= TERRAIN_STEP) ring.push(vertex(u, z));
          if (!split && ring.length === 4) indices.push(a, b, c, b, d, c);
          else {
            const center = vertex((u + w) / 2, (v + t) / 2);
            for (let k = 0; k < ring.length; k++) indices.push(center, ring[k], ring[(k + 1) % ring.length]);
          }
        }
      return Uint16Array.from(indices);
    }),
  );

  if (!skyline && !layout) layouts.set(layoutKey, { lod, extra });
  for (let id = 0; id < positions.length / 3; id++) {
    const k = 3 * id,
      s = -positions[k + 2],
      v = s - start;
    const u = positions[k] - rowAt(s).x - left;
    const i = Math.round(u / uAt(1)),
      j = Math.round(v / vAt(1));
    const interior = id < side * side && i > 0 && i < divisions && j > 0 && j < divisions;
    const dx = interior ? uAt(1) : 6,
      ds = interior ? vAt(1) : 6;
    const across = (interior ? height(i + 1, j) - height(i - 1, j) : at(u + dx, v) - at(u - dx, v)) / (2 * dx);
    const along = (interior ? height(i, j + 1) - height(i, j - 1) : at(u, v + ds) - at(u, v - ds)) / (2 * ds);
    const nz = along - (across * (rowAt(s + ds).x - rowAt(s - ds).x)) / (2 * ds);
    const length = Math.hypot(across, 1, nz);
    normals[k] = -across / length;
    normals[k + 1] = 1 / length;
    normals[k + 2] = nz / length;
  }
  return {
    left,
    width,
    band,
    start,
    lod,
    errors,
    position: Float32Array.from(positions),
    normal: Float32Array.from(normals),
    relief: Float32Array.from(relief),
    groundOffsets: Float32Array.from(groundOffsets),
  };
}
