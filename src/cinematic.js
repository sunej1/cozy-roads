import { spatialFinish } from './fsr-spatial.js';
import { distantShading } from './distant-shading.js';
import { apertureSpread, diffraction } from './aperture.js';
import { cameraResponse } from './exposure.js';
import { Matrix4, RenderPipeline, Vector2 } from 'three/webgpu';
import { Fn, If, color, context, float, ivec2, mix, mrt, normalView, output, pass, perspectiveDepthToViewZ, rtt, screenUV, texture, uniform, velocity, vec2, vec3, vec4 } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { godrays } from 'three/addons/tsl/display/GodraysNode.js';
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import { sss } from 'three/addons/tsl/display/SSSNode.js';
import { ssgi } from 'three/addons/tsl/display/SSGINode.js';
import { temporalResolve } from './temporal-resolve.js';
import { taau } from 'three/addons/tsl/display/TAAUNode.js';

// Accumulate optical depth in a separate color target. Overlapping billows add in any order,
// and the opaque scene supplies all depth, normals and motion used for temporal reconstruction.
export function powderPipeline(renderer, camera, beauty, sceneColor, landscape, exposure = 1) {
  const density = powderDensity(camera, beauty, landscape);
  return new RenderPipeline(renderer, powderComposite(density, sceneColor, landscape, exposure));
}

function powderDensity(camera, beauty, landscape) {
  const density = pass(landscape.seasonalGround.puffs, camera, { samples: 0, depthBuffer: false });
  density.contextNode = context({ powderDepth: () => texture(beauty.getTexture('depth'), screenUV).r });
  return density;
}

function powderComposite(density, sceneColor, landscape, exposure) {
  const transmission = density.getTextureNode().r.negate().exp();
  const snowLight = color('#dceafa').mul(landscape.airTint, exposure);
  return vec4(mix(sceneColor.rgb, snowLight, transmission.oneMinus()), sceneColor.a);
}

export function makeStandardPowder(renderer, scene, camera, landscape) {
  const beauty = pass(scene, camera);
  return powderPipeline(renderer, camera, beauty, beauty.getTextureNode(), landscape);
}

export function makeCinematic(renderer, scene, camera, landscape) {
  const { sun, weather } = landscape;
  const beauty = pass(scene, camera, { samples: 0 });
  // Pack the reflection mask beside the normal so matte terrain skips the ray march.
  const gloss = uniform(0).onObjectUpdate(({ material }) => material.userData.waterReflection
    ?? ((material.metalness || 0) * Math.max(0, 1 - (material.roughness ?? 1))));
  const rainStreak = uniform(0).onObjectUpdate(({ material }) => Number(material.userData.rainStreak === true));
  // Three enables previous instance transforms for the velocity attachment. ZW carry weather.
  beauty.setMRT(mrt({ output, velocity: vec4(velocity, weather.transmission, rainStreak), normal: vec4(normalView, gloss) }));
  const base = beauty.getTextureNode();
  const depth = beauty.getTextureNode('depth');
  const motion = beauty.getTextureNode('velocity');

  const normals = beauty.getTextureNode('normal');
  const reflection = ssr(base, depth, normals, { camera, metalnessNode: normals.a, roughnessNode: float(0.21) });
  reflection.resolutionScale = 0.5;
  reflection.maxDistance.value = 32;
  reflection.thickness.value = 0.18;
  reflection.quality.value = 0.22;
  reflection.intensity.value = 0.55;
  const sunContact = sss(depth, camera, sun);
  sunContact.resolutionScale = 0.5;
  sunContact.maxDistance.value = 0.8;
  sunContact.quality.value = 0.32;
  sunContact.shadowIntensity.value = 0.18;

  const bounce = ssgi(base, depth, normals, camera);
  bounce.resolutionScale = 0.52;
  bounce.sliceCount.value = 2;
  bounce.stepCount.value = 9;
  bounce.radius.value = 3.6;
  bounce.thickness.value = 0.58;
  bounce.giIntensity.value = 4.8;

  const indirect = bounce.getGINode().rgb.min(0.20).mul(0.36);
  const contact = bounce.getAONode().r.mul(0.47).add(0.53);
  const lit = base.rgb.mul(contact, sunContact.r).add(indirect, reflection.rgb.mul(normals.a));
  const finish = cinematicFinish(renderer, camera, landscape, beauty, mix(base.rgb, lit, motion.z), motion);
  const background = distantShading(renderer, scene, camera, landscape);
  let scale = 1;
  return {
    ...finish,
    setScale(value) {
      if (scale !== value) finish.setScale(value);
      scale = value;
    },
    render(moving = false) {
      if (!moving) return finish.render();
      const key = [landscape.season, landscape.timeOfDay, landscape.cozy.value,
        landscape.haze.value, weather.fog.value, weather.rain.value].join('/');
      landscape.water.setMotion(key);
      landscape.puddles.setMotion(key);
      try {
        background.begin(Math.floor(renderer.domElement.width * scale),
          Math.floor(renderer.domElement.height * scale), key, renderer.contextNode);
        finish.render();
      } finally {
        background.end();
        landscape.water.setMotion(null);
        landscape.puddles.setMotion(null);
      }
    },
  };
}

// TAAU gathers a 3×3 neighbourhood around the jittered pixel. Integer
// texture loads ignore sampler wrapping. On Metal a tap above the viewport
// can pick up the last row, projecting headlights into the sky. Keep signed
// coordinates through the clamp, including for depth dilation and velocity.
export function clampFrameLoads(input) {
  // Pass texture clones have a null value until setup. Seed their
  // reference before Three computes the pipeline cache key.
  if (input.isPassMultipleTextureNode) input.updateTexture();
  const load = input.load.bind(input);
  const last = input.size().sub(ivec2(1));
  input.load = pixel => load(ivec2(pixel).clamp(ivec2(0), last));
  return input;
}

// Bound both sides of a detail correction by the darker radiance. A
// subpixel lamp against black should never get brighter from sharpening.
export function restoreDetail(center, average, strength) {
  const limit = center.min(average).mul(0.30);
  return center.add(center.sub(average).mul(strength).clamp(limit.negate(), limit));
}

// The traced pass stores coverage minus two for firs. Other surfaces
// carry zero or a positive ground mask, including grass near the road.
export function firEdgeLight(center, alpha, neighbours, weight) {
  const light = center.toVar();
  If(alpha.lessThan(-0.5), () => {
    // Estimate the hidden background from the adjacent non-fir samples.
    // Interior needles keep the original light when the crown fills the pixel.
    const sum = vec4(0).toVar();
    for (const pixel of neighbours) {
      sum.addAssign(pixel.a.greaterThanEqual(0).select(vec4(pixel.rgb, 1), vec4(0)));
    }
    // One open tap inside a crown is an unreliable background.
    // Conversely, a lone needle cannot cover an entire pixel.
    const uncovered = alpha.negate().sub(1).saturate();
    const amount = uncovered.mul(sum.a.mul(0.5).min(1)).max(sum.a.sub(3).mul(0.55));
    light.assign(mix(light, sum.rgb.div(sum.a.max(1)), amount.mul(weight)));
  });
  return light;
}

// Only damp peaks or dips that lie outside all four axial neighbours.
// Use the same blend for every channel to retain the colour of thin leaves.
export function limitSparkle(center, low, high, strength) {
  const bound = center.clamp(low, high);
  const gap = center.sub(bound).abs().div(center.add(bound, 0.015));
  const isolated = gap.r.max(gap.g, gap.b).smoothstep(0.20, 0.55);
  return mix(center, bound, isolated.mul(strength, 0.50));
}

// Crossfade between nearby ground detail and distant fleck suppression.
export function detailFade(distance) {
  return distance.smoothstep(10, 23);
}

// A single dark sample on an otherwise even patch becomes a black fleck
// when sharpened. Bound only strong undershoots. A second dark tap along
// an edge supports the original contrast. Fade out on nearby surfaces.
export function limitDarkFlecks(center, sharpened, average, low, far) {
  const drop = center.sub(sharpened).div(center.add(0.001));
  const even = low.div(average.add(0.001)).smoothstep(0.70, 0.94);
  const weight = drop.smoothstep(0.035, 0.16).mul(even, far);
  const floor = low.min(center).mul(0.985);
  return mix(sharpened, sharpened.max(floor), weight);
}

// Nearby grass has genuine dark ridges. Only limit large negative
// corrections where the centre is darker than nearly every neighbour.
// Restore mid-contrast texture on the surrounding blades using the same taps.
export function groundDetail(center, sharpened, average, low, strength, night) {
  const base = average.add(0.002);
  const gap = low.sub(center).div(base);
  const drop = center.sub(sharpened).div(center.add(0.001));
  // A pressed blade can span two similar dark pixels. Taper the
  // negative correction even when the next pixel is just as dark.
  // Keep the tighter limit under headlights to retain the beam edges.
  const isolated = gap.smoothstep(mix(-0.16, -0.075, night), mix(0.04, 0.13, night))
    .mul(drop.smoothstep(0.08, 0.22));
  const contrast = average.sub(center).abs().div(base);
  const mid = contrast.smoothstep(0.025, 0.07).mul(contrast.smoothstep(0.13, 0.26).oneMinus());
  // Night grass already has strong edges in the headlight beam. Keep
  // the isolated-dip limit without amplifying those edges again.
  const enhanced = restoreDetail(center, average, strength.mul(mid.mul(0.68, night.oneMinus()).add(1)));
  return mix(enhanced, enhanced.max(center.mul(0.985)), isolated);
}

export function cinematicFinish(renderer, camera, landscape, beauty, fogged, motion, traced = null) {
  const base = beauty.getTextureNode(), depth = beauty.getTextureNode('depth');
  const exposure = traced?.exposure ?? 1;
  let air = float(0);
  if (!traced) {
    const sunbeams = godrays(depth, camera, landscape.sun);
    sunbeams.resolutionScale = 0.38;
    sunbeams.raymarchSteps.value = 25;
    sunbeams.density.value = 0.48;
    sunbeams.maxDensity.value = 0.14;
    sunbeams.distanceAttenuation.value = 1.1;
    air = color('#ffdaa7').mul(sunbeams.r, 0.23, motion.z);
  }
  // The traced scene already includes shadowed aerial scattering. Bloom must
  // see the same occlusion and reflective highlights as the final image.
  let highlight, star, sceneScale = 1;
  if (traced) {
    const light = traced.source.rgb;
    // Bound the energy of a subpixel solar disc before filtering and retain
    // the spectral ratios of red lenses and warm headlight reflections.
    const peak = light.r.max(light.g, light.b);
    const bounded = light.div(peak.div(24).add(1));
    const threshold = mix(1.02, 0.11, landscape.night);
    const glare = bloom(vec4(bounded, 1), 0.105, 0.34, threshold).setResolutionScale(0.66);
    glare.smoothWidth.value = 0.15;
    // The diffraction wings are a low-energy addition to the focused
    // image. Sample the footprint at the lower rate only while driving.
    star = rtt(apertureSpread(traced.source, () => sceneScale < 1), null, null, { depthBuffer: false });
    highlight = glare.rgb.add(diffraction(traced.source, star));
  } else {
    const glare = bloom(base, 0.17, 0.40, 1.34).setResolutionScale(0.33);
    highlight = glare.rgb.div(glare.rgb.mul(15).add(1));
  }
  // Reproject the lit scene so the half-resolution lighting samples share the surface's history.
  // Remove unsupported single-texel flashes before the upscaler spreads
  // them across several pixels and into the next frame's history.
  const strength = uniform(0);
  const filtered = traced ? Fn(() => {
    const tap = (x, y) => traced.source.sample(screenUV).level(0).offset(ivec2(x, y)).toVar();
    const a = tap(-1, 0), b = tap(1, 0), c = tap(0, -1), d = tap(0, 1);
    const distance = perspectiveDepthToViewZ(depth.level(0).r, float(camera.near), float(camera.far)).negate();
    const light = firEdgeLight(fogged, traced.source.a, [a, b, c, d], distance.smoothstep(38, 68).oneMinus());
    return limitSparkle(light, a.rgb.min(b.rgb, c.rgb, d.rgb), a.rgb.max(b.rgb, c.rgb, d.rgb), strength);
  })() : fogged;
  const composite = vec4(filtered.add(air, highlight), traced ? traced.source.a.max(0) : base.a);
  const shaded = rtt(composite, null, null, { depthBuffer: false });
  // Scope the load policy to this resolve. The scene pass also feeds SSR and GI.
  const createResolve = traced && renderer.backend.isWebGPUBackend ? temporalResolve : taau;
  const resolve = createResolve(clampFrameLoads(shaded), clampFrameLoads(depth.clone()), clampFrameLoads(motion.clone()), camera);
  resolve.currentFrameWeight = traced ? 0.055 : 0.105;
  // Restore contrast after the Gaussian reconstruction, in scene light.
  // Use a bounded local correction so the sun and lamps cannot produce
  // dark halos or introduce negative radiance along a silhouette.
  const scene = traced ? Fn(() => {
    const image = resolve.getTextureNode();
    // One input texel, measured in the UVs of the reconstructed frame.
    // Follow the footprint of the blur as the scene resolution changes.
    const step = vec2(1).div(shaded.size().xy.toVec2());
    const center = resolve.rgb.toVar();
    const average = vec3(0).toVar(), low = vec3(65504).toVar();
    for (const [x, y] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
      const tap = image.sample(screenUV.add(step.mul(vec2(x, y)))).rgb.toVar();
      average.addAssign(tap.mul(0.25));
      low.assign(low.min(tap));
    }
    const distance = perspectiveDepthToViewZ(depth.r, float(camera.near), float(camera.far)).negate();
    const sharpened = restoreDetail(center, average, strength).toVar();
    const far = detailFade(distance).toVar();
    const color = limitDarkFlecks(center, sharpened, average, low, far).toVar();
    // Beyond the detail fade the ground weight is zero. Only rain
    // still needs the current frame. Use explicit LOD inside the branch.
    const raining = landscape.weather.rain.greaterThan(0);
    If(far.lessThan(1).or(raining), () => {
      const current = shaded.level(0).toVar();
      // Use pre-accumulation coverage so moving blades cannot sharpen the road.
      const ground = current.a.mul(far.oneMinus());
      If(ground.greaterThan(0), () => {
        color.assign(mix(color, groundDetail(center, sharpened, average, low, strength, landscape.night), ground));
      });
      // Drops inherit the background depth and motion at every distance.
      If(raining, () => {
        color.assign(mix(color, current.rgb, motion.level(0).w.max(0)));
      });
    });
    return color;
  })() : mix(resolve.rgb, base.rgb.add(highlight), motion.w);
  const result = vec4(traced ? cameraResponse(scene, exposure, landscape.night) : scene, 1);
  const pipeline = new RenderPipeline(renderer, result);
  const spatial = new Map();
  const projection = new Matrix4();
  const sampleOffset = uniform(new Vector2());
  const pattern = [[0.125, -0.375], [0.375, 0.125], [-0.125, 0.375], [-0.375, -0.125]];
  let powder, spatialDensity, lastFinish, reduced = false, phase = 0, useSpatial = false, stabilize = false;
  return {
    render() {
      if (useSpatial) {
        const plain = stabilize ? 'stable' : 'fast';
        const powderKey = plain + '-powder';
        const snow = landscape.seasonalGround.puffs.count > 0 || (landscape.winter.value && !spatial.has(powderKey));
        const key = snow ? powderKey : plain;
        // FSR blends the plume before upscaling. Match each density ray
        // to the scene pixel and depth sample that consume it. Keep full-size
        // density for the passes that blend at output resolution.
        if (snow) {
          spatialDensity ??= powderDensity(camera, beauty, landscape);
          spatialDensity.setResolutionScale(sceneScale);
        }
        if (!spatial.has(key)) {
          const current = vec4(cameraResponse(composite.rgb, exposure, landscape.night), 1);
          const colour = snow ? powderComposite(spatialDensity, current, landscape, exposure) : current;
          // Reuse the ground mask from the traced scene. Keep the
          // colour alpha opaque through tone mapping and the powder pass.
          const coverage = traced && stabilize && !snow ? composite.a.mul(landscape.night.oneMinus(),
            detailFade(perspectiveDepthToViewZ(depth.r, float(camera.near), float(camera.far)).negate()).oneMinus()) : null;
          spatial.set(key, spatialFinish(renderer, colour, stabilize ? motion : null, coverage, sampleOffset));
        }
        const finish = spatial.get(key);
        finish.render(sceneScale, lastFinish === finish, reduced);
        lastFinish = finish;
        return;
      }
      lastFinish = undefined;
      // Prepare the powder pipeline once on the winter start screen.
      // With no plumes the cleared density is zero and transmission is one.
      if (landscape.seasonalGround.puffs.count || (!powder && landscape.winter.value)) {
        powder ??= powderPipeline(renderer, camera, beauty, result, landscape, exposure);
        powder.render();
      } else pipeline.render();
    },
    // A separate trace pass needs the same Halton offset before the final
    // resolve. Only the resolve advances the jitter sequence.
    jitter(scale = 1, viewScale = scale) {
      const w = Math.floor(renderer.domElement.width * scale);
      const h = Math.floor(renderer.domElement.height * scale);
      if (!useSpatial) return resolve.setViewOffset(w, h);
      if (!stabilize) return;
      // Keep the subpixel sampling pattern out of the motion vectors.
      camera.updateProjectionMatrix();
      velocity.setProjectionMatrix(projection.copy(camera.projectionMatrix));
      // Bound the four-sample pattern to one output pixel.
      const [x, y] = pattern[phase];
      const { x: dx, y: dy } = sampleOffset.value.set(
        x * w / renderer.domElement.width, y * h / renderer.domElement.height,
      );
      phase = (phase + 1) % pattern.length;
      // setViewOffset also sets the camera aspect. Anchor it to the
      // nominal view and keep jitter measured in current scene texels.
      const width = Math.floor(renderer.domElement.width * viewScale);
      const height = Math.floor(renderer.domElement.height * viewScale);
      camera.setViewOffset(width, height, dx * width / w, dy * height / h, width, height);
    },
    resetHistory() {
      resolve.setSize(1, 1);
      lastFinish = undefined;
      phase = 0;
    },
    setScale(scale, upscaling = 'taau', reducedInput = false) {
      reduced = reducedInput;
      useSpatial = upscaling !== 'taau' && scale < 1;
      stabilize = upscaling === 'fsr1-aa';
      sceneScale = scale;
      strength.value = Math.min(0.88, (1 - scale) * 2.7);
      if (star) star.setResolutionScale(scale < 1 ? scale * 0.4 : 1);
      beauty.setResolutionScale(scale);
      shaded.setResolutionScale(scale);
    },
  };
}
