import { packTraceBVH } from './software-trace.js';
import { bakeVoxels } from './voxel-trace.js';

self.onmessage = ({ data: triangles }) => {
  const mesh = packTraceBVH(triangles), voxels = bakeVoxels(triangles);
  self.postMessage({ mesh, voxels }, [mesh.buffer, voxels.buffer]);
};
