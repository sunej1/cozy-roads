import { randomFor } from './route.js';

export const CLOUD_DETAIL_SIZE = 64;

// Periodic broad noise and cellular erosion, one byte per channel.
export function cloudNoise(layered = false) {
  const size = CLOUD_DETAIL_SIZE,
    cells = 6,
    rng = randomFor(31715);
  const values = Float32Array.from({ length: cells ** 3 * 4 }, () => rng());
  const pixels = new Uint8Array(size ** 3 * (layered ? 4 : 2));
  const wrap = (n) => (n + cells) % cells;
  const point = (x, y, z) => ((wrap(z) * cells + wrap(y)) * cells + wrap(x)) * 4;
  for (let z = 0; z < size; z++)
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const [px, py, pz] = [x, y, z].map((n) => (n * cells) / size);
        const i = Math.floor(px),
          j = Math.floor(py),
          k = Math.floor(pz);
        let distance = 2,
          broad = 0;
        for (let dz = -1; dz <= 1; dz++)
          for (let dy = -1; dy <= 1; dy++)
            for (let dx = -1; dx <= 1; dx++) {
              const n = point(i + dx, j + dy, k + dz);
              const ex = i + dx + values[n] - px,
                ey = j + dy + values[n + 1] - py,
                ez = k + dz + values[n + 2] - pz;
              distance = Math.min(distance, ex * ex + ey * ey + ez * ez);
              if (dx < 0 || dy < 0 || dz < 0) continue;
              const weight = (v, side) => {
                const a = v * v * (3 - 2 * v);
                return side ? a : 1 - a;
              };
              broad += values[n + 3] * weight(px - i, dx) * weight(py - j, dy) * weight(pz - k, dz);
            }
        const at = layered ? ((y * size + z) * size + x) * 4 : ((z * size + y) * size + x) * 2;
        pixels[at] = Math.round(255 * broad);
        pixels[at + 1] = Math.round(255 * Math.max(0, 1 - Math.sqrt(distance)));
        if (layered) {
          // Each XZ slice holds its own values in RG and the next
          // slice in BA, including the wrap from the top to the bottom.
          const below = y === 0 ? size - 1 : y - 1;
          const pair = ((below * size + z) * size + x) * 4;
          pixels[pair + 2] = pixels[at];
          pixels[pair + 3] = pixels[at + 1];
        }
      }
  return pixels;
}
