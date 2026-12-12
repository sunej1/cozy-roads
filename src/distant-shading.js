import { BackSide, DepthTexture, HalfFloatType, Matrix4, Mesh, MeshBasicNodeMaterial, RenderTarget,
  RendererUtils, Vector3 } from 'three/webgpu';
import { cameraPosition, cameraViewMatrix, float, perspectiveDepthToViewZ, positionWorld, texture,
  uniform, vec2, vec4, viewZToPerspectiveDepth } from 'three/tsl';
import { terrainScreen } from './terrain-screen.js';

const reflected = 3, distant = 4, replay = 5;
const overscan = 1.12;

// Only terrain outside the local light volume and the sky enter this
// buffer. Keep depth so the live water, treeline and ground can intersect
// the same slopes as in the original view.
export function distantShading(renderer, scene, camera, landscape) {
  const source = camera.clone();
  source.layers.set(distant);
  const target = new RenderTarget(1, 1, {
    type: HalfFloatType, depthTexture: new DepthTexture(1, 1), samples: 0,
  });
  const clip = uniform(new Matrix4()), offset = uniform(new Vector3());
  const ray = positionWorld.sub(cameraPosition).normalize();
  const direction = clip.mul(vec4(ray, 0));
  const translation = clip.mul(vec4(offset, 0));
  const project = p => p.xy.div(p.w.max(0.001)).mul(vec2(0.5, -0.5)).add(0.5);
  const z = texture(target.depthTexture);
  const range = uv => perspectiveDepthToViewZ(z.sample(uv).r, float(camera.near), float(camera.far))
    .negate().sub(translation.w).div(direction.w.max(0.001));
  const first = range(project(direction));
  const uv = project(direction.mul(first).add(translation)).toVar();
  const depth = range(uv).mul(cameraViewMatrix.mul(vec4(ray, 0)).z);
  const material = new MeshBasicNodeMaterial({ side: BackSide, fog: false });
  material.colorNode = texture(target.texture, uv).rgb;
  material.depthNode = z.sample(uv).r.greaterThanEqual(1).select(1,
    viewZToPerspectiveDepth(depth, float(camera.near), float(camera.far)).clamp(0, 1));
  material.userData.distant = true;
  const backdrop = new Mesh(landscape.sky.geometry, material);
  backdrop.frustumCulled = false;
  backdrop.scale.copy(landscape.sky.scale);
  backdrop.layers.set(replay);
  backdrop.visible = false;
  backdrop.renderOrder = 100;
  scene.add(backdrop);
  for (const mirror of [landscape.water.reflector, landscape.puddles.mirror.reflector]) {
    mirror.getVirtualCamera(camera).layers.enable(reflected);
    mirror.getVirtualCamera(camera).layers.enable(distant);
  }
  const state = {}, screen = terrainScreen(), changed = [];
  let previous, lastTime, count = 0;
  function move(mesh, layer) {
    changed.push(mesh);
    mesh.layers.set(layer);
  }
  function capture(width, height, context) {
    target.setSize(Math.ceil(width * overscan), Math.ceil(height * overscan));
    source.position.copy(camera.position);
    source.quaternion.copy(camera.quaternion);
    source.fov = camera.fov;
    source.zoom = camera.zoom / overscan;
    source.aspect = camera.aspect;
    source.updateProjectionMatrix();
    source.updateMatrixWorld();
    const savedContext = renderer.contextNode;
    RendererUtils.resetRendererState(renderer, state);
    try {
      renderer.contextNode = context;
      renderer.setRenderTarget(target);
      renderer.render(scene, source);
      clip.value.multiplyMatrices(source.projectionMatrix, source.matrixWorldInverse);
    } finally {
      renderer.contextNode = savedContext;
      RendererUtils.restoreRendererState(renderer, state);
    }
  }
  return {
    begin(width, height, key, context) {
      const time = landscape.clouds.clock.value;
      const { horizon, sky, skyLight, sun } = landscape;
      const version = [width, height, key, camera.fov, renderer.domElement.width, renderer.domElement.height].join('/');
      const redraw = previous !== version || count >= 10 || Math.abs(time - lastTime) > 0.28 ||
        camera.position.distanceToSquared(source.position) > 25 ||
        camera.quaternion.angleTo(source.quaternion) > 0.034;
      screen.update(landscape.chunks, camera.position);
      for (const water of landscape.waterStrips.values()) {
        if (!water?.visible) continue;
        const g = water.geometry;
        if (!g.boundingBox) g.computeBoundingBox();
        if (screen.hidden(g.boundingBox)) move(water, reflected);
      }
      for (const { mesh } of horizon.pages.values()) {
        if (!mesh.visible) continue;
        const g = mesh.geometry;
        if (!g.boundingBox) g.computeBoundingBox();
        if (g.boundingBox.distanceToPoint(redraw ? camera.position : source.position) < 512) continue;
        move(mesh, redraw && screen.hidden(g.boundingBox) ? reflected : distant);
      }
      move(sky, distant);
      if (redraw) {
        skyLight.layers.enable(distant);
        sun.layers.enable(distant);
        capture(width, height, context);
        previous = version;
        lastTime = time;
        count = 0;
      }
      count++;
      offset.value.subVectors(camera.position, source.position);
      backdrop.position.copy(camera.position);
      backdrop.visible = true;
      camera.layers.enable(replay);
    },
    end() {
      camera.layers.disable(replay);
      backdrop.visible = false;
      landscape.skyLight.layers.disable(distant);
      landscape.sun.layers.disable(distant);
      for (const mesh of changed) mesh.layers.set(0);
      changed.length = 0;
    },
  };
}
