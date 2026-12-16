import { RenderPipeline } from 'three/webgpu';
import { Fn, float, ivec2, rtt, screenUV, vec2, vec3, vec4 } from 'three/tsl';

// AMD FidelityFX Super Resolution 1, adapted to Three.js TSL.
// The original copyright and license are in public/fsr-license.txt.

// The input fills the texture. Map output pixel centres into input texels.
// Use signed coordinates for the entire filter, including at the top edge.
function fsrPixel(input) {
  const size = input.size().xy;
  const last = ivec2(size).sub(ivec2(1));
  const position = screenUV.mul(size.toVec2()).sub(0.5).toVar();
  const origin = ivec2(position.floor()).toVar();
  const tap = (x, y) => input.load(origin.add(ivec2(x, y)).clamp(ivec2(0), last)).rgb.toVar();
  return { tap, fraction: position.fract() };
}

const fsrLuma = rgb => rgb.dot(vec3(0.5, 1, 0.5)).toVar();

export function fsrEasu(input) {
  return Fn(() => {
    const { tap, fraction } = fsrPixel(input);
    const p = fraction.toVar();
    //    b c
    //  e f g h
    //  i j k l
    //    n o
    const offsets = [[0,-1],[1,-1],[-1,0],[0,0],[1,0],[2,0],
      [-1,1],[0,1],[1,1],[2,1],[0,2],[1,2]];
    const colors = offsets.map(([x, y]) => tap(x, y));
    const [b,c,e,f,g,h,i,j,k,l,n,o] = colors.map(fsrLuma);
    const gradient = vec2(0).toVar(), edge = float(0).toVar();
    function accumulate(weight, top, left, center, right, bottom) {
      const lo = vec2(left, top), hi = vec2(right, bottom);
      const change = hi.sub(lo).toVar();
      const range = hi.sub(center).abs().max(lo.sub(center).abs());
      const strength = change.abs().div(range.max(1e-6)).saturate().toVar();
      gradient.addAssign(change.mul(weight));
      edge.addAssign(strength.dot(strength).mul(weight));
    }
    accumulate(p.x.oneMinus().mul(p.y.oneMinus()), b,e,f,g,j);
    accumulate(p.x.mul(p.y.oneMinus()), c,f,g,h,k);
    accumulate(p.x.oneMinus().mul(p.y), f,i,j,k,n);
    accumulate(p.x.mul(p.y), g,j,k,l,o);
    const norm = gradient.dot(gradient).toVar();
    const direction = norm.lessThan(1 / 32768).select(vec2(1, gradient.y),
      gradient.mul(norm.max(1e-12).inverseSqrt())).toVar();
    const amount = edge.mul(0.5).pow2().toVar();
    const stretch = direction.dot(direction).div(direction.x.abs().max(direction.y.abs()));
    const ellipse = vec2(stretch.sub(1).mul(amount).add(1), amount.mul(-0.5).add(1)).toVar();
    const lobe = amount.mul(-0.29).add(0.5).toVar();
    const cutoff = lobe.reciprocal().toVar();
    const perpendicular = vec2(direction.y.negate(), direction.x).toVar();
    const total = vec3(0).toVar(), weight = float(0).toVar();
    for (let s = 0; s < offsets.length; s++) {
      const delta = vec2(...offsets[s]).sub(p);
      const v = vec2(delta.dot(direction), delta.dot(perpendicular)).mul(ellipse).toVar();
      const radius2 = v.dot(v).min(cutoff).toVar();
      const base = radius2.mul(0.4).sub(1).pow2().mul(25 / 16).sub(9 / 16);
      const w = base.mul(lobe.mul(radius2).sub(1).pow2()).toVar();
      total.addAssign(colors[s].mul(w));
      weight.addAssign(w);
    }
    const low = colors[3].min(colors[4], colors[7], colors[8]);
    const high = colors[3].max(colors[4], colors[7], colors[8]);
    return vec4(total.div(weight.max(1e-6)).clamp(low, high), 1);
  })();
}

// RCAS with the optional noise limiter. Sharpness is in stops.
export function fsrRcas(input, sharpness = 0.5) {
  return Fn(() => {
    const size = ivec2(input.size().xy);
    const center = ivec2(screenUV.mul(size.toVec2())).toVar();
    const last = size.sub(ivec2(1));
    const tap = (x, y) => input.load(center.add(ivec2(x, y)).clamp(ivec2(0), last)).rgb.toVar();
    const b = tap(0,-1), d = tap(-1,0), e = tap(0,0), f = tap(1,0), h = tap(0,1);
    const low = b.min(d, f, h).toVar(), high = b.max(d, f, h).toVar();
    const hitMin = low.min(e).div(high.mul(4).max(1e-6));
    const hitMax = high.max(e).oneMinus().div(low.oneMinus().mul(4).max(1e-6));
    const limit = hitMin.min(hitMax).toVar();
    const ring = b.add(d, f, h).toVar();
    const [lb,ld,le,lf,lh] = [b,d,e,f,h].map(fsrLuma);
    const range = lb.max(ld, le, lf, lh).sub(lb.min(ld, le, lf, lh));
    const noise = lb.add(ld, lf, lh).mul(0.25).sub(le).abs().div(range.max(1e-6)).saturate();
    const lobe = limit.r.min(limit.g, limit.b).clamp(0, 3 / 16)
      .mul(-(2 ** -sharpness), noise.mul(-0.5).add(1)).toVar();
    return vec4(e.add(ring.mul(lobe)).div(lobe.mul(4).add(1)).saturate(), 1);
  })();
}

export function spatialFinish(renderer, scene) {
  // Apply the same film response, tone map and transfer function exactly once.
  // Both filters operate on display values, as does the frame interpolator.
  const display = rtt(scene.renderOutput(renderer.toneMapping, renderer.outputColorSpace).saturate(),
    null, null, { depthBuffer: false });
  const enlarged = rtt(fsrEasu(display), null, null, { depthBuffer: false });
  const output = new RenderPipeline(renderer, fsrRcas(enlarged));
  output.outputColorTransform = false;
  return { render(scale) { display.setResolutionScale(scale); output.render(); } };
}
