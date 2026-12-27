import * as THREE from 'three/webgpu';
import { float, Fn, If, renderGroup, texture, uniform } from 'three/tsl';
import { ROAD_EDGE, smooth } from './route.js';

const TILE = 32, SPACING = 0.25, TILE_SPAN = TILE * SPACING;
const TILES = 12, SIZE = TILES * TILE, SPAN = SIZE * SPACING;
const RECOVERY = 0.65;

// CPU tiles belong to the drive. The shader only needs the window around the viewer.
export class GrassTracks {
  constructor(world, backend) {
    this.world = world;
    this.bodyPixels = new Map();
    this.clock = 0;
    this.visibleTreads = false;
    this.tiles = new Map();
    this.data = new Uint8Array(SIZE * SIZE * 2);
    this.map = new THREE.DataTexture(this.data, SIZE, SIZE, THREE.RGFormat);
    this.firstRow = 0;
    this.lastRow = SIZE - 1;
    this.map.minFilter = this.map.magFilter = THREE.LinearFilter;
    if (backend?.isWebGPUBackend) {
      // Keep the two pressure channels together. A tire or recovering
      // footprint usually changes only a few rows of the 96 m window.
      const bytesPerRow = SIZE * 2;
      let uploaded;
      this.map.source.dataReady = false;
      this.map.onUpdate = () => {
        const texture = backend.get(this.map).texture;
        const partial = texture === uploaded && this.firstRow <= this.lastRow;
        const y = partial ? this.firstRow : 0;
        const rows = partial ? this.lastRow - y + 1 : SIZE;
        backend.device.queue.writeTexture({ texture, origin: [0, y, 0] },
          this.data.subarray(y * bytesPerRow, (y + rows) * bytesPerRow),
          { bytesPerRow }, [SIZE, rows, 1]);
        uploaded = texture;
        this.firstRow = SIZE;
        this.lastRow = -1;
      };
    }
    this.map.needsUpdate = true;
    this.origin = uniform(new THREE.Vector2()).setGroup(renderGroup);
    this.active = uniform(0).setGroup(renderGroup);
    this.wheels = [];
    this.contact = new THREE.Vector3();
    const sample = vegetation => Fn(([point]) => {
      const uv = point.sub(this.origin).div(SPAN);
      const result = float(0).toVar();
      If(this.active.greaterThan(0).and(uv.greaterThan(0).all()).and(uv.lessThan(1).all()), () => {
        const load = texture(this.map, uv).level(0);
        result.assign(vegetation ? load.r.max(load.g) : load.r);
      });
      return result;
    });
    this.pressure = sample(false);
    this.plantPressure = sample(true);
  }

  // A new window must overwrite all old GPU rows, even if it stays
  // empty until another tire or the chassis touches grass.
  clearWindow() {
    this.data.fill(0);
    this.firstRow = 0;
    this.lastRow = SIZE - 1;
  }

  // Accumulate edits until the renderer actually samples the map.
  markRow(index) {
    if (this.firstRow === 0 && this.lastRow === SIZE - 1) return;
    const row = Math.floor(index / (SIZE * 2));
    this.firstRow = Math.min(this.firstRow, row);
    this.lastRow = Math.max(this.lastRow, row);
  }

  reset(tiles = new Map()) {
    this.previousBody = null;
    this.bodyPixels.clear();
    this.visibleTreads = false;
    this.tiles = tiles;
    this.left = undefined;
    this.clearWindow();
    this.wheels.length = 0;
    this.active.value = 0;
    this.map.needsUpdate = true;
  }

  center(x, z) {
    const left = Math.floor(x / TILE_SPAN) - TILES / 2;
    const top = Math.floor(z / TILE_SPAN) - TILES / 2;
    if (left === this.left && top === this.top) return;
    this.left = left;
    this.top = top;
    this.origin.value.set(left * TILE_SPAN, top * TILE_SPAN);
    if (!this.tiles.size && !this.bodyPixels.size) return;
    this.clearWindow();
    let visible = false;
    for (let j = 0; j < TILES; j++) {
      for (let i = 0; i < TILES; i++) {
        const tile = this.tiles.get((left + i) + ',' + (top + j));
        if (!tile) continue;
        visible = true;
        for (let row = 0; row < TILE; row++) {
          const start = ((j * TILE + row) * SIZE + i * TILE) * 2;
          for (let col = 0; col < TILE; col++) this.data[start + col * 2] = tile[row * TILE + col];
        }
      }
    }
    this.visibleTreads = visible;
    for (const pixel of this.bodyPixels.values()) {
      const index = this.windowIndex(pixel.i, pixel.j);
      if (index < 0 || !pixel.value) continue;
      this.data[index + 1] = pixel.value;
      visible = true;
    }
    this.active.value = Number(visible);
    if (visible) this.map.needsUpdate = true;
  }

  update(root, tires, grounded, focus) {
    this.center(focus.x, -focus.s);
    if (!grounded) {
      this.wheels.length = 0;
      return;
    }
    root.updateWorldMatrix(true, false);
    let changed = false;
    for (const [i, tire] of tires.entries()) {
      const point = this.contact.copy(tire.pivot.position).applyMatrix4(root.matrixWorld);
      const lateral = point.x - this.world.centerX(-point.z);
      const verge = Math.abs(lateral) - ROAD_EDGE - Math.max(0, this.world.turnoutWidth(-point.z) * Math.sign(lateral));
      if (verge < 0.48) {
        this.wheels[i] = null;
        continue;
      }
      const previous = this.wheels[i] ?? point;
      const distance = Math.hypot(point.x - previous.x, point.z - previous.z);
      if (this.wheels[i] && distance < 0.035) continue;
      const steps = distance < 8 ? Math.max(1, Math.ceil(distance / (SPACING * 0.75))) : 1;
      for (let j = 1; j <= steps; j++) {
        // Include blades that lean over the edge of the tread.
        const stamped = this.stamp(
          THREE.MathUtils.lerp(previous.x, point.x, j / steps),
          THREE.MathUtils.lerp(previous.z, point.z, j / steps),
          tire.halfWidth + 0.32,
        );
        changed ||= stamped;
      }
      (this.wheels[i] ??= new THREE.Vector3()).copy(point);
    }
    if (changed) {
      this.visibleTreads = true;
      this.active.value = 1;
      this.map.needsUpdate = true;
    }
  }

  stamp(x, z, radius) {
    const cx = x / SPACING - 0.5, cz = z / SPACING - 0.5;
    const reach = radius / SPACING;
    let changed = false;
    for (let j = Math.ceil(cz - reach); j <= cz + reach; j++) {
      for (let i = Math.ceil(cx - reach); i <= cx + reach; i++) {
        const coverage = 1 - ((i - cx) ** 2 + (j - cz) ** 2) / (reach * reach);
        if (coverage <= 0) continue;
        const tx = Math.floor(i / TILE), tz = Math.floor(j / TILE);
        const key = tx + ',' + tz;
        let tile = this.tiles.get(key);
        if (!tile) {
          tile = new Uint8Array(TILE * TILE);
          this.tiles.set(key, tile);
        }
        const index = (j - tz * TILE) * TILE + i - tx * TILE;
        const pressure = Math.round(255 * Math.min(1, coverage * 1.75));
        if (tile[index] >= pressure) continue;
        tile[index] = pressure;
        const visible = this.windowIndex(i, j);
        if (visible >= 0) {
          this.data[visible] = pressure;
          this.markRow(visible);
          changed = true;
        }
      }
    }
    return changed;
  }

  windowIndex(i, j) {
    const col = i - this.left * TILE, row = j - this.top * TILE;
    return col >= 0 && col < SIZE && row >= 0 && row < SIZE ? (row * SIZE + col) * 2 : -1;
  }

  // The green channel is short lived and never enters the saved tire tiles.
  pressBody(root, footprint, grounded, dt) {
    this.clock += dt;
    if (grounded) {
      root.updateWorldMatrix(true, false);
      const m = root.matrixWorld.elements;
      const { halfWidth, halfLength, centerZ } = footprint;
      const x = m[12] + m[8] * centerZ, z = m[14] + m[10] * centerZ;
      const old = this.previousBody;
      const distance = old ? Math.hypot(x - old.x, z - old.z) : 0;
      const steps = distance < 8 ? Math.max(1, Math.ceil(distance / (halfLength * 0.5))) : 1;
      for (let step = 1; step <= steps; step++) {
        const t = step / steps;
        const cx = old ? old.x + (x - old.x) * t : x;
        const cz = old ? old.z + (z - old.z) * t : z;
        this.stampBody(cx, cz, m, halfWidth, halfLength, this.clock - dt * (1 - t));
      }
      this.previousBody = { x, z };
    } else this.previousBody = null;
    if (!this.bodyPixels.size) return;

    let visible = this.visibleTreads, changed = false;
    for (const [key, pixel] of this.bodyPixels) {
      pixel.value = Math.round(246 * smooth(0, RECOVERY, pixel.until - this.clock));
      const index = this.windowIndex(pixel.i, pixel.j);
      if (index >= 0) {
        visible ||= pixel.value > 0;
        if (this.data[index + 1] !== pixel.value) {
          this.data[index + 1] = pixel.value;
          this.markRow(index);
          changed = true;
        }
      }
      if (!pixel.value) this.bodyPixels.delete(key);
    }
    this.active.value = Number(visible);
    if (changed) this.map.needsUpdate = true;
  }

  stampBody(x, z, m, halfWidth, halfLength, when) {
    // Invert the chassis's projected right/forward axes so roll, pitch and heading follow the model.
    const det = m[0] * m[10] - m[2] * m[8];
    if (Math.abs(det) < 0.01) return;
    const rx = Math.abs(m[0]) * halfWidth + Math.abs(m[8]) * halfLength;
    const rz = Math.abs(m[2]) * halfWidth + Math.abs(m[10]) * halfLength;
    for (let j = Math.floor((z - rz) / SPACING); j <= (z + rz) / SPACING; j++) {
      const station = -(j + 0.5) * SPACING;
      const road = this.world.centerX(station), turnout = this.world.turnoutWidth(station);
      const left = road - ROAD_EDGE + Math.min(0, turnout) - 0.48;
      const right = road + ROAD_EDGE + Math.max(0, turnout) + 0.48;
      if (x - rx >= left && x + rx <= right) continue;
      for (let i = Math.floor((x - rx) / SPACING); i <= (x + rx) / SPACING; i++) {
        const px = (i + 0.5) * SPACING;
        if (px >= left && px <= right) continue;
        const dx = px - x, dz = -station - z;
        const side = (m[10] * dx - m[8] * dz) / det, along = (m[0] * dz - m[2] * dx) / det;
        const edge = Math.min(halfWidth - Math.abs(side), halfLength - Math.abs(along));
        if (edge <= 0) continue;
        const key = i + ',' + j;
        const until = when + RECOVERY * Math.min(1, edge / SPACING);
        const pixel = this.bodyPixels.get(key);
        if (pixel) pixel.until = Math.max(until, pixel.until);
        else this.bodyPixels.set(key, { i, j, until, value: 0 });
      }
    }
  }
}
