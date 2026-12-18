import * as THREE from 'three/webgpu';
import { CHUNK_LENGTH } from './route.js';
import { LENGTH, STRIPS, footprint, mountainPage } from './mountain-page.js';

export { mountainPage };

const CELL = 96;
const NEAR = 3150;

export function horizonRange(low) {
  return low ? 7600 : 13600;
}

// Each nearby terrain chunk replaces one strip in the distant mesh.
// All three central columns share band zero. Use floor for stations
// behind the origin so the last strip of page -1 is bit seven.
export function coveredStrips(chunks) {
  const bands = new Map();
  for (const { id, band } of chunks.values()) {
    let pages = bands.get(band);
    if (!pages) {
      pages = new Map();
      bands.set(band, pages);
    }
    const page = Math.floor(id / STRIPS);
    const bit = 1 << (id - page * STRIPS);
    pages.set(page, (pages.get(page) ?? 0) | bit);
  }
  return bands;
}

export class Horizon {
  constructor(scene, world, material, chunks) {
    this.scene = scene;
    this.chunks = chunks;
    this.world = world;
    this.material = material;
    this.pages = new Map();
    this.upgrades = new Map();
    this.prefetching = null;
    this.focal = 1000;
    this.revision = -1;
  }

  // Only use spare terrain-worker slots. A late result belongs to the
  // original candidate, which may already have left the upgrade band.
  prefetch(worker) {
    if (this.prefetching) return;
    for (const candidate of this.upgrades.values()) {
      if (candidate.data) continue;
      this.prefetching = candidate;
      const { col, p, divisions } = candidate;
      worker.postMessage({ kind: 'horizon', col, p, divisions });
      return;
    }
  }

  receivePage(data) {
    this.prefetching.data = data;
    this.prefetching = null;
  }

  update(car, low, revision, eager) {
    const x = car.x - this.world.centerX(car.s);
    const cx = Math.floor(x / CELL),
      cs = Math.floor(car.s / CELL);
    if (
      !this.pending &&
      this.cx === cx &&
      this.cs === cs &&
      this.low === low &&
      this.revision === revision &&
      this.lastFocal === this.focal
    )
      return;
    if (this.revision !== revision) this.coverage = coveredStrips(this.chunks);
    Object.assign(this, { cx, cs, low, revision, lastFocal: this.focal });
    const range = horizonRange(low);
    const skyline = low ? 3500 : 5600;
    const upgrades = new Map();
    const keep = new Set();
    const rows = new Map(); // Neighbouring pages sample the same road stations.
    let built = 0;
    this.pending = false;
    const radius = Math.ceil(range / 640) + 2;
    const center =
      Math.abs(x) < 960 ? Math.round(x / 640) : Math.sign(x) * (2 + Math.floor((Math.abs(x) - 960) / 768));
    const row = Math.floor(car.s / LENGTH);
    for (let col = center - radius; col <= center + radius; col++) {
      const { left, width, band } = footprint(col);
      const covered = this.coverage.get(band);
      const dx = Math.max(0, left - x, x - left - width);
      for (let p = row - Math.ceil(range / LENGTH); p <= row + Math.ceil(range / LENGTH); p++) {
        const dz = Math.max(0, p * LENGTH - car.s, car.s - (p + 1) * LENGTH);
        const distance = Math.hypot(dx, dz);
        if (distance > range) continue;
        const id = col + ':' + p;
        let entry = this.pages.get(id);
        const mask = covered?.get(p) ?? 0;
        // Build hidden pages during the initial load too. A single
        // terrain row can uncover several pages in the same frame.
        // Keep their meshes hidden until a strip is actually exposed.
        if (mask === 255 && !entry && !eager) continue;
        keep.add(id);
        const skylineStart = skyline + (entry?.divisions === 32 ? 350 : 0);
        const divisions = distance > skylineStart ? 16
          : !low && distance < (entry?.divisions === 64 ? 3600 : NEAR) ? 64 : 32;
        const candidate = this.upgrades.get(id);
        if (!entry || (mask !== 255 && divisions !== entry.divisions)) {
          if (!eager && built >= 2 && (entry || distance > 1750)) {
            this.pending = true;
            if (!entry) continue;
          } else {
            if (entry) {
              this.scene.remove(entry.mesh);
              entry.mesh.geometry.dispose();
            }
            // Even a ready upgrade must wait for the usual publication budget.
            const ready = candidate?.divisions === divisions ? candidate.data : null;
            const data = ready ?? mountainPage(this.world, col, p, divisions, rows);
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(data.position, 3));
            geometry.setAttribute('normal', new THREE.BufferAttribute(data.normal, 3));
            geometry.setAttribute('reliefField', new THREE.BufferAttribute(data.relief, 4));
            geometry.setAttribute('groundOffsets', new THREE.BufferAttribute(data.groundOffsets, 4));
            geometry.setAttribute('footslope', new THREE.BufferAttribute(new Float32Array(data.position.length / 3), 1));
            const capacity = data.lod.reduce((sum, levels) => sum + Math.max(...levels.map((l) => l.length)), 0);
            // Only a new strip signature needs an upload. DynamicDrawUsage
            // makes Three upload the full capacity on every subsequent draw.
            geometry.setIndex(new THREE.BufferAttribute(new Uint16Array(capacity), 1));
            geometry.computeBoundingSphere();
            const mesh = new THREE.Mesh(geometry, this.material);
            mesh.matrixAutoUpdate = false; // Page vertices are in world space.
            mesh.receiveShadow = true;
            this.scene.add(mesh);
            entry = { data, mesh, divisions, signature: -1 };
            built++;
            this.pages.set(id, entry);
          }
        }
        const { data, mesh } = entry;
        mesh.visible = mask !== 255;
        if (!mesh.visible) continue;
        // Start one cell ahead and retain overdue jobs while the build
        // budget defers them. Never change visibility or mesh LOD early.
        if ((entry.divisions === 16 && distance <= skyline + CELL) ||
            (!low && entry.divisions === 32 && distance <= NEAR + CELL)) {
          const target = entry.divisions * 2;
          upgrades.set(id, candidate?.divisions === target ? candidate : { col, p, divisions: target });
        }
        // Skyline strips have only one level, so distance cannot
        // change their index buffer while all strips remain exposed.
        if (entry.divisions === 16 && !mask && entry.signature === 0) continue;
        let signature = 0;
        const levels = data.errors.map((errors, k) => {
          const s = (p * STRIPS + k + 0.5) * CHUNK_LENGTH;
          const pixelsPerMeter = this.focal / Math.max(64, Math.hypot(dx, s - car.s) - CHUNK_LENGTH / 2);
          let level = 0;
          while (level + 1 < errors.length && errors[level + 1] * pixelsPerMeter < (low ? 6 : 2.2)) level++;
          if (mask & (1 << k)) level = 3;
          signature = signature * 4 + level;
          return level;
        });
        if (signature === entry.signature) continue;
        entry.signature = signature;
        let count = 0;
        const index = mesh.geometry.index;
        for (let k = 0; k < STRIPS; k++) {
          if (levels[k] === 3) continue;
          const triangles = data.lod[k][levels[k]];
          index.array.set(triangles, count);
          count += triangles.length;
        }
        index.clearUpdateRanges();
        index.addUpdateRange(0, count);
        index.needsUpdate = true;
        mesh.geometry.setDrawRange(0, count);
      }
    }
    this.upgrades = upgrades;
    for (const [id, { mesh }] of this.pages)
      if (!keep.has(id)) {
        this.scene.remove(mesh);
        mesh.geometry.dispose();
        this.pages.delete(id);
      }
  }
}
