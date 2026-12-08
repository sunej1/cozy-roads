import test from 'node:test';
import assert from 'node:assert/strict';
import { Color, Vector3, WebGPUCoordinateSystem } from 'three/webgpu';
import { makeSky, skyEnvironment } from '../src/landscape.js';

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
