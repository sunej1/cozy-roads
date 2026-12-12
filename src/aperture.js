import { Fn, Loop, float, int, screenUV, smoothstep, vec2, vec3 } from 'three/tsl';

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
export function diffraction(source) {
  return Fn(() => {
    const size = source.size().xy.toVec2().toVar();
    const scale = size.y.mul(2.8 * coefficient / 20.25);
    const spectral = vec3(0.00062, 0.00054, 0.00046).mul(scale);
    const radius = size.y.mul(0.14).clamp(12, 256).toVar();
    const centre = source.rgb.toVar();
    const change = vec3(0).toVar();
    Loop({ start: int(1), end: int(radius), type: 'int' }, ({ i }) => {
      const r = float(i);
      const weight = smoothstep(0.65, 1, r.div(radius)).oneMinus().div(r.pow2());
      const ring = vec3(0).toVar();
      for (const direction of blades) {
        const offset = vec2(...direction).mul(r).div(size);
        for (const sign of [-1, 1]) {
          const uv = screenUV.add(offset.mul(sign)).toVar();
          const bounds = uv.min(uv.oneMinus()).mul(size);
          // Missing light outside the crop must not stretch a clipped
          // headlamp into a bar along the frame boundary.
          const coverage = bounds.add(0.5).clamp(0, 1);
          const ray = source.sample(uv).level(0).rgb;
          ring.addAssign(ray.sub(centre).mul(coverage.x, coverage.y));
        }
      }
      change.addAssign(ring.mul(weight));
    });
    return change.mul(spectral);
  })();
}
