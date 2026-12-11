import { packTraceBVH } from './software-trace.js';
import { bakeVoxels, solidOpacityBytes } from './voxel-trace.js';

self.onmessage = ({ data: { triangles, treeStart } }) => {
  const solids = solidOpacityBytes();
  const mesh = packTraceBVH(triangles, treeStart);
  const voxels = bakeVoxels(triangles, undefined, { solids, treeStart });
  self.postMessage({ mesh, voxels, solids }, [mesh.buffer, voxels.buffer, solids.buffer]);
};
