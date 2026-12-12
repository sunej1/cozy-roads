import { traceFunction } from './trace-function.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { Color, Matrix4, RenderPipeline, Vector3 } from 'three/webgpu';
import { Fn, If, context, diffuseColor, float, getViewPosition, luminance, metalness, mrt, normalWorld, output, pass,
  reflect, roughness, rtt, screenUV, smoothstep, uniform, vec2, vec3, vec4, velocity } from 'three/tsl';
import { bakeTraceScene } from './trace-radiance.js';
import { makeSoftwareTrace } from './software-trace.js';
import { makeVoxelTrace } from './voxel-trace.js';
import { buildTraceScene, nearbyTraceChunks, vehicleTraceTriangles, CAR_TRACE_SCALE } from './trace-scene.js';
import { cinematicFinish, powderPipeline } from './cinematic.js';

// Secondary rays use local coordinates in both the static scenery and the moving car's frame.
function sceneQuery(worldTrace, vehicle, toCar, boundsMin, boundsMax, worldBias, carBias) {
  return traceFunction(([surface, normal, dir, spread, reach, skipTrees]) => {
    const origin = surface.add(normal.mul(worldBias)).toVar();
    const inv = dir.lessThan(0).select(vec3(-1), vec3(1)).div(dir.abs().max(1e-7));
    const wall = dir.lessThan(0).select(vec3(-64), vec3(64)).sub(origin).mul(inv);
    const end = wall.x.min(wall.y, wall.z, reach).max(0);
    const p = toCar.mul(vec4(surface.add(normal.mul(carBias)), 1)).xyz.toVar();
    const d = toCar.mul(vec4(dir, 0)).xyz.toVar();
    const carInv = d.lessThan(0).select(vec3(-1), vec3(1)).div(d.abs().max(1e-7));
    const t0 = boundsMin.sub(p).mul(carInv), t1 = boundsMax.sub(p).mul(carInv);
    const lo = t0.min(t1), hi = t0.max(t1);
    const entry = lo.x.max(lo.y, lo.z, 0), exit = hi.x.min(hi.y, hi.z, reach);
    const body = vec4(0).toVar();
    If(entry.lessThan(exit), () => {
      body.assign(vehicle.trace(p.mul(CAR_TRACE_SCALE), d, spread, reach.mul(CAR_TRACE_SCALE), false));
    });
    const hit = worldTrace(origin, dir, spread, body.a.greaterThan(0.001).select(entry.min(end), end), skipTrees).toVar();
    If(body.a.greaterThan(0.001), () => {
      hit.addAssign(body.mul(hit.a.oneMinus()));
      If(hit.a.lessThan(0.985).and(exit.lessThan(end)), () => {
        const behind = worldTrace(origin.add(dir.mul(exit)), dir, spread, end.sub(exit), skipTrees);
        hit.addAssign(behind.mul(hit.a.oneMinus()));
      });
    });
    return hit;
  }, { surface: 'vec3', normal: 'vec3', dir: 'vec3', spread: 'float', reach: 'float', skipTrees: 'bool', return: 'vec4' });
}

export function makeTraceLighting(renderer, scene, camera, landscape, requestFrame) {
  const mesh = makeSoftwareTrace(), voxels = makeVoxelTrace(true);
  const carMesh = makeSoftwareTrace(), carVoxels = makeVoxelTrace();
  const toCar = uniform(new Matrix4());
  const min = uniform(new Vector3()), max = uniform(new Vector3());
  const meshQuery = sceneQuery(mesh.trace, carMesh, toCar, min, max, 0.10, 0.04);
  const coneQuery = sceneQuery(voxels.trace, carVoxels, toCar, min, max, 1.25, 0.07);
  const coneSun = sceneQuery(voxels.sunTrace, carVoxels, toCar, min, max, 1.25, 0.07);
  const projection = uniform(camera.projectionMatrixInverse), viewToWorld = uniform(camera.matrixWorld);
  const center = landscape.traceCenter;
  const beauty = pass(scene, camera, { samples: 0 });
  const traceNormal = Fn((_, builder) => builder.material.traceNormal ?? normalWorld, 'vec3');
  const reflectivity = Fn((_, { material }) => {
    if (material.isMeshStandardMaterial || material.isMeshStandardNodeMaterial)
      return metalness.max(0.12).mul(roughness.oneMinus().max(0).pow(1.5));
    return float(0);
  }, 'float');
  const fog = landscape.weather.transmission;
  const skip = uniform(0).onObjectUpdate(({ material }) => Number(material.userData.rainStreak === true));
  const targets = { output, surface: vec4(traceNormal(), reflectivity()), pigment: vec4(diffuseColor.rgb, fog.mul(skip.oneMinus())) };
  const temporal = renderer.backend.isWebGPUBackend;
  if (temporal) targets.velocity = vec4(velocity, fog, skip);
  beauty.setMRT(mrt(targets));
  const motion = temporal ? beauty.getTextureNode('velocity') : null;
  const base = beauty.getTextureNode(), surface = beauty.getTextureNode('surface');
  const pigment = beauty.getTextureNode('pigment'), depth = beauty.getTextureNode('depth');
  const view = getViewPosition(screenUV, depth.r, projection);
  const sun = landscape.sunDirection;
  const sunRGB = uniform(new Color());
  const method = uniform(0, 'int'); // 0 software, 1 voxel, 2 combined
  const query = traceFunction(([p, normal, direction, aperture, distance, useCones]) => {
    const hit = vec4(0).toVar();
    If(useCones, () => hit.assign(coneQuery(p, normal, direction, aperture, distance, false)))
      .Else(() => hit.assign(meshQuery(p, normal, direction, aperture, distance, false)));
    return hit;
  }, { p: 'vec3', normal: 'vec3', direction: 'vec3', aperture: 'float', distance: 'float', useCones: 'bool', return: 'vec4' });
  const sunOcclusion = traceFunction(([p, n, skipTrees]) => {
    const blocked = float(0).toVar();
    If(method.equal(1), () => blocked.assign(coneSun(p, n, sun, 0.035, 64, skipTrees).a))
      .Else(() => blocked.assign(meshQuery(p, n, sun, 0.035, 64, skipTrees).a));
    return blocked;
  }, { p: 'vec3', n: 'vec3', skipTrees: 'bool', return: 'float' });
  beauty.contextNode = context({ traceReflection: (fallback, position, normal, direction) => Fn(() => {
    const local = position.sub(center).toVar();
    const edge = smoothstep(44, 62, local.x.abs().max(local.y.abs(), local.z.abs())).oneMinus().mul(landscape.traceEnabled);
    const reflection = fallback.toVar();
    If(edge.greaterThan(0), () => {
      const hit = query(local, normal, direction, 0.055, 80, method.equal(1)).toVar();
      reflection.assign(fallback.mul(hit.a.mul(edge).oneMinus()).add(hit.rgb.mul(edge)));
    });
    return reflection;
  })() });
  const compute = Fn(() => {
    const delta = vec3(0).toVar();
    const pos = viewToWorld.mul(vec4(view, 1)).xyz.sub(center).toVar();
    const edge = smoothstep(44, 62, pos.x.abs().max(pos.y.abs(), pos.z.abs())).oneMinus().mul(landscape.traceEnabled);
    If(edge.greaterThan(0).and(pigment.a.greaterThan(0.01)), () => {
      const n = surface.xyz.normalize().toVar();
      const eye = viewToWorld.mul(vec4(view, 0)).xyz.normalize().toVar();
      const facing = n.dot(eye).greaterThan(0).select(n.negate(), n).toVar();
      // Form a tangent frame without dividing by a near-zero component of the normal.
      const sign = facing.z.greaterThanEqual(0).select(float(1), float(-1));
      const a = sign.add(facing.z).reciprocal().negate();
      const tangent = vec3(sign.mul(facing.x.pow2(), a).add(1), sign.mul(facing.x, facing.y, a), sign.mul(facing.x).negate());
      const bitangent = facing.cross(tangent);
      const bounce = vec3(0).toVar();
      for (const [x, y] of [[0.78, 0], [-0.39, 0.675], [-0.39, -0.675]]) {
        const direction = facing.mul(0.626).add(tangent.mul(x), bitangent.mul(y)).normalize();
        bounce.addAssign(query(pos, facing, direction, 0.85, 48, method.notEqual(0)).rgb);
      }
      const albedo = pigment.rgb.clamp(0, 1);
      delta.addAssign(bounce.mul(albedo, 0.30));
      const ndl = facing.dot(sun).max(0);
      If(ndl.greaterThan(0.01), () => {
        const cover = landscape.treeShadowCoverage(pos.add(center)).toVar();
        const blocked = sunOcclusion(pos, facing, cover.greaterThan(0)).toVar();
        // In the narrow border, fade back to proxy occlusion beyond the shadow map.
        If(cover.greaterThan(0).and(cover.lessThan(1)), () => {
          const full = sunOcclusion(pos, facing, false);
          blocked.assign(full.mul(cover.oneMinus()).add(blocked.mul(cover)));
        });
        const direct = albedo.mul(sunRGB, ndl);
        const solarFraction = luminance(direct).div(luminance(base.rgb).max(0.001)).min(0.80);
        delta.subAssign(base.rgb.mul(solarFraction, blocked));
      });
      If(surface.w.greaterThan(0.008), () => {
        const dir = reflect(eye, facing);
        const hit = query(pos, facing, dir, float(1).sub(surface.w).mul(0.14).add(0.025), 80, method.equal(1)).toVar();
        // Replace the sky portion already present in the base shading at a traced hit.
        const sky = landscape.skyProbe.sample(dir);
        delta.addAssign(hit.rgb.sub(sky.mul(hit.a, 0.48)).mul(surface.w));
      });
      delta.mulAssign(edge, pigment.a);
    });
    // Upsample the relative change in lighting. A bright leaf must not dye an adjacent dark pixel.
    return vec4(delta.div(base.rgb.add(0.035)).clamp(-1, 3), view.z);
  });
  const light = rtt(compute(), null, null, { depthBuffer: false, resolutionScale: 0.5 });
  // Reject half-resolution samples on the opposite side of a depth edge.
  const correction = Fn(() => {
    const sum = vec3(0).toVar(), weight = float(0).toVar();
    const size = light.size().xy.toVec2();
    const pixel = screenUV.mul(size).sub(0.5), f = pixel.fract();
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const tap = light.load(pixel.floor().add(vec2(x, y)).clamp(0, size.sub(1)).toIVec2()).toVar();
      const w = (x ? f.x : f.x.oneMinus()).mul(y ? f.y : f.y.oneMinus())
        .div(tap.w.sub(view.z).abs().mul(12).add(1));
      sum.addAssign(tap.rgb.mul(w)); weight.addAssign(w);
    }
    return sum.div(weight.max(0.001));
  });
  const shaded = base.rgb.add(correction().mul(base.rgb.add(0.035))).max(0);
  const finalColor = fxaa(vec4(shaded, 1));
  const main = new RenderPipeline(renderer, finalColor);
  let powder, cinematic;
  const draw = (useCinematic, reset) => {
    if (useCinematic && temporal) {
      cinematic ??= cinematicFinish(renderer, camera, landscape, beauty, shaded, motion);
      if (reset) cinematic.resetHistory();
      cinematic.render();
      return;
    }
    if (landscape.seasonalGround.puffs.count) {
      powder ??= powderPipeline(renderer, camera, beauty, finalColor, landscape);
      powder.render();
    } else main.render();
  };

  const snapped = new Vector3(), inverse = new Matrix4(), translate = new Matrix4();
  let bakedClimate, key = '', pending = null, bakedCar, carLight, entries = [], version = -1;
  let worker;
  try {
    worker = new Worker(new URL('./trace-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      mesh.upload(data.mesh); voxels.upload(data.voxels, data.solids);
      center.value.copy(pending.origin);
      bakedClimate = pending.climate;
      pending = null;
      requestFrame();
    };
    worker.onerror = () => {
      worker.terminate(); worker = null; pending = null; key = '';
      requestFrame();
    };
  } catch { /* Workerless environments build the same cache synchronously. */ }

  function update(model) {
    camera.updateMatrixWorld();
    snapped.copy(camera.position).divideScalar(24).round().multiplyScalar(24);
    const climate = [landscape.season, landscape.timeOfDay, landscape.cozy.value, landscape.weather.rain.value].join('/');
    const next = [snapped.x, snapped.y, snapped.z, landscape.low, climate, Math.floor(landscape.clouds.clock.value / 6)].join('/');
    if (!pending && (key !== next || version !== landscape.terrainRevision)) {
      const nearby = nearbyTraceChunks(landscape, snapped);
      const changed = next !== key || entries.length !== nearby.length || nearby.some((v, i) => v !== entries[i]);
      if (changed) {
        const data = buildTraceScene(landscape, snapped, nearby);
        if (worker) {
          pending = { origin: snapped.clone(), climate };
          worker.postMessage(data, [data.triangles.buffer]);
        } else {
          const result = bakeTraceScene(data);
          mesh.upload(result.mesh); voxels.upload(result.voxels, result.solids);
          center.value.copy(snapped); bakedClimate = climate;
        }
      }
      key = next; entries = nearby; version = landscape.terrainRevision;
    }
    landscape.traceEnabled.value = Number(bakedClimate === climate);
    const power = landscape.sun.intensity * (1 - 0.58 * landscape.weather.rain.value) / Math.PI;
    sunRGB.value.copy(landscape.sun.color).multiplyScalar(power);
    if (model !== bakedCar || carLight !== climate) {
      min.value.copy(model.bounds.min); max.value.copy(model.bounds.max);
      let paint = new Color('#485660');
      model.root.traverse(obj => {
        if (obj.material?.color && /paint|body/i.test(obj.material.name)) paint = obj.material.color;
      });
      const triangles = vehicleTraceTriangles(model.bounds, paint.clone().multiplyScalar(landscape.skyLight.intensity * 0.5 + power * 0.45));
      carMesh.update(triangles); carVoxels.update(triangles);
      bakedCar = model; carLight = climate;
    }
    model.root.updateMatrixWorld();
    inverse.copy(model.root.matrixWorld).invert();
    toCar.value.multiplyMatrices(inverse, translate.makeTranslation(center.value.x, center.value.y, center.value.z));
  }
  let previousMode;
  return {
    resetHistory() { previousMode = null; },
    render(mode, model, useCinematic = false) {
      method.value = mode === 'software' ? 0 : mode === 'voxel' ? 1 : 2;
      update(model);
      const next = mode + useCinematic + carLight + landscape.traceEnabled.value;
      draw(useCinematic, next !== previousMode);
      previousMode = next;
    },
  };
}
