import { BufferGeometry, Float32BufferAttribute, Matrix4, Mesh, MeshStandardMaterial, Vector3 } from 'three/webgpu';

// In these assets the reflective inserts share a material with unrelated
// trim. Measured centre (metres) and inward tilt of each mirrored pair.
// Models with dedicated mirror materials need no conversion.
const mounts = {
  wagon: ['Body', 0.865, 0.941, -0.504, 0.376, -0.012],
  retro: ['Body', 0.935, 0.947, -0.412, 0.377, 0],
  trail: ['Body', 0.930, 1.268, -0.248, 0.377, 0],
  930: ['930_chromes', 0.855, 0.855, -0.351, 0.231, 0.014],
  gt3rs: ['Material_Exterior_Badges_Dynamic', 0.920, 0.957, -0.253, 0.344, 0.087],
};

// Keep the imported silhouettes, but give each pane a common normal.
// Blending vertex normals over a chrome rim bends the reflected road.
export function fitMirrors(root, id) {
  if (!mounts[id]) return;
  const [name, x, y, z, nx, ny] = mounts[id];
  root.updateWorldMatrix(true, true);
  const inverse = root.matrixWorld.clone().invert();
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const face = new Vector3(), edge = new Vector3(), centre = new Vector3(), axis = new Vector3();
  const positions = [], normals = [];
  root.traverse(object => {
    if (!object.isMesh || object.material.name !== name) return;
    const local = new Matrix4().multiplyMatrices(inverse, object.matrixWorld);
    const { index, attributes: { position } } = object.geometry;
    const keep = [];
    const at = i => index ? index.getX(i) : i;
    const read = (v, i) => v.fromBufferAttribute(position, at(i)).applyMatrix4(local);
    for (let i = 0; i < (index?.count ?? position.count); i += 3) {
      read(a, i);
      read(b, i+1);
      read(c, i+2);
      centre.copy(a).add(b).add(c).divideScalar(3);
      const side = Math.sign(centre.x);
      axis.set(-side*nx, ny, Math.sqrt(1 - nx*nx - ny*ny));
      face.subVectors(b, a).cross(edge.subVectors(c, a)).normalize();
      if (Math.abs(centre.x-side*x) < 0.105 && Math.abs(centre.y-y) < 0.083 &&
          Math.abs(centre.z-z) < 0.055 && face.dot(axis) > 0.9994) {
        for (const v of [a,b,c]) {
          v.toArray(positions, positions.length);
          axis.toArray(normals, normals.length);
        }
      } else keep.push(at(i), at(i+1), at(i+2));
    }
    if (keep.length !== (index?.count ?? position.count)) object.geometry.setIndex(keep);
  });
  if (!positions.length) return;
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  const coating = new MeshStandardMaterial({ color: 0xebeef1, metalness: 1, roughness: 0.035 });
  coating.name = 'Wing mirrors';
  root.add(new Mesh(geometry, coating));
}
