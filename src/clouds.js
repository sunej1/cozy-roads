import { cloudNoise, CLOUD_DETAIL_SIZE } from './cloud-noise.js';
import * as THREE from 'three/webgpu';
import {
  Break,
  cameraPosition,
  color,
  dot,
  float, int,
  Fn,
  If,
  Loop,
  mix,
  positionWorld,
  renderGroup,
  smoothstep,
  texture, texture3D, varying,
  uniform,
  vec3,
  vec4,
} from 'three/tsl';
import { CLOUD_WIDTH, CLOUD_LAYERS, CLOUD_BOTTOM, CLOUD_TOP, CLOUD_SCALE_X, CLOUD_SCALE_Z, WIND_X, WIND_Z, CLOUD_EXTINCTION, illuminateClouds } from './cloud-field.js';

export function cloudLayer(sky, sun, field, rain, clearNight, moonlit, layered = false) {
  const length = CLOUD_WIDTH * CLOUD_WIDTH * CLOUD_LAYERS * 2;
  if (field.length !== length + CLOUD_WIDTH ** 2) throw new Error('Incomplete cloud density and shadow field');
  function cloudTexture() {
    const map = new THREE.Data3DTexture(field.subarray(0, length), CLOUD_WIDTH, CLOUD_LAYERS, CLOUD_WIDTH);
    map.format = THREE.RGFormat;
    map.minFilter = map.magFilter = THREE.LinearFilter;
    map.wrapS = map.wrapR = THREE.RepeatWrapping;
    map.needsUpdate = true;
    return map;
  }
  // Fog billows use the original noise. Their shape must not change when
  // the sun moves and the sky receives a new optical depth field.
  const volume = cloudTexture(), noise = cloudTexture();
  const size = CLOUD_DETAIL_SIZE;
  const detail = layered
    ? new THREE.DataArrayTexture(cloudNoise(true), size, size, size)
    : new THREE.Data3DTexture(cloudNoise(), size, size, size);
  if (!layered) detail.format = THREE.RGFormat;
  detail.wrapS = detail.wrapT = detail.wrapR = THREE.RepeatWrapping;
  detail.minFilter = detail.magFilter = THREE.LinearFilter;
  detail.needsUpdate = true;
  // On WebGPU, bilinearly filter two heights in one RGBA lookup.
  // Retain the 3D sampler's half-texel offset and repeat at negative UVs.
  const sampleDetail = uv => {
    if (!layered) return texture3D(detail, uv).level(0).rg;
    const h = uv.y.mul(size).sub(0.5).toVar();
    const pair = texture(detail, uv.xz).depth(int(h.floor()).bitAnd(size - 1)).level(0).toVar();
    return mix(pair.rg, pair.ba, h.fract());
  };
  const clock = uniform(0).setGroup(renderGroup), drift = uniform(0);
  const elapsed = clock.add(drift);
  const fields = new Map();
  const sunlight = sun;
  const marchSteps = uniform(128, 'int'), lightSteps = uniform(6, 'int');
  const bottom = CLOUD_BOTTOM,
    top = CLOUD_TOP;
  const sampleCloud = Fn(([p]) => {
    const h = p.y
      .sub(bottom)
      .div(top - bottom)
      .mul((CLOUD_LAYERS - 1) / CLOUD_LAYERS)
      .add(0.5 / CLOUD_LAYERS);
    const uvw = vec3(p.x.add(elapsed.mul(WIND_X)).mul(CLOUD_SCALE_X), h, p.z.add(elapsed.mul(WIND_Z)).mul(CLOUD_SCALE_Z));
    return texture3D(noise, uvw).level(0).rg;
  });
  const wind = vec3(elapsed.mul(WIND_X), 0, elapsed.mul(WIND_Z));
  const detailedDensity = Fn(([point, coarse, spacing]) => {
    const q = point.add(wind);
    const broad = sampleDetail(q.div(920)).toVar();
    const billow = broad.r.sub(0.5).add(broad.g.sub(0.45).mul(0.84));
    // The fine octave has zero weight once a step spans 60 metres.
    const erosion = float(0).toVar();
    If(spacing.lessThan(60), () => {
      const fine = sampleDetail(q.div(305)).toVar();
      erosion.assign(fine.g.sub(0.45).add(fine.r.sub(0.5).mul(0.53)));
    });
    // Redistribute density inside a coarse voxel. Keep dense cores,
    // fading frequencies too fine for the current integration step.
    const offset = billow.mul(2.7).add(erosion.mul(smoothstep(15, 60, spacing).oneMinus(), 2.05));
    return coarse.mul(offset.mul(smoothstep(0.24, 1.5, coarse).oneMinus()).add(0.92).max(0));
  });
  // Resolve the nearby light path through the same small billows as
  // the eye ray. Continue with the pre-integrated field at its endpoint.
  const towardSun = Fn(([point]) => {
    const tau = float(0).toVar(), t = float(0).toVar(), ds = float(17).toVar();
    // Unroll the two samples used while driving so the GPU can issue
    // both sets of texture reads without waiting on the loop counter.
    const advance = () => {
      const q = point.add(sunlight.mul(t.add(ds.mul(0.5)))).toVar();
      const coarse = sampleCloud(q).r.mul(2);
      tau.addAssign(detailedDensity(q, coarse, ds).mul(ds));
      t.addAssign(ds);
      ds.mulAssign(1.42);
    };
    const beyond = float(0).toVar();
    If(lightSteps.equal(2), () => {
      // The endpoint transmission multiplies the entire local path.
      // Sample it first so opaque cloud cores need no billow lookups.
      const end = ds.add(ds.mul(1.42));
      beyond.assign(sampleCloud(point.add(sunlight.mul(end))).g);
      If(beyond.greaterThan(0), () => {
        advance();
        advance();
      });
    }).Else(() => {
      Loop({start: int(0), end: lightSteps, type: 'int'}, advance);
      beyond.assign(sampleCloud(point.add(sunlight.mul(t))).g);
    });
    return tau.mul(-CLOUD_EXTINCTION).exp().mul(beyond);
  });
  // Intersect a horizontal layer from either side. The sky has no near
  // receiver, but a summit or a moving vehicle can truncate this path.
  const transit = Fn(([direction, reach]) => {
    const result = vec4(0,0,0,1).toVar();
    const rise = direction.y.lessThan(0).select(-1,1).mul(direction.y.abs().max(1e-6));
    const a = float(bottom).sub(cameraPosition.y).div(rise);
    const b = float(top).sub(cameraPosition.y).div(rise);
    const entry = a.min(b).max(0).toVar();
    const high = smoothstep(bottom-900, bottom, cameraPosition.y);
    const cover = smoothstep(0.022,0.13,direction.y).max(high);
    const exit = a.max(b).min(reach, mix(115000,17000,high)).toVar();
    If(exit.greaterThan(entry).and(cover.greaterThan(0)), () => {
      const step = exit.sub(entry).div(float(marchSteps)).toVar();
      const cos = dot(sunlight, direction).clamp(-1, 1);
      const phase = g => float(1-g*g).div(float(1+g*g).sub(cos.mul(2*g)).pow(1.5));
      // Each successive scattering octave is less directional and
      // samples a shorter optical path through the same cloud.
      const first = phase(0.73).mul(0.16).add(phase(-0.24).mul(0.23)).toVar();
      const second = phase(0.38).mul(0.34).toVar();
      const third = phase(0.12).mul(0.29).toVar();
      const warm = smoothstep(0.15, 0.38, sunlight.y).oneMinus();
      const p = cameraPosition.add(direction.mul(entry.add(step.mul(0.5)))).toVar();
      const transmission = float(1).toVar(),
        weights = vec4(0).toVar();
      Loop({start: int(0), end: marchSteps, type: 'int'}, () => {
        const cloud = sampleCloud(p).toVar();
        const density = cloud.r.mul(2).toVar();
        const direct = cloud.g.toVar();
        If(density.greaterThan(0.0001), () => {
          density.assign(detailedDensity(p, density, step));
          If(density.greaterThan(0.002).and(rain.lessThan(1)), () => {
            direct.assign(towardSun(p));
          });
        });
        const d = density.add(rain.mul(0.30));
        const opacity = d.mul(step).mul(-CLOUD_EXTINCTION).max(-10).exp().oneMinus();
        const scattered = direct.mul(first).add(direct.sqrt().mul(second), direct.sqrt().sqrt().mul(third));
        const wet = smoothstep(0.02, 0.55, d.sub(0.30).mul(0.5));
        weights.addAssign(vec4(1, direct, scattered, wet).mul(opacity, transmission));
        transmission.mulAssign(opacity.oneMinus());
        If(transmission.lessThan(0.009), () => { Break(); });
        p.addAssign(direction.mul(step));
      });
      // The colours stay fixed along a ray. Sum their weights with each
      // sample's opacity and transmission, then mix the colours once.
      const total = weights.x, direct = weights.y, scattered = weights.z;
      const fill = color('#687d98').mul(total.sub(direct)).add(color('#8a9bb6').mul(direct))
        .mul(mix(vec3(1), vec3(0.91,0.80,0.73), warm));
      const day = fill.add(scattered.mul(mix(vec3(1.24,1.18,1.07), vec3(0.87,0.53,0.31), warm)));
      const night = vec3(0.008,0.012,0.024).mul(total).add(scattered.mul(vec3(0.023,0.035,0.057)));
      const storm = color('#abb6bd').mul(total.sub(weights.w)).add(color('#536276').mul(weights.w));
      const light = mix(mix(day, night, clearNight), storm, rain);
      result.assign(vec4(light.mul(cover), mix(1,transmission,cover)));
    });
    return result;
  });
  const original = sky.material.colorNode;
  sky.cloudCoverage.value = 0;
  sky.material.colorNode = Fn(() => {
    const base = mix(mix(original.rgb, color('#a5aeb7'), rain), moonlit, clearNight).toVar();
    const layer = transit(positionWorld.sub(cameraPosition).normalize(), float(115000)).toVar();
    return vec4(base.mul(layer.a).add(layer.rgb), 1);
  })();
  // Terrain already occupies every fragment texture slot. Carry premultiplied
  // light and transmission over its mesh, then composite with aerial haze.
  function through(base, grade) {
    const ray = positionWorld.sub(cameraPosition);
    const layer = varying(transit(ray.normalize(), ray.length()));
    return Fn(() => {
      const behind = vec4(base).toVar();
      return vec4(behind.rgb.mul(layer.a).add(grade(layer.rgb, layer.a.oneMinus())), behind.a);
    })();
  }
  // The lowest slice is the same integrated mask used by the worker.
  // A point inside the layer sees only the remaining optical depth.
  let mask = field.subarray(length);
  const shadowAt = point => {
    const t = float(bottom).sub(point.y).max(0).div(sunlight.y.max(0.10));
    return sampleCloud(point.add(sunlight.mul(t))).g.mul(rain.oneMinus());
  };
  function setLight(time) {
    // Presets represent different hours of weather. Advance the same wind
    // field for the sky, ground and worker so clearings stay aligned.
    drift.value = time === 'dawn' ? 4510 : time === 'dusk' ? 1030 : 0;
    if (!fields.has(time)) fields.set(time, illuminateClouds(field, sun.value));
    const lighting = fields.get(time);
    noise.image.data = lighting.volume;
    mask = lighting.mask;
    noise.needsUpdate = true;
  }
  // A road-level bake needs only the lowest slice. Ship the full
  // transmission field only for geometry reaching the cloud layer.
  const snapshot = (ceiling = 0) => ({
    mask: mask.slice(), time: clock.value + drift.value,
    layers: ceiling > bottom ? noise.image.data : null,
  });
  function setMotion(moving) {
    marchSteps.value = moving ? 40 : 128;
    lightSteps.value = moving ? 2 : 6;
  }
  return { clock, setMotion, through, shadow: shadowAt(positionWorld), shadowAt, volume, snapshot, setLight };
}
