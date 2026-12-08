import { clamp } from './route.js';

export function moveFreecam(view, input, dt, height, waterLevel) {
  view.heading += (input.lookRight - input.lookLeft) * 1.6 * dt;
  view.pitch = clamp(view.pitch + (input.lookUp - input.lookDown) * 1.4 * dt, -1.54, 1.54);
  const forward = input.throttle - input.brake;
  const right = input.right - input.left;
  const up = input.up - input.down;
  const step = (input.fast ? 144 : 48) * dt / Math.max(1, Math.hypot(forward, right, up));
  const sin = Math.sin(view.heading), cos = Math.cos(view.heading);
  view.x += (forward * sin + right * cos) * step;
  view.s += (forward * cos - right * sin) * step;
  view.y = Math.max(view.y + up * step, height(view.s, view.x) + 1, waterLevel(view.s, view.x) + 1);
}
