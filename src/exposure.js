import { HalfFloatType, RenderTarget } from 'three/webgpu';
import { Fn, If, Loop, float, ivec2, luminance, mix, rtt, screenUV, smoothstep, texture, uniform, vec2, vec3, vec4 } from 'three/tsl';

// Meter the scene in stops. A centre-weighted geometric mean gives the road more
// influence than the skyline, without letting a black tyre or bright lamp set exposure.
export function makeExposure(renderer, beauty, night = float(0)) {
  const options = { depthBuffer: false, type: HalfFloatType };
  const history = new RenderTarget(1, 1, options);
  const previous = texture(history.texture, vec2(0.5)).r;
  const elapsed = uniform(0), middle = uniform(0.18);
  const reset = uniform(1), maximum = uniform(1.35);
  const grid = rtt(Fn(() => {
    const p = screenUV.sub(vec2(0.5, 0.58)).mul(vec2(2.2, 2.7));
    const weight = p.dot(p).negate().exp2();
    const stops = luminance(beauty.rgb).clamp(0.003, mix(2, 32, night)).log2();
    return vec4(stops.mul(weight), weight, 0, 1);
  })(), 32, 18, options);
  const meter = rtt(Fn(() => {
    const sum = vec2(0).toVar();
    Loop(32 * 18, ({ i }) => {
      sum.addAssign(grid.load(ivec2(i.mod(32), i.div(32))).xy);
    });
    const mean = sum.x.div(sum.y.max(0.001));
    // Partial adaptation preserves the difference between daylight and night.
    // Looking into a pair of lamps can fill the lower half of the frame
    // with forward scatter. Let the iris close farther in that case.
    const target = middle.log2().sub(mean).mul(0.58).clamp(mix(-0.72, -4.5, night), maximum);
    const rate = target.lessThan(previous).select(float(3.8), float(1.55));
    const change = elapsed.mul(rate).negate().exp().oneMinus().max(reset);
    return vec4(mix(previous, target, change), mean, target, 1);
  })(), 1, 1, options);
  let last;
  return {
    gain: meter.r.exp2(),
    prepare(ambient, restart) {
      const now = performance.now();
      reset.value = Number(restart || last === undefined);
      elapsed.value = last === undefined ? 0 : Math.min(0.25, (now - last) / 1000);
      // Match the reference to the time of day even when looking down into the road.
      maximum.value = Math.min(1.35, 0.42 + 1.06 * ambient);
      middle.value = 0.18 * Math.pow(ambient / 0.88, 0.82);
      last = now;
    },
    remember() {
      renderer.copyTextureToTexture(meter.value, history.texture);
    },
  };
}

// Shape the response around middle gray before AgX rolls off bright lights.
// Ease the contrast and chroma in dim moonlight so unlit asphalt and dark
// paint still have detail while headlights retain their color.
export function cameraResponse(scene, gain, night) {
  return Fn(() => {
    const light = scene.mul(gain).max(0).toVar();
    const gray = luminance(light).toVar();
    const value = gray.max(0.00001);
    const dark = smoothstep(0.015, 0.19, value).oneMinus().mul(night);
    const contrast = value.div(0.18).clamp(0.02, 8).pow(mix(0.21, 0.015, dark));
    const saturation = mix(1.26, 0.68, dark);
    const tint = mix(vec3(1), vec3(0.76, 0.91, 1.15), dark);
    // Lift the faintest night reflections smoothly before the AgX toe.
    // Scale all channels together and keep a zero input exactly black.
    const toe = float(1).toVar();
    If(night.greaterThan(0), () => {
      toe.assign(float(0.008).div(value).pow2().add(1).pow(night.mul(0.22)));
    });
    return mix(vec3(gray), light, saturation).max(0).mul(contrast, tint, toe);
  })();
}
