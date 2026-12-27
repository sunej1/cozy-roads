import { solarOffset } from './solar-disc.js';
import { GreaterEqualCompare } from 'three/webgpu';
import { Fn, If, Loop, float, int, texture, vec2 } from 'three/tsl';

// Directional sun. At a distance d from the receiver the solar disc
// spans a radius d * tan(0.266 degrees) on the orthographic shadow map.
export function canopyVisibility(visibilityAt, phase = float(-1), vehicle = false, maxDistance = null) {
  const pairs = 12;
  const light = float(0).toVar();
  const count = phase.lessThan(0).select(int(pairs), int(vehicle ? 4 : 2));
  Loop({ start: int(0), end: count, type: 'int' }, ({ i }) => {
    // Thin branch shadows break into separate dots on glossy paint
    // with two pairs. Indices 1, 5, 7 and 11 cover the solar disc in
    // opposing pairs with the same radii as the stationary filter.
    const moving = vehicle ? float(i).mul(3).add(1, float(i.mod(2))) : float(i).mul(6).add(phase);
    const index = phase.lessThan(0).select(float(i), moving);
    const angle = index.mul(Math.PI * 0.61803398875);
    const radius = solarOffset(index.add(0.5).div(pairs));
    const offset = vec2(angle.cos(), angle.sin()).mul(radius).toVar();
    // Stratify interval boundaries so moving a leaf through a nominal
    // boundary does not switch the entire disc to another radius at once.
    const scale = index.mul(0.41421356237).add(0.5).fract().mul(0.5).add(0.75).toVar();
    for (const sign of [-1, 1]) {
      const blocked = float(0).toVar();
      // The padded tile bounds every tap along the light axis. Beyond
      // the last possible caster, a comparison always returns one. Stop
      // there, retaining the near comparison at the original midpoint.
      // This builds a fixed branch tree in the shader, with no GPU recursion.
      const boundaries = [0, 4, 10, 19, 34, 58, Infinity];
      const interval = i => {
        const near = boundaries[i], far = boundaries[i + 1];
        const mid = Number.isFinite(far) ? (near + far) / 2 : 76;
        const uv = offset.mul(sign * mid, scale).toVar();
        const inside = visibilityAt(uv, scale.mul(near)).toVar();
        const finish = () => { blocked.addAssign(inside.oneMinus()); };
        if (!Number.isFinite(far)) return finish();
        const end = scale.mul(far);
        const more = () => {
          blocked.addAssign(visibilityAt(uv, end).sub(inside));
          interval(i + 1);
        };
        if (maxDistance) If(maxDistance.greaterThanEqual(end), more).Else(finish);
        else more();
      };
      interval(0);
      light.addAssign(blocked.clamp(0, 1).oneMinus());
    }
  });
  return light.div(float(count).mul(2));
}

export const canopyShadowFilter = (phase, occupied, nearest = null) => Fn(({ depthTexture, shadowCoord, shadow }, builder) => {
  const camera = shadow.camera;
  const inverse = vec2(1 / (camera.right - camera.left), 1 / (camera.top - camera.bottom));
  const towardLight = (depthTexture.compareFunction === GreaterEqualCompare ? 1 : -1) / (camera.far - camera.near);
  // The occupancy and nearest depth include the entire solar disc.
  const tile = shadowCoord.xy.mul(32).clamp(0, 31).toUVec2().toVar();
  const light = float(1).toVar();
  If(occupied.element(tile.y).shiftRight(tile.x).bitAnd(1).notEqual(0), () => {
    const filter = limit => light.assign(canopyVisibility((offset, distance) => {
      const uv = shadowCoord.xy.add(offset.mul(inverse));
      return texture(depthTexture, uv).compare(shadowCoord.z.add(distance.mul(towardLight)));
    }, phase, !!builder.material.userData.vehicle, limit));
    if (nearest) {
      // Orthographic depth is linear. Use the same biased coordinate as
      // the hardware comparison, converted to metres from the light.
      const z = towardLight > 0 ? shadowCoord.z.oneMinus() : shadowCoord.z;
      const depth = z.mul(camera.far - camera.near).add(camera.near);
      const limit = depth.sub(nearest.element(tile.y.mul(32).add(tile.x))).toVar();
      If(limit.greaterThanEqual(0), () => { filter(limit); });
    } else filter(null);
  });
  return light;
});
