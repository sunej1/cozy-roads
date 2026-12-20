import { NoToneMapping, RenderPipeline, RenderTarget } from 'three/webgpu';
import { Fn, mix, screenUV, smoothstep, texture, vec2, vec4 } from 'three/tsl';

// Interpolate display colours after exposure and antialiasing. The motion
// attachment belongs to the completed frame. Reading the plain texture here
// avoids scheduling the scene, jitter or temporal resolve a second time.
function midpoint(previous, current, velocity) {
  const flow = texture(velocity);
  return Fn(() => {
    const uv = screenUV;
    // Velocity is the NDC displacement over the entire interval. Find the
    // endpoint for this midpoint with one correction using the local flow.
    const halfStep = vec2(0.25, -0.25);
    const initial = flow.sample(uv).level(0).toVar();
    const guess = initial.xy.mul(halfStep);
    const corrected = flow.sample(uv.add(guess).clamp(0, 1)).level(0).toVar();
    const offset = corrected.xy.mul(halfStep);
    const a = uv.sub(offset), b = uv.add(offset);
    const from = previous.sample(a).level(0).rgb.toVar();
    const to = current.sample(b).level(0).rgb.toVar();
    const fallback = current.sample(uv).level(0).rgb.toVar();

    // Never drag the background over the car, glass or rain. Reject motion
    // discontinuities, newly revealed edges and out-of-frame samples.
    const valid = initial.z.greaterThan(0).and(initial.w.equal(0))
      .and(corrected.z.greaterThan(0)).and(corrected.w.equal(0));
    const margin = a.min(b).min(a.oneMinus()).min(b.oneMinus());
    const border = smoothstep(0, 0.003, margin.x.min(margin.y));
    const consistent = smoothstep(0.0004, 0.0025, offset.sub(guess).length()).oneMinus();
    const delta = from.sub(to).abs();
    const colour = smoothstep(0.065, 0.25, delta.x.max(delta.y, delta.z)).oneMinus();
    const weight = valid.select(border.mul(consistent, colour), 0);
    return vec4(mix(fallback, mix(from, to, 0.5), weight), 1);
  })();
}

// Keep one presentation per display tick. The real loop registers its
// next animation callback after capture(), so at most two real endpoints
// can be waiting. If a new one arrives, the older one has moved to the
// back texture. Give that endpoint priority over an extra midpoint.
export function frameSequence(blit, interpolate, clock = globalThis) {
  let first = true, pending = 0, paired = false, ticket;
  const generated = [];
  function expire(now) {
    while (generated.length && generated[0] <= now - 1000) generated.shift();
  }
  function schedule() {
    if (ticket === undefined) ticket = clock.requestAnimationFrame(show);
  }
  function show() {
    ticket = undefined;
    if (pending === 2 || paired) {
      blit(pending === 2);
      pending--;
      paired = false;
    } else {
      interpolate();
      paired = true;
      const now = clock.performance.now();
      expire(now);
      generated.push(now);
    }
    if (pending) schedule();
  }
  return {
    reset() {
      if (ticket !== undefined) clock.cancelAnimationFrame(ticket);
      ticket = undefined;
      generated.length = pending = 0;
      paired = false;
      first = true;
    },
    get generatedLastSecond() {
      expire(clock.performance.now());
      return generated.length;
    },
    capture() {
      if (first) {
        first = false;
        blit(false);
        return;
      }
      pending++;
      schedule();
    },
  };
}

export function makeFrameGenerator(renderer, velocity, clock) {
  let back = new RenderTarget(1, 1, { depthBuffer: false });
  let front = back.clone();
  const current = texture(front.texture), previous = texture(back.texture);
  const endpoint = texture(front.texture);
  const real = new RenderPipeline(renderer, vec4(endpoint.sample(screenUV).rgb, 1));
  const between = new RenderPipeline(renderer, midpoint(previous, current, velocity));
  real.outputColorTransform = between.outputColorTransform = false;
  // A cut presents immediately inside the traced draw. Later frames
  // present on animation callbacks after the scene tone mapper changes.
  // The textures already contain display colours. Keep the mapper fixed
  // here so Three does not rebuild the same presentation pipeline twice.
  function present(pipeline) {
    const mapping = renderer.toneMapping;
    renderer.toneMapping = NoToneMapping;
    try {
      pipeline.render();
    } finally {
      renderer.toneMapping = mapping;
    }
  }
  const sequence = frameSequence(older => {
    endpoint.value = older ? back.texture : front.texture;
    present(real);
  }, () => present(between), clock);
  return {
    reset: sequence.reset,
    get generatedLastSecond() { return sequence.generatedLastSecond; },
    capture(draw) {
      const { width, height } = renderer.domElement;
      if (back.width !== width || back.height !== height) {
        back.setSize(width, height);
        front.setSize(width, height);
        sequence.reset();
      }
      const target = renderer.getRenderTarget();
      try {
        renderer.setRenderTarget(back);
        draw();
      } finally {
        renderer.setRenderTarget(target);
      }
      [front, back] = [back, front];
      current.value = front.texture;
      previous.value = back.texture;
      sequence.capture();
    },
  };
}
