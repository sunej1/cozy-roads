import { BufferAttribute, Matrix4, Vector3 } from 'three/webgpu';
import { CAR_TRACE_SCALE, imagePixels, traceVehicleParts } from './trace-scene.js';
import { packVehicle } from './software-trace.js';
import { bakeVoxels } from './voxel-trace.js';

// Share the imported mesh once per car. Subsequent updates only need the
// rigid transforms and light values. Never transfer live GPU backing arrays.
function captureAttribute(attribute) {
  if (!attribute) return null;
  const { array, itemSize, normalized } = attribute.isInterleavedBufferAttribute ? attribute.clone() : attribute;
  return { array, itemSize, normalized };
}

function captureMap(map) {
  const image = map?.image;
  if (!image?.width || !image.height) return null;
  return { image: { width: image.width, height: image.height, pixels: imagePixels(image) } };
}

function capturePart({ geometry, material }) {
  const { position, normal, uv } = geometry.attributes;
  const { color, opacity, roughness, metalness, clearcoat, clearcoatRoughness, emissive, userData } = material;
  return {
    geometry: {
      index: captureAttribute(geometry.index),
      attributes: { position: captureAttribute(position), normal: captureAttribute(normal), uv: captureAttribute(uv) },
    },
    material: {
      color, opacity, roughness, metalness, clearcoat, clearcoatRoughness, emissive,
      userData: { cabinGlass: userData.cabinGlass, plate: userData.plate, rearLens: userData.rearLens },
      map: captureMap(material.map), metalnessMap: captureMap(material.metalnessMap),
      roughnessMap: captureMap(material.roughnessMap), emissiveMap: captureMap(material.emissiveMap),
    },
  };
}

export function captureVehicle(root, light, previous) {
  root.updateWorldMatrix(true, true);
  const parts = [];
  root.traverseVisible(part => { if (part.isMesh) parts.push(part); });
  const key = parts.map(part => part.id).join('/');
  return {
    key, parts: previous === key ? null : parts.map(capturePart), light,
    world: root.matrixWorld.elements, transforms: parts.map(part => part.matrixWorld.elements),
    emission: parts.map(part => part.material.userData.rearLens ? 0 : part.material.emissiveIntensity),
  };
}

const restore = a => a && new BufferAttribute(a.array, a.itemSize, a.normalized);

export function vehicleBake() {
  let parts;
  return job => {
    if (job.parts) {
      parts = job.parts;
      for (const part of parts) {
        const g = part.geometry;
        g.index = restore(g.index);
        for (const key of Object.keys(g.attributes)) g.attributes[key] = restore(g.attributes[key]);
        part.matrixWorld = new Matrix4();
      }
    }
    for (let i = 0; i < parts.length; i++) {
      parts[i].matrixWorld.fromArray(job.transforms[i]);
      parts[i].material.emissiveIntensity = job.emission[i];
    }
    const direct = [], finish = [], panes = [];
    const triangles = traceVehicleParts(parts, new Matrix4().fromArray(job.world), {
      ...job.light, direction: new Vector3().copy(job.light.direction), direct, finish,
    }, null, panes);
    const min = new Vector3(Infinity, Infinity, Infinity), max = min.clone().negate();
    const point = new Vector3();
    for (let i = 0; i < triangles.length; i += 12) {
      for (let j = i; j < i+9; j += 3) {
        point.fromArray(triangles, j).divideScalar(CAR_TRACE_SCALE);
        min.min(point); max.max(point);
      }
    }
    return { ...packVehicle(triangles, panes, direct, finish), min, max,
      voxels: bakeVoxels(triangles, undefined, { panes }) };
  };
}
