import { Vector3 } from 'three/webgpu';
import { int, mix, uniformArray } from 'three/tsl';

// Water at 20 C, Daimon and Masumura (2007), evaluated at 650, 550
// and 450 nm. Each annulus intercepts an equal share of a parallel beam.
const indices = [1.331667, 1.334683, 1.339608];
const bins = 256;

export function dropDistribution() {
  const rings = 8192;
  const table = Array.from({ length: bins }, () => new Vector3());
  // Uniform spacing in cosine gives equal solid angles. Deposit energy
  // between adjacent bins and retain it at the poles. Mean response is 1.
  function deposit(channel, angle, energy) {
    const x = Math.min(bins-1, Math.max(0, (1-Math.cos(angle))*bins/2 - 0.5));
    const i = Math.min(bins-2, Math.floor(x)), t = x-i;
    const power = energy * bins / rings;
    table[i][channel] += power * (1-t);
    table[i+1][channel] += power * t;
  }
  for (let j = 0; j < rings; j++) {
    const impact = Math.sqrt((j+0.5)/rings);
    const i = Math.asin(impact), ci = Math.cos(i);
    for (let c = 0; c < 3; c++) {
      const channel = 'xyz'[c], n = indices[c];
      const r = Math.asin(impact/n), cr = Math.cos(r);
      const s = ((ci-n*cr)/(ci+n*cr)) ** 2;
      const p = ((n*ci-cr)/(n*ci+cr)) ** 2;
      deposit(channel, Math.PI-2*i, 0.5*(s+p));
      // Keep polarisations separate across repeated internal reflection.
      // Straight transmission exits first, then the primary and secondary
      // bows. Stop when the remaining power cannot affect the table.
      let a = 0.5*(1-s), b = 0.5*(1-p), angle = 2*(i-r);
      while (a+b > 1e-7) {
        deposit(channel, angle, a*(1-s) + b*(1-p));
        angle += Math.PI-2*r;
        a *= s;
        b *= p;
      }
    }
  }
  return table;
}

// Geometric optics for spherical drops. The unresolved forward diffraction
// spike stays with the direct beam. No extra fragment texture is needed.
let distribution;
export function rainPhase(cosine) {
  distribution ??= uniformArray(dropDistribution(), 'vec3');
  const x = cosine.oneMinus().mul(bins/2).sub(0.5).clamp(0,bins-1).toVar();
  const i = int(x).min(bins-2).toVar();
  return mix(distribution.element(i), distribution.element(i.add(1)), x.sub(i));
}
