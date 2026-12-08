import * as THREE from 'three/webgpu';
import { CHUNK_LENGTH, randomFor, ROAD_EDGE, smooth } from './route.js';
import { tileSurface } from './terrain.js';

export const WOODS_CORE = 108, WOODS_EDGE = 174;
export function woodsDensity(s, center) {
  return center == null ? 0 : 1 - smooth(WOODS_CORE, WOODS_EDGE, Math.abs(s - center));
}

const trunk = new THREE.Object3D(), tint = new THREE.Color();
export const WOODS_TREES = 72;

export function plantAspenWoods(world, tile, id, mesh, center) {
  const random = randomFor(world.seed ^ Math.imul(id + 51, 74593));
  let planted = 0;
  for (let i = 0; i < WOODS_TREES; i++) {
    // Stagger both verges, with an irregular second rank behind the roadside crowns.
    const s = (id + (Math.floor(i / 4) + random()) / (WOODS_TREES / 4)) * CHUNK_LENGTH;
    if (random() >= woodsDensity(s, center)) continue;
    const side = i % 2 ? 1 : -1;
    const offset = side * (i % 4 < 2 ? ROAD_EDGE + 2.9 + 3.8 * random() : 12 + 24 * random());
    const row = world.section(s), x = row.x + offset;
    const y = tileSurface(tile, id, s, x, 0);
    if (row.turnout * side > 1 || world.shoreDistance(row, offset) > -3 ||
        y < world.waterLevel(s, x) + 0.45 || Math.abs(tileSurface(tile, id, s, x + 2, 0) - y) > 2.2) continue;
    const height = 1.32 + random() * 0.70, breadth = 1.28 + random() * 0.50;
    trunk.position.set(x, y - 0.18, -s);
    trunk.rotation.set((random() - 0.5) * 0.07, random() * Math.PI * 2, (random() - 0.5) * 0.07);
    trunk.scale.set(breadth, height, breadth);
    trunk.updateMatrix();
    mesh.setMatrixAt(planted, trunk.matrix);
    const yellow = random() < 0.21;
    mesh.setColorAt(planted++, tint.setRGB(1.65 + random() * 0.45, yellow ? 1.06 : 0.29 + random() * 0.27, yellow ? 0.45 : 0.20));
  }
  return planted;
}
