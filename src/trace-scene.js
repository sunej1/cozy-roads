import { addPlateLight } from './plate-light.js';
// A camera-local lighting scene. Both tracers receive the same world-aligned triangles and surface colors.
import { ROAD_LIFT, traceRoadSteps } from './trace-road.js';
import { Color, DoubleSide, ConeGeometry, CylinderGeometry, IcosahedronGeometry, Matrix3, Matrix4, LinearSRGBColorSpace, SRGBColorSpace, Vector2, Vector3 } from 'three/webgpu';
import { treeTraceGeometry } from './trace-tree.js';
import { TERRAIN_STEP } from './terrain.js';
import { CHUNK_LENGTH, LANE_CENTER, ROAD_EDGE, smooth } from './route.js';

const fir = new ConeGeometry(2.1, 7.7, 6).translate(0, 4.4, 0);
const crown = new IcosahedronGeometry(1).scale(2.5, 2.9, 2.5).translate(0, 5.0, 0);
const trunk = new CylinderGeometry(0.10, 0.21, 4.9, 5).translate(0, 2.45, 0);
const colors = Object.fromEntries(Object.entries({
  grass: '#82905b', snow: '#c9d2dc', rock: '#90877e', road: '#45464a', gravel: '#938979',
  frost: '#d6e1e8', white: '#ffffff', fir: '#39593d', leaf: '#769455', bark: '#857461', rail: '#939e9c',
}).map(([key, hex]) => [key, new Color(hex)]));

export const riverStoneAlbedo = colors.rock;

// Aim midway through the next field's lifetime. At steady speed a build
// takes one interval, then its result stays on screen for another interval.
// Keep the near road in the full-detail bands even on slow builds.
export function predictTraceCenter(eye, forward, velocity, seconds, target, world, spacing = 24, anchor = null) {
  target.copy(velocity).multiplyScalar(1.5 * seconds).clampLength(0, 108)
    .addScaledVector(forward, spacing * 2/3).add(eye);
  if (world && Math.abs(target.z - eye.z) > 44 && Math.abs(velocity.z) > Math.abs(velocity.x)) {
    const offset = eye.x - world.centerX(-eye.z);
    if (Math.abs(offset) <= ROAD_EDGE * 2) {
      target.x = world.centerX(-target.z) + offset;
      target.y = eye.y + world.roadHeight(-target.z) - world.roadHeight(-eye.z);
    }
  }
  // The stationary field can start halfway between two moving grid
  // points. Snap relative to the field on screen so overlapping mip
  // cells keep the same world coordinates, including the first swap.
  if (anchor) target.sub(anchor);
  target.divideScalar(spacing).round().multiplyScalar(spacing);
  return anchor ? target.add(anchor) : target;
}

// If the car is already submerged and the road is beyond the local
// volume, aim a spare solve slightly ahead of the expected road pose.
// Snap to the same cells as normal driving. Never change the ordinary
// prediction when the car or the camera is away from the crossing.
export function predictWaterReturn(car, eye, world, anchor, spacing, target) {
  const station = -car.z;
  if (car.distanceToSquared(eye) > 20 ** 2 ||
      Math.abs(car.x - world.centerX(station)) <= 64 ||
      car.y > world.waterLevel(station, car.x)) return false;
  const s = station + 4;
  target.set(world.centerX(s) + LANE_CENTER, world.roadHeight(s) + 2, -s)
    .sub(anchor).divideScalar(spacing).round().multiplyScalar(spacing).add(anchor);
  return true;
}

// Prevent a single late frame (such as compiling a new material) from
// pushing the following prediction to the opposite edge of the volume.
export function motionBakeSeconds(last, elapsed) {
  const sample = Math.min(0.55, Math.max(0, elapsed));
  return last ? last * 0.75 + sample * 0.25 : sample;
}

// A moving forecast can become obsolete after a stop or a reversal.
// Compare the same cubical fade used in the shader. Never replace a
// better field with one that would fade out at the camera.
export function acceptTraceCenter(eye, current, proposed) {
  const extent = p => Math.max(Math.abs(p.x - eye.x), Math.abs(p.y - eye.y), Math.abs(p.z - eye.z));
  return extent(proposed) <= Math.max(44, extent(current));
}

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

function capAlbedo(color) {
  color.r = Math.min(color.r, 0.92);
  color.g = Math.min(color.g, 0.92);
  color.b = Math.min(color.b, 0.92);
}

export function buildTraceScene(...args) {
  const steps = sceneSteps(...args);
  let result;
  do { result = steps.next(); } while (!result.done);
  return result.value;
}

// The bake worker still owns the hierarchy and radiance solve. Slice
// extraction of the live scene so a dense forest cannot monopolize input
// and animation while assembling its triangle buffer.
export async function collectTraceScene(landscape, origin, chunks, cancelled, moving = false, spare) {
  const steps = sceneSteps(landscape, origin, chunks, moving, spare);
  while (!cancelled()) {
    const end = performance.now() + 2;
    do {
      const result = steps.next();
      if (result.done) return result.value;
    } while (performance.now() < end);
    if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
    else await new Promise(resolve => setTimeout(resolve, 0));
  }
  return null;
}

// buildTerrain stores each strip in increasing X, with the road bend
// shifting the two rows independently. Skip whole quads only if both
// rows are outside the same plane. Keep boundary triangles in draw order.
function* terrainRanges({ columns, position, index }, origin) {
  if (!columns) {
    for (let i = 0; i < index.length; i += 6144) yield [i, Math.min(i + 6144, index.length)];
    return;
  }
  const stride = 3 * columns;
  for (let row = 0, start = 0; start + stride < position.length; row++, start += stride) {
    const next = start + stride;
    if (position[start + 2] - origin.z < -64 || position[next + 2] - origin.z > 64) continue;
    let left = 0, right = columns - 1;
    while (left < right) {
      const x = (left + 1) * 3;
      if (Math.max(position[start + x], position[next + x]) - origin.x >= -64) break;
      left++;
    }
    while (left < right) {
      const x = (right - 1) * 3;
      if (Math.min(position[start + x], position[next + x]) - origin.x <= 64) break;
      right--;
    }
    const base = row * (columns - 1);
    if (left < right) yield [6 * (base + left), 6 * (base + right)];
  }
}

function* sceneSteps(landscape, origin, chunks, moving = false, spare) {
  // Write directly into the worker's transfer buffer. Avoid growing and
  // then converting a JS array of several million boxed coordinates.
  // Moving bakes use simplified crowns and omit sub-cell road detail.
  // Leave the larger initial allocation for full geometry. Both grow
  // on demand so dense scenes retain the complete triangle stream.
  // A returned buffer contains baked colors. Overwrite each complete
  // triangle and send only the freshly written prefix.
  let data = moving && spare?.byteLength && spare.byteLength % 48 === 0
    ? new Float32Array(spare) : new Float32Array(12 * (moving ? 16384 : 65536));
  let cursor = 0;
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const matrix = new Matrix4(), normalMatrix = new Matrix3(), needle = new Vector3();
  const { sun, skyLight, sunDirection, season } = landscape;
  function emit(albedo) {
    if (Math.min(a.x,b.x,c.x) > 64 || Math.max(a.x,b.x,c.x) < -64 ||
        Math.min(a.z,b.z,c.z) > 64 || Math.max(a.z,b.z,c.z) < -64 ||
        Math.min(a.y,b.y,c.y) > 64 || Math.max(a.y,b.y,c.y) < -64) return;
    if (cursor === data.length) {
      const next = new Float32Array(cursor * 2);
      next.set(data);
      data = next;
    }
    // Vector and color helpers also write growable JS arrays elsewhere.
    // Keep the hot triangle loop specialized for the Float32 transfer buffer.
    data[cursor] = a.x; data[cursor + 1] = a.y; data[cursor + 2] = a.z;
    data[cursor + 3] = b.x; data[cursor + 4] = b.y; data[cursor + 5] = b.z;
    data[cursor + 6] = c.x; data[cursor + 7] = c.y; data[cursor + 8] = c.z;
    data[cursor + 9] = albedo.r; data[cursor + 10] = albedo.g; data[cursor + 11] = albedo.b;
    cursor += 12;
  }
  const tint = new Color(), reflected = new Color(), pigment = new Color(), sample = new Vector2();
  // The moving light cache visits each triangle corner. Packed positions
  // with an affine instance transform have w = 1, so keep the same XYZ
  // arithmetic without the attribute dispatch and perspective divide.
  function transform(out, vertices, i, e) {
    const offset = i * 3;
    const x = vertices[offset], y = vertices[offset + 1], z = vertices[offset + 2];
    out.set(
      e[0] * x + e[4] * y + e[8] * z + e[12],
      e[1] * x + e[5] * y + e[9] * z + e[13],
      e[2] * x + e[6] * y + e[10] * z + e[14],
    );
  }
  function* instances(mesh, geometry, albedo, useTint = false, map = null) {
    if (!mesh.count) return;
    const uv = map && geometry.getAttribute('uv');
    const color = mesh.material?.vertexColors && geometry.getAttribute('color');
    const faceColors = geometry.userData?.faceColors;
    const frosted = season === 'winter' && geometry.userData?.needleNormals;
    const positions = geometry.getAttribute('position'), index = geometry.index;
    const vertices = moving && !positions.normalized && positions.itemSize === 3 &&
      !positions.isInterleavedBufferAttribute && positions.array instanceof Float32Array ? positions.array : null;
    const length = index?.count ?? positions.count;
    for (let i = 0; i < mesh.count; i++) {
      if (i % 128 === 0) yield;
      mesh.getMatrixAt(i, matrix);
      const e = matrix.elements;
      e[12] -= origin.x; e[13] -= origin.y; e[14] -= origin.z;
      if (Math.max(Math.abs(e[12]), Math.abs(e[14])) > 80 || Math.abs(e[13]) > 96) continue;
      const affine = vertices && e[3] === 0 && e[7] === 0 && e[11] === 0 && e[15] === 1;
      if (frosted) normalMatrix.getNormalMatrix(matrix);
      reflected.copy(albedo);
      if (useTint && mesh.instanceColor) {
        mesh.getColorAt(i, tint);
        // The forest shader cancels its authored fall palette in green
        // seasons, but ordinary roadside aspens keep their individual tint.
        const fallPalette = faceColors && geometry.userData.deciduous && tint.r >= 1.65;
        if (!fallPalette || season === 'autumn') reflected.multiply(tint);
        if (!faceColors) capAlbedo(reflected);
      }
      for (let j = 0; j < length; j += 3) {
        if (j && j % 3072 === 0) yield;
        const u = index ? index.getX(j) : j;
        const v = index ? index.getX(j+1) : j+1;
        const w = index ? index.getX(j+2) : j+2;
        if (affine) {
          transform(a, vertices, u, e);
          transform(b, vertices, v, e);
          transform(c, vertices, w, e);
        } else {
          a.fromBufferAttribute(positions, u).applyMatrix4(matrix);
          b.fromBufferAttribute(positions, v).applyMatrix4(matrix);
          c.fromBufferAttribute(positions, w).applyMatrix4(matrix);
        }
        pigment.copy(reflected);
        if (faceColors) {
          tint.fromArray(faceColors, j);
          if (frosted) {
            // The fir shader deposits snow according to the upward component
            // of the authored needle normal, including trunk lean and scale.
            needle.fromArray(frosted, j).applyNormalMatrix(normalMatrix);
            tint.lerp(colors.frost, 0.79 * smooth(0.12, 0.62, needle.y + tint.g*0.65));
          }
          capAlbedo(pigment.multiply(tint));
        }
        if (color) {
          pigment.r *= (color.getX(u)+color.getX(v)+color.getX(w))/3;
          pigment.g *= (color.getY(u)+color.getY(v)+color.getY(w))/3;
          pigment.b *= (color.getZ(u)+color.getZ(v)+color.getZ(w))/3;
        }
        if (uv) {
          sample.set((uv.getX(u)+uv.getX(v)+uv.getX(w))/3, (uv.getY(u)+uv.getY(v)+uv.getY(w))/3);
          pigment.multiply(readMap(map, map.transformUv(sample), tint));
        }
        emit(pigment);
      }
    }
  }
  const layer = ({ image }) => ({ width: image.width, height: image.height, data: imagePixels(image) });
  const roadEdge = Math.fround(ROAD_EDGE);
  for (const { tile, road, rocks, nearStones, scanned, outcrops } of chunks) {
    const { index, position, normal, groundOffsets } = tile;
    for (const [first, end] of terrainRanges(tile, origin)) {
      yield;
      for (let i = first; i < end; i += 3) {
        const k = index[i];
        a.fromArray(position, k*3).sub(origin);
        b.fromArray(position, index[i+1]*3).sub(origin);
        c.fromArray(position, index[i+2]*3).sub(origin);
        const lateral = Math.abs((groundOffsets[k*4] + groundOffsets[index[i+1]*4] + groundOffsets[index[i+2]*4]) / 3);
        if (road) {
          if (lateral < ROAD_EDGE) continue;
          // Close the three-centimetre seam where gravel meets the raised road.
          if (Math.abs(groundOffsets[k*4]) === roadEdge) a.y += ROAD_LIFT;
          if (Math.abs(groundOffsets[index[i+1]*4]) === roadEdge) b.y += ROAD_LIFT;
          if (Math.abs(groundOffsets[index[i+2]*4]) === roadEdge) c.y += ROAD_LIFT;
        }
        const ground = season === 'winter' ? colors.snow : normal[k*3+1] < 0.76 ? colors.rock : colors.grass;
        emit(lateral < ROAD_EDGE ? colors.road : lateral < ROAD_EDGE + 1.6 ? colors.gravel : ground);
      }
    }
    // The nearest band swaps its largest stones for moss-covered scans
    // with different transforms. Never shadow the scan with its old proxy.
    // The moving light volume uses the stable rock instances across
    // tile boundaries. The primary view still draws the scanned meshes.
    const stones = !moving && nearStones?.visible ? nearStones : rocks;
    yield* instances(stones, stones.geometry, colors.rock, true);
    if (!moving && nearStones?.visible) {
      for (const mesh of scanned) {
        if (mesh.visible) yield* instances(mesh, mesh.geometry, mesh.material.color, false, mesh.material.map);
      }
    }
    for (const patch of outcrops.values()) if (patch) yield* instances(patch.mesh, patch.mesh.geometry, colors.rock);
  }
  // Keep the road ribbons contiguous for shared-vertex lighting. Paint
  // remains a separate surface even at a coplanar chunk boundary.
  const roadStart = cursor / 12;
  for (const { road, lines } of chunks) {
    if (road) {
      const pavement = layer(road.material.map), rough = layer(road.material.roughnessMap);
      for (const mesh of [road, lines]) {
        yield* traceRoadSteps(mesh, pavement, rough, season === 'winter', landscape.weather.rain.value, origin, a, b, c, emit);
      }
    }
  }
  // River stones belong to the water strip, not to any terrain band.
  // Visit each strip only once even when the cache spans multiple bands.
  const riverStart = cursor / 12;
  for (const strip of landscape.waterStrips?.values() ?? []) {
    if (!strip?.visible) continue;
    for (const stones of strip.children) {
      if (stones.isInstancedMesh && stones.visible) yield* instances(stones, stones.geometry, riverStoneAlbedo);
    }
  }
  // Small objects retain their exact silhouettes for triangle rays. Cones
  // see the fraction of each cell they cover, even when tree shadows are
  // supplied by the raster map and have to be excluded from the query.
  const porousStart = cursor / 12;
  const grasses = [];
  for (const { rails, posts, detail = [] } of chunks) {
    for (const mesh of rails) yield* instances(mesh, mesh.geometry, colors.rail);
    if (posts) yield* instances(posts, posts.geometry, posts.material.color);
    // Sub-cell roadside gravel and tufts already contribute through
    // the live depth/colour query. Retain posts and metal rails in both.
    if (moving) continue;
    for (const mesh of detail) {
      if (!mesh.visible) continue;
      if (mesh.material.side === DoubleSide) grasses.push(mesh);
      else yield* instances(mesh, mesh.geometry, mesh.material.color, true);
    }
  }
  const grassStart = cursor / 12;
  for (const mesh of grasses) yield* instances(mesh, mesh.geometry, mesh.material.color);
  const treeStart = cursor / 12;
  const foliage = [];
  // The solid cone seals the space under the lowest branches. At dusk
  // and night fit the existing crossed fir cards to their alpha mask so
  // a moving headlight can shine through. The camera may already be
  // drawing an impostor, whose atlas has a different UV layout.
  const movingFir = moving && !landscape.low && landscape.weather.beam?.value
    ? landscape.distantConifer : null;
  const firMaterial = landscape.treeImpostors?.fir?.meshMaterial;
  let fittedFir;
  const bark = landscape.barkMaps && { oak: layer(landscape.barkMaps.oak), maple: layer(landscape.barkMaps.maple) };
  for (const { trees, broadleaves } of chunks) {
    for (const mesh of [trees, ...broadleaves]) {
      if (!mesh.count) continue;
      const deciduous = mesh !== trees;
      const detailed = !moving && !landscape.low && mesh.material?.map?.image && !mesh.geometry.isPlaneGeometry &&
        (deciduous ? mesh.geometry.userData.crownCenters : mesh.geometry === landscape.conifer);
      const template = detailed ? treeTraceGeometry(mesh, deciduous, imagePixels(mesh.material.map.image), bark) : null;
      if (deciduous) {
        yield* instances(mesh, template?.branches ?? trunk, template && bark ? colors.white : colors.bark);
        if (season !== 'winter') foliage.push(template
          ? [mesh, template.leaves, mesh.material.color, true]
          : [mesh, crown, colors.leaf, season === 'autumn']);
      } else {
        if (movingFir && firMaterial?.map?.image) {
          fittedFir ??= treeTraceGeometry({ geometry: movingFir, material: firMaterial },
            false, imagePixels(firMaterial.map.image)).leaves;
        }
        const leaves = template?.leaves ?? fittedFir;
        const base = leaves ? colors.white : season === 'winter' ? colors.snow : colors.fir;
        foliage.push([mesh, leaves ?? fir, base, true]);
      }
    }
  }
  const leafStart = cursor / 12;
  for (const args of foliage) yield* instances(...args);
  const light = {
    moving, origin: origin.toArray(), direction: sunDirection.value.toArray(),
    sun: sun.color.clone().multiplyScalar(sun.intensity / Math.PI * (1 - landscape.weather.rain.value)).toArray(),
    sky: skyLight.color.clone().multiplyScalar(skyLight.intensity * 0.42).toArray(),
    ground: (skyLight.groundColor ?? skyLight.color).clone().multiplyScalar(skyLight.intensity * 0.32).toArray(),
    mountain: landscape.mountainLight?.snapshot(), clouds: landscape.clouds?.snapshot(origin.y + 64),
    bank: landscape.weather.fogSnapshot?.(landscape.clouds.volume),
  };
  return { triangles: data.subarray(0, cursor), roadStart, riverStart, porousStart, grassStart, treeStart, leafStart, light };
}

// Sample imported paint and lamp maps in linear light. Keep pixels only as long as
// the decoded asset is alive. A material without a map uses its uniform tint.
const pixels = new WeakMap();
export function imagePixels(image) {
  if (image.pixels) return image.pixels;
  let data = pixels.get(image);
  if (!data) {
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    data = context.getImageData(0, 0, image.width, image.height).data;
    pixels.set(image, data);
  }
  return data;
}

function readMap(map, uv, target, space = SRGBColorSpace) {
  const image = map?.image;
  if (!image?.width || !image.height) return target.setRGB(1, 1, 1);
  const data = imagePixels(image);
  const x = Math.min(image.width - 1, Math.floor(uv.x * image.width));
  const y = Math.min(image.height - 1, Math.floor(uv.y * image.height));
  const i = (Math.max(0, y) * image.width + Math.max(0, x)) * 4;
  return target.setRGB(data[i]/255, data[i+1]/255, data[i+2]/255, space);
}

// Transform the imported vehicle into the chassis frame. The GPU can move the
// entire acceleration structure with a single inverse transform between builds.
export const CAR_TRACE_SCALE = 20;
export function vehicleTraceTriangles(root, ...args) {
  root.updateWorldMatrix(true, true);
  const parts = [];
  root.traverseVisible(part => { if (part.isMesh) parts.push(part); });
  return traceVehicleParts(parts, root.matrixWorld, ...args);
}

export function traceVehicleParts(parts, world, { direction, sun, sky, ground, direct, finish, plate, unitRear }, rearFaces, panes, front) {
  const inverse = world.clone().invert(), local = new Matrix4();
  const toSun = direction.clone().transformDirection(inverse);
  const up = new Vector3(0, 1, 0).transformDirection(inverse);
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), normal = new Vector3();
  const uv = new Vector2(), texel = new Color(), light = new Color();
  const frame = new Matrix3(), vertexNormal = new Vector3(), channels = new Color();
  const data = [];
  for (const part of parts) {
    const { geometry, material } = part;
    const { position, uv: coords } = geometry.attributes;
    const index = geometry.index;
    const count = index?.count ?? position.count;
    local.multiplyMatrices(inverse, part.matrixWorld);
    if (finish) frame.getNormalMatrix(local);
    for (let i = 0; i < count; i += 3) {
      const j = index ? index.getX(i) : i;
      const k = index ? index.getX(i+1) : i+1;
      const l = index ? index.getX(i+2) : i+2;
      a.fromBufferAttribute(position, j).applyMatrix4(local).multiplyScalar(CAR_TRACE_SCALE);
      b.fromBufferAttribute(position, k).applyMatrix4(local).multiplyScalar(CAR_TRACE_SCALE);
      c.fromBufferAttribute(position, l).applyMatrix4(local).multiplyScalar(CAR_TRACE_SCALE);
      data.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      normal.crossVectors(b.sub(a), c.sub(a)).normalize();
      if (coords) uv.set((coords.getX(j)+coords.getX(k)+coords.getX(l))/3,
        (coords.getY(j)+coords.getY(k)+coords.getY(l))/3);
      light.copy(ground).lerp(sky, normal.dot(up)*0.5+0.5);
      if (panes && material.userData.cabinGlass) {
        // A thin pane's smooth reflected surroundings are approximated
        // by the ambient field. Tint and direct light stay separate.
        panes.push({ face: (data.length - 9)/12, opacity: material.opacity, environment: light.toArray() });
      }
      const cosine = Math.max(0, normal.dot(toSun));
      light.r += sun.r * cosine;
      light.g += sun.g * cosine;
      light.b += sun.b * cosine;
      readMap(material.map, uv, texel).multiply(material.color);
      if (finish) {
        // The glTF roughness (G) and metalness (B) maps contain linear data.
        // Store one texel per vertex and one for the substrate reflectance.
        const vertex = (id, value) => {
          if (geometry.attributes.normal) vertexNormal.fromBufferAttribute(geometry.attributes.normal, id).applyNormalMatrix(frame);
          else vertexNormal.copy(normal);
          finish.push(vertexNormal.x, vertexNormal.y, vertexNormal.z, value);
        };
        const r = readMap(material.roughnessMap, uv, channels, LinearSRGBColorSpace).g;
        const m = readMap(material.metalnessMap, uv, channels, LinearSRGBColorSpace).b;
        vertex(j, r*(material.roughness ?? 1));
        vertex(k, m*(material.metalness ?? 0));
        vertex(l, material.clearcoat ?? 0);
        finish.push(texel.r, texel.g, texel.b, material.clearcoatRoughness ?? 0);
      }
      light.multiply(texel);
      // The voxel path keeps its complete radiance. Triangle hits can
      // suppress just the direct term without dimming paint fill or lamps.
      if (direct) direct.push(sun.r*cosine*texel.r, sun.g*cosine*texel.g, sun.b*cosine*texel.b);
      if (plate && material.userData.plate) {
        const centroid = k => (data[k]+data[k+3]+data[k+6])/(3*CAR_TRACE_SCALE);
        const p = data.length-9;
        addPlateLight(light, texel, plate, centroid(p), centroid(p+1), centroid(p+2));
      }
      const lens = material.userData.lensReference;
      if (front && lens && normal.z < 0) {
        // Match the luminous portion of the lens, rejecting amber turn
        // indicators and low fog lights. Reverse its front-facing winding
        // for the shared projected-area sampler.
        const p = data.length - 9;
        const x = (data[p]+data[p+3]+data[p+6])/(3*CAR_TRACE_SCALE);
        const y = (data[p+1]+data[p+4]+data[p+7])/(3*CAR_TRACE_SCALE);
        const z = (data[p+2]+data[p+5]+data[p+8])/(3*CAR_TRACE_SCALE);
        const neutral = Math.min(1, texel.r/lens, texel.g/lens, texel.b/lens);
        const mask = (1-smooth(0.105,0.135,Math.abs(y-front.height))) * smooth(1.1,1.5,-z);
        if (x >= 0 && neutral*mask > 0) {
          const vertex = start => new Vector3().fromArray(data,p+start).divideScalar(CAR_TRACE_SCALE);
          front.faces.push({ a: vertex(0), b: vertex(6), c: vertex(3), red: mask * neutral**1.5 });
        }
      }
      const intensity = unitRear && material.userData.rearLens ? 1 : material.emissiveIntensity;
      if (material.emissive && intensity) {
        const emitted = readMap(material.emissiveMap, uv, texel).multiply(material.emissive).multiplyScalar(intensity);
        if (rearFaces && material.userData.rearLens) {
          // Sample these emitters explicitly. Omit their emission from the
          // stochastic queries so the same path cannot contribute twice.
          const vertex = start => new Vector3().fromArray(data, data.length - 9 + start).divideScalar(CAR_TRACE_SCALE);
          rearFaces.push({ a: vertex(0), b: vertex(3), c: vertex(6), red: emitted.r });
        } else light.add(emitted);
      }
      data.push(light.r, light.g, light.b);
    }
  }
  return new Float32Array(data);
}
