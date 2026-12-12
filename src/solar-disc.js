import { Fn, If, Loop, float, vec3 } from 'three/tsl';

// Radians at the mean Earth-Sun distance. The same angle sets shadow
// penumbrae, glossy highlights and the apparent radius on the sky.
export const SOLAR_RADIUS = 0.00465;

// Hestroffer & Magnan (1998), visible-continuum fit I(mu)/I(1) = mu^alpha.
// mu is the cosine of the local surface normal on the photosphere.
const alpha = [0.62,0.54,0.46].map(wavelength => 0.292/wavelength - 0.023);

// Invert the integrated radial power, using green as a luminance proxy.
// A constant surface brightness would give the usual sqrt(u) disc.
export function solarOffset(u) {
  return u.oneMinus().max(0).pow(1/(1+alpha[1]/2)).oneMinus().sqrt().mul(SOLAR_RADIUS);
}

// SkyMesh supplies atmospheric attenuation and the central intensity.
// Its built-in disc spans about twice the radius used by the rays. Limit
// emission to the actual solar limb and integrate its footprint on the sensor.
export const solarProfile = Fn(([sight, sun]) => {
  const p = sight.sub(sun).div(SOLAR_RADIUS).toVar();
  const dx = p.dFdx().toVar(), dy = p.dFdy().toVar();
  const width = dx.length().add(dy.length()).mul(0.5);
  const result = vec3(0).toVar();
  If(p.length().lessThan(width.add(1)), () => {
    const exponent = vec3(...alpha).mul(0.5);
    Loop(64, ({ i }) => {
      const x = float(i.mod(8)).sub(3.5).div(8);
      const y = float(i.div(8)).sub(3.5).div(8);
      const d = p.add(dx.mul(x),dy.mul(y)).toVar();
      const mu2 = d.dot(d).oneMinus().max(0);
      result.addAssign(vec3(mu2).pow(exponent));
    });
  });
  return result.div(64);
});
