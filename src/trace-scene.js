// A camera-local lighting scene. Both tracers receive the same world-aligned triangles and surface colors.
import { BoxGeometry, Color, ConeGeometry, CylinderGeometry, IcosahedronGeometry, Matrix4, Vector3 } from 'three/webgpu';
import { TERRAIN_STEP } from './terrain.js';
import { CHUNK_LENGTH, ROAD_EDGE } from './route.js';

const box = new BoxGeometry(), stone = new IcosahedronGeometry(1);
const fir = new ConeGeometry(2.1, 7.7, 6).translate(0, 4.4, 0);
const crown = new IcosahedronGeometry(1).scale(2.5, 2.9, 2.5).translate(0, 5.0, 0);
const trunk = new CylinderGeometry(0.10, 0.21, 4.9, 5).translate(0, 2.45, 0);
const colors = Object.fromEntries(Object.entries({
  grass: '#82905b', snow: '#c9d2dc', rock: '#90877e', road: '#45464a', gravel: '#938979',
  fir: '#39593d', leaf: '#769455', autumn: '#db812d', bark: '#857461', rail: '#939e9c',
}).map(([key, hex]) => [key, new Color(hex)]));

export function nearbyTraceChunks(landscape, origin) {
  const nearby = [];
  for (const entry of landscape.chunks.values()) {
    const { id, tile } = entry;
    if (id * CHUNK_LENGTH > -origin.z + 64 || (id + 1) * CHUNK_LENGTH < -origin.z - 64) continue;
    const pos = tile.position;
    const columns = pos.length / (3 * (CHUNK_LENGTH / TERRAIN_STEP + 1));
    // The road bends within a tile; include any intersecting row.
    for (let i = 0; i < pos.length; i += columns * 3) {
      if (pos[i] <= origin.x + 72 && pos[i + (columns - 1) * 3] >= origin.x - 72) {
        nearby.push(entry);
        break;
      }
    }
  }
  return nearby;
}

export function buildTraceScene(landscape, origin, chunks) {
  const data = [], a = new Vector3(), b = new Vector3(), c = new Vector3();
  const matrix = new Matrix4();
  const { sun, skyLight, sunDirection, season } = landscape;
  function emit(albedo) {
    for (const axis of ['x', 'y', 'z']) {
      if (Math.min(a[axis], b[axis], c[axis]) > 64 || Math.max(a[axis], b[axis], c[axis]) < -64) return;
    }
    data.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, albedo.r, albedo.g, albedo.b);
  }
  function instances(mesh, geometry, albedo) {
    const positions = geometry.getAttribute('position'), index = geometry.index;
    const length = index?.count ?? positions.count;
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, matrix);
      const e = matrix.elements;
      e[12] -= origin.x; e[13] -= origin.y; e[14] -= origin.z;
      if (Math.max(Math.abs(e[12]), Math.abs(e[14])) > 80 || Math.abs(e[13]) > 96) continue;
      for (let j = 0; j < length; j += 3) {
        a.fromBufferAttribute(positions, index ? index.getX(j) : j).applyMatrix4(matrix);
        b.fromBufferAttribute(positions, index ? index.getX(j+1) : j+1).applyMatrix4(matrix);
        c.fromBufferAttribute(positions, index ? index.getX(j+2) : j+2).applyMatrix4(matrix);
        emit(albedo);
      }
    }
  }
  for (const { tile, rocks, rails, outcrops } of chunks) {
    const { index, position, normal, groundOffsets } = tile;
    for (let i = 0; i < index.length; i += 3) {
      const k = index[i];
      a.fromArray(position, k*3).sub(origin);
      b.fromArray(position, index[i+1]*3).sub(origin);
      c.fromArray(position, index[i+2]*3).sub(origin);
      const lateral = Math.abs((groundOffsets[k*4] + groundOffsets[index[i+1]*4] + groundOffsets[index[i+2]*4]) / 3);
      const ground = season === 'winter' ? colors.snow : normal[k*3+1] < 0.76 ? colors.rock : colors.grass;
      emit(lateral < ROAD_EDGE ? colors.road : lateral < ROAD_EDGE + 1.6 ? colors.gravel : ground);
    }
    instances(rocks, stone, colors.rock);
    for (const patch of outcrops.values()) if (patch) instances(patch.mesh, patch.mesh.geometry, colors.rock);
    for (const mesh of rails) instances(mesh, mesh.geometry, colors.rail);
  }
  const treeStart = data.length / 12;
  for (const { trees, broadleaves } of chunks) {
    instances(trees, fir, season === 'winter' ? colors.snow : colors.fir);
    for (const mesh of broadleaves) {
      instances(mesh, trunk, colors.bark);
      if (season !== 'winter') instances(mesh, crown, season === 'autumn' ? colors.autumn : colors.leaf);
    }
  }
  const light = {
    origin: origin.toArray(), direction: sunDirection.value.toArray(),
    sun: sun.color.clone().multiplyScalar(sun.intensity / Math.PI * (1 - landscape.weather.rain.value)).toArray(),
    sky: skyLight.color.clone().multiplyScalar(skyLight.intensity * 0.42).toArray(),
    ground: (skyLight.groundColor ?? skyLight.color).clone().multiplyScalar(skyLight.intensity * 0.32).toArray(),
    mountain: landscape.mountainLight?.snapshot(), clouds: landscape.clouds?.snapshot(),
  };
  return { triangles: new Float32Array(data), treeStart, light };
}

// A separate, vehicle-local scene keeps the moving chassis out of static-world rebuilds.
// Fit two boxes inside the painted body. Scale up here so car voxels resolve on a centimetre scale.
export const CAR_TRACE_SCALE = 20;
export function vehicleTraceTriangles(bounds, paint) {
  const positions = box.getAttribute('position'), idx = box.index;
  const p = new Vector3(), size = bounds.getSize(new Vector3()), center = bounds.getCenter(new Vector3());
  const data = [];
  for (const [w, h, l, up, fore] of [[0.94, 0.40, 0.94, -0.10, 0], [0.77, 0.33, 0.53, 0.23, 0.02]]) {
    for (let i = 0; i < idx.count; i += 3) {
      for (let j = 0; j < 3; j++) {
        p.fromBufferAttribute(positions, idx.getX(i+j));
        data.push((p.x*w*size.x+center.x)*CAR_TRACE_SCALE,
          ((p.y*h+up)*size.y+center.y)*CAR_TRACE_SCALE, ((p.z*l+fore)*size.z+center.z)*CAR_TRACE_SCALE);
      }
      data.push(paint.r, paint.g, paint.b);
    }
  }
  return new Float32Array(data);
}
