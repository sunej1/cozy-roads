import { limitTerrainDraw } from './terrain-screen.js';
import { traceCoverage } from './trace-range.js';
import { nightSky } from './night-sky.js';
import { ROAD_LIFT, PAINT_LIFT } from './trace-road.js';
import { rainSlope } from './rain-surface.js';
import { Fn, If, attribute, bumpMap, cameraPosition, cameraViewMatrix, color, diffuseColor, dot, float, instanceColor, luminance, lightTargetDirection, materialColor, normalMap, normalView, normalWorldGeometry, mix as mixColor, normalViewGeometry, positionWorld, renderGroup, shadow, smoothstep, texture, uniform, uniformArray, uv, varying, vec2, vec3, vec4 } from 'three/tsl';
import { mountainLight } from './mountain-light.js';
import { canopyShadowFilter } from './canopy-shadow.js';
import { CASTER_LAYER, primeSolidShadow, primeTreeShadow, shadowReceivers, solidShadowView, updateTreeCasters } from './tree-casters.js';
import { solidShadowFilter } from './solid-shadow.js';
import { canopyShade } from './canopy-shade.js';
import { plantAspenWoods, WOODS_TREES, WOODS_CORE, WOODS_EDGE, WOODS_INNER_WIDTH, WOODS_OUTER_WIDTH, woodsFloor } from './aspen-woods.js';
import { GrassTracks } from './grass-tracks.js';
import { cloudLayer } from './clouds.js';
import { Weather } from './weather.js';
import { SnowSurface } from './snow.js';
import { SeasonalGround } from './seasonal-ground.js';
import { daylight, seasons } from './climate.js';
import { updateOutcrops, outcropHeight } from './outcrops.js';
import { Horizon, horizonRange } from './horizon.js';
import { retroFaces, wayside } from './wayside.js';
import { makeTreeImpostor, selectTreeLOD } from './tree-impostor.js';
import { Treeline, timberline } from './treeline.js';
import { meadowImpostor } from './meadow-impostor.js';
import { Meadow, MEADOW_DETAIL_LAYER } from './meadow.js';
import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { CHUNK_LENGTH, mix, noise, randomFor, LANE_CENTER, restrictedPassing, ROAD_EDGE, smooth } from './route.js';
import { atmosphere, makePuddles, makeSky, makeReliefTexture, makeTerrainMaterial, makeBoulderMaterial, poolCoverage, makeWater, skyEnvironment, SUN } from './landscape.js';
import { windTime, applyMeadowWind, treeColor, deciduousTree, bareTree, aspenMaterial, coniferMaterial, grassMaterial, bladeMaterial, flowerMaterial, understory, understoryMaterial } from './forest.js';
import { bandBounds, buildTerrain, buildWater, terrainBand, TERRAIN_STEP as STEP, tileSurface } from './terrain.js';

const TREE_SHADOW_LAYER = 2;
const SUN_DISTANCE = 125;

// The two directional filters sample only the depth texture. Keep Three's
// color attachment for colored transmission, WebGL and the shadow inspector.
export class DepthVisibility extends THREE.ShadowNode {
  getShadowRenderObjectFunction(renderer, shadow) {
    const draw = super.getShadowRenderObjectFunction(renderer, shadow);
    const view = this.solidView;
    if (!view || renderer.shadowMap.transmitted) return draw;
    return (object, scene, camera, geometry, material, group, lights, clipping, pass) => {
      if (object.castShadow && this.compact.has(object)) {
        object = view.caster(object, geometry === shrub);
        if (!object.count) return;
      }
      draw(object, scene, camera, geometry, material, group, lights, clipping, pass);
    };
  }

  setupRenderTarget(shadow, builder) {
    const { renderer } = builder;
    if (!renderer.backend.isWebGPUBackend || renderer.shadowMap.transmitted ||
        renderer.inspector.constructor !== THREE.InspectorBase) {
      return super.setupRenderTarget(shadow, builder);
    }
    const { x, y } = shadow.mapSize;
    const depthTexture = new THREE.DepthTexture(x, y);
    depthTexture.name = 'ShadowDepthTexture';
    depthTexture.compareFunction = renderer.reversedDepthBuffer ? THREE.GreaterEqualCompare : THREE.LessEqualCompare;
    const shadowMap = builder.createRenderTarget(x, y, { count: 0, depthTexture });
    return { shadowMap, depthTexture };
  }
}
const postMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.91 });
postMaterial.userData.retro = 'sheet';
const railMaterial = new THREE.MeshStandardMaterial({ color: 0x939e9c, metalness: 0.67, roughness: 0.58 });
const mineral = new THREE.Color();
const stone = new THREE.Color('#a7a6a1');
const asphalt = new THREE.Color('#c6cacf');
const ivory = new THREE.Color('#e6e6ce');
const amber = new THREE.Color('#dbc28a');
const dummy = new THREE.Object3D();
const roadColumns = [-ROAD_EDGE, -2.95, -2.15, -1.35, 0, 1.35, 2.15, 2.95, ROAD_EDGE];

function strip(world, columns, start, end, step, sample) {
  const position = [];
  const colors = [];
  const uv = [];
  const offsets = [];
  const index = [];
  let row = 0;
  for (let s = start; s <= end; s += step, row++) {
    const x = world.centerX(s);
    for (let col = 0; col < columns.length; col++) {
      const lateral = columns[col];
      const { y, color } = sample(s, lateral, col);
      position.push(x + lateral, y, -s);
      if (color) {
        colors.push(color.r, color.g, color.b);
        uv.push((x + lateral) / 5.8, s / 5.8);
      }
      offsets.push(lateral);
      if (row > 0 && col > 0) {
        const d = row * columns.length + col;
        const c = d - 1;
        const b = d - columns.length;
        index.push(b - 1, b, c, b, d, c);
      }
    }
  }
  const shape = geometry(position, colors, index);
  if (uv.length) shape.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  shape.setAttribute('roadOffset', new THREE.Float32BufferAttribute(offsets, 1));
  return shape;
}

export function roadGeometry(world, id) {
  const start = id * CHUNK_LENGTH;
  const random = randomFor(world.seed ^ Math.imul(id, 0x45d9f3b));
  const repairStation = start + mix(14, CHUNK_LENGTH - 14, random());
  const repairCenter = mix(-3, 3, random());
  const repairSpan = mix(1, 3.7, random());
  const repairSlope = mix(-1.2, 1.2, random());
  const repairWidth = random() < 0.68 ? mix(0.027, 0.051, random()) : 0;
  const wear = [];
  const shape = strip(world, roadColumns, start, start + CHUNK_LENGTH, STEP, (s, lateral) => {
    const mottling = noise(lateral * 0.95 + 1, s / 4);
    const roadDust = 0.16 * smooth(2.9, ROAD_EDGE, Math.abs(lateral));
    mineral.copy(asphalt).multiplyScalar(0.88 + mottling * 0.24 + roadDust);

    // Absolute station keeps both paths continuous when the next road strip streams in.
    const wander = (noise(Math.sign(lateral) * 9, s / 13) - 0.5) * 0.48;
    const polish = mix(0.14, 1, smooth(0.16, 0.81, noise(lateral * 0.85, s / 17)));
    const dx = lateral - repairCenter;
    const seam = dx * repairSlope + (noise(lateral * 1.7, repairStation) - 0.5) * 0.85;
    wear.push(wander, polish, s - repairStation - seam, repairWidth * (1 - Math.abs(dx) / repairSpan));
    return { y: world.roadHeight(s, lateral) + ROAD_LIFT, color: mineral };
  });
  shape.setAttribute('roadWear', new THREE.Float32BufferAttribute(wear, 4));
  return shape;
}

export function puddleGeometry(world, tile, id) {
  const start = id * CHUNK_LENGTH;
  // Match both the crowned pavement triangles and the first gravel triangles outside each edge.
  return strip(world, [-6.4, -5, ...roadColumns, 5, 6.4], start, start + CHUNK_LENGTH, STEP, (s, lateral) => {
    const y = Math.abs(lateral) <= ROAD_EDGE ? world.roadHeight(s, lateral) + 0.041
      : tileSurface(tile, id, s, world.centerX(s) + lateral) + 0.014;
    return { y };
  });
}

function geometry(position, colors, index) {
  const shape = new THREE.BufferGeometry();
  shape.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  if (colors.length) shape.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  shape.setIndex(index);
  shape.computeVertexNormals();
  return shape;
}

export function markings(world, start, end) {
  const position = [];
  const colors = [];
  const index = [];

  function line(left, right, first, last, shade) {
    const count = Math.ceil((last - first) / STEP);
    for (let row = 0; row <= count; row++) {
      const s = mix(first, last, row / count);
      const x = world.centerX(s);
      const i = position.length / 3;
      position.push(x + left, world.roadHeight(s, left) + PAINT_LIFT, -s);
      position.push(x + right, world.roadHeight(s, right) + PAINT_LIFT, -s);
      const wear = 0.83 + noise(s * 0.47, left * 2) * 0.17;
      colors.push(shade.r * wear, shade.g * wear, shade.b * wear, shade.r * wear, shade.g * wear, shade.b * wear);
      if (row) index.push(i - 2, i - 1, i, i - 1, i + 1, i);
    }
  }

  for (let s = Math.floor(start / 12) * 12; s < end; s += 12) {
    const first = Math.max(start, s), last = Math.min(end, s + 12);
    const dashEnd = Math.min(end, s + 4);
    const turnout = world.turnoutWidth(s + 6);
    for (const side of [-1, 1]) {
      const entrance = turnout * side > 0.35 && turnout * side < 10.5;
      const stop = entrance ? dashEnd : last;
      if (stop > first) line(side * 3.99 - 0.07, side * 3.99 + 0.07, first, stop, ivory);
    }
    if (restrictedPassing(world, s)) {
      line(-0.20, -0.075, first, last, amber);
      line(0.075, 0.20, first, last, amber);
    } else if (first < dashEnd) line(-0.065, 0.065, first, dashEnd, amber);
  }
  return geometry(position, colors, index);
}

const shrub = understory();
const broadleafSpecies = ['aspen', 'oak', 'maple'];
const crowns = Object.fromEntries(broadleafSpecies.map(species => [species, deciduousTree(species)]));
const distantCrowns = Object.fromEntries(broadleafSpecies.map(species => [species, deciduousTree(species, true)]));
const rock = makeRock();
const railBeam = makeBeam();
const railPost = new THREE.BoxGeometry(0.12, 1.06, 0.16);
const roadPost = mergeGeometries([
  postPart(0.12, 0.92, 0.10, 0.40, '#cdd1c4'),
  postPart(0.128, 0.16, 0.107, 0.715, '#282e2e'),
  postPart(0.076, 0.065, 0.116, 0.72, '#de8f48', true),
]);

function postPart(width, height, depth, y, tint, lens = false) {
  const shape = new THREE.BoxGeometry(width, height, depth).translate(0, y, 0);
  const shade = new THREE.Color(tint);
  shape.setAttribute('color', new THREE.Float32BufferAttribute(Array.from({ length: shape.getAttribute('position').count }, () => shade.toArray()).flat(), 3));
  return retroFaces(shape, lens);
}

function makeBeam() {
  const profile = new THREE.Shape();
  const lip = 0.067, crease = -0.018, rise = 0.06;
  railMaterial.userData.railFold = { rise, run: lip - crease };
  const folds = [[-0.06, 0.13], [0.061, 0.108], [lip, rise], [crease, 0],
    [lip, -rise], [0.061, -0.108], [-0.06, -0.13]];
  profile.moveTo(...folds[0]);
  for (const point of folds.slice(1)) profile.lineTo(...point);
  for (const [x, y] of [...folds].reverse()) profile.lineTo(x - 0.017, y);
  profile.closePath();
  return new THREE.ExtrudeGeometry(profile, { depth: 1, steps: 1, bevelEnabled: false })
    .rotateY(Math.PI / 2).translate(-0.5, 0, 0);
}

function makeRock() {
  const shape = new THREE.IcosahedronGeometry(1, 2);
  const vertices = shape.getAttribute('position');
  const colors = [];
  for (let i = 0; i < vertices.count; i++) {
    const x = vertices.getX(i);
    const y = vertices.getY(i);
    const z = vertices.getZ(i);
    const crumble = noise(x * 6 + y, z * 5 - y * 2);
    const r = 0.82 + noise(x * 1.8 + 6, z * 2.7 + y * 1.67) * 0.35 + crumble * 0.13;
    vertices.setXYZ(i, x * r + y * 0.28, Math.min(y * r, 0.78 + x * 0.23), z * r);
    const shade = 0.50 + crumble * 0.23 + smooth(-0.55, 0.70, y) * 0.34;
    colors.push(shade * 1.06, shade, shade * 0.96);
  }
  shape.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  shape.computeVertexNormals();
  return shape;
}

function scatter(world, tile, chunkId, band, start, scans, conifer, rockMaterial) {
  const random = randomFor(world.seed ^ Math.imul(chunkId + 17, 0x7c4a541) ^ Math.imul(band, 0x567721));
  const density = world.treeDensity(start + CHUNK_LENGTH * 0.5);
  const [left, right] = bandBounds(band);
  const treeAttempts = band === 0 ? Math.round(mix(540, 850, smooth(0.73, 1, density))) : 440;
  const trees = new THREE.InstancedMesh(conifer, coniferMaterial, treeAttempts);
  const center = world.aspenWoodsCenter(start + CHUNK_LENGTH / 2);
  const inWoods = band === 0 && center !== null && Math.abs(start + CHUNK_LENGTH / 2 - center) < WOODS_EDGE + CHUNK_LENGTH / 2;
  const broadleaves = (inWoods ? broadleafSpecies : ['aspen']).map(species => {
    const wild = species === 'aspen' ? (band === 0 ? 155 : 80) : 0;
    const mesh = new THREE.InstancedMesh(crowns[species], aspenMaterial, wild + (inWoods ? WOODS_TREES : 0));
    mesh.name = species;
    mesh.userData.woodland = inWoods;
    mesh.count = 0;
    mesh.castShadow = mesh.receiveShadow = true;
    return mesh;
  });
  if (inWoods) plantAspenWoods(world, tile, chunkId, broadleaves, center);
  const aspens = broadleaves[0];
  const shrubs = new THREE.InstancedMesh(shrub, understoryMaterial, band === 0 ? 235 : 38);
  const rocks = new THREE.InstancedMesh(rock, rockMaterial, band === 0 ? 25 : 12);
  const treeTint = new THREE.Color();
  let planted = 0;
  let stones = 0;

  for (let i = 0; i < trees.count; i++) {
    const s = start + random() * CHUNK_LENGTH;
    const densityAtTree = world.treeDensity(s);
    const woodland = smooth(0.72, 1, densityAtTree);
    const nearRoad = i % 7 !== 0;
    const lateral = band === 0
      ? (random() < 0.5 ? -1 : 1) * (nearRoad ? 10.5 + random() ** mix(1.68, 2.42, woodland) * 436 : mix(410, right, random()))
      : mix(left, right, random());
    const centerX = world.centerX(s);
    const y = tileSurface(tile, chunkId, s, centerX + lateral, band);
    if (y < 3 || (Math.abs(lateral) < 48 && world.turnoutWidth(s) * Math.sign(lateral) > 2)) continue;
    const clearing = noise(lateral / 38 + world.seed % 83, s / 57);
    const grade = Math.hypot(tileSurface(tile, chunkId, s, centerX + lateral + 2, band) - y,
      tileSurface(tile, chunkId, s + 2, centerX + lateral, band) - y) / 2;
    if (grade > 0.98 + clearing * 0.24) continue;
    // Only surviving candidates need the lake, stream and mountain pass.
    // Preserve the random draw for every site that passes the shore test.
    const row = world.shoreSection(s, centerX);
    const shore = world.shoreDistance(row, lateral);
    if (shore > -2) continue;
    const treeline = timberline(row, noise((centerX + lateral) / 125 + world.seed % 997, s / 152));
    const alpineCover = 1 - smooth(treeline - 125, treeline, y);
    const scoured = smooth(-34, -1, shore) * (1 - smooth(2, 9, y - (row.water?.level ?? 0)))
      * Math.abs(row.water?.flow ?? 0);
    if (random() > alpineCover * (1 - 0.82 * scoured) * (0.15 + densityAtTree * .87) * (0.35 + clearing * 1.10)) continue;
    const scale = (0.65 + random() ** 1.5 * 1.27) * (1 - 0.36 * smooth(63, 151, y)) * (1 + woodland * 0.24);
    dummy.position.set(centerX + lateral, y - 0.26, -s);
    dummy.rotation.set((random() - 0.5) * 0.17, random() * Math.PI * 2, (random() - 0.5) * 0.11);
    const breadth = scale * (0.74 + random() * 0.36);
    dummy.scale.set(breadth, scale, breadth);
    dummy.updateMatrix();
    treeTint.setRGB(0.71 + random() * 0.27, 0.82 + random() * 0.18, 0.76 + random() * 0.29);
    const damp = (1 - smooth(4, 43, -shore)) * (1 - smooth(2, 17, y - (row.water?.level ?? 0)));
    const grove = noise((centerX + lateral) / 44 + 79, s / 51 + 11)
      + damp * 0.19 - smooth(0.33, 0.81, grade) * 0.32 - smooth(65, 130, y) * 0.32;
    if (inWoods && clearing < woodsFloor(s, center, lateral)) continue;
    if (aspens.count < aspens.instanceMatrix.count && grove > 0.60) {
      aspens.setMatrixAt(aspens.count, dummy.matrix);
      aspens.setColorAt(aspens.count++, treeTint.setRGB(1.25 + grove * 0.37, 0.96, 0.61));
      continue;
    }
    trees.setMatrixAt(planted, dummy.matrix);
    trees.setColorAt(planted++, treeTint);
  }
  trees.count = planted;
  trees.computeBoundingSphere();

  for (let i = 0; i < rocks.count; i++) {
    const s = start + random() * CHUNK_LENGTH;
    const lateral = band === 0
      ? (random() < 0.48 ? -1 : 1) * (10.5 + random() ** 2 * 94) : mix(left, right, random());
    const row = world.shoreSection(s), x = row.x + lateral;
    const y = tileSurface(tile, chunkId, s, x, band);
    if (world.turnoutWidth(s) * Math.sign(lateral) + ROAD_EDGE + 5 > Math.abs(lateral) || y < -0.2) continue;
    const uphill = Math.max(tileSurface(tile, chunkId, s, x - 16, band), tileSurface(tile, chunkId, s, x + 16, band),
      tileSurface(tile, chunkId, s - 14, x, band), tileSurface(tile, chunkId, s + 14, x, band)) - y;
    const bank = 1 - smooth(1, 10, Math.abs(world.shoreDistance(row, lateral)));
    const talus = Math.max(smooth(3, 13, uphill), 0.58 * bank);
    const erratic = random() < 0.026;
    const size = 0.30 + random() ** 2 * (erratic ? 3.6 : mix(0.88, 3.6, talus));
    const foot = Math.min(tileSurface(tile, chunkId, s, x - size, band), tileSurface(tile, chunkId, s, x + size, band),
      tileSurface(tile, chunkId, s - size, x, band), tileSurface(tile, chunkId, s + size, x, band));
    // Loose talus settles below a rock face. Reject perches with an unsupported downslope edge.
    if (y - foot > size * 0.96) continue;
    dummy.position.set(x, Math.min(y - 0.10 * size, foot + 0.16 * size), -s);
    const angle = random() * Math.PI * 2;
    dummy.rotation.set(random() * 0.78, angle, random() * 0.72);
    dummy.scale.set(size * 1.1, size * 0.66, size);
    dummy.updateMatrix();
    rocks.setMatrixAt(stones, dummy.matrix);
    rocks.setColorAt(stones++, mineral.copy(stone).multiplyScalar(0.67 + random() * 0.31));
  }
  rocks.count = stones;
  const largest = [];
  for (let i = 0; i < stones; i++) {
    rocks.getMatrixAt(i, dummy.matrix);
    dummy.matrix.decompose(dummy.position, dummy.quaternion, dummy.scale);
    largest.push([i, dummy.scale.x]);
  }
  largest.sort((a, b) => b[1] - a[1]);
  const nearStones = new THREE.InstancedMesh(rock, rockMaterial, 25);
  // Two uses of the same scan can be a whole tile apart. Give each
  // its own bounds for the eye, mirrors and sun, keeping the scan order
  // used by the stationary ray scene and sharing geometry and materials.
  const byScan = scans.map(() => []);
  const replaced = new Set(largest.slice(0, scans.length * 2).map(([i]) => i));
  let row = 0;
  let fitted = 0;
  for (let i = 0; i < stones; i++) {
    rocks.getMatrixAt(i, dummy.matrix);
    if (replaced.has(i)) {
      const index = fitted++ % scans.length;
      const { geometry, material } = scans[index];
      const batch = new THREE.InstancedMesh(geometry, material, 1);
      batch.castShadow = batch.receiveShadow = true;
      dummy.matrix.decompose(dummy.position, dummy.quaternion, dummy.scale);
      dummy.rotation.set(0, dummy.rotation.y, 0);
      dummy.scale.y = dummy.scale.x;
      dummy.updateMatrix();
      batch.setMatrixAt(0, dummy.matrix);
      byScan[index].push(batch);
    } else {
      rocks.getColorAt(i, mineral);
      nearStones.setMatrixAt(row, dummy.matrix);
      nearStones.setColorAt(row++, mineral);
    }
  }
  const scanned = byScan.flat();
  nearStones.count = row;
  nearStones.castShadow = nearStones.receiveShadow = true;

  const grassTint = new THREE.Color();
  let shrubCount = 0, buriedCount = 0;
  const leaves = new THREE.Color('#6b9e52');
  const pale = new THREE.Color('#efdd96');
  for (let i = 0; i < shrubs.count; i++) {
    const s = start + random() * CHUNK_LENGTH;
    const offset = band === 0 ? (i % 2 ? 1 : -1) * (5.7 + random() ** 1.55 * 74) : mix(left, right, random());
    const x = world.centerX(s) + offset;
    const y = tileSurface(tile, chunkId, s, x, band);
    const cover = noise(offset * 0.16 + 38, s * 0.12);
    if (Math.abs(offset) < ROAD_EDGE + 1 + Math.max(0, world.turnoutWidth(s) * Math.sign(offset)) || y < -0.03 || y > 124 || cover < 0.44 || world.shoreDistance(world.shoreSection(s), offset) > -1) continue;
    dummy.position.set(x, y - 0.018, -s);
    dummy.rotation.set(0, random() * Math.PI * 2, 0);
    const size = 0.39 + random() ** 1.4 * 1.13;
    dummy.scale.set(size, size * (0.54 + random() * 0.57), size);
    dummy.updateMatrix();
    // Store fronds buried by autumn duff last so a season change only changes the draw count.
    const buried = inWoods && (i + 0.5) / shrubs.count < woodsFloor(s, center, offset);
    const slot = buried ? shrubs.count - ++buriedCount : shrubCount++;
    shrubs.setMatrixAt(slot, dummy.matrix);
    shrubs.setColorAt(slot, grassTint.copy(leaves).lerp(pale, smooth(0.51, 0.87, cover)));
  }
  // Low shrubs take root in pockets along the edge of the debris, beneath treeline.
  const shrubLimit = Math.min(shrubs.count - buriedCount, shrubCount + 9);
  for (let i = Math.floor(random() * 23); i < tile.footslope.length && shrubCount < shrubLimit; i += 23) {
    const cover = tile.footslope[i], lateral = tile.groundOffsets[i * 4];
    if (cover < 0.23 || cover > 0.82 || Math.abs(lateral) > 190 || tile.normal[i * 3 + 1] < 0.78) continue;
    dummy.position.fromArray(tile.position, i * 3);
    if (dummy.position.y > timberline(world.shoreSection(-dummy.position.z), cover) || random() > 0.6) continue;
    dummy.position.y -= 0.08;
    dummy.rotation.set(0, random() * Math.PI * 2, 0);
    const size = 1.1 + random() * 1.65;
    dummy.scale.set(size, size * 0.59, size);
    dummy.updateMatrix();
    shrubs.setMatrixAt(shrubCount, dummy.matrix);
    shrubs.setColorAt(shrubCount++, grassTint.setRGB(0.31, 0.39 + 0.11 * cover, 0.18));
  }
  if (buriedCount) {
    shrubs.instanceMatrix.array.copyWithin(shrubCount * 16, (shrubs.count - buriedCount) * 16);
    shrubs.instanceColor.array.copyWithin(shrubCount * 3, (shrubs.count - buriedCount) * 3);
  }
  shrubs.count = shrubs.userData.allCount = shrubCount + buriedCount;
  shrubs.userData.autumnCount = shrubCount;
  if (buriedCount) shrubs.computeBoundingSphere();
  return { trees, broadleaves, rocks, nearStones, scanned, shrubs };
}

function delineators(world, start, end) {
  const stride = 32;
  const mesh = new THREE.InstancedMesh(roadPost, postMaterial, Math.ceil((end - start) / stride) * 2);
  let count = 0;
  for (let s = start + 12; s < end; s += stride) {
    for (const side of [-1, 1]) {
      if (world.turnoutWidth(s) * side > 0.1) continue;
      const lateral = side * 5.80;
      dummy.position.set(world.centerX(s) + lateral, world.terrainHeight(s, lateral), -s);
      dummy.rotation.set(0, world.routePose(s).yaw, 0);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      mesh.setMatrixAt(count++, dummy.matrix);
    }
  }
  mesh.count = count;
  mesh.castShadow = mesh.receiveShadow = true;
  return mesh;
}

function railing(world, tile, id, start, end) {
  const step = 4;
  const capacity = Math.ceil((end - start) / step) * 2;
  const beams = new THREE.InstancedMesh(railBeam, railMaterial, capacity);
  const posts = new THREE.InstancedMesh(railPost, railMaterial, capacity * 2);
  let count = 0, postCount = 0;
  function post(x, y, s) {
    dummy.position.set(x, y + 0.53, -s);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.setScalar(1);
    dummy.updateMatrix();
    posts.setMatrixAt(postCount++, dummy.matrix);
  }
  function offset(row, side) {
    return side * (7.1 + Math.max(0, row.turnout * side));
  }
  function exposed(row, side) {
    const edge = offset(row, side);
    const downhill = world.sampleTerrain(row, edge) - world.sampleTerrain(row, edge + side * 14);
    return downhill > 2.25 || (downhill > 0.75 && world.shoreDistance(row, edge + side * 19) > -3);
  }
  for (let s = start; s < end; s += step) {
    const next = s + step;
    const row = world.section(s + step / 2), ahead = world.section(next + step / 2);
    for (const side of [-1, 1]) {
      if (!exposed(row, side)) continue;
      const edge = offset(world.section(s), side), farEdge = offset(world.section(next), side);
      const x = world.centerX(s) + edge, x1 = world.centerX(next) + farEdge;
      const y = tileSurface(tile, id, s, x), y1 = tileSurface(tile, id, next, x1);
      post(x, y, s);
      if (!exposed(ahead, side)) post(x1, y1, next);
      const length = Math.hypot(step, x1 - x, y1 - y);
      dummy.position.set((x + x1) / 2, (y + y1) / 2 + 0.91, -(s + next) / 2);
      dummy.rotation.set(0, Math.atan2(step, x1 - x), 0);
      dummy.rotateZ(Math.asin((y1 - y) / length));
      dummy.scale.set(length + 0.01, 1, 1);
      dummy.updateMatrix();
      beams.setMatrixAt(count++, dummy.matrix);
    }
  }
  beams.count = count;
  posts.count = postCount;
  return [beams, posts];
}

// Grass height, nearby debris and tire contacts often use the same
// tile. A revision invalidates both removed and replaced tiles.
function surfaceChunk(view, id, band) {
  const chunk = view.heightChunk;
  if (chunk && chunk.id === id && chunk.band === band && view.heightRevision === view.terrainRevision) return chunk;
  view.heightChunk = view.chunks.get(id + ':' + band);
  view.heightRevision = view.terrainRevision;
  return view.heightChunk;
}

export class WorldView {
  constructor(scene, assets, world, camera, renderer) {
    this.renderer = renderer;
    this.camera = camera;
    this.scene = scene;
    this.world = world;
    this.low = false;
    this.inFlight = null;
    this.readyTile = null;
    try {
      this.worker = new Worker(new URL('./terrain-worker.js', import.meta.url), { type: 'module' });
      this.worker.postMessage({ seed: world.seed, elevations: assets.elevations });
      this.worker.addEventListener('message', ({ data }) => {
        if (data.kind === 'horizon') {
          this.horizon.receivePage(data.page);
          return;
        }
        this.inFlight = null;
        this.readyTile = data;
      });
      this.worker.addEventListener('error', () => {
        this.inFlight = null;
        this.worker?.terminate();
        this.worker = null;
      });
    } catch {
      this.worker = null;
    }
    this.waterStrips = new Map();
    this.chunks = new Map();
    this.terrainRevision = 0;
    coniferMaterial.map = assets.canopy;
    this.conifer = assets.conifer;
    this.distantConifer = assets.distantConifer;
    grassMaterial.map = assets.clumps;
    aspenMaterial.map = assets.spray;
    this.tracks = new GrassTracks(world, renderer?.backend);
    this.canopy = canopyShade();
    applyMeadowWind(this.tracks, this.canopy);
    const grassImpostor = meadowImpostor(assets.meadowAtlasMap, this.tracks, this.canopy);
    this.meadow = new Meadow(scene, world, (s, x, lateral) => this.surfaceHeight(s, x, lateral),
      assets.leafLevels, camera.position, (s, x, lateral) => {
        const chunk = surfaceChunk(this, Math.floor(s / CHUNK_LENGTH), terrainBand(lateral));
        return chunk ? tileSurface(chunk.tile, chunk.id, s, x, chunk.band, chunk.tile.footslope) : 0;
      }, grassImpostor);
    this.cozy = uniform(1);
    this.winter = uniform(0);
    this.woodsCenter = uniform(0);
    this.autumn = uniform(0);
    this.meadowColor = uniform(new THREE.Color(0xffffff));
    this.treeImpostors = {};
    for (const [species, geometry] of Object.entries({ ...crowns, fir: this.conifer })) {
      const material = species === 'fir' ? coniferMaterial : aspenMaterial;
      this.treeImpostors[species] = makeTreeImpostor(species, geometry, assets.treeAtlases[species], material, this.autumn, this.winter);
    }
    this.treeline = new Treeline(scene, world, (s,x) => this.surfaceHeight(s,x), this.distantConifer, this.conifer, this.treeImpostors.fir);
    this.sunDirection = uniform(SUN.clone());
    this.skyTint = uniform(new THREE.Color(0xffffff));
    this.airTint = uniform(new THREE.Color(0xffffff));
    this.night = uniform(0);
    this.seasonalGround = new SeasonalGround(scene, world, (s, x, lateral) => this.surfaceHeight(s, x, lateral), assets.leaf);
    this.snow = new SnowSurface(scene, world, (s, x, lateral) => this.surfaceHeight(s, x, lateral));
    // The snow skirt and the terrain meet at the same height. Match their
    // sky occlusion there, then transition to the raised surface's lighting.
    const snowCoverage = this.snow.material.opacityNode;
    this.snow.material.aoNode = Fn((_, { context }) => context.traceReflection
      ? mixColor(this.canopy.ambient, 1, snowCoverage) : float(1), 'float')();
    aspenMaterial.maskNode = this.winter.lessThan(0.5).or(uv().x.greaterThan(0.73));
    // The fall palette is applied by instancing. Cancel it on pale bark and green-season leaves.
    const fallTint = this.autumn.mul(uv().x.lessThan(0.73));
    const woodsTint = instanceColor.r.greaterThanEqual(1.65).select(
      mixColor(instanceColor.max(0.01).reciprocal(), vec3(1), fallTint), vec3(1));
    const bark = uv().x.greaterThan(0.73);
    // The three UV ranges identify stem species; local cylinder UVs wrap a full bark scan.
    const barkUV = vec2(uv().x.sub(0.77).mul(5), uv().y.mul(0.86));
    this.barkMaps = { oak: assets.oak, maple: assets.maple };
    const oakBark = texture(assets.oak, barkUV), mapleBark = texture(assets.maple, barkUV);
    const isMaple = uv().x.greaterThan(2), isAspen = uv().x.lessThan(1);
    const scanned = isMaple.select(mapleBark.rgb, oakBark.rgb);
    const pale = texture(assets.spray).rgb.mul(luminance(mapleBark.rgb).mul(0.45).add(0.83));
    aspenMaterial.colorNode = treeColor(vec4(bark.select(isAspen.select(pale, scanned), materialColor.rgb).mul(woodsTint), materialColor.a));
    // Nearly edge-on twigs can collapse the bump derivative. A normalized
    // bark normal must have unit length. Keep the geometric normal when
    // the derivative has no usable direction.
    const barkNormal = isMaple.or(isAspen).select(
      bumpMap(mapleBark, 0.034), bumpMap(oakBark, 0.065)).toVar();
    const length2 = dot(barkNormal, barkNormal);
    aspenMaterial.normalNode = bark.and(length2.greaterThan(0.5)).and(length2.lessThan(1.5))
      .select(barkNormal, normalViewGeometry);
    const needles = texture(assets.canopy);
    const frost = smoothstep(0.12, 0.62, normalWorldGeometry.y.add(needles.g.mul(0.65))).mul(this.winter,0.79);
    // A coarser alpha sample distinguishes clusters from isolated needles.
    // Taper the bias on distant and edge-on cards before its footprint
    // grows large enough to pick up neighbouring trees in the atlas.
    const firAlpha = Fn((_, { context }) => {
      if (!context.firWeight) return needles.a;
      const footprint = uv().fwidth().mul(needles.size().xy.toVec2());
      const bias = smoothstep(3, 12, footprint.x.max(footprint.y)).oneMinus().mul(2.6);
      const cluster = texture(assets.canopy).bias(bias).a.toVar();
      const alpha = needles.a.toVar();
      const dx = uv().dFdx().toVar(), dy = uv().dFdy().toVar();
      If(context.firWeight.greaterThan(0), () => {
        // A rotated four-point footprint integrates the cutout in this
        // frame. Keep gradients in atlas space even on slanted cards.
        const support = smoothstep(0.045, 0.17, cluster);
        const cutoff = coniferMaterial.alphaTest;
        const tap = (x, y) => {
          const at = uv().add(dx.mul(x), dy.mul(y));
          // Limit each vote so a lone opaque texel cannot fill a pixel.
          return texture(assets.canopy, at).grad(dx, dy).a.mul(support).sub(cutoff).clamp(-0.16, 0.16);
        };
        const sum = tap(-0.375, -0.125).add(tap(0.125, -0.375), tap(0.375, 0.125), tap(-0.125, 0.375));
        alpha.assign(mixColor(needles.a, sum.mul(0.25).add(cutoff), context.firWeight));
      });
      return alpha;
    }, 'float')();
    coniferMaterial.colorNode = treeColor(vec4(mixColor(needles.rgb, color('#d6e1e8'), frost), firAlpha));
    const reliefMap = makeReliefTexture(assets.elevations);
    const offsets = attribute('groundOffsets', 'vec4');
    const duff = texture(assets.duff, positionWorld.xz.div(2.35));
    const woods = smoothstep(WOODS_CORE, WOODS_EDGE, positionWorld.z.add(this.woodsCenter).abs()).oneMinus();
    const floorCover = woods.mul(this.autumn, smoothstep(WOODS_INNER_WIDTH, WOODS_OUTER_WIDTH, offsets.x.abs()).oneMinus(),
      smoothstep(-2, 0.5, offsets.y).oneMinus(), smoothstep(0.53, 0.82, normalWorldGeometry.y));
    // Close to the eye, curled blades overlap on humus. The texture carries the bed into the distance.
    const duffAlpha = duff.a.mul(smoothstep(4, 21, positionWorld.sub(cameraPosition).length()).mul(0.82).add(0.18));
    const litterRelief = duffAlpha.mul(duff.g.mul(0.018).add(0.012), floorCover);
    this.weather = new Weather(scene);
    this.terrainMaterial = makeTerrainMaterial(reliefMap, assets, this.weather.rain, this.tracks, this.cozy, this.canopy.cover, this.winter, this.meadowColor, false, litterRelief);
    this.lowTerrainMaterial = makeTerrainMaterial(reliefMap, assets, this.weather.rain, this.tracks, this.cozy, this.canopy.cover, this.winter, this.meadowColor, true, litterRelief);
    for (const material of [this.terrainMaterial, this.lowTerrainMaterial]) {
      const humus = color('#5e4030').mul(material.colorNode.g.mul(0.8).add(0.72));
      material.colorNode = mixColor(material.colorNode, mixColor(humus, duff.rgb, duffAlpha), floorCover);
    }
    for (const material of [this.terrainMaterial, this.lowTerrainMaterial, grassImpostor.material, bladeMaterial, grassMaterial, flowerMaterial, understoryMaterial]) {
      material.aoNode = material.aoNode ? material.aoNode.mul(this.canopy.ambient) : this.canopy.ambient;
    }
    this.horizon = new Horizon(scene, world, this.terrainMaterial, this.chunks);
    this.roadMaterial = new THREE.MeshStandardNodeMaterial({
      vertexColors: false, map: assets.pavement, normalMap: assets.normal,
      normalScale: new THREE.Vector2(0.58, 0.58), roughnessMap: assets.rough, roughness: 0.97,
    });
    const pavement = texture(assets.pavement);
    const lateral = attribute('roadOffset', 'float');
    const wear = attribute('roadWear', 'vec4');
    const grain = texture(assets.rough).g;
    const wheelDistance = lateral.sub(wear.x).abs().sub(LANE_CENTER).abs().sub(0.81).abs();
    const tracks = smoothstep(0.10, wear.y.mul(0.29).add(0.46), wheelDistance).oneMinus()
      .mul(wear.y);

    // The signed distance crosses zero only at the repair. Taper both ends and filter the narrow seal at distance.
    const kink = lateral.mul(1.24).add(positionWorld.z.mul(0.023)).fract().sub(0.5).abs().mul(0.31);
    const distance = wear.z.add(kink, grain.sub(0.87).mul(0.36));
    const footprint = distance.fwidth().max(0.008);
    const width = wear.w.max(0);
    const seal = smoothstep(width, width.add(footprint), distance.abs()).oneMinus()
      .mul(width.mul(2).div(footprint).min(1));

    const binder = mixColor(vec3(luminance(pavement.rgb)), pavement.rgb, 0.21).mul(1.53, attribute('color', 'vec3'));
    const worn = binder.mul(tracks.mul(-0.48).add(1), seal.mul(-0.58).add(1));
    const wetEdge = varying(smoothstep(2.1, ROAD_EDGE, lateral.abs()));
    const frostAtEdge = wetEdge.pow(4)
      .mul(smoothstep(0.42, 0.68, texture(assets.rough, positionWorld.xz.div(3.5)).r), this.winter, 0.58);
    const dryColor = mixColor(worn, color('#c2cbd0'), frostAtEdge);
    const edgeWet = wetEdge.mul(0.43);
    const puddles = smoothstep(0.28, 0.69, texture(assets.rough, positionWorld.xz.div(17)).g);
    const wet = this.weather.rain.mul(this.winter.oneMinus(), puddles.mul(0.52).add(edgeWet, 0.24).min(1));
    // The dry WebGPU context excludes rain, but can still have frost.
    // Remove the puddle and ripple inputs from all three pavement outputs.
    this.roadMaterial.colorNode = Fn((_, { context }) => context.dryWeather
      ? dryColor : dryColor.mul(wet.mul(-0.55).add(1)), 'vec3')();
    const dryRoughness = mixColor(grain.mul(0.97, tracks.mul(-0.14).add(1)), 0.54, seal);
    // Water fills the fine aggregate valleys before it forms a puddle.
    // The surface normal must flatten together with the roughness change.
    const film = smoothstep(0.12, 0.91, wet);
    const scale = mixColor(0.58, 0.085, film);
    const pool = poolCoverage().mul(this.weather.rain, this.winter.oneMinus());
    const normalTexture = texture(assets.normal);
    this.roadMaterial.normalNode = Fn((_, { context }) => {
      if (context.dryWeather) return normalMap(normalTexture, vec2(0.58)).normalize();
      if (!context.traceReflection) return normalMap(normalTexture, vec2(scale));
      const base = normalMap(normalTexture, vec2(mixColor(scale, 0.022, pool)));
      const surface = film.mul(0.28).max(pool);
      const slope = rainSlope(positionWorld.xz, this.weather.clock, surface);
      const gradient = cameraViewMatrix.mul(vec4(slope.x, 0, slope.y, 0)).xyz;
      return base.add(gradient).normalize();
    }, 'vec3')();
    const roadRough = mixColor(dryRoughness, 0.14, wet);
    this.roadMaterial.roughnessNode = Fn((_, { context }) => {
      if (context.dryWeather) return dryRoughness;
      return context.traceReflection ? mixColor(roadRough, 0.096, pool) : roadRough;
    }, 'float')();
    const paintGrain = texture(assets.pavement, positionWorld.xz.div(5.8)).r;
    this.markingMaterial = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.91 });
    this.roadMaterial.userData.pavement = true;
    this.markingMaterial.userData.pavement = true;
    this.markingMaterial.userData.retro = 'stripe';
    this.markingMaterial.colorNode = vec3(smoothstep(0.017, 0.085, paintGrain).mul(0.45).add(0.51));
    this.markingMaterial.roughnessNode = this.weather.rain.mul(-0.62).add(0.91);
    this.rockMaterial = makeBoulderMaterial(assets.bedrock);
    this.rockModels = assets.rocks ?? [];
    this.sky = makeSky();

    scene.environmentIntensity = 0.48;

    this.skyLight = new THREE.HemisphereLight('#c2d9f6', '#8a805b', 0.82);
    this.sun = new THREE.DirectionalLight(daylight.day.sun, daylight.day.power);
    this.sun.position.copy(SUN).multiplyScalar(125);
    this.sun.castShadow = true;
    const sight = positionWorld.sub(cameraPosition).normalize();
    const clearNight = this.night.mul(this.weather.rain.oneMinus());
    const moonlit = nightSky(sight, this.sunDirection, assets.moon, assets.stars, clearNight);
    this.clouds = cloudLayer(this.sky, this.sunDirection, assets.clouds,
      this.weather.rain, clearNight, moonlit, renderer?.backend?.isWebGPUBackend);
    const elevation = positionWorld.sub(cameraPosition).normalize().y;
    const horizonTint = mixColor(color('#f2bda3'), color('#acbfdc'), smoothstep(0.01, 0.54, elevation));
    const cloudlight = this.sky.material.colorNode;
    // Preserve the blue upper sky at golden hour. Warm light is concentrated
    // toward the horizon and sun rather than tinting every reflection orange.
    const upperSky = smoothstep(0.06, 0.58, elevation).mul(this.night.oneMinus(), this.weather.rain.oneMinus());
    const skyTint = mixColor(this.skyTint, vec3(0.81, 0.90, 1.05), upperSky.mul(0.77));
    // Apply the same look to the sky and to cloud light in front of
    // terrain. Scale the additive horizon colour by the covered fraction.
    const grade = (rgb, coverage) => {
      const cozy = rgb.mul(0.46).add(horizonTint.mul(coverage, 0.75));
      const graded = mixColor(rgb, cozy, this.cozy.mul(0.54, this.weather.rain.oneMinus())).mul(skyTint);
      return mixColor(graded, rgb, clearNight);
    };
    this.sky.material.colorNode = grade(cloudlight.rgb, 1);
    this.clouds.grade = grade;
    this.skyProbe = skyEnvironment(this.sky, renderer);
    scene.environment = this.skyProbe.environment;
    this.mountainLight = mountainLight(world, this.sunDirection.value);
    const sunlight = this.mountainLight.visibility.mul(this.clouds.shadow);
    this.haze = uniform(1);
    // The terrain uses all 16 fragment texture slots. Move the low-frequency aerial
    // sky sample to its vertices in traced passes to make room for the headlight BVH.
    const aerialSky = Fn(([direction], builder) => {
      const sky = this.skyProbe.sample(direction);
      return builder.context.traceBeam && builder.material === this.terrainMaterial ? varying(sky) : sky;
    }, 'vec3');
    this.far = atmosphere(scene, this.mountainLight.visibilityAt, aerialSky, this.haze);
    // These surfaces remain dielectric in all seasons. Specialize only
    // fixed inputs so wet roads, snow and shorelines retain their gloss.
    for (const material of [this.terrainMaterial, this.lowTerrainMaterial, this.roadMaterial,
      this.markingMaterial, this.rockMaterial, grassMaterial, bladeMaterial, grassImpostor.material,
      flowerMaterial, understoryMaterial, coniferMaterial, aspenMaterial, this.seasonalGround.material,
      this.seasonalGround.flightMaterial, ...Object.values(this.treeImpostors).map(tree => tree.material)]) {
      if (!material.metalnessMap) material.metalnessNode ??= float(material.metalness);
      if (!material.roughnessMap) material.roughnessNode ??= float(material.roughness);
    }
    // These moving cutouts are absent from the static ray cache.
    for (const material of [grassMaterial, bladeMaterial, flowerMaterial, understoryMaterial,
      this.seasonalGround.material, this.seasonalGround.flightMaterial]) {
      material.userData.traceDetail = true;
    }
    // Only the clumps and individual blades share the same local height scale.
    grassMaterial.userData.traceBlade = bladeMaterial.userData.traceBlade = true;
    // These world-space batches stay fixed for their lifetime. Keep moving
    // instances (including loose leaves and snow) on full object motion.
    for (const material of [this.terrainMaterial, this.lowTerrainMaterial, this.roadMaterial,
      this.markingMaterial, postMaterial, railMaterial, coniferMaterial, this.treeImpostors.fir.material,
      this.rockMaterial, ...this.rockModels.map(scan => scan.material)]) {
      material.userData.cameraOnlyMotion = true;
    }
    aspenMaterial.leafCoverage = bark.select(0, 1);
    aspenMaterial.userData.broadleaf = true;
    for (const species of broadleafSpecies) this.treeImpostors[species].material.userData.broadleaf = true;
    const backlight = dot(positionWorld.sub(cameraPosition).normalize(), this.sunDirection).max(0).pow(3);
    for (const material of [grassMaterial, grassImpostor.material, bladeMaterial, flowerMaterial, aspenMaterial, ...broadleafSpecies.map(species => this.treeImpostors[species].material)]) {
      // These batches stay planted. rootedPosition reuses the drawn shape
      // across frames, even when the wind or wheel pressure changes.
      material.userData.cameraOnlyMotion = true;
      material.leafCoverage ??= float(1);
      const glow = diffuseColor.rgb.mul(backlight.mul(sunlight, 0.53).add(0.19).mul(this.airTint));
      // Traced views transmit the light arriving on the other side of the
      // leaf instead. Preserve the original approximation on the base pass.
      material.emissiveNode = Fn((_, { context }) => context.traceReflection ? vec3(0) : glow, 'vec3')();
    }
    // All objects in a pass share the light volume and moving shadows.
    // Update these together once per render, including the lake mirror.
    this.traceCenter = uniform(new THREE.Vector3()).setGroup(renderGroup);
    this.traceEnabled = uniform(0);
    this.traceMotion = uniform(0);
    this.canopyPhase = uniform(-1).setGroup(renderGroup);
    this.traceMin = uniform(new THREE.Vector3()).setGroup(renderGroup);
    this.traceMax = uniform(new THREE.Vector3()).setGroup(renderGroup);
    const traceRegion = traceCoverage(positionWorld.sub(this.traceCenter), this).mul(this.traceEnabled);
    this.water = makeWater(sunlight, assets.gravel, assets.bedrock, this.skyProbe.sample, this.sunDirection, this.airTint);
    // The half-resolution lake keeps the meadow clumps. Individual blades only resolve in the main view.
    camera.layers.enable(MEADOW_DETAIL_LAYER);
    camera.layers.enable(TREE_SHADOW_LAYER);
    this.water.reflector.getVirtualCamera(camera).layers.disable(MEADOW_DETAIL_LAYER);
    this.puddles = makePuddles(this.weather.clock);
    this.puddles.mirror.reflector.getVirtualCamera(camera).layers.disable(MEADOW_DETAIL_LAYER);
    scene.add(this.puddles.mirror.target);
    this.lowSun = new THREE.DirectionalLight(this.sun.color, this.sun.intensity);
    this.lowSun.target = this.sun.target;
    this.lowSun.castShadow = true;
    this.lowSun.shadow.shadowNode = sunlight;
    this.lowSun.visible = false;
    this.sun.shadow.mapSize.set(2048, 2048);
    Object.assign(this.sun.shadow.camera, { left: -56, right: 56, top: 56, bottom: -56, near: 10, far: 285 });
    this.sun.shadow.camera.updateProjectionMatrix();
    this.sun.shadow.normalBias = 0.068;
    this.sun.shadow.bias = -0.00022;
    this.sun.shadow.radius = 2.12;
    const leafDepth = this.sun.shadow.clone();
    leafDepth.camera.layers.set(CASTER_LAYER);
    if (renderer?.backend?.isWebGPUBackend) {
      leafDepth.mapSize.set(4096, 4096);
      primeTreeShadow(this.sun, this.conifer, coniferMaterial);
      primeTreeShadow(this.sun, crowns.aspen, aspenMaterial);
    }
    // Start fully occupied until the first traced view has packed its casters.
    this.treeRows = new Uint32Array(32).fill(0xffffffff);
    const occupied = uniformArray(this.treeRows, 'uint').setGroup(renderGroup);
    // Leave WebGL on the compact mask. WebGPU can also bound the depth
    // search for each tile without adding another sampled texture.
    if (renderer?.backend?.isWebGPUBackend) {
      this.treeDepths = new Float32Array(32 * 32);
      this.treeLight = { distance: SUN_DISTANCE, direction: this.sunDirection.value };
    }
    const nearest = this.treeDepths && uniformArray(this.treeDepths, 'float').setGroup(renderGroup);
    leafDepth.filterNode = canopyShadowFilter(this.canopyPhase, occupied, nearest);
    const solidDepth = this.sun.shadow.clone();
    solidDepth.filterNode = solidShadowFilter;
    // Both cameras share the sun projection. Disjoint layers draw each caster once.
    solidDepth.camera.layers.enable(MEADOW_DETAIL_LAYER);
    if (renderer?.backend?.isWebGPUBackend) primeSolidShadow(this.sun, solidDepth, rock, this.rockMaterial);
    this.traceShadows = [leafDepth, solidDepth];
    leafDepth.matrix = solidDepth.matrix = this.sun.shadow.matrix;
    const solidVisibility = new DepthVisibility(this.sun, solidDepth);
    if (renderer?.backend?.isWebGPUBackend) {
      this.solidVisibility = solidVisibility;
      solidVisibility.compact = new WeakSet();
    }
    const treeVisibility = new DepthVisibility(this.sun, leafDepth);
    const ordinaryVisibility = shadow(this.sun);
    this.shadowRight = uniform(new THREE.Vector3()).setGroup(renderGroup);
    this.shadowUp = uniform(new THREE.Vector3()).setGroup(renderGroup);
    this.detailedTreeShadows = uniform(1);
    this.shadowCenter = uniform(this.sun.target.position).setGroup(renderGroup);
    this.treeShadowCoverage = position => {
      const relative = position.sub(this.shadowCenter);
      const border = dot(relative, this.shadowRight).abs().max(dot(relative, this.shadowUp).abs());
      const depth = dot(relative, this.sunDirection).negate().add(SUN_DISTANCE);
      return smoothstep(39, 55, border).oneMinus().mul(this.detailedTreeShadows,
        smoothstep(10, 16, depth), smoothstep(279, 285, depth).oneMinus());
    };
    this.sun.shadow.shadowNode = Fn((_, builder) => {
      if (!builder.context.traceReflection) return ordinaryVisibility.mul(sunlight);
      const cover = this.treeShadowCoverage(positionWorld);
      const detailed = mixColor(vec3(1), treeVisibility, cover);
      // The terrain already uses 16 fragment textures. Cloud shadows vary across
      // hundreds of metres, so interpolate just this term on its terrain mesh.
      const sky = builder.material === this.terrainMaterial
        ? this.mountainLight.visibility.mul(varying(this.clouds.shadow)) : sunlight;
      // The backdrop contains only terrain at least 512 m from the eye.
      // It is outside the local shadow volume. Leave the two depth maps
      // for the main view so their pipelines stay in the same context.
      if (builder.context.distantTerrain) return vec3(sky);
      // Preserve high-frequency chassis and branch silhouettes when
      // secondary light is reconstructed from fewer spatial samples.
      // Full rain already attenuates the solar source to zero. Leave
      // lamp shadows and the diffuse sky independent of this branch.
      const visibility = vec3(0).toVar();
      // Standard diffuse and specular both multiply by max(N·L, 0).
      // Avoid filtering two shadow maps when neither can contribute.
      // Transmission, snow glints and vehicle coatings use other lobes.
      const material = builder.material;
      const standardReceiver = material === this.terrainMaterial || material === this.rockMaterial ||
        material === this.roadMaterial || material === this.markingMaterial ||
        material === coniferMaterial || material === this.treeImpostors.fir.material;
      const clear = this.weather.rain.lessThan(1);
      const lit = standardReceiver ? clear.and(normalView.dot(lightTargetDirection(this.sun)).greaterThan(0)) : clear;
      If(lit, () => {
        // Both atlases end at the same orthographic boundary. Fade both
        // caster groups there, even when moving rays rely on the maps.
        // Outside the shared footprint both maps have zero weight.
        // Avoid all blocker-distance taps there and in full terrain shade.
        const sunlightAtSurface = sky.toVar();
        visibility.assign(vec3(sunlightAtSurface));
        If(cover.greaterThan(0).and(sunlightAtSurface.greaterThan(0)), () => {
          const mapped = mixColor(vec3(1), solidVisibility.min(treeVisibility), cover);
          // The coarse solid map shadows the inside of the car across
          // narrow windows. Keep the vehicle on the traced sun path even
          // in motion. It still casts into the map used by the road.
          const vehicle = builder.material.userData.vehicle;
          const traced = vehicle ? traceRegion : traceRegion.mul(this.traceMotion.oneMinus());
          visibility.assign(mixColor(mapped, detailed, traced).mul(sunlightAtSurface));
        });
      });
      return visibility;
    })();
    scene.fogNode = this.clouds.through(scene.fogNode, grade);
    scene.fogNode = this.weather.mist(scene.fogNode, this.airTint, this.clouds.volume);
    this.sky.material.colorNode = this.weather.mist(this.sky.material.colorNode, this.airTint, this.clouds.volume);
    scene.add(this.sky, this.water.anchor, this.skyLight, this.lowSun, this.sun, this.sun.target);
  }

  build(id, band, tile) {
    const chunk = new THREE.Group();
    const start = id * CHUNK_LENGTH;
    const end = start + CHUNK_LENGTH;
    const world = this.world;
    const ground = new THREE.BufferGeometry();
    ground.setAttribute('position', new THREE.BufferAttribute(tile.position, 3));
    ground.setAttribute('normal', new THREE.BufferAttribute(tile.normal, 3));
    ground.setAttribute('reliefField', new THREE.BufferAttribute(tile.relief, 4));
    ground.setAttribute('groundOffsets', new THREE.BufferAttribute(tile.groundOffsets, 4));
    ground.setAttribute('footslope', new THREE.BufferAttribute(tile.footslope, 1));
    const groundMesh = new THREE.Mesh(ground, this.low ? this.lowTerrainMaterial : this.terrainMaterial);
    limitTerrainDraw(groundMesh, tile, this);
    groundMesh.receiveShadow = true;
    chunk.add(groundMesh);

    const detail = band === 0 ? wayside(world, tile, id, rock, this.rockMaterial) : [];
    for (const mesh of detail) chunk.add(mesh);
    let road, lines, pools, posts, rails = [];
    if (band === 0) {
      road = new THREE.Mesh(roadGeometry(world, id), this.roadMaterial);
      pools = new THREE.Mesh(puddleGeometry(world, tile, id), this.puddles.material);
      lines = new THREE.Mesh(markings(world, start, end), this.markingMaterial);
      road.receiveShadow = lines.receiveShadow = true;
      rails = railing(world, tile, id, start, end);
      rails.forEach(rail => { rail.castShadow = rail.receiveShadow = true; });
      posts = delineators(world, start, end);
      chunk.add(road, pools, lines, posts, ...rails);
    }

    const { trees, broadleaves, rocks, nearStones, scanned, shrubs } = scatter(world, tile, id, band, start, band === 0 ? this.rockModels : [], this.conifer, this.rockMaterial);
    for (const batch of [trees, ...broadleaves]) batch.layers.set(TREE_SHADOW_LAYER);
    trees.castShadow = rocks.castShadow = shrubs.castShadow = true;
    trees.receiveShadow = rocks.receiveShadow = shrubs.receiveShadow = true;
    chunk.add(trees, ...broadleaves, rocks, nearStones, ...scanned, shrubs);
    if (this.solidVisibility) {
      this.solidVisibility.compact.add(shrubs);
      for (const mesh of detail) if (mesh.geometry === rock) this.solidVisibility.compact.add(mesh);
    }
    // Chunk vertices and instance transforms are already in world space.
    // LOD swaps and wind never move the enclosing objects. Keep parent
    // updates enabled, but avoid composing an identity for each draw pass.
    chunk.matrixAutoUpdate = false;
    for (const mesh of chunk.children) mesh.matrixAutoUpdate = false;
    this.chunks.set(id + ':' + band, { id, band, tile, chunk, groundMesh, outcrops: new Map(), road, lines, pools, posts, rails, detail, trees, broadleaves, rocks, nearStones, scanned, shrubs, treeCount: trees.count });
    this.scene.add(chunk);
    this.terrainRevision++;
  }

  surfaceHeight(s, x, lateral = x - this.world.centerX(s)) {
    const id = Math.floor(s / CHUNK_LENGTH);
    const band = terrainBand(lateral);
    const chunk = surfaceChunk(this, id, band);
    if (!chunk) return this.world.terrainHeight(s, lateral);
    const ground = tileSurface(chunk.tile, id, s, x, band);
    const patch = chunk.outcrops.get(Math.floor(x / CHUNK_LENGTH));
    return patch ? outcropHeight(patch, id, s, x, ground) : ground;
  }

  updateWater(first, last, current) {
    if (first === this.waterFirst && last === this.waterLast) return;
    const range = Math.ceil(horizonRange(this.low) / CHUNK_LENGTH);
    const near = id => id >= first && id <= last;
    for (const [id, mesh] of this.waterStrips) {
      if (near(id) || (mesh?.userData.hasLake && Math.abs(id - current) <= range)) continue;
      if (mesh) {
        this.scene.remove(mesh);
        mesh.geometry.dispose();
        mesh.dispose();
        mesh.children.forEach(child => child.dispose());
      }
      this.waterStrips.delete(id);
    }
    this.waterFirst = first;
    this.waterLast = last;
    for (let id = current - range; id <= current + range; id++) {
      if (this.waterStrips.has(id)) continue;
      if (!near(id) && !this.world.lakeWithin((id + 0.5) * CHUNK_LENGTH, CHUNK_LENGTH / 2)) continue;
      const data = buildWater(this.world, id);
      let mesh = null;
      if (data) {
        const surface = new THREE.BufferGeometry();
        surface.setAttribute('position', new THREE.BufferAttribute(data.position, 3));
        surface.setAttribute('channel', new THREE.BufferAttribute(data.channel, 2));
        surface.setAttribute('obstacle', new THREE.BufferAttribute(data.obstacle, 3));
        surface.setAttribute('flow', new THREE.BufferAttribute(data.flow, 3));
        surface.setAttribute('banks', new THREE.BufferAttribute(data.banks, 2));
        surface.setAttribute('waterDepth', new THREE.BufferAttribute(data.depth, 1));
        surface.setIndex(new THREE.BufferAttribute(data.index, 1));
        surface.computeVertexNormals();
        mesh = new THREE.Mesh(surface, data.hasLake && !this.low ? this.water.material : this.water.lowMaterial);
        mesh.matrixAutoUpdate = false;
        mesh.userData.hasLake = data.hasLake;
        if (data.boulders.length) {
          const stones = new THREE.InstancedMesh(rock, this.rockMaterial, data.boulders.length);
          for (const [i, b] of data.boulders.entries()) {
            dummy.position.set(b.x, b.level - 0.32 * b.radius, -b.station);
            dummy.rotation.set(0, b.angle, 0);
            dummy.scale.set(b.radius, Math.max(b.radius, b.depth + 0.2), b.radius * 0.91);
            dummy.updateMatrix();
            stones.setMatrixAt(i, dummy.matrix);
          }
          stones.matrixAutoUpdate = false;
          stones.castShadow = stones.receiveShadow = true;
          mesh.add(stones);
        }
        this.scene.add(mesh);
      }
      this.waterStrips.set(id, mesh);
    }
  }

  update(car, low, eager = false) {
    this.woodsCenter.value = this.world.aspenWoodsCenter(car.s) ?? car.s + 1e6;
    const current = Math.floor(car.s / CHUNK_LENGTH);
    const lateral = car.x - this.world.centerX(car.s);
    const along = Math.cos(car.heading);
    const across = Math.sin(car.heading);
    const reach = low ? 9 : 12;
    const backwards = Math.ceil(mix(3, reach, smooth(-0.55, 0.36, -along)));
    const forwards = Math.ceil(mix(3, reach, smooth(-0.55, 0.36, along)));
    this.updateWater(current - backwards, current + forwards, current);
    const sideRange = low ? 740 : 910;
    const left = terrainBand(lateral - sideRange - Math.max(0, -across) * 410);
    const right = terrainBand(lateral + sideRange + Math.max(0, across) * 410);
    const fits = (id, band) => id >= current - backwards && id <= current + forwards && band >= left && band <= right;
    for (const [key, { id, band, chunk }] of this.chunks) {
      if (fits(id, band)) continue;
      for (const mesh of chunk.children) {
        // Instances share geometry. Every mesh owns a renderer entry until disposal.
        if (!mesh.isInstancedMesh) mesh.geometry.dispose();
        mesh.dispose();
      }
      this.scene.remove(chunk);
      this.chunks.delete(key);
      this.terrainRevision++;
    }

    if (this.readyTile) {
      const { id, band, tile } = this.readyTile;
      this.readyTile = null;
      if (fits(id, band) && !this.chunks.has(id + ':' + band)) this.build(id, band, tile);
    }

    let closest = null;
    for (let id = current - backwards; id <= current + forwards; id++) {
      for (let band = left; band <= right; band++) {
        if (this.chunks.has(id + ':' + band)) continue;
        if (eager) {
          this.build(id, band, buildTerrain(this.world, id, band));
          continue;
        }
        const [from, to] = bandBounds(band);
        const distance = Math.hypot((id - current) * CHUNK_LENGTH, Math.max(from - lateral, lateral - to, 0));
        if (!closest || distance < closest.distance) closest = { id, band, distance };
      }
    }
    if (closest) {
      const { id, band, distance } = closest;
      if (!this.worker || distance < 146) {
        this.build(id, band, buildTerrain(this.world, id, band));
      } else if (this.inFlight === null) {
        this.inFlight = id + ':' + band;
        this.worker.postMessage({ id, band, seed: this.world.seed });
      }
    }

    const column = Math.floor(car.x / CHUNK_LENGTH);
    for (const entry of this.chunks.values()) {
      updateOutcrops(this.world, entry, current, column, low ? 1 : 2, this.rockMaterial);
    }
    this.canopy.update(car, this.chunks, this.terrainRevision);
    if (this.season === 'autumn') this.seasonalGround.updateAspens(car, this.chunks, this.terrainRevision);
    this.mountainLight.update(car, eager);
    this.horizon.update(car, low, this.terrainRevision, eager);
    if (this.worker && !eager && !closest && this.inFlight === null) this.horizon.prefetch(this.worker);
    this.treeline.update(car, low, eager, this.camera, this.horizon.focal);
    if (!this.winter.value) this.meadow.update(car, low, eager);
    else if (eager) this.snow.update(car.x, -car.s);
    const currentBand = terrainBand(lateral);
    for (const { id, band, pools, detail, trees, broadleaves, rocks, nearStones, scanned, shrubs, treeCount } of this.chunks.values()) {
      const rowDistance = Math.abs(id - current);
      if (pools) pools.visible = rowDistance <= 1 && Math.abs(lateral) < 90;
      const near = rowDistance <= 1 && band === currentBand;
      for (const mesh of detail) {
        mesh.visible = rowDistance <= (low ? 1 : 2) && Math.abs(lateral) < 680;
        mesh.castShadow = near;
      }
      trees.visible = treeCount > 0 && rowDistance <= (low ? 6 : 8);
      trees.count = treeCount;
      selectTreeLOD(trees, this.camera, this.horizon.focal, this.treeImpostors.fir,
        near && !low ? this.conifer : this.distantConifer, trees.visible && !near);
      const castsNearby = rowDistance <= 1 && Math.abs(band - currentBand) <= 1;
      trees.castShadow = castsNearby && trees.geometry !== this.treeImpostors.fir.geometry;
      for (const batch of broadleaves) {
        batch.visible = batch.count > 0 && rowDistance <= (low ? 3 : 6);
        const tree = near && !low ? crowns[batch.name] : distantCrowns[batch.name];
        selectTreeLOD(batch, this.camera, this.horizon.focal, this.treeImpostors[batch.name],
          this.winter.value ? bareTree(tree) : tree, batch.visible && !near);
        batch.castShadow = castsNearby && batch.geometry !== this.treeImpostors[batch.name].geometry;
      }
      const useScans = near && !low && scanned.length > 0;
      rocks.visible = !useScans;
      nearStones.visible = useScans;
      for (const batch of scanned) batch.visible = useScans && batch.count > 0;
      trees.count = low ? Math.floor(treeCount * 0.69) : treeCount;
      shrubs.count = this.autumn.value ? shrubs.userData.autumnCount : shrubs.userData.allCount;
      shrubs.visible = !low && shrubs.count > 0 && near;
    }
  }

  setLook(cozy) {
    this.cozy.value = cozy ? 1 : 0;
    if (this.timeOfDay) this.setClimate(this.season, this.timeOfDay);
  }

  setClimate(season, time) {
    const light = daylight[time], plants = seasons[season];
    if (time !== this.timeOfDay) {
      this.sunDirection.value.fromArray(light.direction).normalize();
      this.clouds.setLight(time);
      this.sky.sunPosition.value.copy(this.sunDirection.value).multiplyScalar(8000);
      this.skyTint.value.set(light.sky);
      this.airTint.value.set(light.air);
      this.night.value = Number(time === 'night');
      this.mountainLight.invalidate();
    }
    this.weather.setHeadlights(time === 'night' || time === 'dusk');
    this.water.causticDay.value = Number(time !== 'night');
    this.timeOfDay = time;
    this.skyLight.color.set(this.cozy.value ? '#e6d7ee' : '#c2d9f6').lerp(this.skyTint.value,0.35);
    this.skyLight.groundColor.set(plants.winter ? '#bfcee0' : '#938970');
    this.sky.solarVisibility.value = 1 - this.weather.rain.value;
    this.skyProbe.update(this.renderer, this.sky.position, this.skyLight.groundColor, light.ambient * 0.32, this.clouds.clock.value);
    this.skyLight.intensity = (this.cozy.value ? 1.14 : 0.82) * light.ambient;
    this.sun.color.set(light.sun);
    this.lowSun.color.copy(this.sun.color);
    this.sun.intensity = this.lowSun.intensity = light.power * (this.cozy.value ? 0.84 : 1);
    if (this.winter.value && !plants.winter) this.snow.clear();
    if (this.season !== season) {
      this.seasonalGround.clear();
      for (const species of broadleafSpecies) this.treeImpostors[species].setBare(plants.winter);
    }
    this.season = season;
    this.autumn.value = Number(season === 'autumn');
    this.winter.value = plants.winter;
    this.puddles.material.visible = Boolean(this.weather.rain.value && !plants.winter);
    this.meadowColor.value.set(plants.meadow);
    aspenMaterial.color.set(plants.foliage);
    grassMaterial.color.set(plants.grass);
    bladeMaterial.color.copy(grassMaterial.color);
    coniferMaterial.color.set(plants.winter ? '#c8d5db' : '#ffffff');
    this.meadow.setAutumn(season === 'autumn');
    this.meadow.showFlowers = season === 'spring' || season === 'summer';
    if (plants.winter) for (const {mesh} of this.meadow.farCells.values()) mesh.visible = false;
    for (const {mesh, flowers, blades} of this.meadow.cells.values()) {
      mesh.visible = !plants.winter;
      for (const group of flowers) group.visible = this.meadow.showFlowers;
      if (plants.winter) for (const group of blades ?? []) group.visible = false;
    }
  }

  setQuality(low) {
    this.far.value = horizonRange(low) - 320;
    this.low = low;
    this.sun.visible = !low;
    this.lowSun.visible = low;
    this.detailedTreeShadows.value = Number(!low);
    this.horizon.material = low ? this.lowTerrainMaterial : this.terrainMaterial;
    for (const { mesh } of this.horizon.pages.values()) mesh.material = this.horizon.material;
    for (const { groundMesh } of this.chunks.values()) {
      groundMesh.material = low ? this.lowTerrainMaterial : this.terrainMaterial;
    }
    for (const water of this.waterStrips.values()) {
      if (water) water.material = water.userData.hasLake && !low ? this.water.material : this.water.lowMaterial;
    }
  }

  animate(time, camera, car, model, traced = false, movingCinematic = false) {
    if (this.season === 'autumn') {
      this.seasonalGround.updateBeds(camera.position, this.chunks, this.terrainRevision);
      this.seasonalGround.prepareReturn(car, this.chunks);
    }
    // Both directional maps use explicit caster layers and the same sun
    // projection for the eye and every mirror. Refresh once per scene
    // update, even if several cameras draw the scene before the next one.
    for (const shadow of this.traceShadows) {
      shadow.autoUpdate = false;
      shadow.needsUpdate = this.weather.rain.value < 1;
    }
    this.weather.update(time, camera, model, (s, x) => this.surfaceHeight(s, x), traced);
    if (this.puddles.material.visible) {
      // One mirror follows the local grade; distant pools fade before the road bends away from that plane.
      const s = -camera.position.z;
      const grade = (this.world.roadHeight(s + 2) - this.world.roadHeight(s - 2)) / 4;
      const plane = this.puddles.mirror.target;
      plane.position.set(this.world.centerX(s), this.world.roadHeight(s, ROAD_EDGE) + 0.03, -s);
      plane.rotation.x = -Math.PI / 2 + Math.atan(grade);
    }
    this.sky.position.copy(camera.position);
    windTime.value = time;
    this.water.clock.value = time;
    this.clouds.clock.value = time;
    this.skyProbe.follow(this.renderer, camera.position, time, traced && movingCinematic);
    const s = car.s + Math.cos(car.heading) * 31;
    const x = car.x + Math.sin(car.heading) * 31;
    const target = this.sun.target.position.set(x, this.surfaceHeight(s, x), -s);
    // Anchor the shadow texels in the light's plane as the car moves through the woods.
    const direction = this.sunDirection.value;
    const right = this.shadowRight.value.set(direction.z, 0, -direction.x).normalize();
    const up = this.shadowUp.value.crossVectors(direction, right);
    const texel = (this.sun.shadow.camera.right - this.sun.shadow.camera.left) / this.sun.shadow.mapSize.x;
    for (const axis of [right, up]) {
      const projected = target.dot(axis);
      target.addScaledVector(axis, Math.round(projected / texel) * texel - projected);
    }
    this.sun.position.copy(this.sun.target.position).addScaledVector(this.sunDirection.value, SUN_DISTANCE);
    this.lowSun.position.copy(this.sun.position);
  }

  updateTreeShadows(camera) {
    if (this.weather.rain.value === 1) return;
    const target = this.sun.target.position, radius = this.sun.shadow.camera.right;
    const right = this.shadowRight.value, up = this.shadowUp.value;
    // Wet pavement has a third, tilted mirror. Keep all local casters
    // if that mirror is ever enabled during partial rain.
    // Only lake materials use the reflected camera. Streams sample the sky.
    let waterY = null;
    for (const mesh of this.waterStrips.values()) {
      if (mesh?.material === this.water.material) {
        waterY = this.water.anchor.position.y;
        break;
      }
    }
    const reaches = this.puddles.material.visible ? null :
      shadowReceivers(camera, this.sun, this.sunDirection.value, waterY);
    if (this.solidVisibility) {
      this.solidVisibility.solidView = reaches && solidShadowView(target, right, up, radius, reaches);
    }
    const rows = this.treeRows;
    rows.fill(0);
    this.treeDepths?.fill(this.sun.shadow.camera.far);
    for (const { trees, broadleaves } of this.chunks.values()) {
      updateTreeCasters(trees, target, right, up, radius, reaches, rows, this.treeDepths, this.treeLight);
      for (const batch of broadleaves) updateTreeCasters(batch, target, right, up, radius, reaches, rows, this.treeDepths, this.treeLight);
    }
  }
}
