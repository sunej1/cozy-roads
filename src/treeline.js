import * as THREE from 'three/webgpu';
import { selectTreeLOD } from './tree-impostor.js';
import { coniferMaterial } from './forest.js';
import { noise, randomFor, smooth } from './route.js';

const SIZE = 384, GRID = 25;
const roots = new Float64Array(GRID * GRID * 3);
const dummy = new THREE.Object3D();
const tint = new THREE.Color();

export function timberline(row, grove) {
  return 355 + grove * 185 - 267 * (row.pass?.weight ?? 0);
}

export class Treeline {
  constructor(scene, world, surface, silhouette, canopy, proxy) {
    this.scene = scene;
    this.world = world;
    this.surface = surface;
    this.silhouette = silhouette;
    this.canopy = canopy;
    this.proxy = proxy;
    this.cells = new Map();
  }

  plant(cx, cs, close) {
    const world = this.world;
    const rng = randomFor(world.seed ^ Math.imul(cx, 776531) ^ Math.imul(cs, 379387));
    const mesh = new THREE.InstancedMesh(this.canopy, coniferMaterial, GRID * GRID);
    let count = 0;
    for (let j = 0; j < GRID; j++)
      for (let i = 0; i < GRID; i++) {
        const x = (cx + (i + rng()) / GRID) * SIZE,
          s = (cs + (j + rng()) / GRID) * SIZE;
        const grove = noise(x / 125 + (world.seed % 997), s / 152);
        if (grove < 0.24) continue;
        const lateral = x - world.centerX(s);
        if (Math.abs(lateral) < 160) continue;
        const row = world.section(s);
        const y = world.sampleTerrain(row, lateral);
        const limit = timberline(row, grove);
        if (y < 5 || y > limit || (y < (row.water?.level ?? 0) + 2 && world.shoreDistance(row, lateral) > -2)) continue;
        // Slope can only lower coverage. Draw once at the original point in
        // the random sequence, then skip both slope samples on a sure miss.
        const density = smooth(0.24, 0.67, grove);
        const altitude = 1 - smooth(limit - 120, limit, y);
        const draw = rng();
        if (draw > density * altitude * 0.91) continue;
        const grade =
          Math.hypot(
            world.sampleTerrain(row, lateral + 5) - y,
            world.terrainHeight(s + 5, x - world.centerX(s + 5)) - y,
          ) / 5;
        const cover = density * (1 - smooth(0.65, 1.24, grade)) * altitude;
        if (draw > cover * 0.91) continue;
        const scale = (0.73 + 1.18 * rng()) * (1 - 0.4 * smooth(260, 540, y));
        dummy.position.set(x, (close ? this.surface(s, x) : y) - 0.45, -s);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(scale * (0.84 + rng() * 0.2), scale, scale);
        dummy.updateMatrix();
        // Preserve the original sample coordinates. The Float32 instance
        // transform can round a root onto the other side of a terrain edge.
        roots[count * 3] = s;
        roots[count * 3 + 1] = x;
        roots[count * 3 + 2] = y - 0.45;
        mesh.setMatrixAt(count, dummy.matrix);
        mesh.setColorAt(count++, tint.setRGB(0.62 + grove * 0.3, 0.76 + grove * 0.22, 0.67 + grove * 0.28));
      }
    // setDetail changes instance heights, leaving the batch at the origin.
    mesh.matrixAutoUpdate = false;
    mesh.count = count;
    mesh.receiveShadow = true;
    mesh.computeBoundingSphere();
    this.scene.add(mesh);
    return { close, mesh, roots: roots.slice(0, count * 3) };
  }

  // Only elevation depends on the detail ring. Resample the live road
  // surface on each approach and restore natural terrain on departure.
  setDetail(cell, close) {
    const { mesh, roots } = cell;
    const matrices = mesh.instanceMatrix.array;
    for (let i = 0; i < mesh.count; i++) {
      const j = i * 3;
      matrices[i * 16 + 13] = close ? this.surface(roots[j], roots[j + 1]) - 0.45 : roots[j + 2];
    }
    cell.close = close;
    mesh.instanceMatrix.needsUpdate = true;
    // Match a fresh planting before selectTreeLOD caches the new bounds.
    mesh.geometry = this.canopy;
    mesh.boundingBox = null;
    mesh.userData.treeHeight = undefined;
    mesh.computeBoundingSphere();
  }

  update(car, low, eager, camera, focal) {
    const cx = Math.floor(car.x / SIZE),
      cs = Math.floor(car.s / SIZE);
    const radius = low ? 4 : 8;
    if (this.cx !== cx || this.cs !== cs || this.radius !== radius) {
      this.cx = cx;
      this.cs = cs;
      this.radius = radius;
      this.pending = [];
      const keep = new Set();
      for (let z = -radius; z <= radius; z++) {
        for (let x = -radius; x <= radius; x++) {
          const distance = x * x + z * z;
          if (distance > (radius + 0.5) ** 2) continue;
          const i = cx + x,
            j = cs + z,
            key = i + ':' + j;
          const close = !low && Math.max(Math.abs(x), Math.abs(z)) <= 1;
          keep.add(key);
          if (this.cells.get(key)?.close !== close) this.pending.push({ i, j, key, close, distance });
        }
      }
      for (const [key, { mesh }] of this.cells) {
        if (keep.has(key)) continue;
        this.scene.remove(mesh);
        mesh.dispose();
        this.cells.delete(key);
      }
      this.pending.sort((a, b) => b.distance - a.distance);
    }
    const budget = eager ? this.pending.length : 1;
    for (let i = 0; i < budget && this.pending.length; i++) {
      const { key, i: x, j: s, close } = this.pending.pop();
      const cell = this.cells.get(key);
      if (cell) this.setDetail(cell, close);
      else this.cells.set(key, this.plant(x, s, close));
    }
    for (const { mesh } of this.cells.values()) {
      selectTreeLOD(mesh, camera, focal, this.proxy, this.silhouette, true,
        low ? this.silhouette : this.canopy);
    }
  }
}
