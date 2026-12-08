import * as THREE from 'three/webgpu';
import { attribute } from 'three/tsl';
import { CHUNK_LENGTH, clamp, mix, randomFor, smooth } from './route.js';
import { tileSurface } from './terrain.js';

const material = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.96 });
material.aoNode = attribute('shelterVisibility', 'float');
const shale = new THREE.Color('#827d70');
const bed = new THREE.Color('#625b50');
const moss = new THREE.Color('#696d53');

// Cross-section from the entrance floor around the undercut, brow and buried footing.
const profile = [
  [0, 0.05], [1.4, 0.10], [2.8, 0.15], [4.1, 0.43], [5.0, 1.03], [5.15, 1.89],
  [4.57, 2.71], [3.41, 3.09], [2.16, 3.18], [0.82, 3.28], [-0.24, 3.54],
  [-0.56, 3.88], [0.17, 4.05], [0.09, 4.27], [1.48, 4.54], [2.97, 4.93],
  [4.73, 5.01], [6.24, 4.42], [7.05, 3.88], [7.55, 3.02], [8.0, 1.33],
  [7.93, -0.85], [5.6, -0.91], [2.8, -0.87], [0.05, -0.61],
];

// Bake cosine-weighted visibility into the mesh. The lighting model applies it only to indirect light.
function bakeVisibility(geometry, sliceSize) {
  const { position, normal } = geometry.attributes;
  const points = Array.from({ length: position.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(position, i));
  const indices = geometry.index.array;
  const slices = [];
  for (let start = 0; start < indices.length; start += sliceSize) {
    const corners = Array.from(indices.subarray(start, start + sliceSize), i => points[i]);
    slices.push({ bounds: new THREE.Box3().setFromPoints(corners), corners });
  }
  const values = new Float32Array(position.count);
  const ray = new THREE.Ray(), hit = new THREE.Vector3();
  const n = new THREE.Vector3(), tangent = new THREE.Vector3(), bitangent = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0), across = new THREE.Vector3(1, 0, 0);
  const samples = 24;
  function isOccluded() {
    for (const { bounds, corners } of slices) {
      if (!ray.intersectsBox(bounds)) continue;
      for (let i = 0; i < corners.length; i += 3) {
        if (!ray.intersectTriangle(corners[i], corners[i + 1], corners[i + 2], false, hit)) continue;
        const distance = ray.origin.distanceToSquared(hit);
        if (distance > 0.035 ** 2 && distance < 12 ** 2) return true;
      }
    }
    return false;
  }
  for (let vertex = 0; vertex < position.count; vertex++) {
    n.fromBufferAttribute(normal, vertex);
    tangent.crossVectors(Math.abs(n.y) < 0.9 ? up : across, n).normalize();
    bitangent.crossVectors(n, tangent);
    ray.origin.copy(points[vertex]).addScaledVector(n, 0.018);
    let open = 0;
    for (let i = 0; i < samples; i++) {
      const radius = Math.sqrt((i + 0.5) / samples);
      const azimuth = i * Math.PI * (3 - Math.sqrt(5));
      ray.direction.copy(n).multiplyScalar(Math.sqrt(1 - radius * radius))
        .addScaledVector(tangent, Math.cos(azimuth) * radius)
        .addScaledVector(bitangent, Math.sin(azimuth) * radius);
      if (!isOccluded()) open++;
    }
    values[vertex] = 0.22 + 0.78 * open / samples;
  }
  geometry.setAttribute('shelterVisibility', new THREE.BufferAttribute(values, 1));
}

export function erodedOverlook(world, tile, id, lake) {
  const random = randomFor(world.seed ^ Math.imul(Math.round(lake.s) + 703, 0x45d9f3b));
  const aim = lake.overlook + (random() < 0.5 ? -1 : 1) * (14 + 4 * random());
  const start = id * CHUNK_LENGTH;
  if (aim < start || aim >= start + CHUNK_LENGTH) return null;

  const side = lake.side;
  const station = clamp(aim, start + 6.4, start + CHUNK_LENGTH - 6.4);
  const width = 10.9 + 1.5 * random();
  const height = 0.92 + 0.24 * random();
  const mouth = 21.0;
  const originX = world.centerX(station) + mouth * side;
  const originY = tileSurface(tile, id, station, originX);
  const vertices = [], colors = [], indices = [];
  const color = new THREE.Color();
  const rings = 11, count = profile.length;
  for (let ring = 0; ring < rings; ring++) {
    const u = ring / (rings - 1);
    const z = (u - 0.5) * width;
    const s = station - z;
    const center = world.centerX(s);
    const taper = smooth(0, 0.26, Math.min(u, 1 - u));
    const cut = (random() - 0.5) * 0.67;
    const ridge = mix(0.72, 1, taper) * height + (random() - 0.5) * 0.07;
    for (const [depth, rise] of profile) {
      const lateral = mouth + mix(5.8 + depth * 0.29, depth, taper) + cut + (random() - 0.5) * 0.22;
      const x = center + side * lateral;
      const ground = tileSurface(tile, id, s, x);
      const y = mix(ground, originY, 0.71 * smooth(0.1, 2.9, rise)) + rise * ridge;
      vertices.push(x - originX, y - originY, z);
      const seam = 0.5 + 0.5 * Math.sin(rise * 9.3 + u * 1.7 + depth * 0.41);
      color.copy(shale).lerp(bed, 0.57 * seam ** 3).lerp(moss, 0.38 * smooth(3.8, 5, rise))
        .multiplyScalar(0.89 + random() * 0.21);
      colors.push(color.r, color.g, color.b);
    }
  }

  const contour = ring => profile.map((_, i) => {
    const index = (ring * count + i) * 3;
    return new THREE.Vector2(vertices[index], vertices[index + 1]);
  });
  const clockwise = THREE.ShapeUtils.isClockWise(contour(0));
  for (let ring = 0; ring < rings - 1; ring++) {
    for (let i = 0; i < count; i++) {
      const a = ring * count + i, b = ring * count + (i + 1) % count;
      if (clockwise) indices.push(a, a + count, b, b, a + count, b + count);
      else indices.push(a, b, a + count, b, b + count, a + count);
    }
  }
  for (const ring of [0, rings - 1]) {
    const offset = ring * count;
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour(ring), [])) {
      if (ring === 0) indices.push(offset + a, offset + c, offset + b);
      else indices.push(offset + a, offset + b, offset + c);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  bakeVisibility(geometry, 6 * count);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'Eroded stone shelter';
  mesh.position.set(originX, originY, -station);
  mesh.receiveShadow = true;
  return mesh;
}
