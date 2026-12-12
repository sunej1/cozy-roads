// Regenerate the cloud volume after changing its domain or lighting.
export const CLOUD_WIDTH = 128;
export const CLOUD_LAYERS = 32;
export const CLOUD_BOTTOM = 1730;
export const CLOUD_TOP = 2420;
export const WIND_X = 3.8, WIND_Z = 1.3;
export const CLOUD_SCALE_X = 0.000105;
export const CLOUD_SCALE_Z = 0.00013;
export const SUN_DIRECTION = [-0.94, 0.39, 0.09];

// Integrate along the light direction at every texel, including the bottom
// layer used by receivers below the clouds. Filter original density at each
// step so grazing light doesn't diffuse sideways over successive slices.
export const CLOUD_EXTINCTION = 0.0054;
export function illuminateClouds(field, direction) {
  const w = CLOUD_WIDTH, h = CLOUD_LAYERS;
  const volume = new Uint8Array(w * h * w * 2);
  const mask = new Uint8Array(w * w);
  const dy = (CLOUD_TOP - CLOUD_BOTTOM) / (h - 1);
  const distance = dy / Math.max(direction.y, 0.1);
  const sx = distance * direction.x * CLOUD_SCALE_X * w;
  const sz = distance * direction.z * CLOUD_SCALE_Z * w;
  const optical = new Float32Array(w * w);
  const extinction = 2 * distance * CLOUD_EXTINCTION / 255;
  for (let y = 0; y < h; y++) {
    optical.fill(0);
    for (let k = 0; k < h - y; k++) {
      const x0 = Math.floor(sx*k), z0 = Math.floor(sz*k);
      const u = sx*k - x0, v = sz*k - z0;
      const dt = !k || y+k === h-1 ? 0.5 : 1;
      for (let z = 0; z < w; z++) {
        const row = ((z + z0) & (w-1)) * w * h + (y+k) * w;
        const next = ((z + z0 + 1) & (w-1)) * w * h + (y+k) * w;
        for (let x = 0; x < w; x++) {
          const a = (x+x0) & (w-1), b = (a+1) & (w-1);
          const low = field[(row+a)*2] * (1-u) + field[(row+b)*2] * u;
          const high = field[(next+a)*2] * (1-u) + field[(next+b)*2] * u;
          optical[z*w+x] += (low * (1-v) + high * v) * dt;
        }
      }
    }
    for (let z = 0; z < w; z++) {
      for (let x = 0; x < w; x++) {
        const p = ((z*h + y)*w + x) * 2;
        volume[p] = field[p];
        const transmission = Math.exp(-optical[z*w+x] * extinction);
        volume[p+1] = Math.round(255 * transmission);
        if (y === 0) mask[z*w+x] = volume[p+1];
      }
    }
  }
  return { volume, mask };
}
