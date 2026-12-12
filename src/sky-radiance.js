import { DataUtils } from 'three/webgpu';

// Match the sky probe's level-two footprint. Keep the upper hemisphere
// only. Directional lights already provide the solar disc, so use the
// same capped sky that supplies the environment map.
const size = 16;
const faceSize = size*size*3;
export function skyDistribution(faces, flipX) {
  const data = new Float32Array(6*faceSize);
  const total = [0,0,0];
  let area = 0;
  for (const [face,pixels] of faces.entries()) {
    if (!pixels) continue;
    for (let y=0; y<(face===2 ? size : size/2); y++) {
      for (let x=0; x<size; x++) {
        const p = face*faceSize+(x+size*y)*3;
        for (let v=0; v<4; v++) for (let u=0; u<4; u++) {
          const texel = ((4*y+v)*4*size + 4*x+u)*4;
          for (let c=0; c<3; c++) data[p+c] += DataUtils.fromHalfFloat(pixels[texel+c])/16;
        }
        // Solid angle of a cube texel times cosine for a horizontal
        // receiver. Normalize each channel to preserve the preset's
        // total skylight while allowing directional colour transfer.
        const s = (x+0.5)*2/size-1, t = (y+0.5)*2/size-1;
        const weight = (face===2 ? 1 : -t)/(1+s*s+t*t)**2;
        area += weight;
        for (let c=0; c<3; c++) total[c] += weight*data[p+c];
      }
    }
  }
  if (total.some(v => !(v > 0) || !Number.isFinite(v))) return null;
  const gain = total.map(v => area/v);
  for (let p=0; p<data.length; p+=3) {
    for (let c=0; c<3; c++) data[p+c] *= gain[c];
  }
  return { data, flipX };
}

// CubeTextureNode reverses X for WebGPU render targets. Mirror its
// mapping when looking up a world-space diffuse escape direction.
export function accumulateSky(probe, ray, scale, out) {
  const x = probe.flipX ? -ray.x : ray.x, y = Math.max(0,ray.y), z = ray.z;
  const ax = Math.abs(x), az = Math.abs(z);
  let face,s,t;
  if (y >= ax && y >= az) {
    face = 2; s = x/y; t = z/y;
  } else if (ax > az) {
    face = x > 0 ? 0 : 1; s = -z/x; t = -y/ax;
  } else {
    face = z > 0 ? 4 : 5; s = x/z; t = -y/az;
  }
  const u = Math.max(0,Math.min(size-1,(s+1)*size/2-0.5));
  const v = Math.max(0,Math.min((face===2 ? size : size/2)-1,(t+1)*size/2-0.5));
  const i = Math.floor(u), j = Math.floor(v);
  const p = face*faceSize + 3*(j*size+i);
  const dx = i===size-1 ? 0 : 3, dy = j===size-1 ? 0 : size*3;
  const data = probe.data;
  for (let c=0; c<3; c++) {
    const a = p+c, b = a+dy;
    const row = data[a]+(data[a+dx]-data[a])*(u-i);
    const next = data[b]+(data[b+dx]-data[b])*(u-i);
    out[c] += scale*(row+(next-row)*(v-j));
  }
}
