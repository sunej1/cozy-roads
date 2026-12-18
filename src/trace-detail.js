import { Break, If, Loop, float, getScreenPosition, getViewPosition, smoothstep, vec4 } from 'three/tsl';
import { traceFunction } from './trace-function.js';

// Only test fine geometry absent from the static acceleration structures.
// The signed material marker follows the same cutout, gust and wheel tracks
// that produced this frame. Use a thin depth interval, never an infinite wall.
export function detailQuery(base, pigment, depth, projection, inverse, viewToWorld) {
  return traceFunction(([point, direction, phase]) => {
    const hit = vec4(0).toVar();
    If(point.z.greaterThan(-27), () => {
      const dir = viewToWorld.transpose().mul(vec4(direction, 0)).xyz.toVar();
      const size = pigment.size().xy.toVec2().toVar();
      const initial = getScreenPosition(point, projection).mul(size).toVar();
      const pixel = point.z.negate().div(size.y).toVar();
      const coverage = smoothstep(16, 27, point.z.negate()).oneMinus();
      Loop(20, ({ i }) => {
        const t = float(i).add(phase).div(20).toVar();
        const distance = t.pow2().mul(1.28).add(pixel.mul(1.4), 0.003).toVar();
        const probe = point.add(dir.mul(distance)).toVar();
        If(probe.z.greaterThan(-0.25), () => { Break(); });
        const uv = getScreenPosition(probe, projection).toVar();
        const margin = uv.min(uv.oneMinus());
        If(margin.x.min(margin.y).lessThanEqual(0), () => { Break(); });
        const sample = uv.mul(size).toIVec2().toVar();
        // The depth buffer is one channel. Reject empty space and
        // unrelated surfaces before fetching the wider material record.
        const centre = sample.toVec2().add(0.5);
        const z = getViewPosition(centre.div(size), depth.load(sample).x, inverse).z;
        const gap = z.sub(probe.z).toVar();
        const width = pixel.mul(1.7).add(0.012, t.mul(0.041));
        const delta = initial.sub(centre);
        If(delta.dot(delta).greaterThan(1.1).and(gap.greaterThan(0)).and(gap.lessThan(width)), () => {
          If(pigment.load(sample).w.lessThan(0), () => {
            const opacity = coverage.mul(smoothstep(0.74, 1.28, distance).oneMinus(),
              smoothstep(0.55, 1, gap.div(width)).oneMinus());
            hit.assign(vec4(base.load(sample).rgb, opacity));
            Break();
          });
        });
      });
    });
    return hit;
  }, { point: 'vec3', direction: 'vec3', phase: 'float', return: 'vec4' });
}
