import { rootedPosition } from './forest.js';
import { MEADOW_DETAIL_LAYER, meadowDraws, visibleMeadow } from './meadow.js';
import { makeCrownDepth, visibleCrowns } from './tree-casters.js';
import { Box3, BufferAttribute, BufferGeometry, Color, Sphere, Frustum, InstancedMesh, BackSide, DepthTexture, HalfFloatType, Matrix4, Mesh, MeshBasicNodeMaterial, Quaternion, RenderTarget,
  RendererUtils, Vector3, Vector4 } from 'three/webgpu';
import { cameraPosition, cameraViewMatrix, float, normalGeometry, perspectiveDepthToViewZ, positionGeometry,
  positionWorld, texture, uniform, varying, vec2, vec3, vec4, viewZToPerspectiveDepth } from 'three/tsl';
import { terrainMask, terrainScreen } from './terrain-screen.js';

const reflected = 3, distant = 4, replay = 5;
const overscan = 1.12;
const minDistance = 512, maxTravel = 5;

// Match the original vertex layout with a single collapsed triangle.
// A detached primer keeps the pipeline alive across chunk disposal.
function primerGeometry(surface) {
  const geometry = new BufferGeometry();
  for (const [name, attribute] of Object.entries(surface.attributes)) {
    geometry.setAttribute(name, new BufferAttribute(new Float32Array(attribute.itemSize), attribute.itemSize));
  }
  geometry.setIndex([0, 0, 0]);
  return geometry;
}

// Keep a detached user of each shared layout. Otherwise unloading the
// last chunk can force another compilation when a rock or a row of posts
// first reappears in a reflection. The collapsed triangle covers no pixels.
function sceneryPrimers({ treeImpostors, chunks }) {
  const primers = [];
  const colored = new Set(), plain = new Set();
  const add = ({ geometry, material }, tinted) => {
    const seen = tinted ? colored : plain;
    if (seen.has(material)) return;
    seen.add(material);
    const mesh = new InstancedMesh(primerGeometry(geometry), material, 1);
    if (tinted) mesh.setColorAt(0, new Color());
    mesh.frustumCulled = false;
    mesh.receiveShadow = true;
    primers.push(mesh);
  };
  for (const tree of Object.values(treeImpostors)) add(tree, true);
  // The same boulder material draws both tinted verge stones and plain
  // stream boulders. Their instance attributes require separate pipelines.
  for (const { posts, rails, broadleaves, detail, rocks } of chunks.values()) {
    if (!posts) continue;
    add(rocks, false);
    for (const mesh of [posts, ...rails, ...broadleaves, ...detail, rocks]) {
      if (!mesh.count || mesh.geometry.type === 'PlaneGeometry') continue;
      add(mesh, !!mesh.instanceColor);
    }
  }
  return primers;
}

export function makeSceneryWarmup(scene, landscape) {
  let primers, ready = false;
  return () => {
    if (ready) return;
    primers ??= sceneryPrimers(landscape);
    scene.add(...primers);
    return rendered => {
      scene.remove(...primers);
      ready = rendered;
    };
  };
}

// A lake can enter the view minutes after launch. Its first reflection
// needs single-target versions of the rock and fir shaders, even if the
// main view has already drawn those materials with motion and normals.
// Keep a mirror-only instance for each shared layout. Otherwise unloading
// the last visible chunk can evict the pipeline before reaching the lake.
export function warmLake(scene, camera, landscape, vehicle) {
  const lake = [...landscape.waterStrips.values()].find(m => m?.visible && m.material === landscape.water.material);
  if (!lake) return;
  const water = landscape.water;
  let outcrop;
  for (const { outcrops, shrubs } of landscape.chunks.values()) {
    outcrop ??= [...outcrops.values()].find(p => p?.mesh.visible)?.mesh;
    if (!water.shrubPrimer && shrubs?.instanceColor) {
      water.shrubPrimer = new InstancedMesh(shrubs.geometry, shrubs.material, 1);
      water.shrubPrimer.setColorAt(0, new Color());
    }
    if (outcrop && water.shrubPrimer) break;
  }
  const atlas = landscape.treeImpostors.fir;
  const fir = atlas.reflectionPrimer ??= new InstancedMesh(atlas.geometry, atlas.material, 1);
  if (!fir.instanceColor) fir.setColorAt(0, new Color());
  // The scanned rocks share one material and vertex layout, without
  // the per-instance colours used by the procedural outcrops.
  const scan = landscape.rockModels?.[0];
  if (scan) water.scanPrimer ??= new InstancedMesh(scan.geometry, scan.material, 1);
  const behind = camera.getWorldDirection(new Vector3()).multiplyScalar(-200).add(camera.position);
  // Reflect the point too, so it stays behind the virtual camera even
  // if the real camera is looking straight down into the lake.
  behind.y = 2 * water.anchor.position.y - behind.y;
  const transform = new Matrix4().makeTranslation(behind.x, behind.y, behind.z);
  const primers = [fir, water.shrubPrimer, water.scanPrimer].filter(Boolean);
  for (const mesh of primers) {
    mesh.setMatrixAt(0, transform);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.receiveShadow = true;
    mesh.layers.set(reflected);
    mesh.frustumCulled = false;
    scene.add(mesh);
  }
  if (water.lowMaterial) {
    water.streamPrimer ??= new Mesh(primerGeometry(lake.geometry), water.lowMaterial);
    water.streamPrimer.frustumCulled = false;
    scene.add(water.streamPrimer);
  }
  if (!water.outcropPrimer && outcrop?.instanceColor) {
    const chip = new InstancedMesh(primerGeometry(outcrop.geometry), outcrop.material, 1);
    chip.setColorAt(0, new Color());
    chip.frustumCulled = false;
    chip.receiveShadow = true;
    water.outcropPrimer = chip;
  }
  if (water.outcropPrimer) scene.add(water.outcropPrimer);
  // A snow tile can first enter the mirror long after the preview. Keep
  // the single-target pipeline alive even when every tile is replaced.
  const tile = landscape.winter?.value && landscape.snow?.meshes.values().next().value;
  if (tile) {
    const primer = water.snowPrimer ??= new Mesh(primerGeometry(tile.mesh.geometry), landscape.snow.material);
    primer.layers.set(reflected);
    primer.receiveShadow = true;
    primer.frustumCulled = false;
    scene.add(primer);
  }
  const clearMeadow = !landscape.winter?.value && landscape.meadow?.warmReflection(behind, reflected);
  const changed = [lake, outcrop].filter(mesh => mesh?.frustumCulled);
  // On high ground the reflected frustum misses the entire vehicle.
  // Submit its meshes once before the drive so the first approach to
  // water doesn't build a new reflection pipeline for each material.
  vehicle?.traverseVisible(mesh => {
    if (mesh.isMesh && mesh.frustumCulled) changed.push(mesh);
  });
  for (const mesh of changed) mesh.frustumCulled = false;
  return () => {
    for (const mesh of changed) mesh.frustumCulled = true;
    scene.remove(...primers);
    if (water.streamPrimer) scene.remove(water.streamPrimer);
    if (water.outcropPrimer) scene.remove(water.outcropPrimer);
    if (tile) scene.remove(water.snowPrimer);
    if (clearMeadow) clearMeadow();
  };
}

// A deep-water return can turn the camera toward a whole new hillside.
// Prepare at most twelve offscreen pages per backdrop capture near water.
// As in Meadow.warmReturn, Three binds resources before skipping a draw
// with zero instances. The live and reflected views keep their own layers.
export function warmRoadHorizon(source, landscape, prepared) {
  const { world, horizon } = landscape;
  const { x, z } = source.position;
  const s = -z, lane = world.centerX(s);
  if (Math.abs(x - lane) < 22 || landscape.surfaceHeight(s, x) > world.waterLevel(s, x) + 3) return;

  const road = new Matrix4().makeRotationY(world.routePose(s).yaw);
  road.setPosition(lane, world.roadHeight(s) + 2, z);
  const frustum = inverse => new Frustum().setFromProjectionMatrix(
    new Matrix4().multiplyMatrices(source.projectionMatrix, inverse), source.coordinateSystem, source.reversedDepth);
  const returning = frustum(road.invert()), current = frustum(source.matrixWorldInverse);
  const pending = [];
  for (const { mesh } of horizon.pages.values()) {
    if (!mesh.visible || !mesh.frustumCulled || mesh.count !== 1 || prepared.has(mesh) ||
        !mesh.intersectsFrustum(returning) || mesh.intersectsFrustum(current) ||
        mesh.geometry.boundingBox.distanceToPoint(source.position) < minDistance) continue;
    pending.push([mesh, mesh.layers.mask]);
    if (pending.length === 12) break;
  }
  if (!pending.length) return;
  for (const [mesh] of pending) {
    mesh.layers.set(distant);
    mesh.frustumCulled = false;
    mesh.count = 0;
  }
  return rendered => {
    for (const [mesh, mask] of pending) {
      mesh.layers.mask = mask;
      mesh.frustumCulled = true;
      mesh.count = 1;
      if (rendered) prepared.add(mesh);
    }
  };
}

// Move the capture window by whole texels toward an ongoing turn.
// Leave at least 30% of the spare width on the trailing side and keep
// the focal length, texel grid and source orientation unchanged.
export function leadBackdrop(source, width, turn) {
  const p = source.projectionMatrix.elements;
  const spare = Math.max(0, Math.floor((1 - 1 / overscan) * width * 0.35));
  const shift = Math.round(turn * p[0] * 4 * width / 2);
  p[8] += Math.max(-spare, Math.min(spare, shift)) * 2 / width;
  source.projectionMatrixInverse.copy(source.projectionMatrix).invert();
}

// Steady driving can exhaust the time or distance budget in six to
// eight frames. Keep full overscan after shorter runs or during turns.
export function steadyBackdrop(count, expired, turn, rotation) {
  return count >= (expired ? 6 : 9) && Math.abs(turn) <= 0.003 && rotation <= 0.03;
}

// Skip about 1/32 of each edge without changing the projection or pixel
// grid. Partial 32-pixel tiles changed edge colors on the M2. Align both
// ends independently since the target size can be odd.
export function trimBackdrop({ width, height, scissor }) {
  const align = n => Math.round(n / 32) * 32;
  const x = align(width / 32), y = align(height / 32);
  if (!x || !y) return false;
  scissor.set(x, y, align(width - x) - x, align(height - y) - y);
  return true;
}

// Check the actual screen corners against the overscan. A fixed angle
// misses the effect of aspect ratio, jitter and the direction of a turn.
export function makeBackdropTest() {
  const ray = new Vector4(), shift = new Vector4(), rotation = new Matrix4();
  return (camera, source, clip, width, height, rect = null) => {
    const p = camera.projectionMatrix.elements, q = source.projectionMatrix.elements;
    const insetX = rect ? Math.max(rect.x, width - rect.x - rect.width) : 0;
    const insetY = rect ? Math.max(rect.y, height - rect.y - rect.height) : 0;
    // Include a texel inside the written rectangle for bilinear filtering.
    const maxX = 1 - 2 * (insetX + 1) / width, maxY = 1 - 2 * (insetY + 1) / height;
    rotation.makeRotationFromQuaternion(camera.quaternion);
    const eye = camera.position, from = source.position;
    shift.set(eye.x - from.x, eye.y - from.y, eye.z - from.z, 0).applyMatrix4(clip);
    // Allow for camera travel on both depth lookups. The widest corner
    // gives the smallest possible view depth for a given distance.
    const depth = (minDistance - 2 * maxTravel) / Math.hypot(1, (1 + Math.abs(q[8])) / q[0], 1 / q[5]);
    const scale = 1 - shift.w / depth;
    for (let y = -1; y <= 1; y += 2) {
      for (let x = -1; x <= 1; x += 2) {
        ray.set((x + p[8]) / p[0], (y + p[9]) / p[5], -1, 0);
        ray.applyMatrix4(rotation).applyMatrix4(clip);
        if (ray.w <= 0) return false;
        // Reprojection is linear in inverse depth. Check both the sky
        // and the closest possible terrain to cover everything between.
        const u = ray.x / ray.w, v = ray.y / ray.w;
        if (Math.abs(u) > maxX || Math.abs(v) > maxY ||
            Math.abs(u * scale + shift.x / depth) > maxX ||
            Math.abs(v * scale + shift.y / depth) > maxY) return false;
      }
    }
    return true;
  };
}

// Fir batches span both sides of the road, or a 384 m treeline cell.
// A single potentially visible tree keeps the original draw and all
// instance IDs intact. Last frame only sets the starting test index.
export function makeHiddenFirTest(view, screen, proxy) {
  const previous = new WeakMap(), sphere = new Sphere(), matrix = new Matrix4();
  return batch => {
    if (!batch.visible || !batch.count || !view.intersectsObject(batch)) return false;
    const g = batch.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    const count = batch.count;
    // Planting fixes the transforms. Rebuild lazily after a geometry
    // swap or a matrix update, including a change of parent transform.
    let state = previous.get(batch);
    const version = batch.instanceMatrix.version;
    if (!state || state.g !== g || state.version !== version || !state.world.equals(batch.matrixWorld)) {
      state = { g, version, world: batch.matrixWorld.clone(), boxes: [], start: 0 };
      previous.set(batch, state);
    }
    let i = state.start;
    if (i >= count) i = 0;
    for (let n = 0; n < count; n++) {
      let bounds = state.boxes[i];
      if (!bounds) {
        bounds = state.boxes[i] = new Box3();
        batch.getMatrixAt(i, matrix);
        if (g === proxy.geometry) {
          sphere.copy(proxy.billboard).applyMatrix4(matrix).applyMatrix4(batch.matrixWorld).getBoundingBox(bounds);
        } else {
          bounds.copy(g.boundingBox).applyMatrix4(matrix.premultiply(batch.matrixWorld));
        }
        bounds.expandByScalar(0.1);
      }
      if (view.intersectsBox(bounds) && !screen.hidden(bounds)) {
        state.start = i;
        return false;
      }
      if (++i === count) i = 0;
    }
    return true;
  };
}

// The lower edge only crops the replay box. It does not move the sky.
// Reproject the drawn vertices through both cameras. The original cube
// would send sky history down into the road through gaps in foliage.
export function backdropPosition(lowerEdge) {
  const p = positionGeometry;
  const y = normalGeometry.z.lessThan(-0.9).select(p.y.max(lowerEdge), p.y);
  return rootedPosition(vec3(p.x, y, p.z));
}

// Only terrain outside the local light volume and the sky enter this
// buffer. Keep depth so the live water, treeline and ground can intersect
// the same slopes as in the original view.
export function distantShading(renderer, scene, camera, landscape, traced = false) {
  const source = camera.clone(), fits = makeBackdropTest();
  source.layers.set(distant);
  const target = new RenderTarget(1, 1, {
    type: HalfFloatType, depthTexture: new DepthTexture(1, 1), samples: 0,
  });
  const clip = uniform(new Matrix4()), offset = uniform(new Vector3());
  // Both projections are linear in the eye ray. Its length cancels
  // when projecting to UVs and converting the sampled depth between
  // views. Interpolate the unnormalized projections across the sky box.
  const ray = vec4(positionWorld.sub(cameraPosition), 0);
  const direction = varying(clip.mul(ray));
  const viewZ = varying(cameraViewMatrix.mul(ray).z);
  const translation = clip.mul(vec4(offset, 0));
  const project = p => p.xy.div(p.w.max(0.001)).mul(vec2(0.5, -0.5)).add(0.5);
  const z = texture(target.depthTexture);
  const range = uv => perspectiveDepthToViewZ(z.sample(uv).r, float(camera.near), float(camera.far))
    .negate().sub(translation.w).div(direction.w.max(0.001));
  const first = range(project(direction));
  const uv = project(direction.mul(first).add(translation)).toVar();
  const depth = range(uv).mul(viewZ);
  const material = new MeshBasicNodeMaterial({ side: BackSide, fog: false });
  material.colorNode = texture(target.texture, uv).rgb;
  material.depthNode = z.sample(uv).r.greaterThanEqual(1).select(1,
    viewZToPerspectiveDepth(depth, float(camera.near), float(camera.far)).clamp(0, 1));
  // The replay writes fragment depth. Clip the hidden part of its
  // forward face before sampling the cached depth and colour. The
  // other five faces have their own vertices and stay unchanged.
  const lowerEdge = uniform(-0.5);
  material.positionNode = backdropPosition(lowerEdge);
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
  const mask = terrainMask();
  mask.mesh.layers.set(distant);
  scene.add(mask.mesh);
  let masked = false;
  let previous, lastTime, count = 0;
  const plants = [], view = new Frustum(), matrix = new Matrix4();
  const crowns = traced ? makeCrownDepth() : null;
  const warmScenery = traced ? makeSceneryWarmup(scene, landscape) : null;
  const meadowBatches = traced ? meadowDraws(scene, replay) : null;
  const hiddenFir = makeHiddenFirTest(view, screen, landscape.treeImpostors.fir);
  function drawVisible(record, reflect = true) {
    if (!record) return;
    record.mask = record.batch.layers.mask;
    plants.push(record);
    if (reflect) record.batch.layers.set(reflected);
    else record.batch.layers.mask = 0;
  }
  function move(mesh, layer) {
    changed.push(mesh, mesh.layers.mask);
    mesh.layers.set(layer);
  }
  const preparedPages = new WeakSet();
  const lastView = new Quaternion(), forward = new Vector3();
  function capture(width, height, context, turn, calm) {
    target.setSize(Math.ceil(width * overscan), Math.ceil(height * overscan));
    source.position.copy(camera.position);
    source.quaternion.copy(camera.quaternion);
    source.fov = camera.fov;
    source.zoom = camera.zoom / overscan;
    source.aspect = camera.aspect;
    source.updateProjectionMatrix();
    leadBackdrop(source, target.width, turn);
    source.updateMatrixWorld();
    // setSize restores the full rectangle. Check the proposed trim before
    // drawing and apply the same test to every frame that reuses it.
    target.scissorTest = !!calm && trimBackdrop(target) && fits(camera, source,
      matrix.multiplyMatrices(source.projectionMatrix, source.matrixWorldInverse),
      target.width, target.height, target.scissor);
    if (!target.scissorTest) target.scissor.set(0, 0, target.width, target.height);
    const savedContext = renderer.contextNode;
    RendererUtils.resetRendererState(renderer, state);
    try {
      renderer.contextNode = context;
      renderer.setRenderTarget(target);
      // This depth mask is for the cached backdrop only. Lake mirrors
      // and the live camera must always see the original geometry.
      // Even a low bank hides much of the bottom of the overscan.
      // The mask checks continuous terrain and clearance for every slice.
      masked = renderer.backend?.isWebGPUBackend &&
        mask.update(landscape.chunks, source, target.width, target.height);
      // The unit sky box's forward face lies at z = -0.5. The mask
      // already allows for camera travel until the next capture.
      lowerEdge.value = masked ? mask.lowerLimit() * 0.5 : -0.5;
      mask.mesh.visible = !!masked;
      let restore, rendered = false;
      try {
        if (traced && renderer.backend.isWebGPUBackend) {
          restore = warmRoadHorizon(source, landscape, preparedPages);
        }
        renderer.render(scene, source);
        rendered = true;
      } finally {
        restore?.(rendered);
        mask.mesh.visible = false;
      }
      clip.value.multiplyMatrices(source.projectionMatrix, source.matrixWorldInverse);
    } finally {
      renderer.contextNode = savedContext;
      RendererUtils.restoreRendererState(renderer, state);
    }
  }
  return {
    warmCrowns() {
      const depth = landscape.winter.value ? null : crowns?.warm(landscape.chunks, scene, camera, MEADOW_DETAIL_LAYER);
      const views = warmScenery?.();
      if (!views) return depth;
      return rendered => {
        views(rendered);
        depth?.(rendered);
      };
    },
    waterScreen(eye) {
      return eye === camera && masked && mask.coversBank(camera.position) ? screen : null;
    },
    begin(width, height, key, context) {
      const time = landscape.clouds.clock.value;
      const { horizon, sky, skyLight, sun } = landscape;
      const version = [width, height, key, camera.fov, renderer.domElement.width, renderer.domElement.height].join('/');
      const expired = Math.abs(time - lastTime) > 0.28;
      const travelSq = camera.position.distanceToSquared(source.position);
      const travelled = travelSq > maxTravel * maxTravel;
      const redraw = previous !== version ||
        (masked && !mask.valid(landscape.chunks, camera.position)) || count >= 10 || expired || travelled ||
        !fits(camera, source, clip.value, target.width, target.height, target.scissor);
      screen.update(landscape.chunks, camera.position);
      landscape.terrainScreen = screen;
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
        if (g.boundingBox.distanceToPoint(redraw ? camera.position : source.position) < minDistance) continue;
        move(mesh, redraw && screen.hidden(g.boundingBox) ? reflected : distant);
      }
      move(sky, distant);
      if (redraw) {
        skyLight.layers.enable(distant);
        sun.layers.enable(distant);
        // A camera cut has no turn velocity to extrapolate. Centre the
        // overscan again and check the cropped view before each reuse.
        const cut = previous === version && travelSq > (2 * maxTravel) ** 2;
        const turn = previous === version && !cut
          ? forward.set(0, 0, -1).applyQuaternion(camera.quaternion).applyQuaternion(lastView).x : 0;
        // A change in direction still triggers the exact corner check every frame.
        const calm = renderer.backend?.isWebGPUBackend && previous === version &&
          (cut || steadyBackdrop(count, expired || travelled, turn, camera.quaternion.angleTo(source.quaternion)));
        capture(width, height, context, turn, calm);
        previous = version;
        lastTime = time;
        count = 0;
      }
      lastView.copy(camera.quaternion).invert();
      count++;
      offset.value.subVectors(camera.position, source.position);
      backdrop.position.copy(camera.position);
      backdrop.visible = true;
      camera.updateMatrixWorld();
      view.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem, camera.reversedDepth);
      for (const { mesh } of landscape.treeline.cells.values()) {
        if (hiddenFir(mesh)) move(mesh, reflected);
      }
      for (const { trees, broadleaves } of landscape.chunks.values()) {
        if (hiddenFir(trees)) move(trees, reflected);
        // Reflections need the original batches, including off-camera plants.
        for (const batch of broadleaves) {
          const record = visibleCrowns(batch, view, replay);
          drawVisible(record);
          if (crowns && record?.copy.visible && batch.userData.woodland) {
            crowns.update(record, landscape.winter.value ? null : camera.position);
          }
        }
      }
      const meadow = landscape.meadow;
      for (const { flowers, blades } of meadow.cells.values()) {
        if (meadow.showFlowers) {
          for (const batch of flowers) {
            // Keep the unculled patch for the independent mirror view.
            if (meadowBatches?.add(batch, view)) move(batch, reflected);
            else drawVisible(visibleMeadow(batch, view, replay));
          }
        }
        if (blades) {
          // The mirror uses cards and never draws individual blades.
          for (const batch of blades) {
            if (meadowBatches?.add(batch, view)) {
              changed.push(batch, batch.layers.mask);
              batch.layers.mask = 0;
            } else drawVisible(visibleMeadow(batch, view, replay), false);
          }
        }
      }
      meadowBatches?.submit();
      camera.layers.enable(replay);
    },
    end() {
      landscape.terrainScreen = null;
      for (const { batch, mask, copy } of plants) {
        batch.layers.mask = mask;
        copy.visible = false;
      }
      meadowBatches?.end();
      plants.length = 0;
      camera.layers.disable(replay);
      backdrop.visible = false;
      landscape.skyLight.layers.disable(distant);
      landscape.sun.layers.disable(distant);
      for (let i = 0; i < changed.length; i += 2) changed[i].layers.mask = changed[i + 1];
      changed.length = 0;
    },
  };
}
