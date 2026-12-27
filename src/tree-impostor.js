import * as THREE from 'three/webgpu';
import { foliageCutoff, rootedPosition } from './forest.js';
import { cameraPosition, color, float, instanceColor, mat3, mix, positionGeometry, referenceAttribute, smoothstep, texture,
  transformNormalToView, uniform, varying, vec2, vec3, vec4 } from 'three/tsl';

// The offline baker reads this layout too; its view basis and octahedral fold match the shader below.
export const treeLayouts = {
  aspen: { span: 10, center: [0, 4.25, 0] },
  oak: { span: 13, center: [0, 3, 0] },
  maple: { span: 13, center: [0, 4, 0] },
  fir: { span: 10, center: [0, 4, 0] },
};
export const GRID = 13, TILE = 72;
const inset = 0.5 / TILE;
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

export function makeTreeImpostor(species, source, atlas, meshMaterial, autumn, winter) {
  const layout = treeLayouts[species], center = vec3(...layout.center);
  const colorMap = texture(atlas.color), surfaceMap = texture(atlas.surface);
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
  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.93, alphaToCoverage: true, alphaTest: species === 'fir' ? 0.49 : 0.34 });
  material.alphaTestNode = foliageCutoff;
  material.positionNode = rootedPosition(matrix.mul(vec4(center.add(plane.mul(layout.span)), 1)).xyz);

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
  // The view cell and inverse transpose are constant over each billboard.
  // Send the grid and three normal axes in the same four slots previously
  // used to interpolate the instance matrix, including its translation.
  const vertexFrames = frames(grid), pixelFrames = frames(varying(grid).setInterpolation('flat'));
  const normalMatrix = mat3(matrix).inverse().transpose();
  const normals = mat3(...[0, 1, 2].map(i => varying(normalMatrix.element(i)).setInterpolation('flat')));
  const seedDepth = varying(vec3(...vertexFrames.map(([tile]) => seed.dot(directionAt(tile)).add(0.5))));
  let coverage = float(0), albedo = vec3(0), normal = vec3(0), foliage = float(0);
  for (let i = 0; i < 3; i++) {
    const from = directionAt(vertexFrames[i][0]), [r, u] = basis(from);
    const coords = varying(vec4(vec2(seed.dot(r), seed.dot(u)).add(0.5),
      vec2(view.dot(r), view.dot(u)).div(view.dot(from).max(0.5))));
    const localUV = coords.xy, shift = coords.zw;
    const [tile, weight] = pixelFrames[i];
    const atlasUV = uv => tile.add(uv.clamp(inset, 1 - inset)).div(GRID);
    const depth = surfaceMap.sample(atlasUV(localUV)).b.sub(seedDepth.element(i));
    const uv = atlasUV(localUV.add(shift.mul(depth)));
    const color = colorMap.sample(uv), surface = surfaceMap.sample(uv);
    const amount = color.a.mul(weight);
    coverage = coverage.add(amount);
    albedo = albedo.add(color.rgb.mul(amount));
    foliage = foliage.add(surface.a.mul(2).sub(1).mul(amount));
    const n = surface.rg.mul(2).sub(1), nz = float(1).sub(n.abs().dot(vec2(1)));
    normal = normal.add(vec3(nz.lessThan(0).select(fold(n), n), nz).mul(amount));
  }
  const divisor = coverage.max(0.001);
  const worldNormal = normals.mul(normal).normalize();
  let rgb = albedo.div(divisor);
  if (species === 'fir') {
    const frost = smoothstep(0.12, 0.62, worldNormal.y.add(rgb.g.mul(0.65))).mul(winter, 0.79);
    rgb = mix(rgb, color('#d6e1e8'), frost);
  } else {
    const leaf = foliage.div(divisor).saturate();
    material.leafCoverage = leaf;
    const woodsTint = instanceColor.r.greaterThanEqual(1.65).select(
      mix(instanceColor.max(0.01).reciprocal(), vec3(1), leaf.mul(autumn)), vec3(1));
    rgb = rgb.mul(mix(vec3(1), uniform(meshMaterial.color), leaf), woodsTint);
  }
  material.colorNode = vec4(rgb, coverage);
  material.normalNode = transformNormalToView(worldNormal).normalize();
  function setBare(bare) {
    colorMap.value = bare ? atlas.bareColor : atlas.color;
    surfaceMap.value = bare ? atlas.bareSurface : atlas.surface;
    // Thin winter twigs cover only a fraction of an atlas texel.
    material.alphaTest = bare ? 0.06 : 0.34;
  }
  // The quad can face any direction, including in the reflection cameras.
  // Its corners can extend beyond the original tree's bounding sphere.
  const billboard = new THREE.Sphere(new THREE.Vector3(...layout.center), layout.span / Math.SQRT2);
  return { geometry, material, meshMaterial, species, setBare, billboard };
}

export function selectTreeLOD(batch, camera, focal, proxy, fallback, allowProxy, closeGeometry = fallback) {
  let use = false;
  if (allowProxy && batch.count > 0) {
    if (batch.userData.treeHeight === undefined) {
      const bounds = proxy.geometry.boundingBox;
      const matrices = batch.instanceMatrix.array;
      const box = new THREE.Box3(), matrix = new THREE.Matrix4();
      batch.boundingBox = new THREE.Box3();
      let scale = 0;
      for (let i = 0; i < batch.count; i++) {
        matrix.fromArray(matrices, i * 16);
        batch.boundingBox.union(box.copy(bounds).applyMatrix4(matrix));
        const j = i * 16 + 4;
        scale = Math.max(scale, Math.hypot(matrices[j], matrices[j + 1], matrices[j + 2]));
      }
      batch.userData.treeHeight = (bounds.max.y - bounds.min.y) * scale;
    }
    const active = batch.geometry === proxy.geometry;
    const distance = batch.boundingBox.distanceToPoint(camera.position);
    const pixels = focal * batch.userData.treeHeight / Math.max(1, distance);
    const close = distance <= (active ? 125 : 135) || pixels >= (active ? 68 : 56);
    if (close) fallback = closeGeometry;
    else use = proxy.species !== 'fir' || pixels > (active ? 13 : 16);
  }
  batch.geometry = use ? proxy.geometry : fallback;
  batch.material = use ? proxy.material : proxy.meshMaterial;
  // Let solid terrain and near foliage hide distant cutouts before
  // their three atlas views are sampled. Grass cards still follow at 1.
  batch.renderOrder = use ? 0.5 : 0;
}
