import { smoothstep } from 'three/tsl';

const axes = ['x', 'y', 'z'];
export const TRACE_RADIUS = 62;
const fadeWidth = 24;

// Before a cache swap, fade the side that the forecast will lose.
// After the swap, reveal the newly available side at the same speed.
// The rendered field always stays inside the data currently on the GPU.
export function followTraceBounds(lo, hi, center, forecast, eye, dt, moving) {
  let distance2 = 0;
  for (const axis of axes) distance2 += ((lo[axis] + hi[axis]) * 0.5 - center[axis]) ** 2;
  if (!moving || !Number.isFinite(dt) || distance2 > 96 ** 2) {
    lo.copy(center).addScalar(-TRACE_RADIUS);
    hi.copy(center).addScalar(TRACE_RADIUS);
    return;
  }
  if (dt <= 0) return;

  // A 16 m cell transition takes about 0.21 s. Bound the effect of stalls.
  const step = 75 * Math.min(0.05, dt);
  const advance = (from, to) => Math.max(from - step, Math.min(from + step, to));
  for (const axis of axes) {
    const near = Math.max(center[axis], forecast[axis]) - TRACE_RADIUS;
    const far = Math.min(center[axis], forecast[axis]) + TRACE_RADIUS;
    // Preserve the nearest 14 m, plus the fade width, even during a
    // sudden reversal or a very early forecast.
    lo[axis] = Math.min(advance(lo[axis], near), eye[axis] - (14 + fadeWidth));
    hi[axis] = Math.max(advance(hi[axis], far), eye[axis] + (14 + fadeWidth));
  }
}

// Surface waves and mirror projection need no local geometry. Give
// them the same transition width, measured along the viewing direction.
export function viewCoverage(depth, lead) {
  return smoothstep(TRACE_RADIUS + lead - fadeWidth, TRACE_RADIUS + lead, depth).oneMinus();
}

// Use the same factor when removing the probe and adding its replacement.
// Taking the smaller weight avoids attenuating a distant crown twice.
export function traceCoverage(local, landscape) {
  const extent = local.abs();
  const edge = smoothstep(44, TRACE_RADIUS, extent.x.max(extent.y, extent.z)).oneMinus();
  if (!landscape.traceMin) return edge;
  const point = local.add(landscape.traceCenter);
  const margin = point.sub(landscape.traceMin).min(landscape.traceMax.sub(point));
  return edge.min(smoothstep(0, fadeWidth, margin.x.min(margin.y, margin.z)));
}
