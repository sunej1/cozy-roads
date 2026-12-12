import { bakeTraceScene } from './trace-radiance.js';

self.onmessage = ({ data }) => {
  const result = bakeTraceScene(data);
  self.postMessage(result, [result.mesh.buffer, result.materials.buffer, result.voxels.buffer, result.solids.buffer]);
};
