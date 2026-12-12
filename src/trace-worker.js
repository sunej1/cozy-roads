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
  self.postMessage(result, [result.mesh.buffer, result.materials.buffer, result.voxels.buffer, result.solids.buffer]);
};
