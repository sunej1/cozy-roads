import { solarOffset } from './solar-disc.js';
import { GreaterEqualCompare } from 'three/webgpu';
import { Fn, Loop, float, int, texture, vec2 } from 'three/tsl';

// Directional sun. At a distance d from the receiver the solar disc
// spans a radius d * tan(0.266 degrees) on the orthographic shadow map.
export function canopyVisibility(visibilityAt, phase = float(-1)) {
  const pairs = 12;
  const light = float(0).toVar();
  const count = phase.lessThan(0).select(int(pairs), int(2));
  Loop({ start: int(0), end: count, type: 'int' }, ({ i }) => {
    const index = phase.lessThan(0).select(float(i), float(i).mul(6).add(phase));
    const angle = index.mul(Math.PI * 0.61803398875);
    const radius = solarOffset(index.add(0.5).div(pairs));
    const offset = vec2(angle.cos(), angle.sin()).mul(radius).toVar();
    // Stratify interval boundaries so moving a leaf through a nominal
    // boundary does not switch the entire disc to another radius at once.
    const scale = index.mul(0.41421356237).add(0.5).fract().mul(0.5).add(0.75).toVar();
    for (const sign of [-1, 1]) {
      const blocked = float(0).toVar();
      let near = 0;
      for (const far of [4, 10, 19, 34, 58, Infinity]) {
        // Two hardware depth comparisons at the same coordinates isolate
        // first blockers inside this interval. Nearby branches can stay
        // sharp beside a broad, distant penumbra in the same footprint.
        const mid = Number.isFinite(far) ? (near + far) / 2 : 76;
        const uv = offset.mul(sign * mid, scale).toVar();
        const outside = Number.isFinite(far) ? visibilityAt(uv, scale.mul(far)) : float(1);
        blocked.addAssign(outside.sub(visibilityAt(uv, scale.mul(near))));
        near = far;
      }
      light.addAssign(blocked.clamp(0, 1).oneMinus());
    }
  });
  return light.div(float(count).mul(2));
}

export const canopyShadowFilter = phase => Fn(({ depthTexture, shadowCoord, shadow }) => {
  const camera = shadow.camera;
  const inverse = vec2(1 / (camera.right - camera.left), 1 / (camera.top - camera.bottom));
  const towardLight = (depthTexture.compareFunction === GreaterEqualCompare ? 1 : -1) / (camera.far - camera.near);
  return canopyVisibility((offset, distance) => {
    const uv = shadowCoord.xy.add(offset.mul(inverse));
    return texture(depthTexture, uv).compare(shadowCoord.z.add(distance.mul(towardLight)));
  }, phase);
});
