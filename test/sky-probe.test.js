import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { BoxGeometry, Color, PerspectiveCamera, Scene, Texture, Vector3, WebGPUCoordinateSystem } from 'three/webgpu';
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
});

test('rain hides the sun before capturing the sky and preserves the chosen time', () => {
  const texture = new Texture();
  const assets = {
    treeAtlases: Object.fromEntries(['aspen', 'oak', 'maple', 'fir'].map(species =>
      [species, { color: texture, surface: texture, bareColor: texture, bareSurface: texture }])),
    meadowAtlasMap: texture, conifer: new BoxGeometry(),
    canopy: texture, turf: texture, bedrock: texture, gravel: texture, pavement: texture, normal: texture, rough: texture,
    oak: texture, maple: texture,
    elevations: new Uint16Array(RELIEF_SIZE ** 2),
    clouds: gunzipSync(readFileSync(new URL('../assets/cloud-field.bin', import.meta.url))),
  };
  const view = new WorldView(new Scene(), assets, { seed: 1 }, new PerspectiveCamera());
  const discs = [];
  view.skyProbe.update = () => discs.push(view.sky.showSunDisc.value);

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
