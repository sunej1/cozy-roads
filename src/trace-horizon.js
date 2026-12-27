import { Frustum, Matrix4, CubeCamera, CubeRenderTarget, HalfFloatType, LinearMipmapLinearFilter, Mesh, MeshBasicNodeMaterial,
  RendererUtils, Scene, Vector3 } from 'three/webgpu';
import { cameraPosition, cubeTexture, mix, normalWorldGeometry, output, positionWorld, uniform, varying, vec3, vec4 } from 'three/tsl';
import { LANE_CENTER } from './route.js';
import { atmosphere } from './landscape.js';

// Keep near geometry in the ray hierarchy. A distant reflection can see
// ridges behind the camera and far beyond the last local triangle.
export function terrainReflections(landscape, sunRGB, skyRGB, groundRGB, air) {
  const { skyProbe, mountainLight, clouds, terrainMaterial, sunDirection } = landscape;
  const createTarget = () => new CubeRenderTarget(256, {
    type: HalfFloatType, generateMipmaps: true, minFilter: LinearMipmapLinearFilter,
  });
  let target = createTarget(), nextTarget, face = 0;
  const probe = cubeTexture(target.texture, vec3(0, 0, 1));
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
  // The renderer retains a draw for each borrowed mesh even after
  // capture.clear(). Release it when its terrain page leaves the world.
  const copies = new Map();
  function onGeometryDispose(event) {
    releaseCopy(event.target);
  }
  function releaseCopy(geometry) {
    geometry.removeEventListener('dispose', onGeometryDispose);
    copies.get(geometry).dispose();
    copies.delete(geometry);
  }
  const frustum = new Frustum(), clip = new Matrix4();
  function setFace(view) {
    clip.multiplyMatrices(view.projectionMatrix, view.matrixWorldInverse);
    frustum.setFromProjectionMatrix(clip, view.coordinateSystem, view.reversedDepth);
  }
  // A camera cut refreshes all six faces. The bounding sphere of a
  // wide terrain page can overlap faces its world-space box misses.
  function cullFace(renderer, scene, view) {
    setFace(view);
    for (const mesh of scene.children) {
      if (mesh !== dome) mesh.visible = frustum.intersectsBox(mesh.geometry.boundingBox);
    }
  }
  function include(source, singleFace) {
    if (!source.visible) return;
    const g = source.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    if (singleFace && !frustum.intersectsBox(g.boundingBox)) return;
    let copy = copies.get(g);
    if (!copy) {
      copy = new Mesh(g, material);
      copy.frustumCulled = false;
      copy.matrixAutoUpdate = false;
      // Ground columns and mountain strips both restrict their shared
      // draw range to this face and restore it before any other view.
      if (source.onBeforeRender && source.onAfterRender) {
        copy.onBeforeRender = source.onBeforeRender;
        copy.onAfterRender = source.onAfterRender;
      }
      copies.set(g, copy);
      g.addEventListener('dispose', onGeometryDispose);
    }
    // A previous full capture can leave this copy hidden on its last face.
    copy.visible = true;
    capture.add(copy);
  }

  const state = {}, eye = uniform(new Vector3());
  let previous, lastCloudTime = -Infinity;
  let preparingReturn = false, returnTime = -Infinity, startedReturn = -Infinity;
  const returnEye = new Vector3();

  function publish(key, time) {
    [target, nextTarget] = [nextTarget, target];
    probe.value = target.texture;
    previous = key;
    lastCloudTime = time;
    eye.value.copy(camera.position);
    returnTime = -Infinity;
  }
  return {
    dispose() {
      for (const geometry of copies.keys()) releaseCopy(geometry);
      target.dispose();
      nextTarget?.dispose();
      material.dispose();
      dome.material.dispose();
    },
    sample(direction, lod, position) {
      // Reproject the local surface's ray to the measured range of the
      // distant hit. Solve |offset + t * direction| = 1 in units of that
      // range. Bound the shift near the entrance to the local volume.
      const invRange = probe.sample(direction).level(0).a.div(near);
      const delta = position.add(landscape.traceCenter.sub(eye)).mul(invRange).toVar();
      const offset = delta.div(delta.length().div(0.85).max(1)).toVar();
      const b = offset.dot(direction);
      const t = b.pow2().add(offset.dot(offset).oneMinus()).sqrt().sub(b);
      const rgb = probe.sample(direction.mul(t).add(offset)).level(lod).rgb;
      // Inverse range is zero on the sky. End that path at the edge
      // of the local weather field, and nearer ones at the actual ridge.
      return air ? air(position, direction, t.div(invRange.max(1e-6)), rgb, 1) : rgb;
    },
    update(renderer, position, climate, moving = false, vehicle) {
      const { horizon, low, haze, terrainRevision } = landscape;
      // Inverse-range reprojection tracks small translations. Streaming
      // an unrelated tile should not invalidate all six faces mid-drive.
      const key = (moving ? [climate, low, haze.value] :
        [climate, low, haze.value, terrainRevision, horizon.pages.size, horizon.pending]).join('/');
      const time = clouds.clock.value;
      const incremental = moving && (key === previous || previous?.startsWith(key + '/'));
      const spread = incremental && eye.value.distanceToSquared(position) < 32 ** 2;
      const idle = (key === previous || spread) &&
        eye.value.distanceToSquared(position) < (moving ? 324 : 4) && Math.abs(time - lastCloudTime) < 2;
      // A deep-water recovery cuts straight to the road. Reuse only
      // faces well inside the normal 18 m reprojection radius.
      const fresh = incremental && time >= returnTime && time - returnTime < 1;
      // A cut can arrive midway through preparing the roadside cube.
      // Finish from its original eye only within the same time and
      // distance limits. Never publish until all six faces exist.
      const finishReturn = !spread && incremental && preparingReturn && face > 0 &&
        time >= startedReturn && time - startedReturn < 1 && camera.position.distanceToSquared(position) < 9 ** 2;
      const recover = !spread && fresh && returnEye.distanceToSquared(position) < 9 ** 2;
      if (recover) {
        camera.position.copy(returnEye);
        if (!face) {
          publish(key, returnTime);
          return;
        }
      }
      // The live reflection always takes priority over speculative work.
      if (!recover && !finishReturn && (!spread || (preparingReturn && !idle))) {
        face = 0;
        preparingReturn = false;
      }
      if (!face) {
        if (idle) {
          if (!spread || !vehicle || fresh) return;
          const s = -vehicle.z, world = landscape.world;
          const water = world.waterLevel(s, vehicle.x);
          if (vehicle.y > water + 0.5) return;
          const lane = world.centerX(s) + LANE_CENTER;
          if (Math.abs(vehicle.x - lane) < 28) return;
          // Both captures use the same spare cube. If the live eye is
          // already halfway to its 18 m refresh, update it first so it
          // won't overwrite the roadside faces as the car enters water.
          // Once submerged, the return can happen on the very next tick.
          if (vehicle.y > water && eye.value.distanceToSquared(position) > 9 ** 2) {
            camera.position.copy(position);
          } else {
            // Recovery keeps the car's station. The chase camera trails
            // by six metres, allowing for travel during capture.
            camera.position.set(lane, world.roadHeight(s) + 2.1, -s);
            preparingReturn = true;
            startedReturn = time;
          }
          returnTime = -Infinity;
        } else {
          camera.position.copy(position);
          if (!spread) returnTime = -Infinity;
        }
      }
      // For an incremental capture the face is already known. Reject
      // off-axis pages before attaching them to the reflection scene.
      if (spread) {
        camera.updateMatrixWorld();
        setFace(camera.children[face]);
      }
      for (const { groundMesh } of landscape.chunks.values()) include(groundMesh, spread);
      for (const { mesh } of horizon.pages.values()) include(mesh, spread);
      dome.position.copy(camera.position);
      capture.add(dome);
      RendererUtils.resetRendererState(renderer, state);
      try {
        renderer.setClearColor(0, 0);
        if (spread) {
          // Build into a second cube at a fixed origin. Never sample a
          // mixture of old and new faces, including the roughness mips.
          nextTarget ??= createTarget();
          nextTarget.texture.mipmapsAutoUpdate = face === 5;
          renderer.setRenderTarget(nextTarget, face);
          renderer.render(capture, camera.children[face]);
          if (++face < 6) return;
          face = 0;
          // A subsequent live refresh overwrites the spare in face order.
          // Remember where its untouched faces were captured.
          if (preparingReturn) {
            preparingReturn = false;
            returnEye.copy(camera.position);
            returnTime = time;
          } else publish(key, time);
          return;
        } else {
          camera.renderTarget = target;
          const before = capture.onBeforeRender;
          capture.onBeforeRender = cullFace;
          try {
            if (recover || finishReturn) {
              // An interrupted return lacks the suffix. A live refresh
              // of a completed return has overwritten only the prefix.
              const first = finishReturn ? face : 0;
              const end = finishReturn ? 6 : face;
              camera.updateMatrixWorld();
              for (let i = first; i < end; i++) {
                nextTarget.texture.mipmapsAutoUpdate = i === end - 1;
                renderer.setRenderTarget(nextTarget, i);
                renderer.render(capture, camera.children[i]);
              }
              face = 0;
              preparingReturn = false;
              publish(key, finishReturn ? startedReturn : returnTime);
              return;
            }
            camera.update(renderer, capture);
          } finally {
            capture.onBeforeRender = before;
          }
        }
        previous = key;
        lastCloudTime = time;
        eye.value.copy(camera.position);
      } finally {
        capture.clear();
        RendererUtils.restoreRendererState(renderer, state);
      }
    },
  };
}
