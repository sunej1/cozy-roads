import { clamp, mix, smooth } from './route.js';

// The fog texture repeats horizontally and clamps vertically. Its two
// channels combine linearly, so interpolate their sum only once per tap.
function billowAt({ data, width, height, depth }, u, v, w) {
  const x = u*width - 0.5, y = clamp(v*height - 0.5, 0, height-1), z = w*depth - 0.5;
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
  const left = i & (width-1), right = (i+1) & (width-1);
  const next = Math.min(j+1, height-1);
  function sample(p) {
    return data[2*p]*0.6 + (255-data[2*p+1])*0.65;
  }
  function row(layer, r) {
    const start = width * ((layer & (depth-1))*height + r);
    return mix(sample(start + left), sample(start + right), x-i);
  }
  const a = mix(row(k,j), row(k,next), y-j);
  const b = mix(row(k+1,j), row(k+1,next), y-j);
  return Math.min(1, mix(a,b,z-k)/255);
}

// CPU counterpart of Weather.mistAt for the two diffuse bounces. The
// height grid is small and decoded from half floats once per snapshot.
export function bankDensity({ x, z, cell, size, ground, volume, time }, px, py, pz) {
  const u = clamp((px-x)/cell - 0.5, 0, size-1), v = clamp((pz-z)/cell - 0.5, 0, size-1);
  const i = Math.min(Math.floor(u), size-2), j = Math.min(Math.floor(v), size-2);
  function field(channel) {
    const a = 2*(i + size*j) + channel, b = a + size*2;
    return mix(mix(ground[a], ground[a+2], u-i), mix(ground[b], ground[b+2], u-i), v-j);
  }
  const terrain = field(0);
  const h = Math.max(0, py-Math.max(terrain, 16));
  if (h >= 88) return 0;
  const billow = billowAt(volume, px*0.0024 + pz*0.0011 + time*0.0018,
    h*0.003 + 0.32, (terrain + time*2.1)*0.007 + pz*0.0009);
  const contour = (terrain + time*1.6 + h*0.28)*0.28 + Math.sin(pz*0.055)*1.4 + billow*2.7;
  const spill = smooth(-0.45, 0.9, Math.sin(contour)) * smooth(0.12, 0.62, field(1)) * (billow*0.65 + 0.35);
  const ceiling = billow*36 + 32;
  return (1-smooth(ceiling, ceiling+20, h)) * (spill*0.065 + 0.028);
}

export function bankSun(bank, x, y, z, [dx,dy,dz]) {
  let depth = 0, near = 0;
  for (let i = 1; i <= 24; i++) {
    const far = (i/24)**2 * 360;
    const t = (near+far)/2;
    depth += (far-near) * bankDensity(bank, x+dx*t, y+dy*t, z+dz*t);
    near = far;
  }
  return Math.exp(-depth);
}
