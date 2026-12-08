import * as THREE from 'three/webgpu';
import { float, Fn, If, texture, uniform } from 'three/tsl';
import { ROAD_EDGE } from './route.js';

const TILE = 32, SPACING = 0.25, TILE_SPAN = TILE * SPACING;
const TILES = 12, SIZE = TILES * TILE, SPAN = SIZE * SPACING;

// CPU tiles belong to the drive. The shader only needs the window around the viewer.
export class GrassTracks {
  constructor(world) {
    this.world = world;
    this.tiles = new Map();
    this.data = new Uint8Array(SIZE * SIZE);
    this.map = new THREE.DataTexture(this.data, SIZE, SIZE, THREE.RedFormat);
    this.map.minFilter = this.map.magFilter = THREE.LinearFilter;
    this.map.needsUpdate = true;
    this.origin = uniform(new THREE.Vector2());
    this.active = uniform(0);
    this.wheels = [];
    this.contact = new THREE.Vector3();
    this.pressure = Fn(([point]) => {
      const uv = point.sub(this.origin).div(SPAN);
      const result = float(0).toVar();
      If(this.active.greaterThan(0).and(uv.greaterThan(0).all()).and(uv.lessThan(1).all()), () => {
        result.assign(texture(this.map, uv).level(0).r);
      });
      return result;
    });
  }

  reset(tiles = new Map()) {
    this.tiles = tiles;
    this.left = undefined;
    this.data.fill(0);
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
    if (!this.tiles.size) return;
    this.data.fill(0);
    let visible = false;
    for (let j = 0; j < TILES; j++) {
      for (let i = 0; i < TILES; i++) {
        const tile = this.tiles.get((left + i) + ',' + (top + j));
        if (!tile) continue;
        visible = true;
        for (let row = 0; row < TILE; row++) {
          this.data.set(tile.subarray(row * TILE, (row + 1) * TILE), (j * TILE + row) * SIZE + i * TILE);
        }
      }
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
        const col = i - this.left * TILE, row = j - this.top * TILE;
        if (col >= 0 && col < SIZE && row >= 0 && row < SIZE) {
          this.data[row * SIZE + col] = pressure;
          changed = true;
        }
      }
    }
    return changed;
  }
}
