import { DataTexture, FloatType, RGBAFormat } from 'three/webgpu';
import { Fn, If, Loop, atan, color, float, int, ivec2, mix, smoothstep, texture, vec2, vec3, vec4 } from 'three/tsl';

// Angular diameter 0.5 degrees. Use chord distance on the unit sphere
// to avoid subtracting nearly equal dot products at high magnification.
export const moonRadius = 2*Math.sin(Math.PI/1440);

export function lunarDisc(sight, direction, albedo) {
  return Fn(() => {
    const radial = sight.sub(direction).length().div(moonRadius).toVar();
    const footprint = sight.dFdx().length().max(sight.dFdy().length()).div(moonRadius).max(1e-5).toVar();
    // Keep the integrated light finite when the disc is smaller than a
    // cube-map texel. A broad pixel sees the mean colour of the near side.
    const width = footprint.mul(0.5);
    const radius = width.max(1);
    const coverage = smoothstep(radius.sub(width), radius.add(width), radial).oneMinus()
      .div(radius.pow2().add(width.pow2().mul(0.2))).toVar();
    const light = vec3(0).toVar();
    If(coverage.greaterThan(0), () => {
      const right = direction.cross(vec3(0,1,0)).normalize();
      const up = right.cross(direction);
      const tangent = vec2(sight.dot(right), sight.dot(up)).div(moonRadius);
      const xy = tangent.div(radial.max(1)).toVar();
      const z = xy.dot(xy).oneMinus().max(0).sqrt().toVar();
      // NASA SVS equirectangular map, zero longitude at its centre.
      const uv = vec2(atan(xy.x,z.max(1e-6)).mul(0.5/Math.PI), xy.y.clamp(-1,1).asin().div(Math.PI)).add(0.5);
      const lod = footprint.mul(2048/(2*Math.PI)).div(z.max(0.32)).log2().max(0);
      const pigment = texture(albedo, uv).level(lod).rgb;
      // Lommel-Seeliger with a nearly full moon. A small phase angle
      // makes the terminator distinct from the outer limb.
      const incidence = z.mul(Math.cos(0.29)).add(xy.x.mul(Math.sin(0.29))).max(0);
      const response = incidence.mul(2).div(incidence.add(z).max(1e-5));
      light.assign(pigment.mul(response, 3.8, vec3(0.86,0.94,1)));
    });
    return vec4(light, coverage);
  })();
}

// Pack each cell's 3 × 3 neighborhood in the original row-major order.
// Duplicating the short lists saves eight header reads per night sky pixel.
export function starTexture(grid) {
  const side = 128, cells = side * side;
  const data = new Float32Array(cells * 4 + (grid.length - cells * 4) * 9);
  let next = cells;
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const header = (y * side + x) * 4;
      data[header] = next;
      for (let row = Math.max(0, y - 1); row <= Math.min(side - 1, y + 1); row++) {
        for (let col = Math.max(0, x - 1); col <= Math.min(side - 1, x + 1); col++) {
          const cell = (row * side + col) * 4;
          const start = grid[cell], count = grid[cell + 1];
          if (!count) continue;
          data.set(grid.subarray(start * 4, (start + count) * 4), next * 4);
          next += count;
        }
      }
      data[header + 1] = next - data[header];
    }
  }
  const height = Math.ceil(next / side);
  const stars = new DataTexture(data.subarray(0, height * side * 4), side, height, RGBAFormat, FloatType);
  stars.needsUpdate = true;
  return stars;
}

// Keep each star unresolved when zooming. Transform angular offsets into
// pixel distances with the inverse projection Jacobian, including the shear
// towards the edges of a wide view. The normalized PSF has sigma 0.56 px.
export function starLight(sight, stars, clearNight) {
  const atlas = texture(stars);
  return Fn(() => {
    const p = sight.xz.div(sight.y.max(0).add(1).sqrt()).mul(64).add(64).toVar();
    const dx = p.dFdx().toVar(), dy = p.dFdy().toVar();
    const area = dx.x.mul(dy.y).sub(dx.y.mul(dy.x)).abs().max(1e-12).toVar();
    const diameter = dx.length().max(dy.length()).toVar();
    const light = vec3(0).toVar();
    // Skip coarse sky probes whose footprint extends beyond the grid search.
    If(clearNight.greaterThan(0).and(sight.y.greaterThan(0.02)).and(diameter.lessThan(0.55)), () => {
      const bucket = atlas.load(ivec2(p.floor())).toVar();
      Loop({ start: int(0), end: int(bucket.y), type: 'int', name: 'j' }, ({ j }) => {
        const address = int(bucket.x).add(j);
        const entry = atlas.load(ivec2(address.mod(128), address.div(128))).toVar();
        const d = entry.xy.sub(p);
        const offset = vec2(d.x.mul(dy.y).sub(d.y.mul(dy.x)), d.y.mul(dx.x).sub(d.x.mul(dx.y))).div(area);
        const sigma2 = 0.56**2;
        const psf = offset.dot(offset).mul(-0.5/sigma2).exp().div(2*Math.PI*sigma2);
        const white = mix(vec3(0.60,0.86,1.50), vec3(1), smoothstep(-0.26,0.62,entry.w));
        const tint = mix(white, vec3(1.60,0.82,0.41), smoothstep(0.62,1.6,entry.w));
        light.addAssign(tint.mul(psf, entry.z, 2));
      });
      const airMass = sight.y.max(0.02).reciprocal();
      light.mulAssign(airMass.sub(1).mul(-0.19).exp(), smoothstep(0.4,0.55,diameter).oneMinus());
    });
    return light;
  })();
}

export function nightSky(sight, direction, albedo, stars, clearNight) {
  const moon = lunarDisc(sight, direction, albedo);
  const sky = mix(color('#394963'),color('#101d34'),smoothstep(0.01,0.65,sight.y))
    .add(starLight(sight, stars, clearNight));
  const distance = sight.sub(direction).length();
  const halo = float(0.046).div(distance.mul(68).pow2().add(1));
  return mix(sky, moon.rgb, moon.a).add(halo.mul(vec3(0.67,0.82,1)));
}
