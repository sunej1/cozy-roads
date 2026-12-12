import { Fn, If, Loop, float, hash, int, smoothstep, vec2 } from 'three/tsl';

// Capillary-gravity wave packets. The envelope travels at the group
// velocity while individual crests run through it at the phase velocity.
export function rainWave(wavelength) {
  const k = 2 * Math.PI / wavelength;
  const capillary = 0.000072 * k * k;
  const omega = Math.sqrt(k * (9.81 + capillary));
  return { k, omega, speed: (9.81 + 3*capillary) / (2*omega) };
}

const waves = [rainWave(0.037), rainWave(0.021)];

// A jittered point in each 24 cm cell emits a finite train of waves. Hash
// the cycle as well as the cell, so the next impact lands somewhere else.
// The oldest ring dies within one cell of the source. Neighbours therefore
// contribute on both sides of a cell edge without seams or a wrap texture.
export const rainSlope = Fn(([point, clock, wet]) => {
  const slope = vec2(0).toVar();
  const footprint = point.fwidth().length().toVar();
  If(wet.greaterThan(0).and(footprint.lessThan(0.052)), () => {
    const p = point.div(0.24).toVar();
    Loop({ start: int(0), end: int(9), type: 'int' }, ({ i }) => {
      const step = vec2(float(i.mod(3)), float(i.div(3))).sub(1);
      const cell = p.floor().add(step).toIVec2();
      const seed = cell.x.toUint().mul(11939).bitXor(cell.y.toUint().mul(15313)).toVar();
      const t = clock.div(0.98).add(hash(seed)).toVar();
      const key = seed.add(t.floor().toUint().mul(1031)).toVar();
      const center = vec2(hash(key.add(53)), hash(key.add(113)));
      const age = t.fract().mul(0.98).toVar();
      const delta = p.fract().sub(step, center).mul(0.24).toVar();
      const radius = delta.length().toVar();
      const amplitude = smoothstep(0, 0.035, age).mul(smoothstep(0.14, 0.90, age).oneMinus(),
        hash(key.add(71)).mul(0.66).add(0.34), smoothstep(0.19, 0.235, radius).oneMinus());
      const magnitude = float(0).toVar();
      for (const { k, omega, speed } of waves) {
        const wave = radius.mul(k).sub(age.mul(omega));
        const width = age.mul(0.023).add(0.018);
        const envelope = radius.sub(age.mul(speed)).div(width).pow2().negate().exp();
        const resolved = smoothstep(1.25, 7.3, footprint.mul(k)).oneMinus();
        magnitude.addAssign(wave.cos().mul(envelope, resolved));
      }
      slope.addAssign(delta.div(radius.max(0.005)).mul(magnitude, amplitude));
    });
  });
  return slope.mul(wet, 0.063);
}, 'vec2');
