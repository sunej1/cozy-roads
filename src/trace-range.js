import { mix, smoothstep, vec3 } from 'three/tsl';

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
    // Protect the nearest 14 m during a reversal, but only where the
    // current bake reaches. A water recovery can put the camera near
    // its edge. Clamping after advance would reveal the missing strip
    // all at once on upload instead of at the usual transition speed.
    const guard = 14 + fadeWidth;
    const start = Math.max(center[axis] - TRACE_RADIUS, eye[axis] - guard);
    const end = Math.min(center[axis] + TRACE_RADIUS, eye[axis] + guard);
    lo[axis] = advance(lo[axis], Math.min(near, start));
    hi[axis] = advance(hi[axis], Math.max(far, end));
  }
}

// Surface waves and mirror projection need no local geometry. Give
// them the same transition width, measured along the viewing direction.
export function viewCoverage(depth, lead) {
  return smoothstep(TRACE_RADIUS + lead - fadeWidth, TRACE_RADIUS + lead, depth).oneMinus();
}

// A mirror ray can reach a new tree while its origin stays in the middle
// of the volume. Blend the two neighbouring grid positions at the hit.
// Moving the centre by one cell changes the hit coordinate and the inset
// by opposite amounts, so overlapping scenery keeps the same weight.
export function reflectionCoverage(local, landscape, spacing) {
  const { traceCenter, traceMin, traceMax, traceMotion } = landscape;
  const face = (position, extent) => {
    const cells = vec3(TRACE_RADIUS).sub(extent).max(0).div(spacing).toVar();
    const coordinate = position.add(cells.floor().mul(spacing)).toVar();
    // Keep the last two metres soft at the physical 64 m clip plane.
    const clipped = p => smoothstep(TRACE_RADIUS, 64, p);
    return mix(clipped(coordinate), clipped(coordinate.add(spacing)), smoothstep(0, 1, cells.fract()));
  };
  const low = face(local.negate(), traceCenter.sub(traceMin));
  const high = face(local, traceMax.sub(traceCenter));
  const fade = low.max(high).toVar();
  return fade.x.max(fade.y, fade.z).mul(traceMotion).oneMinus();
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
