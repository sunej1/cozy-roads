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
export function stabilizeInput(display, motion, previous, ready, ringWeight = 0.10, coverage = null, sampleOffset = null) {
  return Fn(() => {
    // Here the source and destination have identical dimensions. Sampling
    // at the pixel centre avoids a one-texel shift if a rounded UV lands
    // just below an integer after conversion back to texel coordinates.
    const tap = (x, y) => display.sample(screenUV).level(0).offset(ivec2(x, y)).rgb.toVar();
    const center = tap(0, 0);
    const a = tap(-1, 0), b = tap(0, 1), c = tap(0, -1), d = tap(1, 0);
    const ring = a.add(b, c, d).mul(0.25).toVar();
    const mean = center.add(ring.mul(4)).mul(0.2).toVar();
    const sigma = center.pow2().add(a.pow2(), b.pow2(), c.pow2(), d.pow2())
      .mul(0.2).sub(mean.pow2()).max(0).sqrt().toVar();
    const v = motion.sample(screenUV).toVar();
    const uv = screenUV.sub(v.xy.mul(vec2(0.5, -0.5))).toVar();
    const old = previous.sample(uv).rgb.toVar();
    // A jittered leaf or wire can alternate between sky and foreground.
    // Allow more of the local colour range to survive when the edge barely
    // moves. Narrow it again before a pan can drag the old silhouette along.
    const edge = sampleOffset ? smoothstep(0.035, 0.14, sigma.x.max(sigma.y, sigma.z)).toVar() : float(0);
    const travel = v.xy.mul(display.size().xy.toVec2(), 0.5);
    const still = smoothstep(0.25, 9, travel.dot(travel)).oneMinus().mul(edge).toVar();
    const range = sigma.mul(still.mul(0.85).add(0.95)).add(0.002);
    const clipped = old.clamp(mean.sub(range), mean.add(range)).toVar();
    const delta = old.sub(clipped).abs();
    const trust = smoothstep(0.02, 0.28, delta.x.max(delta.y, delta.z)).oneMinus()
      .mul(ready, edge.mul(0.05).add(still.mul(0.12), 0.73));
    const inside = uv.greaterThanEqual(0).all().and(uv.lessThanEqual(1).all());
    const weight = inside.and(v.w.equal(0)).select(trust, 0);
    // The reduced input uses a negative ring weight to restore local
    // contrast. Keep the current sample in display range before blending
    // so a bright edge cannot write a negative value into history.
    // Restore nearby ground texture before blending history. Cap the
    // correction at about six display levels to limit isolated flecks.
    const adjustment = coverage ? center.sub(ring).mul(0.36).clamp(-0.025, 0.025).mul(coverage) : 0;
    let current = mix(center, ring, ringWeight).add(adjustment).saturate();
    if (sampleOffset) {
      // setViewOffset moves the ray right/down for positive X/Y. Reconstruct
      // the unjittered centre from the opposite taps, in input texels.
      const { x, y } = sampleOffset;
      const horizontal = x.greaterThan(0).select(a, d);
      const vertical = y.greaterThan(0).select(c, b);
      const aligned = center.add(horizontal.sub(center).mul(x.abs()), vertical.sub(center).mul(y.abs()));
      current = mix(current, aligned, edge);
    }
    return vec4(mix(current, clipped, weight), 1);
  })();
}

export function spatialFinish(renderer, scene, motion = null, coverage = null, sampleOffset = null) {
  // Apply the same film response, tone map and transfer function exactly once.
  // Both filters operate on display values, as does the frame interpolator.
  const display = rtt(scene.renderOutput(renderer.toneMapping, renderer.outputColorSpace).saturate(),
    null, null, { depthBuffer: false });
  let history = motion && new RenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false });
  const previous = history && uniformTexture(history.texture);
  const ready = uniform(0), ringWeight = uniform(0.10);
  let outputWidth, outputHeight;
  const input = history
    ? rtt(stabilizeInput(display, motion, previous, ready, ringWeight, coverage, sampleOffset), null, null, { depthBuffer: false })
    : display;
  if (history) input.mergeable = false;
  const enlarged = rtt(fsrEasu(input), null, null, { depthBuffer: false });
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
