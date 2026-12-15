import { Fn, mix, texture, vec2 } from 'three/tsl';

// Keep chassis, rail and post edges fixed in light space as the camera moves.
// A [1, 2, 1] tent interpolated between texels has weights [1-f, 2-f, 1+f, f].
// Fold each adjacent pair into one hardware bilinear depth comparison per axis.
export const solidShadowFilter = Fn(({ depthTexture, shadowCoord, shadow }) => {
  const size = vec2(shadow.mapSize.x, shadow.mapSize.y);
  const p = shadowCoord.xy.mul(size).sub(0.5).toVar();
  const f = p.fract().toVar();
  const base = p.floor().add(0.5).toVar();
  const right = f.mul(2).add(1).toVar();
  const left = vec2(4).sub(right);
  const lo = base.sub(f.oneMinus().div(left)).div(size).toVar();
  const hi = base.add(1).add(f.div(right)).div(size).toVar();
  const weight = right.mul(0.25);
  const sample = (x, y) => texture(depthTexture, vec2(x, y)).compare(shadowCoord.z);
  return mix(
    mix(sample(lo.x, lo.y), sample(hi.x, lo.y), weight.x),
    mix(sample(lo.x, hi.y), sample(hi.x, hi.y), weight.x),
    weight.y,
  );
});
