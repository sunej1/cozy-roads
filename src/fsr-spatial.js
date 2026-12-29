import { trackSurface } from './temporal-resolve.js';
import { HalfFloatType, RenderPipeline, RenderTarget } from 'three/webgpu';
import { Fn, float, ivec2, mix, rtt, screenUV, smoothstep, uniformTexture, uniform, vec2, vec3, vec4 } from 'three/tsl';

// AMD FidelityFX Super Resolution 1, adapted to Three.js TSL.
// The original copyright and license are in public/fsr-license.txt.

// The input fills the texture. Map output pixel centres into input texels.
// Use signed coordinates for the entire filter, including at the top edge.
function fsrPixel(input) {
  const size = input.size().xy;
  const position = screenUV.mul(size.toVec2()).sub(0.5).toVar();
  // Keep the signed origin until the sampler applies each texel offset.
  // The input targets clamp to the edge, including the outer half texel.
  const uv = position.floor().add(0.5).div(size.toVec2()).toVar();
  const tap = (x, y) => input.sample(uv).level(0).offset(ivec2(x, y)).rgb.toVar();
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
    // Project the two unit steps into the ellipse once. Moving by a
    // texel adds the same vector at every point in the filter.
    const xStep = vec2(direction.x, direction.y.negate()).mul(ellipse).toVar();
    const yStep = direction.yx.mul(ellipse).toVar();
    const fProjected = xStep.mul(p.x).add(yStep.mul(p.y)).negate().toVar();
    const gProjected = fProjected.add(xStep).toVar();
    const [qf, qg, qj, qk] = [fProjected, gProjected, fProjected.add(yStep).toVar(),
      gProjected.add(yStep).toVar()].map(v => v.dot(v).toVar());
    // The squared radius is quadratic along each axis. Extend the
    // central four distances before clamping, using the second difference.
    const xx = xStep.dot(xStep).mul(2).toVar(), yy = yStep.dot(yStep).mul(2).toVar();
    const extend = (a, b, step) => a.mul(2).sub(b).add(step);
    const radii = [extend(qf, qj, yy), extend(qg, qk, yy),
      extend(qf, qg, xx), qf, qg, extend(qg, qf, xx),
      extend(qj, qk, xx), qj, qk, extend(qk, qj, xx),
      extend(qj, qf, yy), extend(qk, qg, yy)];
    const total = vec3(0).toVar(), weight = float(0).toVar();
    for (let s = 0; s < offsets.length; s++) {
      // Expand the EASU base polynomial and clamp the window directly.
      // Past 1/lobe the weight is zero regardless of the base.
      const radius2 = radii[s].toVar();
      const base = radius2.mul(0.25).sub(1.25).mul(radius2).add(1);
      const w = base.mul(lobe.mul(radius2).oneMinus().saturate().pow2()).toVar();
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
    // The enlarged image and output match one-to-one. Sample at each
    // pixel centre and let the clamp-to-edge sampler handle the border.
    const tap = (x, y) => input.sample(screenUV).level(0).offset(ivec2(x, y)).rgb.toVar();
    const b = tap(0, -1), d = tap(-1, 0), e = tap(0, 0), f = tap(1, 0), h = tap(0, 1);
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

// Optional temporal AA at input resolution, before the two spatial FSR filters.
// Clamp reprojected colour to the current neighbourhood and reject large
// differences at newly visible edges. Streaks have no reliable velocity.
export function stabilizeInput(display, motion, previous, ready, ringWeight = 0.10, coverage = null) {
  return Fn(() => {
    // Here the source and destination have identical dimensions. Sampling
    // at the pixel centre avoids a one-texel shift if a rounded UV lands
    // just below an integer after conversion back to texel coordinates.
    const tap = (x, y) => display.sample(screenUV).level(0).offset(ivec2(x, y)).toVar();
    const middle = tap(0, 0), center = middle.rgb;
    const taps = [tap(-1, 0), tap(0, 1), tap(0, -1), tap(1, 0)];
    const [a, b, c, d] = taps.map(pixel => pixel.rgb);
    // A gap in the needles can expose a whole sky pixel in one frame.
    // Exchange equal and opposite amounts across each fir boundary.
    // This also covers the sky side where firEdgeLight has no alpha.
    const fir = middle.a.lessThan(-0.5);
    const exchange = vec3(0).toVar();
    for (const pixel of taps) {
      const border = pixel.a.lessThan(-0.5).notEqual(fir);
      const jump = pixel.rgb.sub(center);
      const amount = smoothstep(0.10, 0.42, jump.g.abs()).mul(0.15);
      exchange.addAssign(border.select(jump.mul(amount), vec3(0)));
    }
    const ring = a.add(b, c, d).mul(0.25).toVar();
    const mean = center.add(ring.mul(4)).mul(0.2).toVar();
    const sigma = center.pow2().add(a.pow2(), b.pow2(), c.pow2(), d.pow2())
      .mul(0.2).sub(mean.pow2()).max(0).sqrt().toVar();
    const v = motion.sample(screenUV).toVar();
    const uv = screenUV.sub(v.xy.mul(vec2(0.5, -0.5))).toVar();
    const old = previous.sample(uv).toVar();
    const edge = smoothstep(0.10, 0.16, sigma.x.max(sigma.y, sigma.z)).toVar();
    const travel = v.xy.mul(display.size().xy.toVec2(), 0.5).toVar();
    const speed2 = travel.dot(travel);
    const still = smoothstep(0.25, 9, speed2).oneMinus().mul(edge);
    const inside = uv.greaterThanEqual(0).all().and(uv.lessThanEqual(1).all());
    const valid = inside.and(v.w.equal(0)).select(ready, 0);
    const track = trackSurface(v, travel, old.a);
    const coherent = track.confidence.mul(smoothstep(1, 100, speed2).oneMinus()).toVar();
    const keep = still.max(coherent.mul(edge));
    const range = sigma.mul(keep.mul(0.85).add(0.95)).add(0.002);
    const bounded = old.rgb.clamp(mean.sub(range), mean.add(range));
    const clipped = mix(bounded, old.rgb, coherent).toVar();
    const delta = old.rgb.sub(clipped).abs();
    const weight = smoothstep(0.02, 0.28, delta.x.max(delta.y, delta.z)).oneMinus()
      .mul(valid, edge.mul(0.05).add(keep.mul(0.12), 0.73));
    // The reduced input uses a negative ring weight to restore local
    // contrast. Keep the current sample in display range before blending
    // so a bright edge cannot write a negative value into history.
    // Restore nearby ground texture before blending history. Cap the
    // correction at about six display levels to limit isolated flecks.
    const adjustment = coverage ? center.sub(ring).mul(0.36).clamp(-0.025, 0.025).mul(coverage) : 0;
    const detail = mix(center, ring, ringWeight).add(adjustment).saturate();
    const current = mix(detail, center, edge).add(exchange).saturate();
    return vec4(mix(current, clipped, weight), track.speed);
  })();
}

export function spatialFinish(renderer, scene, motion = null, coverage = null, native = false, firMask = null) {
  // Apply the same film response, tone map and transfer function exactly once.
  // Both filters operate on display values, as does the frame interpolator.
  // renderOutput premultiplies RGB. Attach the signed fir mask only
  // after the conversion, so it can never scale the scene's brightness.
  const outputColor = scene.renderOutput(renderer.toneMapping, renderer.outputColorSpace).saturate();
  const display = rtt(firMask ? vec4(outputColor.rgb, firMask) : outputColor, null, null, { depthBuffer: false });
  let history = motion && new RenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false });
  const previous = history && uniformTexture(history.texture);
  const ready = uniform(0), ringWeight = uniform(0.10);
  let outputWidth, outputHeight;
  const input = history
    ? rtt(stabilizeInput(display, motion, previous, ready, ringWeight, coverage), null, null, { depthBuffer: false })
    : display;
  if (history) input.mergeable = false;
  // Native samples already land on display pixels. Skip the resize pass.
  const enlarged = native ? input : rtt(fsrEasu(input), null, null, { depthBuffer: false });
  const output = new RenderPipeline(renderer, fsrRcas(enlarged, history ? 0.05 : 0.5));
  output.outputColorTransform = false;
  return {
    render(scale, continuous, reduced = false) {
      display.setResolutionScale(scale);
      if (history) {
        // Reprojection uses normalized UVs. Keep the last input intact
        // across scale changes. The alternate target resizes on its draw.
        const { width, height } = renderer.domElement;
        ready.value = Number(continuous && width === outputWidth && height === outputHeight);
        outputWidth = width;
        outputHeight = height;
        if (!ready.value) history.setSize(Math.floor(width * scale), Math.floor(height * scale));
        // A larger scene texel softens fine detail. Reuse the four
        // neighbours already read for history rejection.
        ringWeight.value = reduced ? -0.08 : 0.10;
        previous.value = history.texture;
        input.setResolutionScale(scale);
      }
      output.render();
      // Both inputs have the same half-float layout. Reuse the old target
      // only after the upscaler has finished sampling this frame.
      if (history) [history, input.renderTarget] = [input.renderTarget, history];
    },
  };
}
