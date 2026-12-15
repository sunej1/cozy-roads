import { DynamicDrawUsage, InstancedMesh, Matrix4, Sphere, Vector3 } from 'three/webgpu';

// The visible forest extends hundreds of metres beyond the sun camera.
// First cull in the sun's plane, then test where each shadow can land.
// Keep the visible order and the matrices used for velocity and rays intact.
export const CASTER_LAYER = 6;
const batches = new WeakMap();
const matrix = new Matrix4(), sphere = new Sphere();

// A tree outside the view can cast a shadow into it. Test the sphere
// swept away from the sun as far as the last possible receiver. A side
// plane can reject it only if both ends of the sweep lie outside.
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
    return [
      new Vector3(p[0], 0, -x), new Vector3(-p[0], 0, -x),
      new Vector3(0, p[5], -y), new Vector3(0, -p[5], -y),
    ].map(n => {
      n.normalize().applyQuaternion(camera.quaternion);
      if (mirror) n.y = -n.y;
      return { n, origin: n.dot(offset), slope: Math.min(0, n.dot(direction)) };
    });
  };
  const view = planes(false), lake = planes(true);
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
    return reaches(view, delta, r, reach) || reaches(lake, delta, r, reach);
  };
}

export function updateTreeCasters(source, target, right, up, radius, reachesView) {
  let batch = batches.get(source);
  if (!source.visible || !source.castShadow || !source.count) {
    if (batch) batch.visible = false;
    return;
  }
  if (!batch) {
    batch = new InstancedMesh(source.geometry, source.material, source.instanceMatrix.count);
    batch.layers.set(CASTER_LAYER);
    batch.castShadow = true;
    batch.frustumCulled = false;
    batch.instanceMatrix.setUsage(DynamicDrawUsage);
    source.parent.add(batch); // The owning chunk disposes both meshes together.
    batches.set(source, batch);
  }

  batch.geometry = source.geometry;
  batch.material = source.material;
  const geometry = source.geometry;
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  // Bound the 0.51 m scaled wind bend and 0.55 m crown displacement.
  const swaying = !!geometry.userData.crownCenters;
  let count = 0;
  for (let i = 0; i < source.count; i++) {
    source.getMatrixAt(i, matrix);
    sphere.copy(geometry.boundingSphere);
    if (swaying) sphere.radius += 0.53;
    sphere.applyMatrix4(matrix);
    const bound = sphere.radius + (swaying ? 0.6 : 0);
    const extent = radius + bound;
    const delta = sphere.center.sub(target);
    if (Math.abs(delta.dot(right)) > extent || Math.abs(delta.dot(up)) > extent) continue;
    if (reachesView && !reachesView(delta, bound)) continue;
    batch.setMatrixAt(count++, matrix);
  }
  batch.count = count;
  batch.visible = count > 0;
  if (count) {
    batch.instanceMatrix.clearUpdateRanges();
    batch.instanceMatrix.addUpdateRange(0, count * 16);
    batch.instanceMatrix.needsUpdate = true;
  }
  return batch;
}
