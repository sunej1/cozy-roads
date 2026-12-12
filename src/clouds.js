import * as THREE from 'three/webgpu';
import {
  Break,
  cameraPosition,
  color,
  dot,
  float,
  Fn,
  If,
  Loop,
  mix,
  positionWorld,
  smoothstep,
  texture, texture3D, vec2,
  uniform,
  vec3,
  vec4,
} from 'three/tsl';
import { CLOUD_WIDTH, CLOUD_LAYERS, CLOUD_BOTTOM, CLOUD_TOP, CLOUD_SCALE_X, CLOUD_SCALE_Z, SUN_DIRECTION } from './cloud-field.js';

export function cloudLayer(sky, sun, field, rain) {
  const length = CLOUD_WIDTH * CLOUD_WIDTH * CLOUD_LAYERS * 2;
  if (field.length !== length + CLOUD_WIDTH ** 2) throw new Error('Incomplete cloud density and shadow field');
  const noise = new THREE.Data3DTexture(field.subarray(0, length), CLOUD_WIDTH, CLOUD_LAYERS, CLOUD_WIDTH);
  noise.format = THREE.RGFormat;
  noise.minFilter = noise.magFilter = THREE.LinearFilter;
  noise.wrapS = noise.wrapR = THREE.RepeatWrapping;
  noise.needsUpdate = true;
  const clock = uniform(0);
  const sunlight = sun;
  const bottom = CLOUD_BOTTOM,
    top = CLOUD_TOP;
  const sampleCloud = Fn(([p]) => {
    const h = p.y
      .sub(bottom)
      .div(top - bottom)
      .mul((CLOUD_LAYERS - 1) / CLOUD_LAYERS)
      .add(0.5 / CLOUD_LAYERS);
    const uvw = vec3(p.x.add(clock.mul(3.8)).mul(CLOUD_SCALE_X), h, p.z.add(clock.mul(1.3)).mul(CLOUD_SCALE_Z));
    return texture3D(noise, uvw).level(0).rg;
  });
  const original = sky.material.colorNode;
  sky.cloudCoverage.value = 0;
  sky.material.colorNode = Fn(() => {
    const base = mix(original.rgb, color('#a5aeb7'), rain).toVar();
    const direction = positionWorld.sub(cameraPosition).normalize().toVar();
    const result = base.toVar();
    If(direction.y.greaterThan(0.022), () => {
      const entry = float(bottom).sub(cameraPosition.y).div(direction.y).max(0);
      const exit = float(top).sub(cameraPosition.y).div(direction.y).max(0);
      const step = exit.sub(entry).div(18).toVar();
      const p = cameraPosition.add(direction.mul(entry.add(step.mul(0.5)))).toVar();
      const transmission = float(1).toVar(),
        light = vec3(0).toVar();
      Loop(18, () => {
        const cloud = sampleCloud(p).toVar();
        // A continuous deck fills the gaps in the moving cloud field during rain.
        const d = cloud.r.mul(2).add(rain.mul(0.30));
        const opacity = d.mul(step).mul(-0.0054).max(-10).exp().oneMinus();
        const direct = mix(float(1).sub(sampleCloud(p.add(sunlight.mul(130))).r).clamp(0,1), cloud.g,
          dot(sunlight, vec3(...SUN_DIRECTION).normalize()).max(0).pow(5));
        const silver = dot(sunlight, direction).max(0).pow(12).mul(0.72);
        const litCloud = mix(color('#879ab3'), vec3(1.26, 1.2, 1.09), direct).add(silver.mul(direct));
        const rainCloud = mix(color('#abb6bd'), color('#536276'), smoothstep(0.02, 0.55, cloud.r));
        const source = mix(litCloud, rainCloud, rain);
        light.addAssign(source.mul(opacity).mul(transmission));
        transmission.mulAssign(opacity.oneMinus());
        If(transmission.lessThan(0.009), () => { Break(); });
        p.addAssign(direction.mul(step));
      });
      result.assign(mix(base, base.mul(transmission).add(light), smoothstep(0.022, 0.13, direction.y).mul(0.9)));
    });
    return vec4(result, 1);
  })();
  const mask = new THREE.DataTexture(field.subarray(length), CLOUD_WIDTH, CLOUD_WIDTH, THREE.RedFormat);
  mask.minFilter = mask.magFilter = THREE.LinearFilter;
  mask.wrapS = mask.wrapT = THREE.RepeatWrapping;
  mask.needsUpdate = true;
  const shadowAt = point => {
    const projected = point.xz.add(sunlight.xz.mul(float(bottom).sub(point.y).div(sunlight.y.max(0.10))));
    const uv = projected.add(vec2(clock.mul(3.8), clock.mul(1.3))).mul(vec2(CLOUD_SCALE_X, CLOUD_SCALE_Z));
    return texture(mask, uv).level(0).r.mul(rain.oneMinus());
  };
  // Only the projected 2D mask belongs in the local lighting worker.
  const snapshot = () => ({ mask: mask.image.data.slice(), time: clock.value });
  return { clock, shadow: shadowAt(positionWorld), shadowAt, volume: noise, snapshot };
}
