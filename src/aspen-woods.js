import * as THREE from 'three/webgpu';
import { CHUNK_LENGTH, randomFor, ROAD_EDGE, smooth } from './route.js';
import { tileSurface } from './terrain.js';

export const WOODS_CORE = 205, WOODS_EDGE = 324;
export const WOODS_INNER_WIDTH = 134, WOODS_OUTER_WIDTH = 190;
export function woodsDensity(s, center) {
  return center == null ? 0 : 1 - smooth(WOODS_CORE, WOODS_EDGE, Math.abs(s - center));
}

export function woodsFloor(s, center, offset) {
  return woodsDensity(s, center) * (1 - smooth(WOODS_INNER_WIDTH, WOODS_OUTER_WIDTH, Math.abs(offset)));
}

const trunk = new THREE.Object3D(), tint = new THREE.Color();
const vergeRows = [[ROAD_EDGE + 3.2, 3.4], [13, 10], [24, 14]];
const VERGE_TREES = 108;
export const WOODS_TREES = VERGE_TREES + 240;

export function plantAspenWoods(world, tile, id, batches, center) {
  const random = randomFor(world.seed ^ Math.imul(id + 51, 74593));

  for (let i = 0; i < WOODS_TREES; i++) {
    // Add depth behind the verge without crowding the road or multiplying road litter.
    const interior = i >= VERGE_TREES;
    const station = interior ? (i - VERGE_TREES + random()) / (WOODS_TREES - VERGE_TREES)
      : (Math.floor(i / 6) + random()) / (VERGE_TREES / 6);
    const s = (id + station) * CHUNK_LENGTH;
    if (random() >= woodsDensity(s, center)) continue;
    const side = i % 2 ? 1 : -1;
    const rank = Math.floor(i % 6 / 2);
    const [start, width] = vergeRows[rank];
    const offset = side * (interior ? 36 + random() * (WOODS_OUTER_WIDTH - 36) : start + width * random());
    if (interior && random() < smooth(WOODS_INNER_WIDTH, WOODS_OUTER_WIDTH, Math.abs(offset))) continue;
    const row = world.section(s), x = row.x + offset;
    const y = tileSurface(tile, id, s, x, 0);
    if ((row.turnout * side > 1 && Math.abs(offset) < 38) || world.shoreDistance(row, offset) > -3 ||
        y < world.waterLevel(s, x) + 0.45 || Math.abs(tileSurface(tile, id, s, x + 2, 0) - y) > 2.2) continue;
    const height = 1.32 + random() * 0.70, breadth = 1.28 + random() * 0.50;
    trunk.position.set(x, y - 0.18, -s);
    trunk.rotation.set((random() - 0.5) * 0.07, random() * Math.PI * 2, (random() - 0.5) * 0.07);
    trunk.scale.set(breadth, height, breadth);
    trunk.updateMatrix();
    const roll = random(), species = roll < 0.37 ? 'aspen' : roll < 0.71 ? 'oak' : 'maple';
    const batch = batches.find(mesh => mesh.name === species);
    const variation = random();
    if (species === 'aspen') tint.setRGB(1.8 + variation * 0.23, 1.02 + variation * 0.18, 0.28);
    if (species === 'oak') tint.setRGB(1.67 + variation * 0.20, 0.42 + variation * 0.22, 0.20);
    if (species === 'maple') tint.setRGB(2.12 + variation * 0.27, 0.13 + variation * 0.17, 0.16);
    batch.setMatrixAt(batch.count, trunk.matrix);
    batch.setColorAt(batch.count++, tint);
  }
}
