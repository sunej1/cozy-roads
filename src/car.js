import { rearPlate } from './plate-light.js';
import { fitMirrors } from './wing-mirrors.js';
import * as THREE from 'three/webgpu';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { smoothstep, uniform, uv, vec3 } from 'three/tsl';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import turbo from '../assets/vehicles/930.glb?url';
import gt3rs from '../assets/vehicles/gt3rs.glb?url';
import wagon from '../assets/vehicles/wagon.glb?url';
import retro from '../assets/vehicles/coupe.glb?url';
import camper from '../assets/vehicles/camper.glb?url';
import hatch from '../assets/vehicles/hatch.glb?url';
import roadster from '../assets/vehicles/roadster.glb?url';
import pickup from '../assets/vehicles/pickup.glb?url';
import hyper from '../assets/vehicles/hyper.glb?url';
import trail from '../assets/vehicles/offroad.glb?url';

// The imported emissive maps differ by over an order of magnitude. Reference
// values are the 90th percentile of nonzero red at lamp triangle centroids
// with emissiveIntensity = 4. Keep the lens texture and normalize its gain.
const brakeReference = {
  wagon: 0.2123, retro: 0.1822, trail: 0.6652, 930: 1.341, gt3rs: 2.8,
  // The five original models share a solid red emitter of 0.55 at unit intensity.
  camper: 2.2, hatch: 2.2, roadster: 2.2, pickup: 2.2, hyper: 2.2,
};

// Right-hand centres in chassis metres, from projected front triangles
// weighted by the neutral part of the lens map. The opposite side mirrors X.
// Some assets share a material with their indicators and lower fog lamps.
const optics = {
  wagon: ['Optics', 0.519, 0.637, -1.924],
  retro: ['Optics', 0.442, 0.648, -2.079],
  trail: ['Optics', 0.531, 0.893, -1.618],
  930: ['930_lights', 0.640, 0.631, -1.753],
  camper: ['Optics', 0.552, 0.738, -2.247],
  hatch: ['Optics', 0.467, 0.548, -1.771],
  roadster: ['Optics', 0.569, 0.571, -2.087],
  pickup: ['Optics', 0.625, 0.765, -2.422],
  hyper: ['Optics', 0.731, 0.600, -2.049],
  gt3rs: ['Material_Headlight_Emissive', 0.700, 0.725, -1.671],
};

export async function loadVehicles(track = promise => promise) {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const urls = { wagon, retro, hyper, trail, 930: turbo, gt3rs, camper, hatch, roadster, pickup };
  const cars = await Promise.all(Object.values(urls).map(url => track(loader.loadAsync(url))));
  return new Map(Object.keys(urls).map((id, i) => {
    const root = cars[i].scene;
    fitMirrors(root, id);
    return [id, makeVehicle(root, brakeReference[id], optics[id])];
  }));
}

// Three excludes userData and material names from its program cache key.
// These flags select distinct shader code, including the lens calibration.
function vehicleProgramKey() {
  const { cabinGlass, lensReference, plate } = this.userData;
  return [this.type, 'vehicle', cabinGlass ? 'window' : 'body', lensReference, plate].join('/');
}

function makeVehicle(root, reference, [lensName, ...center]) {
  const lensCenter = new THREE.Vector3(...center);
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
    object.material.userData.vehicle = true;
    object.material.customProgramCacheKey = vehicleProgramKey;
    // Exclude decals, headlight covers and opaque tinted body panels.
    if (object.material.transparent && ['Glass', 'glass', 'Material_Glass_Cabin_Static'].includes(object.material.name)) {
      object.material.userData.cabinGlass = true;
    }
    if (object.material.name === lensName) {
      // The GT3 uses a uniform grey emitter. The 930 lens is tinted
      // glass. Normalize their neutral signal before applying the beam.
      object.material.userData.lensReference = lensName === 'Material_Headlight_Emissive'
        ? object.material.color.r : lensName === '930_lights' ? 0.36 : 1;
    }
    if (object.material.name === 'RearLamps' || object.material.name === 'Light_Red') {
      brakeLamp = object.material;
      brakeLamp.userData.rearLens = true;
      rearBounds.expandByObject(object, true);
    }
  });
  const bounds = new THREE.Box3().setFromObject(root, true);
  const { x: width, z: length } = bounds.getSize(new THREE.Vector3());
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
    root, bounds, lensCenter, plate: rearPlate(root),
    // Roof luggage changes the silhouette but the lamps stay at lens height.
    lampMount: new THREE.Vector3(width * 0.36, lensCenter.y, bounds.min.z + 0.17),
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
