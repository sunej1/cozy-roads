import * as THREE from 'three/webgpu';
import { Fn, attribute, color, materialNormal, materialColor, mix as blend, positionGeometry, smoothstep, uniform, vec3 } from 'three/tsl';
import { driftNormal } from './snow-optics.js';
import { CHUNK_LENGTH, LANE_CENTER, clamp, mix, noise, ROAD_EDGE, smooth } from './route.js';

const STEP = 0.2,
  CELLS = 40,
  TILE = STEP * CELLS;
const RADIUS = 2, SPAN = 2 * RADIUS + 1;
const TREAD_SIZE = 256, TEXEL = TILE / TREAD_SIZE;
const key = (x, z) => x + ',' + z;

// Signed millimetres in world space. Only driven tiles need a history.
export class Snowpack {
  constructor() {
    this.tiles = new Map();
    this.treads = new Map();
    this.dirty = new Set();
  }

  change(i, j, amount) {
    const x = Math.floor(i / CELLS),
      z = Math.floor(j / CELLS);
    const id = key(x, z);
    let tile = this.tiles.get(id);
    if (!tile) {
      if (this.tiles.size >= 512) {
        const oldest = this.tiles.keys().next().value;
        this.tiles.delete(oldest);
        this.treads.delete(oldest);
        this.dirty.add(oldest);
      }
      tile = new Int16Array(CELLS * CELLS);
      this.tiles.set(id, tile);
    }
    const col = i - x * CELLS,
      row = j - z * CELLS;
    const index = row * CELLS + col;
    tile[index] = clamp(tile[index] + amount, -520, 240);
    this.dirty.add(id);
    if (!col) this.dirty.add(key(x - 1, z));
    if (!row) this.dirty.add(key(x, z - 1));
    if (!row && !col) this.dirty.add(key(x - 1, z - 1));
  }

  at(i, j) {
    const x = Math.floor(i / CELLS),
      z = Math.floor(j / CELLS);
    return this.tiles.get(key(x, z))?.[(j - z * CELLS) * CELLS + i - x * CELLS] ?? 0;
  }

  offset(x, z) {
    const u = x / STEP,
      v = z / STEP,
      i = Math.floor(u),
      j = Math.floor(v);
    return (
      0.001 *
      mix(mix(this.at(i, j), this.at(i + 1, j), u - i), mix(this.at(i, j + 1), this.at(i + 1, j + 1), u - i), v - j)
    );
  }

  tread(x, z, tx, tz, travel) {
    // Resolve the tread blocks at 3 cm independently of the deformable 20 cm snow grid.
    for (let j = Math.floor((z - 0.22) / TEXEL); j <= Math.floor((z + 0.22) / TEXEL); j++) {
      for (let i = Math.floor((x - 0.22) / TEXEL); i <= Math.floor((x + 0.22) / TEXEL); i++) {
        const dx = (i + 0.5) * TEXEL - x, dz = (j + 0.5) * TEXEL - z;
        const across = Math.abs(dx * tz - dz * tx), along = dx * tx + dz * tz;
        if (across > 0.15 || Math.abs(along) > 0.085) continue;
        const cx = Math.floor(i / TREAD_SIZE), cz = Math.floor(j / TREAD_SIZE);
        const id = key(cx, cz);
        if (!this.tiles.has(id)) continue;
        let pixels = this.treads.get(id);
        if (!pixels) this.treads.set(id, pixels = new Uint8Array(TREAD_SIZE ** 2).fill(255));
        const phase = (travel + along - across * 0.7) / 0.19;
        const block = phase - Math.floor(phase) < 0.56 && across > 0.022 && Math.abs(across - 0.094) > 0.013;
        pixels[(j - cz * TREAD_SIZE) * TREAD_SIZE + i - cx * TREAD_SIZE] = block ? 139 : 230;
        this.dirty.add(id);
      }
    }
  }

  stamp(x, z, tx, tz, depth) {
    if (depth < 0.025) return 0;
    let displaced = 0;
    const i = Math.round(x / STEP),
      j = Math.round(z / STEP);
    for (let dz = -2; dz <= 2; dz++)
      for (let dx = -2; dx <= 2; dx++) {
        const rx = (i + dx) * STEP - x,
          rz = (j + dz) * STEP - z;
        const radius = ((rx * tx + rz * tz) / 0.31) ** 2 + ((rz * tx - rx * tz) / 0.205) ** 2;
        if (radius >= 1) continue;
        const col = i + dx,
          row = j + dz,
          old = this.at(col, row);
        const target = -Math.round(1000 * depth * 0.73 * (1 - radius));
        const removed = Math.max(0, Math.round((old - target) * 0.64));
        if (!removed) continue;
        this.change(col, row, -removed);
        displaced += removed;
        // Most powder compacts. Roll the loose remainder out of the contact patch.
        const rim = Math.round(removed * 0.22);
        if (rim)
          for (const side of [-1, 1]) {
            this.change(col + Math.round(-tz * 1.8 * side), row + Math.round(tx * 1.8 * side), rim);
          }
      }
    return displaced;
  }
}

// Tile connectivity and tread coordinates never change during deformation.
const tileUV = new Float32Array((CELLS + 1) ** 2 * 2);
const tileIndices = new Uint16Array(CELLS * CELLS * 6);
for (let j = 0; j <= CELLS; j++) for (let i = 0; i <= CELLS; i++) {
  const n = j * (CELLS + 1) + i;
  tileUV[2*n] = i / CELLS;
  tileUV[2*n+1] = j / CELLS;
  if (i < CELLS && j < CELLS) {
    const b = n + CELLS + 1;
    tileIndices.set([n, b, n + 1, b, b + 1, n + 1], (j*CELLS + i)*6);
  }
}

// Match Three's area-weighted normals, including triangle order and the
// float32 rounding after each face. The snow grid always has packed XYZ
// attributes. Updating these in place avoids accessor calls on every stamp.
function updateSnowNormals(g) {
  const pos = g.attributes.position.array;
  const normal = g.attributes.normal;
  const sum = normal.array;
  sum.fill(0);
  for (let k = 0; k < tileIndices.length; k += 3) {
    const a = 3 * tileIndices[k], b = 3 * tileIndices[k+1], c = 3 * tileIndices[k+2];
    const ux = pos[c] - pos[b], uy = pos[c+1] - pos[b+1], uz = pos[c+2] - pos[b+2];
    const vx = pos[a] - pos[b], vy = pos[a+1] - pos[b+1], vz = pos[a+2] - pos[b+2];
    const x = uy*vz - uz*vy, y = uz*vx - ux*vz, z = ux*vy - uy*vx;
    for (let v = k; v < k + 3; v++) {
      const i = 3 * tileIndices[v];
      sum[i] += x;
      sum[i+1] += y;
      sum[i+2] += z;
    }
  }
  for (let i = 0; i < sum.length; i += 3) {
    const x = sum[i], y = sum[i+1], z = sum[i+2];
    const inv = 1 / (Math.sqrt(x*x + y*y + z*z) || 1);
    sum[i] *= inv;
    sum[i+1] *= inv;
    sum[i+2] *= inv;
  }
  normal.needsUpdate = true;
}

export class SnowSurface {
  constructor(scene, world, height) {
    this.scene = scene;
    this.world = world;
    this.height = height;
    this.pack = new Snowpack();
    this.meshes = new Map();
    this.preparedTiles = new Map();
    this.retiredMeshes = [];
    this.wheels = [];
    this.travel = [];
    this.blank = new THREE.DataTexture(new Uint8Array([255]), 1, 1, THREE.RedFormat);
    // Match the tread sampler and bump inputs before the first tire touches
    // snow. A white texel preserves the colour and has zero height gradient.
    this.blank.magFilter = this.blank.minFilter = THREE.LinearFilter;
    this.blank.needsUpdate = true;
    this.center = uniform(new THREE.Vector2());
    this.shadowOrigin = uniform(new THREE.Vector2());
    const width = CELLS * SPAN + 1;
    this.shadowHeights = new THREE.DataTexture(new Float32Array(width*width), width, width, THREE.RedFormat, THREE.FloatType);
    this.shadowStep = STEP;
    this.material = new THREE.MeshStandardNodeMaterial({
      roughness: 0.87, map: this.blank, bumpMap: this.blank, bumpScale: 0.23, transparent: true,
    });
    const cover = attribute('snowCover', 'vec3');
    const distance = positionGeometry.xz.sub(this.center).length();
    const edge = smoothstep(8, 15.6, distance);
    const imprint = cover.z.abs().mul(3.8).clamp(0, 1);
    const coverage = blend(edge.oneMinus(), 1, imprint).mul(
      smoothstep(46, 64, distance).oneMinus(),
    );
    // Blend the raised snow back into the distant terrain while retaining stamped tread.
    const thickness = cover.x.mul(cover.z.oneMinus());
    this.material.positionNode = positionGeometry.sub(vec3(0, edge.mul(thickness.sub(0.012).max(0)), 0));
    // An invisible skirt must not overwrite depth, motion or the terrain's
    // lighting buffers after its colour has faded out.
    this.material.opacityNode = coverage;
    this.material.maskNode = cover.x.greaterThan(0.015).and(coverage.greaterThan(0.001));
    this.material.userData.snow = true;
    this.material.normalNode = Fn((_, { context }) => {
      if (!context.traceReflection) return materialNormal;
      return driftNormal(positionGeometry.xz, materialNormal, cover.z.max(0).oneMinus());
    }, 'vec3')();
    const fresh = blend(color('#b7c9d6'), color('#e2e9ed'), cover.y);
    this.material.roughnessNode = blend(0.92, 0.46, cover.z.max(0));
    this.material.colorNode = blend(fresh, color('#5b7286'), cover.z.max(0).mul(0.94)).mul(smoothstep(0.04, 0.28, cover.x).mul(0.16).add(0.84), materialColor.r);
  }

  depth(x, z, base, row, nextCenter = this.world.centerX(-z + 0.5)) {
    const lateral = x - row.x;
    const verge = Math.abs(lateral) - ROAD_EDGE;
    if (verge <= 0) return 0;
    const bank = row.water?.level ?? 0;
    if (base < bank + 0.04 && this.world.shoreDistance(row, lateral) > -1) return 0;
    const field = noise(x / 6.7, z / 8.2);
    const slope = Math.hypot(this.height(-z, x + 0.5, x + 0.5 - row.x) - base,
      this.height(-z + 0.5, x, x - nextCenter) - base) * 2;
    const berm = (1 - smooth(0.8, 2.8, verge)) * (0.08 + 0.10 * field);
    return smooth(0, 1.25, verge - 0.3 * noise(x, z / 1.4)) * (0.34 + 0.22 * field + berm) * (1 - smooth(0.56, 1.35, slope));
  }

  ground(s, x, base) {
    const depth = this.depth(x, -s, base, this.world.section(s));
    // A loaded tire sinks into loose powder before it reaches its support layer.
    return base + Math.max(0, Math.min(depth * 0.65, depth + this.pack.offset(x, -s)));
  }

  // The last row and column sample displacement from three neighbours.
  untouched(cx, cz) {
    const { tiles, treads } = this.pack;
    return !tiles.has(key(cx, cz)) && !treads.has(key(cx, cz)) &&
      !tiles.has(key(cx + 1, cz)) && !tiles.has(key(cx, cz + 1)) && !tiles.has(key(cx + 1, cz + 1));
  }

  // Build at most one tile per GPU wait. Finish normals and bounds now
  // for fresh snow. Defer tread textures until the tile enters the scene.
  prepareTiles(car) {
    const lane = this.world.centerX(car.s) + LANE_CENTER;
    const distance = Math.abs(car.x - lane);
    // Include the extra half metre used for slope. The tile and its
    // neighbours must already have the same outcrops as the road camera.
    const recovery = distance >= TILE && distance + (RADIUS + 1) * TILE + 0.5 < CHUNK_LENGTH &&
      this.height(car.s, car.x) <= this.world.waterLevel(car.s, car.x) + 1.5;
    let cx = Math.floor(lane / TILE), cz = Math.floor(-car.s / TILE);
    if (!recovery) {
      // About eight frames at 30 FPS. Limit the forecast to the next
      // boundary even on a fast descent. Reverse travel retains its sign.
      const travel = clamp(car.speed * 0.27, -TILE, TILE);
      if (!travel) {
        this.preparedTiles.clear();
        return;
      }
      cx = Math.floor((car.x + Math.sin(car.heading) * travel) / TILE);
      cz = Math.floor((-car.s - Math.cos(car.heading) * travel) / TILE);
      if (cx === Math.floor(car.x / TILE) && cz === Math.floor(-car.s / TILE)) {
        this.preparedTiles.clear();
        return;
      }
    }
    for (const [id, tile] of this.preparedTiles) {
      if (Math.max(Math.abs(tile.cx - cx), Math.abs(tile.cz - cz)) > RADIUS) this.preparedTiles.delete(id);
    }
    for (let j = cz - RADIUS; j <= cz + RADIUS; j++) {
      for (let i = cx - RADIUS; i <= cx + RADIUS; i++) {
        const id = key(i, j);
        if (this.meshes.has(id) || this.preparedTiles.has(id)) continue;
        const tile = this.buildTile(i, j);
        tile.pristine = this.untouched(i, j);
        if (tile.pristine) this.refresh(tile);
        this.preparedTiles.set(id, tile);
        return;
      }
    }
  }

  tile(cx, cz) {
    const id = key(cx, cz);
    const tile = this.preparedTiles.get(id) ?? this.buildTile(cx, cz);
    this.preparedTiles.delete(id);
    this.scene.add(tile.mesh);
    return tile;
  }

  buildTile(cx, cz) {
    const count = (CELLS + 1) ** 2,
      pos = new Float32Array(count * 3),
      shades = new Float32Array(count * 3);
    const base = new Float32Array(count),
      depth = new Float32Array(count);
    for (let j = 0; j <= CELLS; j++) {
      const z = (cz * CELLS + j) * STEP,
        row = this.world.section(-z),
        nextCenter = this.world.centerX(-z + 0.5);
      for (let i = 0; i <= CELLS; i++) {
        const n = j * (CELLS + 1) + i,
          x = (cx * CELLS + i) * STEP;
        pos[3 * n] = x;
        pos[3 * n + 2] = z;
        base[n] = this.height(-z, x, x - row.x);
        depth[n] = this.depth(x, z, base[n], row, nextCenter);
        shades[3 * n] = depth[n];
        shades[3 * n + 1] = noise(x / 3, z / 4);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(tileUV, 2));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(count*3), 3));
    g.setAttribute('snowCover', new THREE.BufferAttribute(shades, 3));
    g.setIndex(new THREE.BufferAttribute(tileIndices, 1));
    const mesh = new THREE.Mesh(g, this.material);
    mesh.receiveShadow = true;
    return { mesh, cx, cz, base, depth };
  }

  refresh(tile) {
    const { mesh, base, depth, cx, cz } = tile,
      g = mesh.geometry;
    const pos = g.attributes.position,
      shade = g.attributes.snowCover;
    // Shared border vertices belong to the neighboring displacement tiles.
    const here = this.pack.tiles.get(key(cx, cz));
    const right = this.pack.tiles.get(key(cx+1, cz));
    const below = this.pack.tiles.get(key(cx, cz+1));
    const diagonal = this.pack.tiles.get(key(cx+1, cz+1));
    for (let j = 0; j <= CELLS; j++) {
      const body = j === CELLS ? below : here;
      const border = j === CELLS ? diagonal : right;
      const row = j === CELLS ? 0 : j * CELLS;
      for (let i = 0; i <= CELLS; i++) {
        const n = j * (CELLS + 1) + i,
          delta = ((i === CELLS ? border?.[row] : body?.[row+i]) ?? 0) * 0.001;
        pos.setY(n, base[n] + (depth[n] > 0.015 ? Math.max(0, depth[n] + delta) : -0.07));
        shade.setZ(n, clamp(-delta / Math.max(0.05, depth[n]), -1, 1));
      }
    }
    const pixels = this.pack.treads.get(key(cx, cz));
    if (pixels && mesh.material.map.image.data !== pixels) {
      if (mesh.material !== this.material) mesh.material.map.dispose();
      else mesh.material = this.material.clone();
      const map = new THREE.DataTexture(pixels, TREAD_SIZE, TREAD_SIZE, THREE.RedFormat);
      map.magFilter = map.minFilter = THREE.LinearFilter;
      mesh.material.map = mesh.material.bumpMap = map;
    } else if (!pixels && mesh.material !== this.material) {
      mesh.material.map.dispose();
      mesh.material.dispose();
      mesh.material = this.material;
    }
    if (pixels) mesh.material.map.needsUpdate = true;
    pos.needsUpdate = true;
    shade.needsUpdate = true;
    updateSnowNormals(g);
    g.computeBoundingSphere();
  }

  contact(root, tires, grounded, onPowder) {
    if (!grounded) {
      this.wheels.length = 0;
      return;
    }
    root.updateWorldMatrix(true, false);
    for (const [i, tire] of tires.entries()) {
      const point = tire.pivot.position.clone().applyMatrix4(root.matrixWorld);
      const last = this.wheels[i];
      this.wheels[i] = point;
      if (!last) continue;
      const dx = point.x - last.x,
        dz = point.z - last.z,
        length = Math.hypot(dx, dz);
      if (length < 0.055) {
        this.wheels[i] = last;
        continue;
      }
      if (length > 7) continue;
      const count = Math.ceil(length / 0.13);
      const tx = dx / length, tz = dz / length;
      const right = root.matrixWorld.elements;
      const side = tire.pivot.position.x * Math.sign(-tz * right[0] + tx * right[2]);
      for (let j = 1; j <= count; j++) {
        const x = last.x + (dx * j) / count,
          z = last.z + (dz * j) / count;
        const base = this.height(-z, x);
        const depth = this.depth(x, z, base, this.world.section(-z));
        this.travel[i] = (this.travel[i] || 0) + length / count;
        if (depth < 0.025) continue;
        const displaced = this.pack.stamp(x, z, tx, tz, depth);
        this.pack.tread(x, z, tx, tz, this.travel[i]);
        if (displaced) onPowder?.({ x, y: base + depth, z }, tx, tz, displaced, side);
      }
    }
  }

  release(mesh, defer = false) {
    this.scene.remove(mesh);
    mesh.geometry.dispose();
    if (defer) this.retiredMeshes.push(mesh);
    else this.disposeMesh(mesh);
  }

  disposeMesh(mesh) {
    mesh.dispose();
    if (mesh.material !== this.material) {
      mesh.material.map.dispose();
      mesh.material.dispose();
    }
  }

  flushRetired() {
    for (const mesh of this.retiredMeshes) this.disposeMesh(mesh);
    this.retiredMeshes.length = 0;
  }

  update(x, z) {
    this.flushRetired();
    const cx = Math.floor(x / TILE),
      cz = Math.floor(z / TILE);
    // After a camera cut the entire snow grid can change at once. Keep
    // the pipeline alive until its replacement meshes have drawn once.
    const cut = Math.abs(cx - Math.floor(this.center.value.x / TILE)) >= SPAN ||
      Math.abs(cz - Math.floor(this.center.value.y / TILE)) >= SPAN;
    this.center.value.set(x, z);
    for (const [id, t] of this.meshes)
      if (Math.max(Math.abs(t.cx - cx), Math.abs(t.cz - cz)) > (this.pack.tiles.has(id) ? 8 : RADIUS)) {
        this.release(t.mesh, cut);
        this.meshes.delete(id);
      }
    for (let j = cz - RADIUS; j <= cz + RADIUS; j++)
      for (let i = cx - RADIUS; i <= cx + RADIUS; i++) {
        const id = key(i, j);
        let t = this.meshes.get(id);
        if (!t) {
          t = this.tile(i, j);
          this.meshes.set(id, t);
          // A wheel may have crossed a shared edge since preparation,
          // even if an intervening frame already cleared the dirty set.
          if (!t.pristine || !this.untouched(i, j)) this.refresh(t);
        } else if (this.pack.dirty.has(id)) this.refresh(t);
      }
    this.pack.dirty.clear();
    this.shadowDirty = true;
  }

  // Assemble the same five-by-five neighbourhood rendered by update().
  // Outside this window old tread marks still render, but cast no local
  // shadows. The vertex shader lowers the skirt as the car moves away.
  updateShadowHeights() {
    if (!this.shadowDirty) return;
    const { x, y: z } = this.center.value;
    const x0 = Math.floor(x / TILE) - RADIUS, z0 = Math.floor(z / TILE) - RADIUS;
    this.shadowOrigin.value.set(x0*TILE, z0*TILE);
    const { data, width } = this.shadowHeights.image;
    for (let j = 0; j < SPAN; j++) for (let i = 0; i < SPAN; i++) {
      const tile = this.meshes.get(key(x0+i, z0+j));
      const { position, snowCover } = tile.mesh.geometry.attributes;
      for (let v = 0; v <= CELLS; v++) {
        const row = v*(CELLS+1);
        const dz = position.getZ(row) - z;
        const offset = (j*CELLS+v)*width + i*CELLS;
        for (let u = 0; u <= CELLS; u++) {
          const k = row + u;
          const dx = position.getX(k) - x;
          const distance2 = dx*dx + dz*dz;
          // Only the transition band needs a distance. Match the vertex
          // shader's constant skirt factors on either side.
          const edge = distance2 <= 8*8 ? 0 : distance2 >= 15.6*15.6 ? 1 : smooth(8, 15.6, Math.sqrt(distance2));
          const thickness = snowCover.getX(k) * (1 - snowCover.getZ(k));
          data[offset+u] = position.getY(k) - edge * Math.max(0, thickness - 0.012);
        }
      }
    }
    this.shadowHeights.needsUpdate = true;
    this.shadowDirty = false;
  }

  clear() {
    this.flushRetired();
    for (const { mesh } of this.meshes.values()) {
      this.release(mesh);
    }
    this.meshes.clear();
    this.preparedTiles.clear();
    this.wheels.length = 0;
    this.travel.length = 0;
    this.pack = new Snowpack();
  }
}
