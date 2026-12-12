import { CubeCamera, CubeRenderTarget, HalfFloatType, LinearMipmapLinearFilter, Mesh, MeshBasicNodeMaterial,
  RendererUtils, Scene, Vector3 } from 'three/webgpu';
import { cameraPosition, cubeTexture, mix, normalWorldGeometry, output, positionWorld, uniform, varying, vec4 } from 'three/tsl';
import { atmosphere } from './landscape.js';

// Keep near geometry in the ray hierarchy. A distant reflection can see
// ridges behind the camera and far beyond the last local triangle.
export function terrainReflections(landscape, sunRGB, skyRGB, groundRGB, air) {
  const { skyProbe, mountainLight, clouds, terrainMaterial, sunDirection } = landscape;
  const target = new CubeRenderTarget(256, {
    type: HalfFloatType, generateMipmaps: true, minFilter: LinearMipmapLinearFilter,
  });
  const near = 32;
  const camera = new CubeCamera(near, 14500, target);
  const capture = new Scene();
  // Capture the live cloud field with the terrain so rough reflections
  // filter both sides of the skyline. Zero inverse distance means sky.
  const dome = skyProbe.dome.clone();
  dome.material = skyProbe.dome.material.clone();
  dome.material.outputNode = vec4(output.rgb.mul(0.48), 0);
  dome.renderOrder = 100;
  const material = new MeshBasicNodeMaterial();
  material.outputNode = vec4(output.rgb, positionWorld.sub(cameraPosition).length().reciprocal().mul(near));
  const n = normalWorldGeometry.normalize();
  const visibility = mountainLight.visibility.mul(varying(clouds.shadow));
  const direct = sunRGB.mul(n.dot(sunDirection).max(0), visibility);
  const ambient = mix(groundRGB, skyRGB, n.y.mul(0.5).add(0.5)).mul(terrainMaterial.aoNode);
  material.colorNode = terrainMaterial.colorNode.rgb.mul(direct.add(ambient));
  atmosphere(capture, mountainLight.visibilityAt, skyProbe.sample, landscape.haze);
  if (clouds.through) capture.fogNode = clouds.through(capture.fogNode, clouds.grade);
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

  const state = {}, eye = uniform(new Vector3());
  let previous, lastCloudTime = -Infinity;
  return {
    dispose() { target.dispose(); material.dispose(); dome.material.dispose(); },
    sample(direction, lod, position) {
      // Reproject the local surface's ray to the measured range of the
      // distant hit. Solve |offset + t * direction| = 1 in units of that
      // range. Bound the shift near the entrance to the local volume.
      const invRange = cubeTexture(target.texture, direction).level(0).a.div(near);
      const delta = position.add(landscape.traceCenter.sub(eye)).mul(invRange).toVar();
      const offset = delta.div(delta.length().div(0.85).max(1)).toVar();
      const b = offset.dot(direction);
      const t = b.pow2().add(offset.dot(offset).oneMinus()).sqrt().sub(b);
      const rgb = cubeTexture(target.texture, direction.mul(t).add(offset)).level(lod).rgb;
      // Inverse range is zero on the sky. End that path at the edge
      // of the local weather field, and nearer ones at the actual ridge.
      return air ? air(position, direction, t.div(invRange.max(1e-6)), rgb, 1) : rgb;
    },
    update(renderer, position, climate, moving = false) {
      const { horizon, low, haze, terrainRevision } = landscape;
      // Inverse-range reprojection tracks small translations. Streaming
      // an unrelated tile should not invalidate all six faces mid-drive.
      const key = (moving ? [climate, low, haze.value, 'moving'] :
        [climate, low, haze.value, terrainRevision, horizon.pages.size, horizon.pending]).join('/');
      const time = clouds.clock.value;
      if (key === previous && eye.value.distanceToSquared(position) < (moving ? 144 : 4) && Math.abs(time - lastCloudTime) < 2) return;
      for (const { groundMesh } of landscape.chunks.values()) include(groundMesh);
      for (const { mesh } of landscape.horizon.pages.values()) include(mesh);
      dome.position.copy(position);
      capture.add(dome);
      camera.position.copy(position);
      RendererUtils.resetRendererState(renderer, state);
      try {
        renderer.setClearColor(0, 0);
        camera.update(renderer, capture);
        previous = key;
        lastCloudTime = time;
        eye.value.copy(position);
      } finally {
        capture.clear();
        RendererUtils.restoreRendererState(renderer, state);
      }
    },
  };
}
