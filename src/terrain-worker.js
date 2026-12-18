import { mountainPage } from './mountain-page.js';
import { buildTerrain } from './terrain.js';
import { createWorld } from './world.js';

let world;
self.addEventListener('message', ({ data: { id, band, seed, elevations, kind, col, p, divisions } }) => {
  if (elevations) {
    world = createWorld(seed, elevations);
    return;
  }
  if (kind === 'horizon') {
    const page = mountainPage(world, col, p, divisions);
    // The worker reuses the LOD index lists. Clone them, never transfer them.
    const fields = [page.position, page.normal, page.relief, page.groundOffsets];
    self.postMessage({ kind, page }, fields.map(field => field.buffer));
    return;
  }
  const tile = buildTerrain(world, id, band);
  const buffers = [tile.position, tile.normal, tile.relief, tile.groundOffsets, tile.footslope, tile.index];
  self.postMessage({ id, band, tile }, buffers.map(buffer => buffer.buffer));
});
