import * as THREE from 'three/webgpu';
import { cameraPosition, float, instanceColor, mix, positionGeometry, referenceAttribute, texture,
  transformNormal, transformNormalToView, uniform, varying, vec2, vec3, vec4 } from 'three/tsl';

// The offline baker reads this layout too; its view basis and octahedral fold match the shader below.
export const aspenAtlas = { grid: 13, tile: 72, span: 10, center: [0, 4.25, 0] };
const { grid: GRID, span: SPAN } = aspenAtlas;
const center = vec3(...aspenAtlas.center);
const inset = 0.5 / aspenAtlas.tile;
const signs = p => p.greaterThanEqual(0).select(vec2(1), vec2(-1));
const fold = p => p.yx.abs().oneMinus().mul(signs(p));

function directionAt(tile) {
  const p = tile.mul(2 / (GRID - 1)).sub(1);
  const height = float(1).sub(p.abs().dot(vec2(1)));
  const xz = height.lessThan(0).select(fold(p), p);
  return vec3(xz.x, height, xz.y).normalize();
}

function basis(view) {
  const right = view.y.abs().greaterThan(0.99999).select(vec3(1, 0, 0),
    vec3(view.z, 0, view.x.negate()).normalize());
  return [right, view.cross(right)];
}

export function makeAspenImpostor(source, colorMap, surfaceMap, seasonColor, autumn) {
  const geometry = new THREE.PlaneGeometry(1, 1);
  // Culling, canopy shading and autumn crown emitters still describe the original tree.
  source.computeBoundingBox();
  source.computeBoundingSphere();
  geometry.boundingBox = source.boundingBox.clone();
  geometry.boundingSphere = source.boundingSphere.clone();
  geometry.userData = source.userData;

  const matrix = referenceAttribute('instanceMatrix', 'mat4');
  const eye = cameraPosition.sub(matrix.mul(vec4(center, 1)).xyz);
  const axes = [0, 1, 2].map(i => matrix.element(i).xyz);
  const view = vec3(...axes.map(axis => eye.dot(axis).div(axis.dot(axis)))).normalize();
  const [right, up] = basis(view);
  const plane = right.mul(positionGeometry.x).add(up.mul(positionGeometry.y));
  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.93, alphaTest: 0.34 });
  material.positionNode = matrix.mul(vec4(center.add(plane.mul(SPAN)), 1)).xyz;

  const p = view.xz.div(view.abs().dot(vec3(1)));
  const grid = view.y.lessThan(0).select(fold(p), p).add(1).mul((GRID - 1) / 2);
  const frames = coordinates => {
    const cell = coordinates.floor().min(GRID - 2);
    const f = coordinates.sub(cell), upper = f.x.add(f.y).greaterThan(1);
    return [
      [cell.add(upper.select(vec2(1), vec2(0))), float(1).sub(f.x.add(f.y)).abs()],
      [cell.add(vec2(1, 0)), upper.select(f.y.oneMinus(), f.x)],
      [cell.add(vec2(0, 1)), upper.select(f.x.oneMinus(), f.y)],
    ];
  };
  // Seed the depth lookup on the trunk axis; a center-plane guess splits thin stems between views.
  const along = plane.xz.dot(view.xz).negate().div(view.xz.dot(view.xz).max(0.09)).clamp(-0.47, 0.47);
  const seed = plane.add(view.mul(along));
  const vertexFrames = frames(grid), pixelFrames = frames(varying(grid));
  const seedDepth = varying(vec3(...vertexFrames.map(([tile]) => seed.dot(directionAt(tile)).add(0.5))));
  let coverage = float(0), albedo = vec3(0), normal = vec3(0), foliage = float(0);
  for (let i = 0; i < 3; i++) {
    const from = directionAt(vertexFrames[i][0]), [r, u] = basis(from);
    const coords = varying(vec4(vec2(seed.dot(r), seed.dot(u)).add(0.5),
      vec2(view.dot(r), view.dot(u)).div(view.dot(from).max(0.5))));
    const localUV = coords.xy, shift = coords.zw;
    const [tile, weight] = pixelFrames[i];
    const atlasUV = uv => tile.add(uv.clamp(inset, 1 - inset)).div(GRID);
    const depth = texture(surfaceMap, atlasUV(localUV)).b.sub(seedDepth.element(i));
    const uv = atlasUV(localUV.add(shift.mul(depth)));
    const color = texture(colorMap, uv), surface = texture(surfaceMap, uv);
    const amount = color.a.mul(weight);
    coverage = coverage.add(amount);
    albedo = albedo.add(color.rgb.mul(amount));
    foliage = foliage.add(surface.a.mul(2).sub(1).mul(amount));
    const n = surface.rg.mul(2).sub(1), nz = float(1).sub(n.abs().dot(vec2(1)));
    normal = normal.add(vec3(nz.lessThan(0).select(fold(n), n), nz).mul(amount));
  }
  const divisor = coverage.max(0.001);
  const leaf = foliage.div(divisor).saturate();
  const woodsTint = instanceColor.r.greaterThanEqual(1.65).select(
    mix(instanceColor.max(0.01).reciprocal(), vec3(1), leaf.mul(autumn)), vec3(1));
  material.colorNode = vec4(albedo.div(divisor).mul(mix(vec3(1), uniform(seasonColor), leaf), woodsTint), coverage);
  material.normalNode = transformNormalToView(transformNormal(normal.normalize(), matrix)).normalize();
  return { geometry, material };
}

export function useAspenImpostor(batch, camera, focal, active) {
  if (batch.userData.aspenHeight === undefined) {
    if (!batch.boundingBox) batch.computeBoundingBox();
    const m = batch.instanceMatrix.array;
    let scale = 0;
    for (let i = 0; i < batch.count; i++) {
      const j = 16 * i + 4;
      scale = Math.max(scale, Math.hypot(m[j], m[j + 1], m[j + 2]));
    }
    const bounds = batch.geometry.boundingBox;
    batch.userData.aspenHeight = (bounds.max.y - bounds.min.y) * scale;
  }
  const distance = batch.boundingBox.distanceToPoint(camera.position);
  const pixels = focal * batch.userData.aspenHeight / Math.max(1, distance);
  return distance > (active ? 125 : 135) && pixels < (active ? 68 : 56) && pixels > (active ? 7 : 9);
}
