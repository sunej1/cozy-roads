import { Box3, Vector3, Vector4 } from 'three/webgpu';
import { float, vec3 } from 'three/tsl';

// Locate the rear plate in chassis space. The 930 shares both plates in
// one primitive, and the trail vehicle has its plate left of the spare.
export function rearPlate(root) {
  const bounds = new Box3(), point = new Vector3();
  root.updateMatrixWorld(true);
  const inverse = root.matrixWorld.clone().invert();
  root.traverse(part => {
    if (!part.isMesh || !/^(plate|registration)$/i.test(part.material.name)) return;
    const positions = part.geometry.attributes.position;
    for (let i=0; i<positions.count; i++) {
      point.fromBufferAttribute(positions,i).applyMatrix4(part.matrixWorld).applyMatrix4(inverse);
      if (point.z > 0) bounds.expandByPoint(point);
    }
    part.material.userData.plate = true;
  });
  if (bounds.isEmpty()) return new Vector4(0,0,0,0);
  return new Vector4((bounds.min.x+bounds.max.x)/2, bounds.max.y,
    bounds.max.x-bounds.min.x, bounds.max.y-bounds.min.y);
}

// Two recessed strips above the plate. The geometry gives the placement.
// The recess, stand-off and warm light output are visual estimates in the
// same scene units as the lens lights. Multiply by the original plate ink.
const sources = [-0.27,-0.19,0.19,0.27];
const recess = 0.028, depth = 0.064, strength = 0.002;
const tint = [1,0.86,0.69];

export function plateLight(local, plate) {
  const y = plate.y.sub(local.y).add(recess).max(0).toVar();
  const x = local.x.sub(plate.x).toVar();
  const sum = float(0).toVar();
  for (const u of sources) {
    const r2 = x.sub(plate.z.mul(u)).pow2().add(y.pow2(),depth**2);
    // Solid angle times the cosine at the receiving surface.
    sum.addAssign(y.mul(depth*strength).div(r2.pow2()));
  }
  return vec3(...tint).mul(sum, local.z.greaterThan(0).select(1,0));
}

// Match the surface lamp in secondary triangle and voxel hits.
export function addPlateLight(light, pigment, plate, x, y, z) {
  if (z <= 0) return;
  const dy = Math.max(0,plate.y-y+recess);
  let sum = 0;
  for (const u of sources) {
    const r2 = (x-plate.x-plate.z*u)**2 + dy**2 + depth**2;
    sum += dy*depth*strength/(r2*r2);
  }
  light.r += pigment.r*sum*tint[0];
  light.g += pigment.g*sum*tint[1];
  light.b += pigment.b*sum*tint[2];
}
