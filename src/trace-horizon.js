import { CubeCamera, CubeRenderTarget, HalfFloatType, LinearMipmapLinearFilter, Mesh, MeshBasicNodeMaterial,
  RendererUtils, Scene, Vector3 } from 'three/webgpu';
import { cubeTexture, mix, normalWorldGeometry, varying } from 'three/tsl';
import { atmosphere } from './landscape.js';

// Keep near geometry in the ray hierarchy. A distant reflection can see
// ridges behind the camera and far beyond the last local triangle.
export function terrainReflections(landscape, sunRGB, skyRGB, groundRGB) {
  const { skyProbe, mountainLight, clouds, terrainMaterial, sunDirection } = landscape;
  const target = new CubeRenderTarget(256, {
    type: HalfFloatType, generateMipmaps: true, minFilter: LinearMipmapLinearFilter,
  });
  const camera = new CubeCamera(32, 14500, target);
  const capture = new Scene();
  const material = new MeshBasicNodeMaterial();
  const n = normalWorldGeometry.normalize();
  const visibility = mountainLight.visibility.mul(varying(clouds.shadow));
  const direct = sunRGB.mul(n.dot(sunDirection).max(0), visibility);
  const ambient = mix(groundRGB, skyRGB, n.y.mul(0.5).add(0.5)).mul(terrainMaterial.aoNode);
  material.colorNode = terrainMaterial.colorNode.rgb.mul(direct.add(ambient));
  atmosphere(capture, mountainLight.visibilityAt, skyProbe.sample, landscape.haze);
  // Borrow only geometry. Reparenting the live chunks would also pull in
  // local objects, mirrors, shadow passes and the car itself.
  const copies = new WeakMap();
  function include(source) {
    if (!source.visible) return;
    let copy = copies.get(source.geometry);
    if (!copy) {
      copy = new Mesh(source.geometry, material);
      copies.set(source.geometry, copy);
    }
    capture.add(copy);
  }

  const state = {}, eye = new Vector3();
  let previous, lastCloudTime = -Infinity;
  return {
    dispose() { target.dispose(); material.dispose(); },
    sample(direction, lod) {
      // Black transparent texels leave the sky untouched. Mip filtering
      // therefore integrates partial skyline coverage in linear light.
      const ridge = cubeTexture(target.texture, direction).level(lod).toVar();
      return ridge.rgb.add(skyProbe.sample(direction, lod).mul(0.48, ridge.a.oneMinus()));
    },
    update(renderer, position, climate) {
      const { horizon, low, haze, terrainRevision } = landscape;
      const key = [climate, low, haze.value, terrainRevision, horizon.pages.size, horizon.pending].join('/');
      const time = clouds.clock.value;
      if (key === previous && eye.distanceToSquared(position) < 4 && Math.abs(time - lastCloudTime) < 2) return;
      for (const { groundMesh } of landscape.chunks.values()) include(groundMesh);
      for (const { mesh } of landscape.horizon.pages.values()) include(mesh);
      camera.position.copy(position);
      RendererUtils.resetRendererState(renderer, state);
      try {
        renderer.setClearColor(0, 0);
        camera.update(renderer, capture);
        previous = key;
        lastCloudTime = time;
        eye.copy(position);
      } finally {
        capture.clear();
        RendererUtils.restoreRendererState(renderer, state);
      }
    },
  };
}
