import { InstancedMesh, Matrix4, Sphere, Vector3 } from 'three/webgpu';

// The visible forest extends hundreds of metres beyond the sun camera.
// First cull in the sun's plane, then test where each shadow can land.
// Keep the visible order and the matrices used for velocity and rays intact.
export const CASTER_LAYER = 6;
const batches = new WeakMap();
const matrix = new Matrix4(), sphere = new Sphere();

const views = new WeakMap();

// Include the 0.51 m scaled wind bend and the 0.55 m crown displacement.
function treeBounds(geometry, swaying) {
  sphere.copy(geometry.boundingSphere);
  if (swaying) sphere.radius += 0.53;
  sphere.applyMatrix4(matrix);
  if (swaying) sphere.radius += 0.6;
}

// One upload per attribute, including any edits still waiting from a
// skipped draw. A shorter visible prefix can grow again without another
// write to the hidden slots.
function uploadInstances(attribute, first, end) {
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
  const { copy, ids } = record;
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
      batch.getMatrixAt(i, matrix);
      treeBounds(g, true);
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
  const batch = treeShadowBatch(geometry, material, 1);
  batch.position.y = -4 * light.shadow.camera.far;
  batch.onAfterShadow = () => { batch.visible = false; };
  light.target.add(batch);
}

const previousCaster = new Matrix4();

export function updateTreeCasters(source, target, right, up, radius, reachesView) {
  let batch = batches.get(source);
  if (!source.visible || !source.castShadow || !source.count) {
    if (batch) batch.visible = false;
    return;
  }
  if (!batch) {
    batch = treeShadowBatch(source.geometry, source.material, source.instanceMatrix.count);
    source.parent.add(batch); // The owning chunk disposes both meshes together.
    batches.set(source, batch);
  }

  batch.geometry = source.geometry;
  batch.material = source.material;
  const geometry = source.geometry;
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  const swaying = !!geometry.userData.crownCenters;
  let count = 0, first = Infinity, end = 0;
  for (let i = 0; i < source.count; i++) {
    source.getMatrixAt(i, matrix);
    treeBounds(geometry, swaying);
    const bound = sphere.radius;
    const extent = radius + bound;
    const delta = sphere.center.sub(target);
    if (Math.abs(delta.dot(right)) > extent || Math.abs(delta.dot(up)) > extent) continue;
    if (reachesView && !reachesView(delta, bound)) continue;
    // Culling changes every frame, but the planted transforms often
    // occupy the same slots. Wind still moves the crown in the shader.
    batch.getMatrixAt(count, previousCaster);
    if (!previousCaster.equals(matrix)) {
      batch.setMatrixAt(count, matrix);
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
