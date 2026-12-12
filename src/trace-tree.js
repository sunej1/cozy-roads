import { BufferGeometry, Color, Float32BufferAttribute, SRGBColorSpace, Vector3 } from 'three/webgpu';

// The raster trees use cutout leaf cards. A solid triangle for each card would close
// every gap. Estimate opacity and its first spatial moment on the source atlas, then
// fit a smaller triangle that preserves both area and the centre of the visible spray.
export function fitLeafTriangle(a, b, c, alphaAt) {
  let coverage = 0, u = 0, v = 0;
  const steps = 6;
  for (let y = 0; y < steps; y++) {
    for (let x = 0; x < steps; x++) {
      // Fold a regular grid onto a triangle, separating the two sample sets.
      let s = (x + 1/3) / steps, t = (y + 1/3) / steps;
      if (s + t > 1) { s = 1 - s; t = 1 - t; }
      const alpha = alphaAt(s, t);
      coverage += alpha;
      u += s * alpha;
      v += t * alpha;
    }
  }
  if (!coverage) return false;
  if (coverage === steps * steps) return true;
  const scale = Math.sqrt(coverage / (steps * steps));
  const centre = a.clone().multiplyScalar(1 - (u+v)/coverage)
    .addScaledVector(b, u/coverage).addScaledVector(c, v/coverage);
  const shift = centre.addScaledVector(a, -scale/3).addScaledVector(b, -scale/3).addScaledVector(c, -scale/3);
  for (const vertex of [a,b,c]) vertex.multiplyScalar(scale).add(shift);
  return true;
}

const templates = new WeakMap();
const linear = Float32Array.from({ length: 256 }, (_, i) =>
  new Color().setRGB(i/255, 0, 0, SRGBColorSpace).r);

function texel({ width, height }, u, v) {
  const x = Math.floor((u - Math.floor(u)) * width);
  const y = height - 1 - Math.floor((v - Math.floor(v)) * height);
  return 4 * (y * width + x);
}

export function treeTraceGeometry(mesh, deciduous, pixels, barkMaps) {
  const geometry = mesh.geometry;
  if (templates.has(geometry)) return templates.get(geometry);
  const { position, uv, normal } = geometry.attributes;
  const { index } = geometry;
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const branches = [], leaves = [], pigment = [], wood = [], needleNormals = [];
  const axis = new Vector3(), n = new Vector3();
  const atlas = mesh.material.map.image;
  const cutoff = mesh.material.alphaTest * 255;
  for (let i = 0; i < (index?.count ?? position.count); i += 3) {
    const j = index ? index.getX(i) : i;
    const k = index ? index.getX(i+1) : i+1;
    const l = index ? index.getX(i+2) : i+2;
    a.fromBufferAttribute(position, j);
    b.fromBufferAttribute(position, k);
    c.fromBufferAttribute(position, l);
    const bark = deciduous && uv.getX(j) > 0.73;
    let red = 0, green = 0, blue = 0, count = 0;
    if ((!bark || barkMaps) && !fitLeafTriangle(a, b, c, (s, t) => {
      const u = (1-s-t)*uv.getX(j) + s*uv.getX(k) + t*uv.getX(l);
      const v = (1-s-t)*uv.getY(j) + s*uv.getY(k) + t*uv.getY(l);
      if (bark) {
        // Match the cylindrical UV bands used by the primary bark shader.
        // Pale stems have fine maple relief under their light outer skin.
        const scan = u > 1 && u < 2 ? barkMaps.oak : barkMaps.maple;
        const p = texel(scan, (u-0.77)*5, v*0.86);
        let r = linear[scan.data[p]], g = linear[scan.data[p+1]], b = linear[scan.data[p+2]];
        if (u < 1) {
          const shade = 0.83 + 0.45*(r*0.2126 + g*0.7152 + b*0.0722);
          const t = texel(atlas, u, v);
          r = linear[pixels[t]] * shade;
          g = linear[pixels[t+1]] * shade;
          b = linear[pixels[t+2]] * shade;
        }
        red += r; green += g; blue += b;
        count++;
        return 1;
      }
      const p = texel(atlas, u, v);
      if (pixels[p+3] < cutoff) return 0;
      // Integrate the visible texels in linear light. The fitted area
      // already carries coverage, so holes never dim the leaf a second time.
      red += linear[pixels[p]];
      green += linear[pixels[p+1]];
      blue += linear[pixels[p+2]];
      count++;
      return 1;
    })) continue;
    if (!deciduous && normal) {
      axis.fromBufferAttribute(normal, j).add(n.fromBufferAttribute(normal, k))
        .add(n.fromBufferAttribute(normal, l)).normalize();
      needleNormals.push(axis.x, axis.y, axis.z);
    }
    if (count) (bark ? wood : pigment).push(red/count, green/count, blue/count);
    (bark ? branches : leaves).push(a.x,a.y,a.z,b.x,b.y,b.z,c.x,c.y,c.z);
  }
  const surface = data => new BufferGeometry().setAttribute('position', new Float32BufferAttribute(data, 3));
  const result = { branches: surface(branches), leaves: surface(leaves) };
  // The proxy is unindexed. Each group of three vertices has one RGB.
  if (wood.length) result.branches.userData.faceColors = Float32Array.from(wood);
  if (needleNormals.length) result.leaves.userData.needleNormals = Float32Array.from(needleNormals);
  result.leaves.userData.deciduous = deciduous;
  result.leaves.userData.faceColors = Float32Array.from(pigment);
  templates.set(geometry, result);
  return result;
}
