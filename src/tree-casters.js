import { DynamicDrawUsage, InstancedMesh, Matrix4, Sphere } from 'three/webgpu';

// The visible forest extends hundreds of metres beyond the sun camera.
// Cull instances in the sun's plane, independently of the driver's frustum.
// Keep the visible order and the matrices used for velocity and rays intact.
export const CASTER_LAYER = 6;
const batches = new WeakMap();
const matrix = new Matrix4(), sphere = new Sphere();

export function updateTreeCasters(source, target, right, up, radius) {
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
    const extent = radius + sphere.radius + (swaying ? 0.6 : 0);
    const delta = sphere.center.sub(target);
    if (Math.abs(delta.dot(right)) > extent || Math.abs(delta.dot(up)) > extent) continue;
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
