import * as THREE from 'three/webgpu';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { smoothstep, uniform, uv, vec3 } from 'three/tsl';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import turbo from '../assets/vehicles/930.glb?url';
import gt3rs from '../assets/vehicles/gt3rs.glb?url';
import wagon from '../assets/vehicles/wagon.glb?url';
import retro from '../assets/vehicles/coupe.glb?url';
import hyper from '../assets/vehicles/hyper.glb?url';
import trail from '../assets/vehicles/offroad.glb?url';

// The imported emissive maps differ by over an order of magnitude. Reference
// values are the 90th percentile of nonzero red at lamp triangle centroids
// with emissiveIntensity = 4. Keep the lens texture and normalize its gain.
const brakeReference = { wagon: 0.2123, retro: 0.1822, hyper: 2.08, trail: 0.6652, 930: 1.341, gt3rs: 2.8 };

export async function loadVehicles() {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const urls = { wagon, retro, hyper, trail, 930: turbo, gt3rs };
  const cars = await Promise.all(Object.values(urls).map(url => loader.loadAsync(url)));
  return new Map(Object.keys(urls).map((id, i) => [id, makeVehicle(cars[i].scene, brakeReference[id])]));
}

function makeVehicle(root, reference) {
  const tires = [];
  let brakeLamp, rearPower = 0;
  const rearBounds = new THREE.Box3();
  for (const wheel of [...root.children]) {
    if (!wheel.name.startsWith('wheel_')) continue;
    const pivot = new THREE.Group();
    pivot.position.copy(wheel.position);
    wheel.position.set(0, 0, 0);
    pivot.add(wheel);
    // The caliper steers and travels with the hub while the rotor spins inside it.
    for (const part of [...wheel.children]) if (part.name.startsWith('caliper')) pivot.add(part);
    root.add(pivot);
    const bounds = new THREE.Box3().setFromObject(wheel, true);
    tires.push({ pivot, wheel, halfWidth: (bounds.max.x - bounds.min.x) / 2, restY: pivot.position.y, front: wheel.name.startsWith('wheel_f') });
  }
  root.traverse((object) => {
    if (!object.isMesh) return;
    object.castShadow = object.receiveShadow = true;
    if (object.material.name === 'RearLamps' || object.material.name === 'Light_Red') {
      brakeLamp = object.material;
      brakeLamp.userData.rearLens = true;
      rearBounds.expandByObject(object, true);
    }
  });
  const bounds = new THREE.Box3().setFromObject(root, true);
  const { x: width, y: height, z: length } = bounds.getSize(new THREE.Vector3());
  const shadowMaterial = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false });
  const distance = uv().sub(0.5).abs().mul(2);
  shadowMaterial.colorNode = vec3(0.019, 0.025, 0.021);
  const shadowStrength = uniform(0.53);
  shadowMaterial.opacityNode = smoothstep(0.16, 1, distance.x.pow(3).add(distance.y.pow(4)))
    .oneMinus()
    .mul(shadowStrength);
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(width, length).rotateX(-Math.PI / 2), shadowMaterial);
  root.rotation.order = 'YXZ';
  return {
    root, bounds,
    lampMount: new THREE.Vector3(width * 0.36, bounds.min.y + height * 0.48, bounds.min.z + 0.17),
    rearMount: new THREE.Vector3(rearBounds.max.x * 0.83, (rearBounds.max.y + rearBounds.min.y) * 0.5, rearBounds.max.z),
    get rearPower() { return rearPower; },
    tires,
    grassFootprint: {
      halfWidth: Math.min(...tires.map(({ pivot }) => Math.abs(pivot.position.x))),
      halfLength: length / 2,
      centerZ: (bounds.min.z + bounds.max.z) / 2,
    },
    contactShadow: shadow,
    shadowStrength,
    get brakeIntensity() { return brakeLamp.emissiveIntensity; },
    brake: (active, traced = false, lampsOn = false) => {
      rearPower = active ? 9 : lampsOn ? 1.6 : 0;
      brakeLamp.emissiveIntensity = traced ? 4 * rearPower / reference : active ? 4 : 0.42;
    },
  };
}
