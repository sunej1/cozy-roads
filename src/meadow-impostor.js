import * as THREE from 'three/webgpu';
import { cameraPosition, float, Fn, instanceColor, interleavedGradientNoise, positionGeometry, referenceAttribute, screenCoordinate, smoothstep, texture,
  transformNormalToView, uniform, varying, vec2, vec3, vec4 } from 'three/tsl';
import { rootedPosition, grassMaterial, meadowCenter, meadowRange, meadowGust, prevailingWind } from './forest.js';

// Orthographic bounds and rotated hemi-octahedral grid used by bake-meadow-impostor.py.
export const meadowAtlasLayout = { width: 4.4, height: 1.4, grid: 7, tile: 64 };
const { width: WIDTH, height: HEIGHT, grid: GRID, tile: TILE } = meadowAtlasLayout;

function basis(v) {
  const right = v.xz.length().lessThan(0.00001).select(vec3(1, 0, 0), vec3(v.z, 0, v.x.negate()).normalize());
  return [right, v.cross(right)];
}

export function meadowImpostor(atlas, tracks, canopy) {
  const geometry = new THREE.PlaneGeometry();
  geometry.boundingBox = new THREE.Box3(new THREE.Vector3(-WIDTH/2, -0.1, -WIDTH/2), new THREE.Vector3(WIDTH/2, HEIGHT, WIDTH/2));
  geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.95, alphaToCoverage: true });
  const range = uniform(new THREE.Vector2(110, 145)), flowering = uniform(1);
  const m = referenceAttribute('instanceMatrix', 'mat4'), root = m.element(3).xyz;
  const x = m.element(0).xyz, y = m.element(1).xyz, z = m.element(2).xyz;
  const distance = root.xz.sub(meadowCenter).length();
  const fade = smoothstep(meadowRange.x, meadowRange.y, distance).mul(smoothstep(range.x, range.y, distance).oneMinus());
  const shade = smoothstep(0.14, 0.83, canopy.coverAt(root.xz)).mul(-0.92).add(1);
  const extent = fade.greaterThan(0).select(shade, 0);
  const center = root.add(y.mul(HEIGHT/2, extent));
  // Invert the sheared ground basis so the baked roots follow the actual hillside.
  const eye = cameraPosition.sub(center);
  const vx = eye.xz.dot(x.xz).div(x.xz.dot(x.xz));
  const vz = eye.xz.dot(z.xz).div(z.xz.dot(z.xz));
  const vy = eye.y.sub(vx.mul(x.y), vz.mul(z.y)).div(y.y);
  const view = vec3(vx, vy, vz).normalize();
  const [right, up] = basis(view);
  const plane = right.mul(positionGeometry.x, WIDTH).add(up.mul(positionGeometry.y,
    view.xz.length().mul(HEIGHT).add(view.y.abs().mul(WIDTH))));
  const wind = meadowGust(root.xz).mul(0.24);
  const gust = vec3(prevailingWind.x, 0, prevailingWind.y).mul(wind, plane.y.add(HEIGHT/2).clamp(0, HEIGHT));
  material.positionNode = rootedPosition(center.add(x.mul(plane.x).add(y.mul(plane.y), z.mul(plane.z), gust).mul(extent)));

  const dir = view.xz.div(view.xz.abs().dot(vec2(1)).add(view.y.max(0)).max(0.00001));
  const grid = vec2(dir.x.add(dir.y), dir.y.sub(dir.x)).add(1).mul((GRID-1)/2).clamp(0, GRID-1);
  const cell = grid.floor().min(GRID-2), f = grid.sub(cell), upper = f.x.add(f.y).greaterThan(1);
  const tiles = [cell.add(upper.select(vec2(1), vec2(0))), cell.add(vec2(1, 0)), cell.add(vec2(0, 1))];
  const weights = varying(vec3(float(1).sub(f.x.add(f.y)).abs(), upper.select(f.y.oneMinus(), f.x), upper.select(f.x.oneMinus(), f.y)));
  const seed = plane.sub(view.mul(plane.y.mul(view.y).div(view.y.mul(view.y).add(.045)).clamp(-1, 1)));
  let coverage = float(0), albedo = vec3(0);
  for (let i = 0; i < tiles.length; i++) {
    const p = tiles[i].mul(2/(GRID-1)).sub(1);
    const xz = vec2(p.x.sub(p.y), p.x.add(p.y)).mul(0.5);
    const from = vec3(xz.x, float(1).sub(xz.abs().dot(vec2(1))), xz.y).normalize();
    const [r, u] = basis(from);
    const projected = vec2(seed.dot(r).div(WIDTH), seed.dot(u).div(from.xz.length().mul(HEIGHT).add(from.y.mul(WIDTH)))).add(.5);
    const frame = varying(vec4(tiles[i], projected));
    const uv = frame.zw.clamp(.5/TILE, 1-.5/TILE);
    const tile = frame.xy.add(vec2(0, instanceColor.r.sub(1).mul(flowering, GRID)));
    const texel = texture(atlas, tile.add(uv).div(vec2(GRID, GRID*2)));
    const alpha = weights.element(i).mul(texel.a);
    albedo = albedo.add(texel.rgb.mul(alpha));
    coverage = coverage.add(alpha);
  }
  const groundXZ = varying(root.xz.add(x.xz.mul(seed.x).add(z.xz.mul(seed.z)).mul(shade)));
  // At grazing angles blades hide the soil. From above the terrain shows through their narrow tips.
  // Crossfade coverage so whole clumps keep their footprint at both distance transitions.
  const tipCover = varying(smoothstep(0.13, 0.82, view.y).mul(-0.82).add(1).mul(fade));
  const alpha = coverage.mul(tipCover, tracks.plantPressure(groundXZ).oneMinus());
  const lighting = varying(wind.mul(.8).add(1));
  // instanceColor.r selects the flower atlas row; Three also multiplies it into diffuseColor.
  const rgb = albedo.div(coverage.max(.001)).mul(uniform(grassMaterial.color), lighting).div(instanceColor);
  // Multisampled views can represent partial blade coverage directly. Single-sample views need a cutout.
  const sampleCoverage = Fn(([a], { renderer }) => renderer.currentSamples > 1 ? a :
    a.greaterThan(interleavedGradientNoise(screenCoordinate.xy).mul(.88).add(.02)).select(1, 0))(alpha);
  material.maskNode = sampleCoverage.greaterThan(0.001);
  material.colorNode = vec4(rgb, sampleCoverage);
  material.normalNode = transformNormalToView(varying(z.cross(x).normalize())).normalize();
  return { material, geometry, range, flowering };
}
