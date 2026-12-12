import { Color, SRGBColorSpace } from 'three/webgpu';

export const linear = Float32Array.from({ length: 256 }, (_, i) =>
  new Color().setRGB(i/255, 0, 0, SRGBColorSpace).r);

export function pixel({ width, height }, u, v) {
  const x = Math.floor((u - Math.floor(u)) * width);
  const y = height - 1 - Math.floor((v - Math.floor(v)) * height);
  return 4 * (x + y*width);
}

// Fold a regular grid onto a triangle, separating the two sample sets.
export const samples = [];
for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) {
  let s = (i+1/3)/6, t = (j+1/3)/6;
  if (s+t > 1) { s = 1-s; t = 1-t; }
  samples.push([1-s-t, s, t]);
}
