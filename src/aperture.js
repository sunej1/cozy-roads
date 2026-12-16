import { Vector3 } from 'three/webgpu';
import { Fn, Loop, int, screenUV, uniform, uniformArray, vec2, vec3, vec4 } from 'three/tsl';

// Fraunhofer tail of a regular octagon with unit opening diameter.
// An opposing pair of edges contributes sinc² across the spike and
// sin² along it. Average the unresolved fringes and integrate across
// the spike. This leaves edge / (2π² area) times λN / distance² on
// each side. The subpixel central lobe remains in the incident pixel.
const edge = Math.sin(Math.PI / 8);
const area = Math.SQRT1_2;
const coefficient = edge / (2 * Math.PI ** 2 * area);
const blades = Array.from({ length: 4 }, (_, i) => {
  const theta = (i + 0.17) * Math.PI / 4;
  return [Math.cos(theta), Math.sin(theta)];
});

// A 36 mm wide, 16:9 sensor at f/2.8. Wavelengths are in mm.
// Keep the sharp core pixel-exact. Pool distant taps into progressively
// wider intervals with the same mass and first radial moment. This keeps
// the chromatic energy constant as the image size changes.
const samples = 20;
export function apertureTaps(height, coarse = false) {
  const radius = Math.min(256, Math.max(12, height * 0.14));
  const taps = [];
  for (let first = 1; first < Math.floor(radius);) {
    // One driving-pass texel spans 2.5 scene pixels on each axis.
    // Widen only the outer rings, using the full interval for both its
    // mip footprint and its weighted centre. Keep all seven core taps.
    const next = Math.min(Math.floor(radius), first < 8 ? first + 1 : Math.ceil(first * (coarse ? 1.8 : 1.32)));
    let mass = 0, moment = 0;
    for (let r = first; r < next; r++) {
      const t = Math.max(0, (r/radius - 0.65)/0.35);
      const weight = (1 - t*t*(3 - 2*t))/(r*r);
      mass += weight;
      moment += weight * r;
    }
    taps.push(new Vector3(moment/mass, mass, Math.log2(next-first)));
    first = next;
  }
  return taps;
}

// The wings can be sampled more sparsely than the focused image. Store
// incoming radiance and the total outgoing weight separately. Filtering
// a signed difference would spread the solar disc's loss onto dark leaves.
export function apertureSpread(source, reduced = () => false) {
  const taps = Array.from({ length: samples }, () => new Vector3());
  const count = uniform(0, 'int');
  let height, coarse;
  const table = uniformArray(taps, 'vec3').onRenderUpdate(() => {
    const isReduced = reduced();
    if (height === source.value.image.height && isReduced === coarse) return;
    coarse = isReduced;
    height = source.value.image.height;
    const kernel = apertureTaps(height, coarse);
    for (let i = 0; i < kernel.length; i++) taps[i].copy(kernel[i]);
    count.value = kernel.length;
  });
  return Fn(() => {
    const size = source.size().xy.toVec2().toVar();
    const spread = vec4(0).toVar();
    Loop({ start: int(0), end: count, type: 'int' }, ({ i }) => {
      const tap = table.element(i).toVar();
      const r = tap.x, weight = tap.y;
      const ring = vec4(0).toVar();
      for (const direction of blades) {
        const offset = vec2(...direction).mul(r).div(size);
        for (const sign of [-1, 1]) {
          const uv = screenUV.add(offset.mul(sign)).toVar();
          const bounds = uv.min(uv.oneMinus()).mul(size);
          // Missing light outside the crop must not stretch a clipped
          // headlamp into a bar along the frame boundary.
          const coverage = bounds.add(0.5).clamp(0, 1);
          // Cover the radial interval of a pooled tap. A point sample
          // would turn an unresolved sun into a row of separate dots.
          const ray = source.sample(uv).level(source.value.generateMipmaps ? tap.z : 0).rgb;
          ring.addAssign(vec4(ray, 1).mul(coverage.x, coverage.y));
        }
      }
      spread.addAssign(ring.mul(weight));
    });
    // Eight directions times sum(1/r²) is below 16. Normalize so even
    // a saturated source fits in the half-float intermediate.
    return spread.mul(1 / 16);
  })();
}

export function diffraction(source, spread = apertureSpread(source)) {
  const scale = source.size().y.toFloat().mul(16 * 2.8 * coefficient / 20.25);
  const spectral = vec3(0.00062, 0.00054, 0.00046).mul(scale);
  return spread.rgb.sub(source.rgb.mul(spread.a)).mul(spectral);
}
