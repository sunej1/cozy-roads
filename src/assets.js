import { carveBedrock } from './highlands.js';
import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import meadowClumps from '../assets/meadow-clumps.webp';
import meadowLeaves from '../assets/meadow-leaves.glb?url';
import meadowAtlas from '../assets/meadow-impostor.webp';
import meadowFloor from '../assets/meadow-floor.webp';
import oakBark from '../assets/oak-bark.webp';
import mapleBark from '../assets/maple-bark.webp';
import aspenSpray from '../assets/aspen-spray.webp';
import looseLeaf from '../assets/loose-leaf.webp';
import aspenDuff from '../assets/aspen-duff.webp';
import firMap from '../assets/fir-canopy.webp';
import firModel from '../assets/fir-canopy.glb?url';
import roadsideGravel from '../assets/roadside-gravel.webp';
import rockAndGravel from '../assets/rock-and-gravel.webp';
import asphaltColor from '../assets/asphalt-color.jpg';
import asphaltNormal from '../assets/asphalt-normal.jpg';
import asphaltRough from '../assets/asphalt-rough.jpg';
import boulders from '../assets/mossy-boulders.glb?url';

async function loadField(url, ArrayType, gzip = false) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('Could not load ' + url.pathname);
  const body = gzip ? new Response(response.body.pipeThrough(new DecompressionStream('gzip'))) : response;
  return new ArrayType(await body.arrayBuffer());
}

export async function loadLandscapeAssets() {
  const loader = new THREE.TextureLoader();
  async function load(source, srgb = false) {
    const map = await loader.loadAsync(source);
    if (srgb) map.colorSpace = THREE.SRGBColorSpace;
    map.wrapS = map.wrapT = THREE.RepeatWrapping;
    map.anisotropy = 8;
    return map;
  }

  async function treeAtlas(species) {
    const variants = species === 'fir' ? [species] : [species, species + '-bare'];
    const [leafOn, bare] = await Promise.all(variants.map(name => Promise.all([
      load(new URL(`../assets/${name}-impostor-color.webp`, import.meta.url).href, true),
      load(new URL(`../assets/${name}-impostor-surface.webp`, import.meta.url).href),
    ])));
    return [species, { color: leafOn[0], surface: leafOn[1], bareColor: bare?.[0], bareSurface: bare?.[1] }];
  }

  const [
    pavement,
    normal,
    rough,
    scans,
    elevations,
    clouds,
    clumps,
    turf,
    meadowAtlasMap,
    canopy,
    fir,
    blades,
    bedrock,
    gravel,
    spray,
    leaf,
    oak,
    maple,
    duff,
    treeAtlases,
  ] = await Promise.all([
    load(asphaltColor, true),
    load(asphaltNormal),
    load(asphaltRough),
    new GLTFLoader().loadAsync(boulders),
    loadField(new URL('../assets/shuksan.u16', import.meta.url), Uint16Array),
    loadField(new URL('../assets/cloud-field.bin', import.meta.url), Uint8Array, true),
    load(meadowClumps, true),
    load(meadowFloor, true),
    load(meadowAtlas, true),
    load(firMap, true),
    new GLTFLoader().loadAsync(firModel),
    new GLTFLoader().loadAsync(meadowLeaves),
    load(rockAndGravel),
    load(roadsideGravel, true),
    load(aspenSpray, true),
    load(looseLeaf, true),
    load(oakBark, true),
    load(mapleBark, true),
    load(aspenDuff, true),
    Promise.all(['aspen', 'oak', 'maple', 'fir'].map(treeAtlas)).then(Object.fromEntries),
  ]);
  const rocks = [];
  scans.scene.traverse((object) => {
    if (!object.isMesh || ![0, 2, 5].includes(scans.scene.children.indexOf(object))) return;
    const geometry = object.geometry;
    geometry.computeBoundingBox();
    const bounds = geometry.boundingBox;
    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const scale = 2 / Math.max(size.x, size.z);
    geometry.translate(-center.x, -bounds.min.y - size.y * 0.19, -center.z);
    geometry.scale(scale, scale, scale);
    for (const map of [object.material.map, object.material.normalMap, object.material.roughnessMap]) {
      if (map) map.anisotropy = 8;
    }
    rocks.push({ geometry, material: object.material });
  });
  const leafLevels = ['Meadow', 'MeadowMid', 'MeadowFar'].map(name => blades.scene.getObjectByName(name).geometry);
  // All three index buffers refer to the same blades. Mark the last level that draws each one.
  const lastLevel = new THREE.BufferAttribute(new Float32Array(leafLevels[0].attributes.position.count), 1);
  leafLevels.forEach((geometry, level) => {
    for (const vertex of geometry.index.array) lastLevel.setX(vertex, level);
    geometry.setAttribute('bladeLevel', lastLevel);
  });
  return {
    pavement,
    normal,
    rough,
    rocks,
    elevations: carveBedrock(elevations),
    clouds,
    clumps,
    turf,
    meadowAtlasMap,
    canopy,
    bedrock,
    gravel,
    spray,
    leaf,
    oak,
    maple,
    duff,
    treeAtlases,
    conifer: fir.scene.getObjectByName('Canopy').geometry,
    distantConifer: fir.scene.getObjectByName('Silhouette').geometry,
    leafLevels,
  };
}
