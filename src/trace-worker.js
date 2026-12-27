import { bakeTraceScene } from './trace-radiance.js';
import { vehicleBake } from './trace-vehicle.js';

const bakeCar = vehicleBake();
self.onmessage = ({ data }) => {
  if (data.vehicle) {
    const vehicle = bakeCar(data.vehicle);
    self.postMessage({ vehicle }, [vehicle.mesh.buffer, vehicle.materials.buffer, vehicle.voxels.buffer]);
    return;
  }
  const result = bakeTraceScene(data);
  const transfer = [result.mesh.buffer, result.materials.buffer, result.voxels.buffer, result.solids.buffer];
  // Keep at most one driving buffer, bounded by the initial allocation
  // for a stationary solve. Large outliers can be reclaimed immediately.
  if (data.light.moving && data.triangles.buffer.byteLength <= 3 * 1024 * 1024) {
    result.spareTriangles = data.triangles.buffer;
    transfer.push(result.spareTriangles);
  }
  self.postMessage(result, transfer);
};
