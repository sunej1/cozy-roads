import { CHUNK_LENGTH, mix, noise, randomFor, ROAD_EDGE, smooth } from './route.js';

export const TERRAIN_STEP = 4;

// Gravel fans widen over several metres. Each side has its own continuous profile.
export function gravelWidth(seed, s, side) {
  const key = (seed % 65521) + side * 71;
  return 0.48 + 1.2 * smooth(0.15, 0.85, noise(key, s / 13))
    + 1.48 * smooth(0.20, 0.85, noise(key + 19, s / 4.7));
}

const verge = [ROAD_EDGE, 6.4, 8, 10, 13, 17, 22, 27, 33, 40, 47];
const ridgeColumns = Array.from({ length: 193 }, (_, i) => (i - 96) * 10);
const bankColumns = Array.from({ length: 24 }, (_, i) => 5 + i * 10);
const shoulderColumns = [...verge, ...bankColumns];
export const TERRAIN_COLUMNS = [...new Set([...ridgeColumns, ...shoulderColumns, ...shoulderColumns.map(x => -x)])].sort((a, b) => a - b);
const BAND_WIDTH = 768;
const MAIN_EDGE = TERRAIN_COLUMNS.at(-1);

export function terrainBand(lateral) {
  const distance = Math.abs(lateral);
  return distance < MAIN_EDGE ? 0 : Math.sign(lateral) * (1 + Math.floor((distance - MAIN_EDGE) / BAND_WIDTH));
}

export function bandBounds(band) {
  if (band === 0) return [-MAIN_EDGE, MAIN_EDGE];
  const start = MAIN_EDGE + (Math.abs(band) - 1) * BAND_WIDTH;
  return band > 0 ? [start, start + BAND_WIDTH] : [-start - BAND_WIDTH, -start];
}

const extraOffsets = Array.from({ length: BAND_WIDTH / 12 + 1 }, (_, index) => index * 12);
const offsetCache = new Map();

export function bandColumns(band) {
  if (band === 0) return TERRAIN_COLUMNS;
  if (!offsetCache.has(band)) {
    const [start] = bandBounds(band);
    offsetCache.set(band, extraOffsets.map(offset => start + offset));
    if (offsetCache.size > 16) offsetCache.delete(offsetCache.keys().next().value);
  }
  return offsetCache.get(band);
}
const rows = CHUNK_LENGTH / TERRAIN_STEP + 1;

export const RIVER_REACH = 64;

function streamBoulder(world, cell) {
  const rng = randomFor(world.seed ^ Math.imul(cell + 953, 0x45d9f3b));
  const station = (cell + 0.36 + 0.28 * rng()) * RIVER_REACH;
  const row = world.section(station), water = row.water;
  if (!water || water.lake || water.source < 0.94 || Math.abs(water.flow) < 0.95) return null;
  if (rng() > 0.44 + water.riffle * 0.52) return null;
  const radius = 0.95 + rng() * 1.65;
  const flank = (rng() < 0.5 ? -1 : 1) * (0.22 + 0.49 * rng());
  const cross = flank * water.width;
  const offset = water.center + cross;
  const depth = water.level - world.sampleTerrain(row, offset);
  if (depth < 0.18 || depth > radius * 1.25) return null;
  return { station, cross, radius, x: row.x + offset, level: water.level, depth, angle: rng() * Math.PI };
}

export function buildWater(world, id) {
  const scanlines = Array.from({length: rows + 2}, (_, i) => world.section(id * CHUNK_LENGTH + (i - 1) * TERRAIN_STEP));
  const positions = [];
  const depth = [];
  const banks = [];
  const indices = [];
  const flow = [];
  const channel = [], obstacle = [], boulders = [];
  const reaches = new Map();
  const segments = 12;
  let previous = null, hasLake = false;
  for (let row = 0; row < rows; row++) {
    const sample = scanlines[row + 1], water = sample.water;
    if (!water) { previous = null; continue; }
    const cell = Math.floor(sample.s / RIVER_REACH);
    if (!reaches.has(cell)) {
      const rock = streamBoulder(world, cell);
      reaches.set(cell, rock);
      if (rock && rock.station < (id + 1) * CHUNK_LENGTH) boulders.push(rock);
    }
    const rock = reaches.get(cell);
    const start = positions.length / 3;
    const before = scanlines[row], after = scanlines[row + 2];
    const across = (after.x + (after.water?.center ?? water.center)
      - before.x - (before.water?.center ?? water.center)) / (2 * TERRAIN_STEP);
    const current = water.flow / Math.hypot(1, across);
    // Cover the enclosing terrain triangles at the shore. Clipping at the
    // analytic bank can expose a dry strip below the rendered waterline.
    const margin = 10 * water.source;
    const left = water.left - margin, right = water.right + margin;
    // Low quality estimates the reflected skyline from the land on each bank.
    const bankReach = water.lake ? 155 : 28;
    const west = water.left - bankReach, east = water.right + bankReach;
    const trees = 3 + 4 * sample.trees;
    const westHeight = Math.max(0, world.sampleTerrain(sample, west) - water.level) + trees;
    const eastHeight = Math.max(0, world.sampleTerrain(sample, east) - water.level) + trees;
    function vertex(lateral) {
      positions.push(sample.x + lateral, water.level, -sample.s);
      depth.push(Math.max(0, water.level - world.sampleTerrain(sample, lateral)));
      banks.push(lateral > west ? Math.min(2, westHeight / (lateral - west)) : 0,
        lateral < east ? Math.min(2, eastHeight / (east - lateral)) : 0);
      const crossChannel = Math.min(1, Math.abs(lateral - water.center) / Math.max(1, water.width));
      const cross = lateral - water.center;
      const inside = Math.max(-1, Math.min(1, cross / Math.max(1, water.width))) * water.bend;
      const velocity = current * (1 - 0.58 * crossChannel ** 2) * (1 - 0.26 * inside);
      channel.push(cross, inside);
      obstacle.push(rock ? rock.station - cell * RIVER_REACH : 32, rock?.cross ?? 0, rock?.radius ?? 0);
      flow.push(-across * velocity, velocity, water.riffle * (1 - crossChannel ** 3));
    }
    // Denser samples at either shore resolve the shallow shelf on wide inlets.
    for (let j = 0; j <= segments; j++) vertex(mix(left, right, 0.5 - 0.5 * Math.cos(Math.PI * j / segments)));
    if (previous?.basin === water.basin) {
      for (let j = 0; j < segments; j++) {
        const a = previous.start + j, b = start + j;
        indices.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
    previous = { start, basin: water.basin };
    hasLake ||= water.lake;
  }

  return indices.length ? {
    position: new Float32Array(positions),
    depth: new Float32Array(depth),
    banks: new Float32Array(banks),
    flow: new Float32Array(flow),
    channel: new Float32Array(channel),
    obstacle: new Float32Array(obstacle),
    boulders, hasLake,
    index: new Uint16Array(indices),
  } : null;
}

function debrisBelow(a, b) {
  return smooth(0.82, 1.65, Math.max(a, b)) * smooth(0.20, 0.88, a + b);
}

export function buildTerrain(world, id, band = 0) {
  const offsets = bandColumns(band);
  const columns = offsets.length;
  const start = id * CHUNK_LENGTH;
  // The extra rows give neighboring tiles the same normals at their shared edge.
  const reach = 4;
  const scanlines = Array.from({ length: rows + 2 * reach }, (_, i) => world.section(start + (i - reach) * TERRAIN_STEP));
  const heights = scanlines.map(row => offsets.map(x => world.sampleTerrain(row, x)));
  const position = new Float32Array(rows * columns * 3);
  const normal = new Float32Array(position.length);
  const relief = new Float32Array(rows * columns * 4);
  const index = new Uint16Array((rows - 1) * (columns - 1) * 6);
  const groundOffsets = new Float32Array(rows * columns * 4);
  const footslope = new Float32Array(rows * columns);
  const flanks = offsets.map((x, j) => {
    let lo = j, hi = j;
    while (lo > 0 && x - offsets[lo] < 16) lo--;
    while (hi < columns - 1 && offsets[hi] - x < 16) hi++;
    return [lo, hi];
  });
  let face = 0;

  for (let i = 0; i < rows; i++) {
    const r = i + reach, row = scanlines[r];
    const yValues = heights[r];
    const roadCurve = scanlines[r + 1].x - scanlines[r - 1].x;
    const leftGravel = Math.max(0, -row.turnout) + gravelWidth(world.seed, row.s, -1);
    const rightGravel = Math.max(0, row.turnout) + gravelWidth(world.seed, row.s, 1);
    for (let j = 0; j < columns; j++) {
      const vertex = i * columns + j;
      const k = vertex * 3;
      const lateral = offsets[j];
      groundOffsets[vertex * 4] = lateral;
      groundOffsets[vertex * 4 + 1] = Math.max(-128, world.shoreDistance(row, lateral));
      groundOffsets[vertex * 4 + 2] = row.water?.level ?? 0;
      groundOffsets[vertex * 4 + 3] = lateral < 0 ? leftGravel : rightGravel;
      const y = yValues[j];
      world.reliefCoordinates(row, lateral, relief, vertex * 4);
      position[k] = row.x + lateral;
      position[k + 1] = y;
      position[k + 2] = -row.s;
      const left = Math.max(0, j - 1);
      const right = Math.min(columns - 1, j + 1);
      const edge = j === 0 || j === columns - 1;
      const dx = edge ? 32 : offsets[right] - offsets[left];
      const across = edge ? world.sampleTerrain(row, lateral + 16) - world.sampleTerrain(row, lateral - 16)
        : yValues[right] - yValues[left];
      const along = heights[r + 1][j] - heights[r - 1][j];
      const nx = -across * 2 * TERRAIN_STEP;
      const ny = dx * 2 * TERRAIN_STEP;
      const nz = dx * along - roadCurve * across;
      const length = Math.hypot(nx, ny, nz);
      normal[k] = nx / length;
      normal[k + 1] = ny / length;
      normal[k + 2] = nz / length;
      // Talus collects where an uphill wall steepens away from a bench or hollow.
      const [lo, hi] = flanks[j];
      if (lo < j && hi > j && Math.abs(lateral) > ROAD_EDGE + Math.abs(row.turnout) + 4
          && groundOffsets[vertex * 4 + 1] < -8 && y > (row.water?.level ?? 0) + 4) {
        const west = (yValues[lo] - y) / (lateral - offsets[lo]);
        const east = (yValues[hi] - y) / (offsets[hi] - lateral);
        const north = (heights[r - reach][j] - y) / (reach * TERRAIN_STEP);
        const south = (heights[r + reach][j] - y) / (reach * TERRAIN_STEP);
        footslope[vertex] = Math.max(debrisBelow(west, east), debrisBelow(north, south));
      }
      if (i > 0 && j > 0) {
        const a = vertex - columns - 1;
        const b = a + 1;
        const c = vertex - 1;
        index.set([a, b, c, b, vertex, c], face);
        face += 6;
      }
    }
  }
  return { columns, position, normal, relief, groundOffsets, footslope, index };
}

// Start each query at the right edge of the interval containing the
// integer metre. Fractional shoulder offsets still use the exact comparison.
const roadColumns = new Uint16Array(2 * MAIN_EDGE + 1);
for (let i = 0, right = 1; i < roadColumns.length; i++) {
  while (right < TERRAIN_COLUMNS.length - 1 && TERRAIN_COLUMNS[right] <= i - MAIN_EDGE) right++;
  roadColumns[i] = right;
}

export function tileSurface(data, id, s, x, band = 0, field = null) {
  const offsets = bandColumns(band);
  const columns = offsets.length;
  const local = Math.max(0, Math.min((s - id * CHUNK_LENGTH) / TERRAIN_STEP, rows - 1));
  const row = Math.min(rows - 2, Math.floor(local));
  const v = local - row;
  const lateral = x - mix(data.position[row * columns * 3], data.position[(row + 1) * columns * 3], v) + offsets[0];
  let right;
  if (band === 0) {
    const metre = Math.max(-MAIN_EDGE, Math.min(MAIN_EDGE, Math.floor(lateral)));
    right = roadColumns[metre + MAIN_EDGE];
    while (right < columns - 1 && offsets[right] <= lateral) right++;
  } else {
    const step = offsets[1] - offsets[0];
    right = Math.max(1, Math.min(columns - 1, Math.floor((lateral - offsets[0]) / step) + 1));
  }
  const left = right - 1;
  const u = Math.max(0, Math.min(1, (lateral - offsets[left]) / (offsets[right] - offsets[left])));
  const values = field ?? data.position;
  const stride = field ? 1 : 3;
  const start = (row * columns + left) * stride + (field ? 0 : 1);
  const next = start + columns * stride;
  const b = values[start + stride];
  const c = values[next];
  if (u + v <= 1) {
    const a = values[start];
    return a + (b - a) * u + (c - a) * v;
  }
  const d = values[next + stride];
  return d + (c - d) * (1 - u) + (b - d) * (1 - v);
}
