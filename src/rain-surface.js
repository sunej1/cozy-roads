import { Fn, If, Loop, float, hash, int, smoothstep, vec2, vec3, vec4 } from 'three/tsl';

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

// Project onto the main pane axis in chassis metres. Reconstruct the
// missing coordinate on the tangent plane to keep beads round on a
// raked windscreen. The two populations have independent size and time.
export const windowBeads = Fn(([point, normal, clock, rain]) => {
  const result = vec4(normal, 0).toVar();
  const footprint = point.fwidth().length().toVar();
  If(rain.greaterThan(0).and(footprint.lessThan(0.009)), () => {
    const side = normal.x.abs().greaterThan(normal.z.abs());
    const axis = side.select(vec3(1,0,0), vec3(0,0,1));
    const facing = normal.dot(axis).toVar();
    const inverse = facing.lessThan(0).select(-1,1).div(facing.abs().max(0.25));
    const uv = vec2(side.select(point.z, point.x), point.y);
    for (const running of [false, true]) {
      const size = running ? 0.024 : 0.007;
      const p = uv.div(size).toVar();
      // Include adjacent cells so drops can overlap and move through
      // boundaries. Each column has a distinct speed and slip cycle.
      Loop(9, ({ i }) => {
        const x = p.x.floor().add(float(i.mod(3)).sub(1)).toVar();
        const column = x.toInt().toUint().mul(11939).add(running ? 7159 : 41).toVar();
        const t = clock.mul(hash(column).mul(1.5).add(0.33));
        const phase = t.mul(4).add(hash(column.add(9)).mul(6.283185));
        const drift = running ? t.add(phase.sin().mul(0.22)) : float(0);
        const height = p.y.add(drift).toVar();
        const y = height.floor().add(float(i.div(3)).sub(1)).toVar();
        const seed = column.bitXor(y.toInt().toUint().mul(15313)).toVar();
        const radius = hash(seed).pow2().mul(0.128).add(0.038).toVar();
        const dx = p.x.sub(x, hash(seed.add(1)));
        const dy = height.sub(y, hash(seed.add(2)));
        // Gravity elongates the upper edge of a moving bead.
        const stretch = running ? smoothstep(-0.06, 0.15, dy).mul(-0.49).add(1) : float(1);
        const plane = side.select(vec3(0, dy.mul(stretch), dx), vec3(dx, dy.mul(stretch), 0));
        const delta = plane.sub(axis.mul(plane.dot(normal), inverse)).div(radius).toVar();
        const relative = footprint.div(radius.mul(size)).toVar();
        const filter = relative.mul(0.35).clamp(0.035, 0.40);
        const coverage = smoothstep(filter.oneMinus(), filter.add(1), delta.length()).oneMinus()
          .mul(smoothstep(0.4, 2.2, relative).oneMinus(), rain);
        If(coverage.greaterThan(result.w), () => {
          // Spherical cap. The normal tilts progressively near the rim.
          const lateral = delta.mul(0.81);
          const depth = lateral.dot(lateral).oneMinus().max(0.12).sqrt();
          result.assign(vec4(normal.mul(depth).add(lateral).normalize(), coverage));
        });
      });
    }
  });
  return result;
}, 'vec4');

// Air to water at the cap, then parallel water/glass and glass/air
// interfaces. The glass index cancels in the final angular deflection.
export function throughBead(incident, cap, pane) {
  return incident.refract(cap, 1/1.333).refract(pane, 1.333);
}
