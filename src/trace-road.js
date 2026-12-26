import { linear, pixel, samples } from './trace-sampling.js';
import { Color } from 'three/webgpu';
import { LANE_CENTER, ROAD_EDGE, smooth } from './route.js';

// The raster paint floats above the road to prevent depth fighting. Put
// it just above the tracing surface so it can't cast a kerb-like shadow.
export const ROAD_LIFT = 0.03;
export const PAINT_LIFT = 0.069;
const edgeSnow = new Color('#c2cbd0');

// Streamed road geometry and decoded asphalt images are immutable.
// Cache pigments only for triangles that have entered the local volume.
// Each lighting update still computes fresh positions and illumination.
const pigments = new WeakMap();
function sameImage(a, b) {
  return a.data === b.data && a.width === b.width && a.height === b.height;
}

function roadPigments(geometry, pavement, rough, winter, rain) {
  let cache = pigments.get(geometry);
  if (!cache || !sameImage(cache.pavement, pavement) || !sameImage(cache.rough, rough) ||
      cache.winter !== winter || cache.rain !== rain) {
    const rgb = new Float64Array(geometry.index.count).fill(NaN);
    cache = { pavement, rough, winter, rain, rgb };
    pigments.set(geometry, cache);
  }
  return cache.rgb;
}

// Integrate the material over the same ribbon triangles rendered by the
// road shader. One centre sample aliases the aggregate into bright wedges.
export function traceRoad(...args) {
  for (const _ of traceRoadSteps(...args)) { /* synchronous bake */ }
}

// Paint is sampled relative to the lighting origin. A change of origin
// can move a sample across a texel boundary, so only reuse vertex colours
// within this triangle. Keep the same order of operations as the road.
function paint(result, color, j, k, l, pavement, origin, a, b, c) {
  const r0 = color.getX(j), r1 = color.getX(k), r2 = color.getX(l);
  const g0 = color.getY(j), g1 = color.getY(k), g2 = color.getY(l);
  const b0 = color.getZ(j), b1 = color.getZ(k), b2 = color.getZ(l);
  let red = 0, green = 0, blue = 0;
  for (let i = 0; i < samples.length; i++) {
    const weights = samples[i];
    const u = weights[0], v = weights[1], w = weights[2];
    const x = a.x*u + b.x*v + c.x*w + origin.x;
    const z = a.z*u + b.z*v + c.z*w + origin.z;
    const p = pixel(pavement, x/5.8, z/5.8);
    const wear = 0.51 + 0.45*smooth(0.017,0.085,linear[pavement.data[p]]);
    red += (u*r0 + v*r1 + w*r2) * wear;
    green += (u*g0 + v*g1 + w*g2) * wear;
    blue += (u*b0 + v*b1 + w*b2) * wear;
  }
  return result.setRGB(red, green, blue).multiplyScalar(1/samples.length);
}

export function* traceRoadSteps(mesh, pavement, rough, winter, rain, origin, a, b, c, emit) {
  const { index, attributes } = mesh.geometry;
  const { position, color, roadOffset, roadWear } = attributes;
  const marking = !roadWear;
  // The narrow painted strips can land on exact texel boundaries.
  // Preserve their original sampling after a change of origin.
  const rgb = marking ? null : roadPigments(mesh.geometry, pavement, rough, winter, rain);
  const lift = marking ? ROAD_LIFT + 0.003 - PAINT_LIFT : 0;
  const result = new Color(), sample = new Color();
  for (let i = 0; i < index.count; i += 3) {
    if (i % 192 === 0) yield;
    const j = index.getX(i), k = index.getX(i+1), l = index.getX(i+2);
    a.fromBufferAttribute(position, j).sub(origin);
    b.fromBufferAttribute(position, k).sub(origin);
    c.fromBufferAttribute(position, l).sub(origin);
    if (Math.min(a.z,b.z,c.z) > 64 || Math.max(a.z,b.z,c.z) < -64 ||
        Math.min(a.x,b.x,c.x) > 64 || Math.max(a.x,b.x,c.x) < -64) continue;
    a.y += lift; b.y += lift; c.y += lift;
    if (marking) {
      emit(paint(result, color, j, k, l, pavement, origin, a, b, c));
      continue;
    }
    if (!Number.isNaN(rgb[i])) {
      emit(result.fromArray(rgb, i));
      continue;
    }
    result.setRGB(0,0,0);
    for (const [u,v,w] of samples) {
      const at = (attr, channel) => u*attr.getComponent(j,channel) + v*attr.getComponent(k,channel) + w*attr.getComponent(l,channel);
      const x = at(position,0);
      const z = at(position,2);
      const p = pixel(pavement, x/5.8, -z/5.8);
      const red = linear[pavement.data[p]];
      sample.setRGB(at(color,0), at(color,1), at(color,2));
      const green = linear[pavement.data[p+1]], blue = linear[pavement.data[p+2]];
      const grey = (red*0.2126 + green*0.7152 + blue*0.0722)*0.79;
      const xRoad = at(roadOffset,0), polish = at(roadWear,1);
      const wheel = Math.abs(Math.abs(Math.abs(xRoad-at(roadWear,0))-LANE_CENTER)-0.81);
      const track = polish * (1-smooth(0.10,0.46+0.29*polish,wheel));
      const edge = smooth(2.1,ROAD_EDGE,Math.abs(xRoad));
      const kink = Math.abs((xRoad*1.24 + z*0.023) - Math.floor(xRoad*1.24 + z*0.023) - 0.5)*0.31;
      const grain = rough.data[pixel(rough,x/5.8,-z/5.8)+1]/255;
      const seam = at(roadWear,2) + kink + (grain-0.87)*0.36;
      const seal = Math.abs(seam) < at(roadWear,3) ? 0.42 : 1;
      sample.r *= grey + 0.21*red;
      sample.g *= grey + 0.21*green;
      sample.b *= grey + 0.21*blue;
      sample.multiplyScalar(1.53 * (1-0.48*track) * seal);
      if (winter) {
        const frost = rough.data[pixel(rough,x/3.5,z/3.5)]/255;
        sample.lerp(edgeSnow, 0.58 * edge**4 * smooth(0.42,0.68,frost));
      } else if (rain) {
        const pools = rough.data[pixel(rough,x/17,z/17)+1]/255;
        const wet = Math.min(1,0.24 + 0.43*edge + 0.52*smooth(0.28,0.69,pools));
        sample.multiplyScalar(1-0.55*rain*wet);
      }
      result.add(sample);
    }
    result.multiplyScalar(1/samples.length);
    result.toArray(rgb, i);
    emit(result);
  }
}
