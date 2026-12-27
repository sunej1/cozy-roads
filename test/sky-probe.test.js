import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { BoxGeometry, Color, Float32BufferAttribute, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, Texture, Vector3, WebGPUCoordinateSystem, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu';
import { context, vec4 } from 'three/tsl';
import { starTexture } from '../src/night-sky.js';
import { daylight } from '../src/climate.js';
import { RELIEF_SIZE } from '../src/highlands.js';
import { makeSky, skyEnvironment } from '../src/landscape.js';
import { WorldView } from '../src/world-view.js';

test('sky probe captures only the sky from the driver position and refreshes environment lighting', () => {
  const sky = makeSky();
  const probe = skyEnvironment(sky);
  const position = new Vector3(415, 88, -6050);
  const faces = [];
  const renderer = {
    coordinateSystem: WebGPUCoordinateSystem,
    xr: { enabled: false },
    getRenderTarget: () => null,
    getActiveCubeFace: () => 0,
    getActiveMipmapLevel: () => 0,
    setRenderTarget(target, face) {
      if (target) {
        assert.equal(target.texture, probe.texture);
        faces.push(face);
      }
    },
    render(scene, camera) {
      assert.equal(scene.children.length, 1);
      assert.equal(scene.children[0].geometry, sky.geometry);
      assert.deepEqual(scene.children[0].position, position);
      assert.deepEqual(camera.getWorldPosition(new Vector3()), position);
    },
  };

  const version = probe.texture.pmremVersion;
  probe.update(renderer, position, new Color('#384235'), 0.32);
  assert.deepEqual(faces, [0, 1, 2, 3, 4, 5]);
  assert.ok(probe.texture.pmremVersion > version);
  probe.follow(renderer,position,0);
  probe.follow(renderer,position,1);
  assert.equal(faces.length,6);
  probe.follow(renderer,position,4);
  assert.equal(faces.length,12);
  position.x -= 3.8;
  position.z -= 1.3;
  probe.follow(renderer,position,5);
  assert.equal(faces.length,12);
  position.z -= 20;
  probe.follow(renderer,position,5);
  assert.equal(faces.length,18);
  position.y = 2000;
  probe.follow(renderer,position,5);
  probe.follow(renderer,position,5);
  assert.equal(faces.length,24);
  probe.follow(renderer,position,5.5);
  assert.equal(faces.length,30);
});

function weatherView(rocks) {
  const texture = new Texture();
  const assets = {
    treeAtlases: Object.fromEntries(['aspen', 'oak', 'maple', 'fir'].map(species =>
      [species, { color: texture, surface: texture, bareColor: texture, bareSurface: texture }])),
    meadowAtlasMap: texture, conifer: new BoxGeometry(), rocks,
    canopy: texture, turf: texture, bedrock: texture, gravel: texture, pavement: texture, normal: texture, rough: texture,
    oak: texture, maple: texture, moon: texture, stars: texture,
    elevations: new Uint16Array(RELIEF_SIZE ** 2),
    clouds: gunzipSync(readFileSync(new URL('../assets/cloud-field.bin', import.meta.url))),
  };
  return new WorldView(new Scene(), assets, { seed: 1 }, new PerspectiveCamera());
}

test('both rock detail levels use camera motion while loose leaves retain object motion', () => {
  const scans = [new MeshStandardMaterial(), new MeshStandardMaterial()];
  const view = weatherView(scans.map(material => ({ material })));
  for (const material of [view.rockMaterial, ...scans]) {
    assert.equal(material.userData.cameraOnlyMotion, true);
  }
  assert.ok(!view.seasonalGround.flightMaterial.userData.cameraOnlyMotion);
});

test('fixed vegetation and stone inputs preserve wet surface roughness controls', () => {
  const view = weatherView();
  const fixed = [view.rockMaterial, view.seasonalGround.material, view.seasonalGround.flightMaterial,
    view.meadow.impostor.material, ...Object.values(view.treeImpostors).flatMap(tree => [tree.material, tree.meshMaterial])];
  const wet = [view.terrainMaterial, view.lowTerrainMaterial, view.roadMaterial, view.markingMaterial];
  for (const material of [...fixed, ...wet]) {
    assert.ok(material.metalnessNode.isConstNode);
    assert.equal(material.metalnessNode.value, material.metalness);
  }
  for (const material of fixed) {
    assert.ok(material.roughnessNode.isConstNode);
    assert.equal(material.roughnessNode.value, material.roughness);
  }
  for (const material of [...wet, view.snow.material]) {
    assert.ok(material.roughnessNode && !material.roughnessNode.isConstNode);
  }
});

test('dry road shading keeps frost but removes the three puddle reads and ripple loop', () => {
  const { roadMaterial } = weatherView();
  const renderer = new WebGPURenderer({ canvas: { width: 1, height: 1 } });
  renderer.hasFeature = () => false;
  renderer._bindings = { getSharedBindGroup: group => group };
  const surface = new BoxGeometry();
  for (const [name, channels] of [['roadOffset', 1], ['roadWear', 4], ['color', 3]]) {
    surface.setAttribute(name, new Float32BufferAttribute(new Float32Array(surface.attributes.position.count * channels), channels));
  }
  // Keep every surface output live without a lighting setup or a GPU device.
  roadMaterial.fragmentNode = vec4(roadMaterial.normalNode, roadMaterial.roughnessNode).add(vec4(roadMaterial.colorNode, 0));
  const mesh = new Mesh(surface, roadMaterial);
  for (const [dryWeather, expectedReads] of [[true, 4], [false, 7]]) {
    renderer.contextNode = context({ traceReflection: base => base, dryWeather });
    const builder = new WGSLNodeBuilder(mesh, renderer);
    builder.camera = new PerspectiveCamera();
    builder.scene = new Scene();
    builder.build();
    const shader = builder.fragmentShader;
    assert.equal(shader.match(/textureSample\(/g).length, expectedReads);
    assert.match(shader, /v_positionWorld.xz .*3\.5 /, 'frost remains on the shoulder');
    assert.equal(shader.includes('for ('), !dryWeather);
  }
  surface.dispose();
});

test('rain hides the sun before capturing the sky and preserves the chosen time', () => {
  const view = weatherView();
  const discs = [];
  view.skyProbe.update = () => discs.push(view.sky.solarVisibility.value);

  for (const time of Object.keys(daylight)) {
    view.weather.set(false, true);
    view.setClimate('summer', time);
    assert.equal(view.timeOfDay, time);
    assert.equal(view.weather.shower.visible, true);
    assert.equal(view.puddles.material.visible, true);
    assert.equal(discs.at(-1), 0);
    view.setLook(false);
    assert.equal(discs.at(-1), 0);

    view.weather.set(false, false);
    view.setClimate('summer', time);
    assert.equal(view.weather.shower.visible, false);
    assert.equal(view.puddles.material.visible, false);
    assert.equal(discs.at(-1), 1);
  }
  assert.equal(discs.length, 3 * Object.keys(daylight).length);
  view.weather.set(false, true);
  view.setClimate('winter', 'day');
  assert.equal(view.puddles.material.visible, false);
});

test('packed sky cells preserve every neighboring star in shader traversal order', () => {
  const bytes = gunzipSync(readFileSync(new URL('../assets/hyg-stars.bin', import.meta.url)));
  const grid = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  const { data, width, height } = starTexture(grid).image;
  assert.equal(width, 128);
  let next = 128 ** 2;
  for (let cell = 0; cell < 128 ** 2; cell++) {
    const start = next;
    assert.equal(data[4 * cell], start);
    for (let i = 0; i < 9; i++) {
      const x = cell % 128 + i % 3 - 1;
      const y = Math.floor(cell / 128) + Math.floor(i / 3) - 1;
      if (x < 0 || y < 0 || x >= 128 || y >= 128) continue;
      const header = (y * 128 + x) * 4;
      const source = grid[header], count = grid[header + 1];
      for (let k = 0; k < count * 4; k++) {
        assert.equal(data[next * 4 + k], grid[source * 4 + k]);
      }
      next += count;
    }
    assert.equal(data[4 * cell + 1], next - start);
  }
  assert.equal(height, Math.ceil(next / width));
  assert.equal(data.length, width * height * 4);
});

test('night sky grid covers the preset hemisphere with the brightest star in the southeast', () => {
  const bytes = gunzipSync(readFileSync(new URL('../assets/hyg-stars.bin', import.meta.url)));
  const grid = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  let next = 128**2, brightest = [0,0,0];
  for (let cell = 0; cell < 128**2; cell++) {
    const [start,count] = grid.subarray(cell*4,cell*4+2);
    assert.equal(start,next);
    assert.ok(Number.isInteger(count) && count >= 0 && count <= 7);
    for (let j=0; j<count; j++) {
      const star = grid.subarray(next*4,next*4+4);
      const [x,y,flux,colour] = star;
      assert.equal(Math.floor(y)*128 + Math.floor(x),cell);
      assert.ok(Math.hypot(x-64,y-64) <= 64 && Number.isFinite(colour));
      assert.ok(flux >= 10**(-2.4) - 1e-8);
      if (flux > brightest[2]) brightest = star;
      next++;
    }
  }
  assert.equal(next-128**2,2514);
  assert.equal(Math.ceil(next/128)*128*4,grid.length);
  const [east,south,flux] = brightest;
  assert.ok(Math.hypot(east-74.14,south-112.56)<0.02 && Math.abs(flux-3.767)<0.001);
});
