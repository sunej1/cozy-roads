import { DataTexture, InstancedMesh, Matrix4, MeshBasicNodeMaterial, NodeMaterial, RedFormat, Sphere, Vector3 } from 'three/webgpu';
import { texture, vec4 } from 'three/tsl';
import { imagePixels } from './trace-scene.js';

// The visible forest extends hundreds of metres beyond the sun camera.
// First cull in the sun's plane, then test where each shadow can land.
// Keep the visible order and the matrices used for velocity and rays intact.
export const CASTER_LAYER = 6;
const batches = new WeakMap();
const sphere = new Sphere();

const views = new WeakMap();

// Work directly on the packed instance transforms. This is the same centre and
// maximum axis scale as Sphere.applyMatrix4, including tilted trees.
function axisLengthSq(a, i) {
  return a[i] ** 2 + a[i + 1] ** 2 + a[i + 2] ** 2;
}

function treeBounds(geometry, swaying, transforms, index) {
  const a = transforms.array, i = 16 * index;
  const { center, radius } = geometry.boundingSphere;
  const { x, y, z } = center;
  sphere.center.set(
    a[i] * x + a[i + 4] * y + a[i + 8] * z + a[i + 12],
    a[i + 1] * x + a[i + 5] * y + a[i + 9] * z + a[i + 13],
    a[i + 2] * x + a[i + 6] * y + a[i + 10] * z + a[i + 14],
  );
  const scale = Math.sqrt(Math.max(axisLengthSq(a, i), axisLengthSq(a, i + 4), axisLengthSq(a, i + 8)));
  // Allow for the scaled wind bend and the world-space crown displacement.
  sphere.radius = swaying ? (radius + 0.53) * scale + 0.6 : radius * scale;
}

// One upload per attribute, including any edits still waiting from a
// skipped draw. A shorter visible prefix can grow again without another
// write to the hidden slots.
export function uploadInstances(attribute, first, end) {
  const stride = attribute.itemSize;
  first *= stride;
  end *= stride;
  for (const range of attribute.updateRanges) {
    first = Math.min(first, range.start);
    end = Math.max(end, range.start + range.count);
  }
  attribute.clearUpdateRanges();
  attribute.addUpdateRange(first, end - first);
  attribute.needsUpdate = true;
}

// Broadleaf transforms and tints are fixed at planting. Their material
// reprojects the drawn position, so compacting the visible instances
// cannot pair a tree with a different tree's previous transform.
export function visibleCrowns(batch, view, layer) {
  const g = batch.geometry;
  if (!batch.visible || !batch.count || g.type === 'PlaneGeometry' || !batch.instanceColor) return;
  if (!view.intersectsObject(batch)) return;
  let record = views.get(batch);
  if (!record) {
    const copy = new InstancedMesh(g, batch.material, batch.instanceMatrix.count);
    copy.instanceColor = batch.instanceColor.clone();
    copy.boundingSphere = batch.boundingSphere;
    copy.layers.set(layer);
    copy.receiveShadow = batch.receiveShadow;
    batch.parent.add(copy);
    record = { batch, copy, ids: new Int32Array(batch.instanceMatrix.count) };
    views.set(batch, record);
  }
  return packInstances(record, view, true);
}

function packInstances(record, view, wind) {
  const { batch, copy, ids, depth } = record;
  const g = batch.geometry;
  // The ordinary cinematic view also reuses this packed batch.
  // Only the traced pass can opt back into the depth draw.
  if (depth) depth.visible = false;
  copy.geometry = g;
  copy.material = batch.material;
  if (!g.boundingSphere) g.computeBoundingSphere();
  // Reuse wind-expanded bounds across camera turns until the mesh
  // detail or planted transforms change.
  const version = batch.instanceMatrix.version;
  if (record.version !== version || record.colorVersion !== batch.instanceColor.version) {
    ids.fill(-1);
    record.colorVersion = batch.instanceColor.version;
  }
  if (record.geometry !== g || record.version !== version) {
    record.geometry = g;
    record.version = version;
    record.bounds = [];
  }
  let n = 0, first = Infinity, end = 0;
  for (let i = 0; i < batch.count; i++) {
    let bound = record.bounds[i];
    if (!bound) {
      treeBounds(g, wind, batch.instanceMatrix, i);
      bound = record.bounds[i] = sphere.clone();
    }
    if (!view.intersectsSphere(bound)) continue;
    if (ids[n] !== i) {
      ids[n] = i;
      copy.instanceMatrix.copyAt(n, batch.instanceMatrix, i);
      copy.instanceColor.copyAt(n, batch.instanceColor, i);
      first = Math.min(first, n);
      end = n + 1;
    }
    n++;
  }
  copy.count = n;
  copy.visible = n > 0;
  if (end) {
    uploadInstances(copy.instanceMatrix, first, end);
    uploadInstances(copy.instanceColor, first, end);
  }
  return record;
}

const solidCopies = new WeakMap();
const identity = new Matrix4();

// Select only inside the solid shadow draw, after Three has checked the
// original layers, visibility and frustum. Neither the eye nor mirrors see
// this detached copy. Chunk transforms are world-space, as for the trees.
export function solidShadowView(target, right, up, radius, reaches) {
  const delta = new Vector3();
  // Leave room for float32 transforms on very long drives.
  const padding = Math.max(0.1, target.length() * 2 ** -19);
  return {
    intersectsSphere(bound) {
      delta.subVectors(bound.center, target);
      const extent = radius + bound.radius + padding;
      return Math.abs(delta.dot(right)) <= extent && Math.abs(delta.dot(up)) <= extent &&
        reaches(delta, bound.radius + padding);
    },
    caster(batch, wind) {
      if (!reaches || !batch.frustumCulled || !batch.instanceColor ||
          !batch.matrixWorld.equals(identity)) return batch;
      let record = solidCopies.get(batch);
      if (!record) {
        const copy = new InstancedMesh(batch.geometry, batch.material, batch.instanceMatrix.count);
        copy.instanceColor = batch.instanceColor.clone();
        copy.castShadow = true;
        record = { batch, copy, ids: new Int32Array(batch.instanceMatrix.count) };
        solidCopies.set(batch, record);
        batch.addEventListener('dispose', () => {
          solidCopies.delete(batch);
          copy.dispose();
        });
      }
      // The crown expansion exceeds windBend's maximum shrub displacement
      // (0.12 * length(vec3(windDirection, -0.12)) * vertical scale).
      return packInstances(record, this, wind).copy;
    },
  };
}

// Dense woods have several overlapping layers of expensive leaf shading.
// Share the packed prefix through the last nearby tree. Distant trees
// beyond it cover too few pixels to justify a second draw.
export function makeCrownDepth() {
  let material, primer, ready = false;
  function depthMaterial(source) {
    if (!material) {
      // All three broadleaf species use the same spray atlas and wind.
      // Only write the interior of each cutout. Slope and constant bias
      // keep rounding differences from hiding the shaded surface.
      material = new MeshBasicNodeMaterial({
        colorWrite: false, fog: false, side: source.side, map: source.map,
        polygonOffset: true, polygonOffsetUnits: 4, polygonOffsetFactor: 1,
        alphaTest: source.alphaTest + 0.04,
      });
      material.userData.cameraOnlyMotion = true;
      material.positionNode = source.positionNode;
      material.maskNode = source.maskNode;
      material.alphaTestNode = source.alphaTestNode;
    }
    return material;
  }

  // A sparse start can defer the first pipeline compilation until a
  // woodland comes into view. Retain a detached instance across unloads.
  function warm(chunks, scene, camera, layer) {
    if (ready) return;
    if (!primer) {
      for (const { broadleaves } of chunks.values()) {
        const batch = broadleaves.find(mesh => mesh.geometry.type !== 'PlaneGeometry');
        if (!batch) continue;
        primer = new InstancedMesh(batch.geometry, depthMaterial(batch.material), 1);
        primer.frustumCulled = false;
        primer.layers.set(layer);
        break;
      }
      if (!primer) return;
    }
    camera.getWorldDirection(primer.position).multiplyScalar(-200).add(camera.position);
    scene.add(primer);
    return rendered => {
      primer.removeFromParent();
      ready = rendered;
    };
  }

  function update(record, eye) {
    const { copy } = record;
    const matrices = copy.instanceMatrix.array;
    let count = eye ? copy.count : 0;
    while (count) {
      const i = (count - 1) * 16;
      const dx = eye.x - matrices[i + 12], dz = eye.z - matrices[i + 14];
      if (dx * dx + dz * dz <= 64 ** 2) break;
      count--;
    }
    if (!count) {
      if (record.depth) record.depth.visible = false;
      return;
    }
    let depth = record.depth;
    if (!depth) {
      depth = record.depth = new InstancedMesh(copy.geometry, depthMaterial(copy.material), 0);
      depth.matrixAutoUpdate = false;
      depth.renderOrder = -1;
      depth.layers.mask = copy.layers.mask;
      depth.boundingSphere = copy.boundingSphere;
      const empty = depth.instanceMatrix;
      depth.instanceMatrix = copy.instanceMatrix;
      copy.add(depth);
      copy.addEventListener('dispose', () => {
        depth.removeFromParent();
        // The colour draw owns the shared matrix buffer.
        depth.instanceMatrix = empty;
        depth.dispose();
      });
    }
    depth.geometry = copy.geometry;
    depth.count = count;
    depth.visible = true;
  }
  return { update, warm };
}

// A tree outside the view can cast a shadow into it. Test the sphere
// swept away from the sun as far as the last possible receiver. A side
// plane can reject it only if both ends of the sweep lie outside.
// The sweep must also clear all four sides at the same time.
export function shadowReceivers(camera, light, direction, waterY) {
  const { near, far } = light.shadow.camera;
  const target = light.target.position;
  const distance = light.position.distanceTo(target);
  const p = camera.projectionMatrix.elements;
  const x = 1 + Math.abs(p[8]), y = 1 + Math.abs(p[9]);
  const planes = mirror => {
    const eye = camera.position.clone();
    if (mirror) eye.y = 2 * waterY - eye.y;
    const offset = target.clone().sub(eye);
    const sides = [
      new Vector3(p[0], 0, -x), new Vector3(-p[0], 0, -x),
      new Vector3(0, p[5], -y), new Vector3(0, -p[5], -y),
    ].map(n => {
      n.normalize().applyQuaternion(camera.quaternion);
      if (mirror) n.y = -n.y;
      return { n, origin: n.dot(offset), slope: n.dot(direction) };
    });
    // A positive combination of two inward normals also bounds the
    // frustum. Choose weights that cancel motion along the light ray.
    const edges = [];
    for (const a of sides) {
      if (a.slope <= 0) continue;
      for (const b of sides) {
        if (b.slope >= 0) continue;
        const n = b.n.clone().multiplyScalar(a.slope).addScaledVector(a.n, -b.slope);
        if (n.lengthSq() < 1e-8) continue;
        n.normalize();
        edges.push({ n, origin: n.dot(offset), slope: 0 });
      }
    }
    for (const side of sides) side.slope = Math.min(0, side.slope);
    return sides.concat(edges);
  };
  const view = planes(false), lake = waterY === null ? null : planes(true);
  function reaches(sides, delta, radius, length) {
    for (const { n, origin, slope } of sides) {
      if (n.dot(delta) + origin + radius < slope * length) return false;
    }
    return true;
  }
  return (delta, radius) => {
    // Include the widest canopy filter tap (0.45 m), bilinear footprint,
    // normal offset and depth bias at the edge of either view.
    const r = radius + 1;
    const depth = distance - delta.dot(direction);
    if (depth + r < near || depth - r > far) return false;
    const reach = far - depth + r;
    return reaches(view, delta, r, reach) || (lake !== null && reaches(lake, delta, r, reach));
  };
}

// The depth pass only tests coverage. Reuse the decoded tree atlas from
// the ray tracer, with the same row orientation, mipmaps and filtering.
const casterMaterials = new WeakMap();
function opacityCaster(source) {
  const map = source.map;
  const { width, height } = map.image;
  const pixels = imagePixels(map.image);
  const alpha = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = (map.flipY ? height - 1 - y : y) * width;
    for (let x = 0; x < width; x++) alpha[row + x] = pixels[(y * width + x) * 4 + 3];
  }
  const mask = new DataTexture(alpha, width, height, RedFormat);
  for (const key of ['minFilter', 'magFilter', 'wrapS', 'wrapT', 'generateMipmaps', 'anisotropy']) mask[key] = map[key];
  mask.needsUpdate = true;

  const caster = new NodeMaterial();
  caster.side = source.side;
  caster.alphaTest = source.alphaTest;
  caster.maskNode = source.maskNode;
  caster.positionNode = source.positionNode;
  caster.colorNode = vec4(0, 0, 0, texture(mask).r);
  caster.addEventListener('dispose', () => mask.dispose());
  return caster;
}

function treeShadowBatch(geometry, material, capacity) {
  const batch = new InstancedMesh(geometry, material, capacity);
  batch.layers.set(CASTER_LAYER);
  batch.castShadow = true;
  batch.frustumCulled = false;
  return batch;
}

// The first tree of either kind may reach the sun camera minutes into
// a drive. Draw one instance beyond its clip volume on the first shadow
// pass. Keep the hidden mesh with the light. Disposing the last user of
// a pipeline makes Three compile it again at the next forest boundary.
export function primeTreeShadow(light, geometry, material) {
  if (material.map) casterMaterials.set(material, opacityCaster(material));
  primeShadow(light, geometry, casterMaterials.get(material) ?? material, CASTER_LAYER);
}

// Stream boulders have no per-instance tint. They need a different
// shadow pipeline from the tinted stones scattered along the verges.
// A dedicated layer keeps this draw out of the ordinary preview shadow
// pass, even when the player starts before the traced preview finishes.
export function primeSolidShadow(light, shadow, geometry, material) {
  const layer = 7;
  shadow.camera.layers.enable(layer);
  primeShadow(light, geometry, material, layer);
}

function primeShadow(light, geometry, material, layer) {
  const batch = treeShadowBatch(geometry, material, 1);
  batch.layers.set(layer);
  batch.position.y = -4 * light.shadow.camera.far;
  batch.onAfterShadow = () => { batch.visible = false; };
  light.target.add(batch);
}

// Rigid fir cards overlap heavily in the sun camera. Draw the nearest
// first so depth can reject covered fragments before sampling the atlas.
// Driving translates the light without rotating it, so reuse this order.
const sunlight = new Vector3();
function firOrder(source, record, right, up) {
  const { array, version } = source.instanceMatrix;
  sunlight.crossVectors(right, up);
  const cached = record.order;
  if (cached?.version === version && cached.indices.length === source.count && cached.direction.equals(sunlight)) {
    return cached.indices;
  }
  const depth = i => {
    const root = 16 * i + 12;
    return array[root] * sunlight.x + array[root + 1] * sunlight.y + array[root + 2] * sunlight.z;
  };
  const indices = Array.from({ length: source.count }, (_, i) => i);
  indices.sort((a, b) => depth(b) - depth(a));
  record.order = { version, indices, direction: sunlight.clone() };
  return indices;
}

// Compare packed transforms before updating the shadow buffer.
function sameTransform(source, i, target, j) {
  for (let k = 0; k < 16; k++) {
    if (source[16 * i + k] !== target[16 * j + k]) return false;
  }
  return true;
}

export function updateTreeCasters(source, target, right, up, radius, reachesView, rows, depths, light) {
  let record = batches.get(source);
  let batch = record?.batch;
  if (!source.visible || !source.castShadow || !source.count) {
    if (batch) batch.visible = false;
    return;
  }
  if (!batch) {
    batch = treeShadowBatch(source.geometry, source.material, source.instanceMatrix.count);
    source.parent.add(batch); // The owning chunk disposes both meshes together.
    record = { batch };
    batches.set(source, record);
  }

  batch.geometry = source.geometry;
  batch.material = casterMaterials.get(source.material) ?? source.material;
  const geometry = source.geometry;
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  const swaying = !!geometry.userData.crownCenters;
  const order = !swaying && source.count > 1 ? firOrder(source, record, right, up) : null;
  let count = 0, first = Infinity, end = 0;
  for (let i = 0; i < source.count; i++) {
    const id = order ? order[i] : i;
    treeBounds(geometry, swaying, source.instanceMatrix, id);
    const bound = sphere.radius;
    const extent = radius + bound;
    const delta = sphere.center.sub(target);
    const x = delta.dot(right), y = delta.dot(up);
    if (Math.abs(x) > extent || Math.abs(y) > extent) continue;
    if (reachesView && !reachesView(delta, bound)) continue;
    if (rows) {
      // Each bit covers one tile of the sun camera. Include the widest
      // tap (76 * 1.25 * 0.00465 m), bilinear footprint and rounding.
      // Wind is already included in bound. Texture Y runs downwards.
      const scale = 16 / radius;
      const reach = bound + 0.8;
      const left = Math.max(0, Math.floor(16 + (x - reach) * scale));
      const last = Math.min(31, Math.floor(16 + (x + reach) * scale));
      const bits = (0xffffffff << left) & (0xffffffff >>> (31 - last));
      const top = Math.max(0, Math.floor(16 - (y + reach) * scale));
      const bottom = Math.min(31, Math.floor(16 - (y - reach) * scale));
      // The wind-expanded sphere bounds the whole tree along the light
      // axis too. Retain the padding for quantization and float rounding.
      const depth = depths && light.distance - delta.dot(light.direction);
      const tileSize = radius / 16;
      for (let row = top; row <= bottom; row++) {
        rows[row] |= bits;
        if (depths) {
          // Nearest point of this tile to the projected sphere centre.
          // Its chord along the light axis is the longest in the tile.
          // A missing chord leaves the far-plane sentinel untouched.
          const dy = Math.max(0, Math.abs((15.5 - row) * tileSize - y) - tileSize / 2);
          const span2 = reach * reach - dy * dy;
          for (let col = left; col <= last; col++) {
            const dx = Math.max(0, Math.abs((col - 15.5) * tileSize - x) - tileSize / 2);
            const half2 = span2 - dx * dx;
            if (half2 < 0) continue;
            const i = row * 32 + col;
            depths[i] = Math.min(depths[i], depth - Math.sqrt(half2));
          }
        }
      }
    }
    // Culling changes every frame, but the planted transforms often
    // occupy the same slots. Wind still moves the crown in the shader.
    if (!sameTransform(source.instanceMatrix.array, id, batch.instanceMatrix.array, count)) {
      batch.instanceMatrix.copyAt(count, source.instanceMatrix, id);
      first = Math.min(first, count);
      end = count + 1;
    }
    count++;
  }
  batch.count = count;
  batch.visible = count > 0;
  if (end) uploadInstances(batch.instanceMatrix, first, end);
  return batch;
}
