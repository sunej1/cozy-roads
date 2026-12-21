import * as THREE from 'three/webgpu';
import { CHUNK_LENGTH, randomFor, ROAD_EDGE } from './route.js';
import { bandBounds, tileSurface } from './terrain.js';

const CELL = 16;
const ROWS = CHUNK_LENGTH / CELL;
// A chipped bedding plane with a bevel on one end. Its lower rim sits inside the hillside.
const outline = [[-1, -0.18], [-0.74, 0.55], [0.46, 0.58], [0.96, 0.15], [0.71, -0.48], [-0.43, -0.55]];
const base = outline.map(([x, z]) => new THREE.Vector3(x, -0.55, z));
const top = outline.map(([x, z]) => new THREE.Vector3(x * 0.80 + 0.08, 0.46 - 0.19 * x + 0.12 * z, z * 0.76));
top[0].y = -0.09;
top[3].y -= 0.19;
const vertices = [];
for (let i = 0; i < outline.length; i++) {
  const j = (i + 1) % outline.length;
  vertices.push(base[i], base[j], top[j], base[i], top[j], top[i]);
}
for (const i of [0, 1, 5, 1, 2, 4, 1, 4, 5, 2, 3, 4]) vertices.push(top[i]);
const chip = new THREE.BufferGeometry();
chip.setAttribute('position', new THREE.Float32BufferAttribute(vertices.flatMap(v => v.toArray()), 3));
chip.computeVertexNormals();
chip.computeBoundingSphere();
const colors = vertices.flatMap(v => v.y < 0 ? [0.47, 0.48, 0.49] : [0.72, 0.72, 0.70]);
chip.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));

const transform = new THREE.Object3D(), normal = new THREE.Vector3(), strike = new THREE.Vector3();
const point = new THREE.Vector3(), basis = new THREE.Matrix4();
const probe = new THREE.Mesh(chip), hits = [];
const ray = new THREE.Raycaster(new THREE.Vector3(), new THREE.Vector3(0, -1, 0));

export function cliffOutcrops(world, tile, id, band, column, material) {
  const [left, right] = bandBounds(band);
  const start = id * CHUNK_LENGTH;
  const random = randomFor(world.seed ^ Math.imul(id + 19, 0x6d2b79f5) ^ Math.imul(column, 0x19a703) ^ Math.imul(band, 0x45d9f3b));
  const height = (x, z) => tileSurface(tile, id, -z, x, band);
  const matrices = [], cells = new Map();
  for (let row = 0; row < ROWS; row++) {
    const middle = start + (row + 0.5) * CELL;
    const center = world.centerX(middle);
    if (center + right < column * CHUNK_LENGTH - CELL || center + left > (column + 1) * CHUNK_LENGTH + CELL) continue;
    for (let col = column * ROWS; col < (column + 1) * ROWS; col++) {
      const placement = random();
      const x = (col + 0.5) * CELL + (random() - 0.5) * 4;
      const z = -middle + (random() - 0.5) * 4;
      const lateral = x - world.centerX(-z);
      if (lateral < left + 9 || lateral > right - 9 || Math.abs(lateral) < ROAD_EDGE + 10) continue;
      const foot = tileSurface(tile, id, -z, x, band, tile.footslope);
      if (placement > (foot < 0.32 ? 0.48 : 0.90)) continue;
      const slopeX = height(x + 0.5, z) - height(x - 0.5, z);
      const slopeZ = height(x, z + 0.5) - height(x, z - 0.5);
      const grade = Math.hypot(slopeX, slopeZ);
      const fallen = grade < 0.94;
      if (fallen ? foot < 0.32 : placement > 0.48) continue;
      const section = world.section(-z);
      if (Math.abs(lateral) < ROAD_EDGE + Math.abs(section.turnout) + 10 ||
          world.shoreDistance(section, lateral) > -12 || height(x, z) < (section.water?.level ?? 0) + 8) continue;
      normal.set(-slopeX, 1, -slopeZ).normalize();
      if (grade > 0.001) strike.set(normal.z, 0, -normal.x).normalize();
      else strike.set(1, 0, 0);
      basis.makeBasis(strike, normal, point.crossVectors(strike, normal));
      const angle = random() * Math.PI, spread = fallen ? 5.6 : 0.9 + random() * 1.9;
      const pieces = fallen ? 5 : 2 + Math.floor(random() * 4);
      const first = matrices.length;
      for (let i = 0; i < pieces; i++) {
        const offset = spread * (i / (pieces - 1) - 0.5);
        const px = x + Math.cos(angle) * offset + (random() - 0.5) * 0.85;
        const pz = z + Math.sin(angle) * offset + (random() - 0.5) * 0.85;
        const size = fallen ? (i === 0 ? 1.1 : 0.19) + random() ** 1.6 * 1.03 : 0.42 + random() ** 1.3 * 1.48;
        transform.position.set(px, height(px, pz), pz);
        transform.quaternion.setFromRotationMatrix(basis);
        transform.rotateY(0.62 * Math.sin(angle * 2) + (random() - 0.5) * 0.56 + (random() < 0.5 ? Math.PI : 0));
        transform.rotateZ(0.13 * normal.y * Math.cos(i + angle));
        transform.scale.set(size * (fallen ? 1 : 1.21), size * normal.y * ((fallen ? 0.65 : 0.42) + 0.42 * random()),
          size * (0.5 + 0.55 * random()));
        transform.updateMatrix();
        // At a triangle crease the local plane can leave the ground. Check the actual buried rim.
        if (base.some(v => {
          point.copy(v).applyMatrix4(transform.matrix);
          return point.y > height(point.x, point.z) - 0.025;
        })) continue;
        if (top.some(v => {
          point.copy(v).applyMatrix4(transform.matrix);
          return point.y > height(point.x, point.z) + 1.25;
        })) continue;
        matrices.push(transform.matrix.clone());
      }
      if (matrices.length > first) cells.set(col * ROWS + row, [first, matrices.length]);
    }
  }
  if (!matrices.length) return null;
  const mesh = new THREE.InstancedMesh(chip, material, matrices.length);
  mesh.matrixAutoUpdate = false;
  const tint = new THREE.Color();
  matrices.forEach((matrix, i) => {
    mesh.setMatrixAt(i, matrix);
    mesh.setColorAt(i, tint.setScalar(0.63 + random() * 0.27));
  });
  mesh.receiveShadow = true;
  return { mesh, cells };
}

export function updateOutcrops(world, { id, band, tile, chunk, outcrops }, current, column, radius, material) {
  const rowDistance = Math.abs(id - current);
  for (const [col, patch] of outcrops) {
    if (rowDistance <= radius && Math.abs(col - column) <= radius) continue;
    if (patch) {
      chunk.remove(patch.mesh);
      patch.mesh.dispose();
    }
    outcrops.delete(col);
  }
  if (rowDistance <= radius) {
    for (let col = column - radius; col <= column + radius; col++) {
      if (!outcrops.has(col)) {
        const patch = cliffOutcrops(world, tile, id, band, col, material);
        if (patch) chunk.add(patch.mesh);
        outcrops.set(col, patch);
      }
      const patch = outcrops.get(col);
      if (patch) patch.mesh.castShadow = rowDistance <= 1 && col === column;
    }
  }
}

// Every footprint fits inside its placement cell. Wheels need only test that cell's few chips.
export function outcropHeight(outcrops, id, s, x, ground) {
  const row = Math.floor((s - id * CHUNK_LENGTH) / CELL);
  const range = outcrops.cells.get(Math.floor(x / CELL) * ROWS + row);
  if (!range) return ground;
  const { mesh } = outcrops;
  let y = ground;
  for (let i = range[0]; i < range[1]; i++) {
    mesh.getMatrixAt(i, probe.matrixWorld);
    if (Math.abs(x - probe.matrixWorld.elements[12]) > 2.5 || Math.abs(s + probe.matrixWorld.elements[14]) > 2.5) continue;
    ray.ray.origin.set(x, probe.matrixWorld.elements[13] + 2.5, -s);
    hits.length = 0;
    probe.raycast(ray, hits);
    for (const hit of hits) y = Math.max(y, hit.point.y);
  }
  return y;
}
