import * as THREE from 'three/webgpu';
import { uploadInstances } from './tree-casters.js';
import { grassMaterial, grassTuft, flowerMaterial, bladeMaterial, bladeRange, meadowCenter, meadowRange } from './forest.js';
import { CHUNK_LENGTH, LANE_CENTER, noise, randomFor, ROAD_EDGE, smooth } from './route.js';
import { wildflower } from './wildflowers.js';
import { gravelWidth } from './terrain.js';
import { woodsFloor } from './aspen-woods.js';

const CELL = 16, TILES_PER_PAGE = 3, FAR_CELL = CELL * TILES_PER_PAGE;
const PATCHES_PER_TILE = 6;
export const MEADOW_DETAIL_LAYER = 1;
const patch = grassTuft();
const species = ['lupine', 'arnica', 'everlasting'].map(kind => ({
  near: wildflower(kind), far: wildflower(kind, true),
}));
const identity = new THREE.Matrix4();
const tuft = new THREE.Object3D();
const tint = new THREE.Color();
const plant = new THREE.Object3D();

function meadowPrimer(geometry, material, layer) {
  const mesh = new THREE.InstancedMesh(geometry, material, 1);
  if (material !== flowerMaterial) mesh.setColorAt(0, new THREE.Color());
  mesh.frustumCulled = false;
  mesh.receiveShadow = true;
  mesh.layers.set(layer);
  return mesh;
}

function writeTuft(mesh, index, pose, dx, ds, color) {
  pose.updateMatrix();
  // Fit the root plane to the hillside while stems grow vertically.
  const m = pose.matrix.elements;
  m[1] = dx * m[0] - ds * m[2];
  m[9] = dx * m[8] - ds * m[10];
  mesh.setMatrixAt(index, pose.matrix);
  // Let Three allocate and initialize the color attribute on first use.
  // Subsequent tufts can write straight into that typed buffer.
  if (mesh.instanceColor) mesh.instanceColor.setXYZ(index, color.r, color.g, color.b);
  else mesh.setColorAt(index, color);
}

// Wind and plant size both fade to zero at the outer radius. Beyond
// it every vertex lands on its root. Skip only a trailing run so the
// remaining instances keep their order, colors and motion history.
function trimCollapsed(group, radius, count = group.instanceMatrix.count) {
  const { array } = group.instanceMatrix;
  const x = Math.fround(meadowCenter.value.x), z = Math.fround(meadowCenter.value.y);
  const limit = (radius + 0.01) ** 2;
  let n = count;
  while (n > 0) {
    const root = (n - 1) * 16 + 12;
    if ((array[root] - x) ** 2 + (array[root + 2] - z) ** 2 <= limit) break;
    n--;
  }
  group.count = n;
  group.visible = n > 0;
}

// Planting transforms never change. The main camera can draw a compact
// copy while the lake retains the whole patch and its original IDs.
const plantViews = new WeakMap();
const bound = new THREE.Sphere();
function meadowView(batch, layer) {
  let record = plantViews.get(batch);
  if (!record) {
    const copy = new THREE.InstancedMesh(batch.geometry, batch.material, batch.instanceMatrix.count);
    copy.boundingSphere = batch.boundingSphere;
    if (batch.material === bladeMaterial) copy.instanceColor = batch.instanceColor.clone();
    copy.visible = false;
    copy.receiveShadow = batch.receiveShadow;
    copy.matrixAutoUpdate = false;
    batch.parent.add(copy);
    record = { batch, copy, ids: new Int32Array(batch.instanceMatrix.count).fill(-1) };
    plantViews.set(batch, record);
  }
  record.copy.layers.set(layer);
  return record;
}

export function visibleMeadow(batch, view, layer) {
  if (!batch.visible || !batch.count || !view.intersectsObject(batch)) return;
  const record = meadowView(batch, layer);
  const { copy, ids } = record;
  copy.geometry = batch.geometry;
  const n = copyVisible(batch, view, copy, 0, ids);
  copy.count = n;
  copy.visible = n > 0 && n < batch.count;
  if (n < batch.count) return record;
}

function copyVisible(batch, view, copy, n, ids, group) {
  const blade = batch.material === bladeMaterial;
  const src = batch.instanceMatrix.array;
  const cx = Math.fround(meadowCenter.value.x), cz = Math.fround(meadowCenter.value.y);
  const range = blade ? bladeRange.value : meadowRange.value;
  const reach2 = (range.y + 0.01) ** 2;
  let first = Infinity, end = 0;
  for (let i = 0; i < batch.count; i++) {
    const m = i * 16;
    const root = bound.center.fromArray(src, m + 12);
    const d2 = (root.x - cx) ** 2 + (root.z - cz) ** 2;
    if (d2 > reach2) continue;
    if (blade) {
      const fade = 1 - smooth(range.x, range.y, Math.sqrt(d2));
      // All blade meshes fit within 0.71 m of the root in XZ. The first
      // and third matrix columns also lift the tuft on sloped ground.
      // Track pressure adds at most 0.22 m laterally and reduces the
      // gust to 22%. Both are linear in pressure, so bound both endpoints.
      const height = src[m + 5];
      const wind = 0.27 * height;
      const side = 0.71 * Math.sqrt(src[m] ** 2 + src[m + 2] ** 2) + Math.max(wind, 0.22 + wind * 0.22);
      const up = 0.71 * Math.sqrt(src[m + 1] ** 2 + src[m + 9] ** 2) + 0.39 * height;
      root.y += 0.3 * height * fade;
      bound.radius = Math.sqrt(side * side + up * up) * fade + 0.03;
    } else {
      // Both detail levels fit within 0.47 m of the middle of the stem.
      // The sphere includes the root, so distance and shade can only
      // contract the plant into it. Full pressure shortens the stem and
      // adds at most 0.28 m sideways plus 22% of the usual gust.
      const x = src[m + 4], y = src[m + 5], z = src[m + 6];
      const scale = Math.sqrt(x * x + y * y + z * z);
      root.x += x * 0.42;
      root.y += y * 0.42;
      root.z += z * 0.42;
      const wind = 0.27 * scale;
      bound.radius = 0.47 * scale + Math.max(wind, 0.28 + wind * 0.22) + 0.03;
    }
    if (!view.intersectsSphere(bound)) continue;
    if (ids[n] !== i || (group && group.sources[n] !== batch.id)) {
      ids[n] = i;
      if (group) group.sources[n] = batch.id;
      copy.instanceMatrix.copyAt(n, batch.instanceMatrix, i);
      if (blade) copy.instanceColor.copyAt(n, batch.instanceColor, i);
      first = Math.min(first, n);
      end = n + 1;
    }
    n++;
  }
  if (group) {
    group.first = Math.min(group.first, first);
    group.end = Math.max(group.end, end);
  } else if (end) {
    uploadInstances(copy.instanceMatrix, first, end);
    if (blade) uploadInstances(copy.instanceColor, first, end);
  }
  return n;
}

// Keep each patch's visibility and detail selection. The traced view
// reprojects grass and flowers by position, independent of draw slot.
// Each species and detail level has its own geometry.
export function meadowDraws(scene, layer) {
  const draws = new Map();
  return {
    add(batch, view) {
      if (!batch.visible || !batch.count || !view.intersectsObject(batch)) return false;
      let group = draws.get(batch.geometry);
      if (!group) {
        const blade = batch.material === bladeMaterial;
        const draw = new THREE.InstancedMesh(batch.geometry, batch.material, blade ? 1536 : 4096);
        if (blade) draw.setColorAt(0, tint);
        draw.matrixAutoUpdate = false;
        draw.receiveShadow = true;
        draw.frustumCulled = false;
        draw.layers.set(layer);
        draw.count = 0;
        draw.visible = false;
        // Instance indices are local to a square. Keep the planting
        // mesh ID as well, without retaining unloaded squares.
        const size = draw.instanceMatrix.count;
        group = { draw, ids: new Int32Array(size).fill(-1), sources: new Float64Array(size),
          first: Infinity, end: 0 };
        draws.set(batch.geometry, group);
        scene.add(draw);
      }
      const { draw } = group;
      // Fall back to the original square on overflow, even for a
      // wider field of view or a future increase in planting density.
      if (draw.count + batch.count > draw.instanceMatrix.count) return false;
      draw.count = copyVisible(batch, view, draw, draw.count, group.ids, group);
      return true;
    },
    submit() {
      for (const group of draws.values()) {
        const { draw, first, end } = group;
        if (!draw.count) continue;
        if (end) {
          uploadInstances(draw.instanceMatrix, first, end);
          if (draw.instanceColor) uploadInstances(draw.instanceColor, first, end);
          group.first = Infinity;
          group.end = 0;
        }
        draw.visible = true;
      }
    },
    end() {
      for (const { draw } of draws.values()) {
        draw.visible = false;
        draw.count = 0;
      }
    },
  };
}

// The three levels in meadow-leaves.glb share vertex buffers. The
// coarser meshes index scattered blades. Keep the original triangle
// order and bounds, but fetch only their vertices in draw order.
function packBladeGeometry(geometry) {
  const { index, attributes } = geometry;
  if (!index || geometry.groups.length || Object.keys(geometry.morphAttributes).length ||
      Object.values(attributes).some(a => a.isInterleavedBufferAttribute)) return geometry;
  const order = [...new Set(index.array)];
  if (order.length === attributes.position.count) return geometry;
  const remap = new Uint32Array(attributes.position.count);
  order.forEach((old, i) => { remap[old] = i; });
  const packed = new THREE.BufferGeometry();
  packed.setIndex(new THREE.BufferAttribute(index.array.map(i => remap[i]), 1));
  for (const [name, source] of Object.entries(attributes)) {
    const array = new source.array.constructor(order.length * source.itemSize);
    const attr = new THREE.BufferAttribute(array, source.itemSize, source.normalized);
    order.forEach((old, i) => attr.copyAt(i, source, old));
    packed.setAttribute(name, attr);
  }
  packed.setDrawRange(geometry.drawRange.start, geometry.drawRange.count);
  packed.boundingBox = geometry.boundingBox?.clone() ?? null;
  packed.boundingSphere = geometry.boundingSphere?.clone() ?? null;
  return packed;
}

// A cell owns its samples in world space, so turning around reproduces each blade.
export class Meadow {
  constructor(scene, world, height, leafLevels = [], cameraPosition, footslope, impostor) {
    this.scene = scene;
    this.world = world;
    const random = randomFor(world.seed);
    this.patchX = random() * 1024;
    this.patchS = random() * 1024;
    this.height = height;
    this.leafLevels = leafLevels.map(packBladeGeometry);
    this.cameraPosition = cameraPosition;
    this.footslope = footslope;
    this.cells = new Map();
    this.spareCards = [];
    this.sparePages = [];
    this.farCells = new Map();
    this.impostor = impostor;
    this.showFlowers = true;
    this.stems = species.map(() => ({ buffer: new Float32Array(16 * 40), length: 0 }));
  }

  sampleCell(cx, cs, low, blooms, place) {
    const grid = low ? 10 : 17;
    const seed = this.world.seed ^ Math.imul(cx, 73856093) ^ Math.imul(cs, 19349663);
    const random = randomFor(seed), scatter = randomFor(seed ^ 0x518faa);
    const cellX = cx * CELL, cellS = cs * CELL;
    let hasWoods = false;
    const addFlowers = (kind, x, s, y, heading, size, lean, tilt, clearance) => {
      const phase = scatter() * Math.PI * 2;
      for (let stem = 0; stem < 5; stem++) {
        let px = x, ps = s, py = y, yaw = heading, scale = size;
        if (stem > 0) {
          const angle = phase + (stem + scatter() * 0.65) * Math.PI / 2;
          const radius = Math.min(clearance, (0.23 + 0.36 * scatter()) * (low ? 1.4 : 1));
          const dx = Math.cos(angle) * radius, ds = Math.sin(angle) * radius;
          // Reflect edge samples inward so streamed cells keep ownership of their roots.
          px += x + dx < cellX || x + dx >= cellX + CELL ? -dx : dx;
          ps += s + ds < cellS || s + ds >= cellS + CELL ? -ds : ds;
          py = this.height(ps, px);
          yaw = scatter() * Math.PI * 2;
          scale *= 0.86 + 0.26 * scatter();
        }
        plant.position.set(px, py - 0.018, -ps);
        plant.rotation.set(lean, yaw, tilt, 'YXZ');
        plant.scale.setScalar(scale);
        plant.updateMatrix();
        const stems = blooms[kind];
        if (stems.length === stems.buffer.length) {
          const grown = new Float32Array(stems.length * 2);
          grown.set(stems.buffer);
          stems.buffer = grown;
        }
        plant.matrix.toArray(stems.buffer, stems.length);
        stems.length += 16;
      }
    };
    const station = (cs + 0.5) * CELL;
    const woodsCenter = this.world.aspenWoodsCenter?.(station);
    const margin = 2;
    const cutoff = (this.world.shoreCeiling?.(station, CELL / 2) ?? Infinity) + margin;
    for (let i = 0; i < grid * grid; i++) {
      // Shuffle each cell’s stratified samples deterministically.
      const slot = (i * 47) % (grid * grid);
      const x = (cx + ((slot % grid) + random()) / grid) * CELL;
      const s = (cs + (Math.floor(slot / grid) + random()) / grid) * CELL;
      const center = this.world.centerX(s), offset = x - center;
      let verge = Math.abs(offset) - ROAD_EDGE - Math.max(0, this.world.turnoutWidth(s) * Math.sign(offset));
      if (verge < 0.48) continue;
      const y = this.height(s, x, offset);
      if (y < 0.2 || y > 220) continue;
      if (y <= cutoff) {
        const row = this.world.shoreSection ? this.world.shoreSection(s, center, y, margin) : this.world.section(s);
        if (row && y <= (row.water?.level ?? 0) + margin &&
            this.world.shoreDistance(row, x - row.x) > -3 - 2 * noise(x / 8, s / 8)) continue;
      }
      const cover = noise(x / 17, s / 21);
      const woods = woodsFloor(s, woodsCenter, offset);
      hasWoods ||= woods > 0;
      // The slope contribution is nonnegative. Reject guaranteed bare
      // spots before sampling the two neighboring terrain heights.
      const base = 0.035 + 0.16 * (1 - cover);
      const roll = random();
      if (roll < base + woods * 0.75) continue;
      const dx = this.height(s, x + 0.8, x + 0.8 - center) - y,
        ds = this.height(s + 0.8, x) - y;
      const grade = Math.hypot(dx, ds) / 0.8;
      const bare = 1 - 1 / Math.hypot(1, grade) + 0.23 * smooth(145, 510, y) + (0.5 - cover) * 0.34;
      const bareChance = base + 0.99 * smooth(0.10, 0.43, bare);
      if (roll < bareChance + woods * 0.75) continue;
      // Consume the same placement draws in every season, including cells straddling the woods.
      const heading = random() * Math.PI * 2, jitter = random(), shade = 0.95 + random() * 0.10;
      if (this.autumn && roll < bareChance + woods) continue;
      if (verge < 7) {
        // Keep the same placement draws beyond the verge, including in cells crossing the road.
        verge -= Math.max(0, gravelWidth(this.world.seed, s, Math.sign(offset)) - 0.75) * (1 - smooth(4, 7, verge));
        if (verge < 0.48) continue;
      }
      const debris = verge > 3 && this.footslope ? this.footslope(s, x, offset) : 0;
      if (jitter < debris * 0.89) continue;
      tuft.position.set(x, y - 0.018, -s);
      const cut = 0.32 + 0.68 * smooth(0.6, 3.8, verge);
      // The tallest local blade is 0.64 m. Neighbouring tufts share a growth height.
      const height = (1 + 0.94 * smooth(0.28, 0.72, cover)) * (0.97 + 0.06 * jitter) * cut;
      const width = Math.min((0.90 + 0.20 * jitter) * (low ? 2.10 : 1.56), verge * 0.70);
      let grassHeight = height * (1 - debris * 0.62);
      // Broad colonies cross cell boundaries. Fine noise breaks their margins into fingers and gaps.
      const field = 0.78 * noise(x / 36 + this.patchX, s / 45 + this.patchS)
        + 0.22 * noise(x / 4.8 - this.patchS, s / 5.7 + this.patchX);
      const colony = smooth(0.21, 0.32, Math.abs(field - 0.5));
      const pocket = smooth(0.77, 0.92, noise(x / 22 - this.patchX, s / 27 - this.patchS));
      const density = Math.max(colony, pocket);
      grassHeight *= 1 - 0.67 * colony;
      grassHeight -= Math.max(0, grassHeight - 0.92) * pocket;
      const blooming = jitter < density;
      if (blooms && blooming) {
        const local = noise(x / 8.7 - this.patchS, s / 9.2 + this.patchX);
        const pick = (heading / (Math.PI * 2) + local * 0.35) % 1;
        const dominant = field < 0.5 ? 0 : 1;
        const kind = pick < 0.54 ? dominant : pick < 0.78 ? 1 - dominant : 2;
        const size = 0.92 + (shade - 0.95) * 2.8, lean = 1.4 * (shade - 1), tilt = 0.09 * (jitter - 0.5);
        addFlowers(kind, x, s, y, heading, size, lean, tilt, verge * 0.53);
        // Nearby stems fill the heart of a colony and share the existing species batch.
        if (jitter < 0.32 * density * density) {
          const spread = Math.min(verge * 0.30, 0.25 + (shade - 0.95) * 1.4);
          const px = x + Math.cos(heading) * spread, ps = s + Math.sin(heading) * spread;
          if (Math.floor(px / CELL) === cx && Math.floor(ps / CELL) === cs) {
            addFlowers(kind, px, ps, this.height(ps, px), heading + 2.4, size * 0.86, lean, tilt, (verge - spread) * 0.53);
          }
        }
      }
      tuft.scale.set(width, grassHeight, width);
      place(tuft, dx / 0.8, ds / 0.8, shade, heading, blooming, verge);
    }
    return hasWoods;
  }

  plant(cx, cs, low, far = false) {
    const job = this.buildCell(cx, cs, low, far);
    let step = job.next();
    while (!step.done) step = job.next();
    return step.value;
  }

  *buildCell(cx, cs, low, far) {
    const grid = far ? PATCHES_PER_TILE * TILES_PER_PAGE : low ? 10 : 17;
    let mesh, reuse;
    // Only distant cells yield during construction, and those skip flowers.
    const blooms = far ? [] : this.stems;
    for (const batch of blooms) batch.length = 0;
    let count = 0, hasWoods = false;
    if (far) {
      // Nine detailed cells share this draw. Each impostor summarizes the tufts in one 2.67 m square.
      const bins = new Array(grid * grid);
      const binWidth = FAR_CELL / grid;
      // Only the first heading in each bin becomes a rotation. Defer
      // building its quaternion until we emit the combined patch.
      const collect = (pose, dx, ds, shade, heading, blooming, verge) => {
        const col = Math.floor((pose.position.x - cx * FAR_CELL) / binWidth);
        const row = Math.floor((-pose.position.z - cs * FAR_CELL) / binWidth);
        const i = row * grid + col;
        const bin = bins[i] ??= { n: 0, x: 0, s: 0, y: 0, height: 0, area: 0, flowers: 0,
          radius2: 0, dx: 0, ds: 0, heading, verge: 0 };
        const x = pose.position.x - (cx * FAR_CELL + col * binWidth);
        const s = -pose.position.z - (cs * FAR_CELL + row * binWidth);
        const w = pose.scale.x;
        bin.n++;
        bin.x += x;
        bin.s += s;
        bin.y += pose.position.y;
        bin.radius2 += x * x + s * s;
        bin.height += pose.scale.y;
        bin.area += w * w;
        bin.flowers += Number(blooming);
        bin.verge += verge;
        bin.dx += dx;
        bin.ds += ds;
      };
      for (let tile = 0; tile < TILES_PER_PAGE ** 2; tile++) {
        const x = cx * TILES_PER_PAGE + tile % TILES_PER_PAGE;
        const s = cs * TILES_PER_PAGE + Math.floor(tile / TILES_PER_PAGE);
        if (this.sampleCell(x, s, low, null, collect)) hasWoods = true;
        if (tile + 1 < TILES_PER_PAGE ** 2) yield;
      }
      // A turn can cancel this job at any yield. Only take a detached
      // page when all nine tiles are ready to publish in this frame.
      reuse = low === this.low && this.sparePages.pop();
      mesh = reuse || new THREE.InstancedMesh(this.impostor.geometry, this.impostor.material, grid * grid);
      // Let the nearby grass cards write depth before the distant
      // clumps sample and blend three views of the meadow atlas.
      mesh.renderOrder = 2;
      bins.forEach((bin, i) => {
        const n = bin.n, x = bin.x / n, s = bin.s / n;
        const spread = Math.max(0, bin.radius2 / n - x * x - s * s);
        // Fit the distribution of roots and limit sparse stands by their actual planted area.
        const width = Math.min(Math.sqrt(spread + 0.30 * bin.area / n), Math.sqrt(bin.area / 6), bin.verge / n * 0.32);
        tuft.position.set(cx * FAR_CELL + (i % grid) * binWidth + x, bin.y / n,
          -(cs * FAR_CELL + Math.floor(i / grid) * binWidth + s));
        tuft.rotation.y = bin.heading;
        // The baked clump contains eight tufts with a mean blade-height multiplier of about 1.4.
        tuft.scale.set(width, bin.height / n / 1.4, width);
        writeTuft(mesh, count++, tuft, bin.dx / n, bin.ds / n,
          tint.setRGB(bin.flowers >= n * 0.5 ? 2 : 1, 1, 1));
      });
    } else {
      reuse = low === this.low && this.spareCards.pop();
      mesh = reuse || new THREE.InstancedMesh(patch, grassMaterial, grid * grid);
      // Draw solid blades and ground before the overlapping grass cards.
      // Their depth can reject hidden cutouts before the texture and shadow
      // reads. Keep the cards opaque so they still write depth for the sky.
      mesh.renderOrder = 1;
      hasWoods = this.sampleCell(cx, cs, low, blooms, (pose, dx, ds, shade, heading) => {
        pose.rotation.y = heading;
        writeTuft(mesh, count++, pose, dx, ds, tint.setScalar(shade));
      });
    }
    // Placement comes from the instance matrices. Wind and tire tracks
    // move vertices in the shader, leaving the batch transform fixed.
    mesh.matrixAutoUpdate = false;
    if (reuse) {
      // Preserve the full distant page layout, including the unused
      // slots a fresh InstancedMesh initializes to identity and white.
      if (far) {
        for (let i = count; i < mesh.instanceMatrix.count; i++) mesh.setMatrixAt(i, identity);
        mesh.instanceColor?.array.fill(1, count * 3);
      }
      mesh.visible = true;
      mesh.userData.prepared = false;
      mesh.boundingBox = null;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    mesh.count = count;
    mesh.computeBoundingSphere();
    mesh.receiveShadow = true;
    this.scene.add(mesh);
    const flowers = [];
    for (const [kind, matrices] of blooms.entries()) {
      if (!matrices.length) continue;
      const group = new THREE.InstancedMesh(species[kind].near, flowerMaterial, matrices.length / 16);
      group.matrixAutoUpdate = false;
      group.userData.flower = species[kind];
      group.instanceMatrix.array.set(matrices.buffer.subarray(0, matrices.length));
      group.computeBoundingSphere();
      group.receiveShadow = true;
      group.visible = this.showFlowers;
      this.scene.add(group);
      flowers.push(group);
    }
    // Grass buffers reserve a whole grid. Keep the actual planting count
    // independent of the current draw so a return trip restores every root.
    return { mesh, planted: count, flowers, cx, cs, low, hasWoods };
  }

  // Forest starts can be hundreds of metres from the first visible
  // clump. Submit one of each grass material while the traced scene
  // warms up, behind the camera and outside the entire growth radius.
  warmGrass(camera) {
    const behind = camera.getWorldDirection(new THREE.Vector3()).multiplyScalar(-200).add(camera.position);
    // Keep a detached instance of each material. Even the near blades
    // can lose their last pipeline user in dense woods or over water.
    if (!this.grassPrimers) {
      const layers = [[patch, grassMaterial], [this.leafLevels[0], bladeMaterial]];
      if (this.impostor) layers.push([this.impostor.geometry, this.impostor.material]);
      this.grassPrimers = layers.filter(([geometry]) => geometry)
        .map(([geometry, material]) => meadowPrimer(geometry, material, MEADOW_DETAIL_LAYER));
    }
    if (!this.showFlowers) return this.submitPrimers(this.grassPrimers, behind);
    // Crossing open water can unload every flowering cell. Retain one
    // main-view draw so the first roadside patch reuses the pipeline.
    this.flowerPrimer ??= meadowPrimer(species[0].near, flowerMaterial, MEADOW_DETAIL_LAYER);
    return this.submitPrimers([...this.grassPrimers, this.flowerPrimer], behind);
  }

  // A deep-water recovery can expose dozens of roadside batches at once.
  // Three prepares their buffers and bindings before checking the instance
  // count. Submit a few hidden batches with zero instances as we approach
  // water, then restore the exact scene state even if rendering fails.
  warmReturn() {
    const { x, y: z } = meadowCenter.value;
    const lane = this.world.centerX(-z) + LANE_CENTER;
    if (Math.abs(x - lane) < CELL || this.height(-z, x) > this.world.waterLevel(-z, x) + 1.5) return;
    const staged = [];
    const prepare = (group, geometry) => {
      if (group.visible || !group.frustumCulled || group.userData.prepared) return false;
      staged.push([group, group.geometry, group.count]);
      group.userData.prepared = true;
      group.geometry = geometry;
      group.frustumCulled = false;
      group.count = 0;
      group.visible = true;
      return true;
    };
    const reach2 = (bladeRange.value.y + 4) ** 2;
    // The traced view draws individual blades in shared buffers, and
    // the lake mirror never draws them. Spend those three preparation
    // slots on the grass cards and flowers used after the camera cut.
    const budget = 5;
    let patches = 0, pending;
    for (const cell of this.cells.values()) {
      // The return camera looks along the road from just behind the car.
      if (!cell.planted || cell.cs * CELL < -z - CELL) continue;
      const dx = Math.max(cell.cx * CELL - lane, lane - (cell.cx + 1) * CELL, 0);
      const ds = Math.max(cell.cs * CELL + z, -z - (cell.cs + 1) * CELL, 0);
      const d2 = dx * dx + ds * ds;
      if (d2 >= meadowRange.value.y ** 2) continue;
      if (patches < budget && prepare(cell.mesh, cell.mesh.geometry)) patches++;
      if (this.showFlowers && patches < budget) {
        for (const flower of cell.flowers) {
          if (flower.visible) continue;
          // Partly visible cells use a different instance buffer in the
          // main view. Warm that draw within the same per-frame budget.
          const far = flower.userData.flower.far;
          if (prepare(meadowView(flower, MEADOW_DETAIL_LAYER).copy, far) && ++patches === budget) break;
          if (prepare(flower, far) && ++patches === budget) break;
        }
      }
      if (d2 >= reach2 || !this.leafLevels.length) continue;
      if (!cell.blades) pending ??= cell;
    }
    // Split at most one existing patch into blade batches for the next
    // pass. Normal distance culling decides when they become visible.
    if (pending) {
      pending.blades = this.leafGroups(pending);
      for (const group of pending.blades) group.visible = false;
    }
    if (!staged.length) return;
    return () => {
      for (const [group, geometry, count] of staged) {
        group.visible = false;
        group.count = count;
        group.frustumCulled = true;
        group.geometry = geometry;
      }
    };
  }

  // The mirror has one colour attachment and excludes individual blades.
  // The near cards, distant atlas and flowers each need a separate
  // pipeline, even when the main camera draws the same patch.
  warmReflection(behind, layer) {
    this.reflectedGrass ??= meadowPrimer(patch, grassMaterial, layer);
    const batches = [this.reflectedGrass];
    if (this.impostor) {
      this.reflectedImpostor ??= meadowPrimer(this.impostor.geometry, this.impostor.material, layer);
      batches.push(this.reflectedImpostor);
    }
    if (this.showFlowers) {
      this.reflectedFlowers ??= meadowPrimer(species[0].near, flowerMaterial, layer);
      batches.push(this.reflectedFlowers);
    }
    return this.submitPrimers(batches, behind);
  }

  submitPrimers(batches, behind) {
    const transform = new THREE.Matrix4().makeTranslation(behind.x, behind.y, behind.z);
    for (const mesh of batches) {
      mesh.setMatrixAt(0, transform);
      mesh.instanceMatrix.needsUpdate = true;
      this.scene.add(mesh);
    }
    return () => this.scene.remove(...batches);
  }

  setAutumn(autumn) {
    if (this.autumn === autumn) return;
    this.autumn = autumn;
    for (const cells of [this.cells, this.farCells]) {
      for (const [key, cell] of cells) {
        if (!cell.hasWoods) continue;
        this.remove(cell);
        cells.delete(key);
      }
    }
    this.cx = undefined;
  }

  update(car, low, eager = false) {
    const cx = Math.floor(car.x / CELL),
      cs = Math.floor(car.s / CELL);
    const radius = low ? 4 : 5;
    bladeRange.value.set(low ? 7 : 14, low ? 16 : 29);
    meadowCenter.value.set(car.x, -car.s);
    meadowRange.value.set(low ? 14 : 24, low ? 35 : 55);
    if (this.impostor) this.impostor.range.value.set(low ? 68 : 110, low ? 90 : 145);
    if (this.cx !== cx || this.cs !== cs || this.low !== low) {
      const partial = new Map();
      if (this.cx !== undefined && this.low === low) {
        for (const job of this.pending) if (job.build) partial.set(job.key, job.build);
      }
      const step = this.low === low && Math.abs(cx - this.cx) <= 1 && Math.abs(cs - this.cs) <= 1;
      if (!step) {
        for (const pool of [this.spareCards, this.sparePages]) {
          for (const mesh of pool) mesh.dispose();
          pool.length = 0;
        }
      }
      this.cx = cx;
      this.cs = cs;
      this.low = low;
      this.pending = [];
      // A long crossing can put the road beyond the normal grass ring.
      // Keep a few detailed rows around the return lane. They still use
      // the usual planting budget and the live camera's visibility tests.
      const lane = this.world.centerX(car.s) + LANE_CENTER;
      const road = Math.floor(lane / CELL);
      // Stay inside the loaded outcrop columns used by surfaceHeight.
      const crossing = !low && this.world.waterLevel && Math.abs(cx - road) > 3 &&
        (Math.abs(cx - road) + 3) * CELL <= 2 * CHUNK_LENGTH &&
        this.height(car.s, car.x) <= this.world.waterLevel(car.s, car.x) + 1.5;
      const queue = (cells, span, reach, far) => {
        const col = Math.floor(car.x / span), row = Math.floor(car.s / span);
        const pool = far ? this.sparePages : this.spareCards;
        for (const [key, cell] of cells) {
          if (Math.hypot(cell.cx - col, cell.cs - row) <= reach + 0.6) continue;
          if (!far && crossing && Math.abs(cell.cx - road) <= 2 && cell.cs >= row - 1 && cell.cs <= row + 3) continue;
          // Retain enough detached grass cards for one diagonal cell step.
          // Reusing their identity preserves main and mirror bindings.
          this.remove(cell, step && cell.low === low && pool.length < 16 ? pool : null);
          cells.delete(key);
        }
        for (let x = col - reach; x <= col + reach; x++) {
          for (let s = row - reach; s <= row + reach; s++) {
            const key = x + ',' + s, distance = Math.hypot(x - col, s - row);
            if (distance > reach + 0.6 || cells.get(key)?.low === low) continue;
            const dx = Math.max(x * span - car.x, car.x - (x + 1) * span, 0);
            const ds = Math.max(s * span - car.s, car.s - (s + 1) * span, 0);
            const visibleRange = far ? this.impostor.range.value.y : meadowRange.value.y;
            const job = { key, x, s, priority: Math.hypot(dx, ds) / visibleRange, cells, far };
            if (far) job.build = partial.get(key);
            this.pending.push(job);
          }
        }
      };
      queue(this.cells, CELL, radius, false);
      if (crossing) {
        for (let x = road - 2; x <= road + 2; x++) {
          for (let s = cs - 1; s <= cs + 3; s++) {
            if (Math.hypot(x - cx, s - cs) <= radius + 0.6) continue;
            const key = x + ',' + s;
            if (this.cells.get(key)?.low === low) continue;
            // Normal jobs take priority, then the nearest road cells.
            const priority = 3 + Math.hypot(x - road, s - cs);
            this.pending.push({ key, x, s, priority, cells: this.cells, far: false });
          }
        }
      }
      if (this.impostor) queue(this.farCells, FAR_CELL, low ? 3 : 4, true);
      this.pending.sort((a, b) => b.priority - a.priority);
    }
    // A distant page costs nine detailed samples. Budget them individually while driving.
    let budget = eager ? Infinity : 4;
    while (this.pending.length && budget > 0) {
      const job = this.pending.at(-1);
      job.build ??= this.buildCell(job.x, job.s, low, job.far);
      const step = job.build.next();
      budget -= job.far ? 1 : 2;
      if (!step.done) continue;
      this.pending.pop();
      const previous = job.cells.get(job.key);
      job.cells.set(job.key, step.value);
      if (previous) this.remove(previous);
    }
    if (this.impostor) {
      this.impostor.flowering.value = Number(this.showFlowers);
      for (const { mesh, planted, cx: x, cs: s } of this.farCells.values()) {
        const dx = Math.abs((x + 0.5) * FAR_CELL - car.x), ds = Math.abs((s + 0.5) * FAR_CELL - car.s);
        const half = FAR_CELL / 2;
        mesh.visible = planted > 0 && Math.hypot(Math.max(0, dx-half), Math.max(0, ds-half)) < this.impostor.range.value.y
          && Math.hypot(dx+half, ds+half) > meadowRange.value.x;
        if (mesh.visible) trimCollapsed(mesh, this.impostor.range.value.y, planted);
      }
    }
    const reach = meadowRange.value.y;
    const leafDistance2 = (bladeRange.value.y + 4) ** 2;
    const near2 = (low ? 6 : 11) ** 2, middle2 = (low ? 13 : 20) ** 2;
    for (const cell of this.cells.values()) {
      const { mesh, cx: x, cs: s } = cell;
      const dx = Math.max(x * CELL - car.x, car.x - (x + 1) * CELL, 0);
      const ds = Math.max(s * CELL - car.s, car.s - (s + 1) * CELL, 0);
      const d2 = dx * dx + ds * ds;
      mesh.visible = d2 < reach * reach;
      for (const group of cell.flowers) {
        group.visible = this.showFlowers && mesh.visible;
        if (!group.visible) continue;
        trimCollapsed(group, reach);
        const distance = this.cameraPosition ? group.boundingSphere.distanceToPoint(this.cameraPosition) : Math.sqrt(d2);
        const flower = group.userData.flower;
        const range = (low ? 3 : 6) + (group.geometry === flower.near ? 1 : 0);
        group.geometry = distance < range ? flower.near : flower.far;
      }
      if (mesh.visible) trimCollapsed(mesh, reach, cell.planted);
      if (!cell.blades && this.leafLevels.length && d2 < (bladeRange.value.y + 8) ** 2) {
        cell.blades = this.leafGroups(cell);
      }
      for (const group of cell.blades ?? []) {
        const center = group.boundingSphere.center;
        const distance2 = (car.x - center.x) ** 2 + (car.s + center.z) ** 2;
        group.visible = distance2 < leafDistance2;
        if (group.visible) trimCollapsed(group, bladeRange.value.y);
        if (group.visible) {
          const eye2 = (this.cameraPosition.x - center.x) ** 2 + (this.cameraPosition.z - center.z) ** 2;
          group.geometry = this.leafLevels[eye2 < near2 ? 0 : eye2 < middle2 ? 1 : 2];
        }
      }
    }
  }

  remove(cell, pool = null) {
    this.scene.remove(cell.mesh);
    if (pool) pool.push(cell.mesh);
    else cell.mesh.dispose();
    for (const group of [...cell.flowers, ...(cell.blades ?? [])]) {
      const record = plantViews.get(group);
      if (record) {
        this.scene.remove(record.copy);
        record.copy.dispose();
        plantViews.delete(group);
      }
      this.scene.remove(group);
      group.dispose();
    }
  }

  leafGroups({ mesh, planted, cx, cs }) {
    // Cull the detailed leaves in four-metre blocks along the view frustum.
    const buckets = Array.from({ length: 16 }, () => []);
    const transforms = mesh.instanceMatrix.array;
    for (let i = 0; i < planted; i++) {
      const root = i * 16 + 12;
      const x = Math.min(3, Math.max(0, Math.floor((transforms[root] - cx * CELL) / 4)));
      const s = Math.min(3, Math.max(0, Math.floor((-transforms[root + 2] - cs * CELL) / 4)));
      buckets[s * 4 + x].push(i);
    }
    return buckets.filter(indices => indices.length).map(indices => {
      const group = new THREE.InstancedMesh(this.leafLevels[0], bladeMaterial, indices.length);
      group.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(indices.length * 3), 3);
      for (let i = 0; i < indices.length; i++) {
        group.instanceMatrix.copyAt(i, mesh.instanceMatrix, indices[i]);
        group.instanceColor.copyAt(i, mesh.instanceColor, indices[i]);
      }
      group.matrixAutoUpdate = false;
      group.layers.set(MEADOW_DETAIL_LAYER);
      group.computeBoundingSphere();
      group.receiveShadow = true;
      this.scene.add(group);
      return group;
    });
  }
}
