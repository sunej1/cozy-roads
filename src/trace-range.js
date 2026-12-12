import { smoothstep } from 'three/tsl';

// Receiver coverage follows the eye continuously across cache swaps.
// Keep the cubical bound as a safety margin at the atlas outer cells.
// The same factor removes the probe and adds its traced replacement.
export function traceCoverage(local, landscape) {
  const extent = local.abs();
  const edge = smoothstep(44, 62, extent.x.max(extent.y, extent.z)).oneMinus();
  if (!landscape.traceEye) return edge;
  const distance = local.add(landscape.traceCenter.sub(landscape.traceEye)).length();
  return edge.mul(smoothstep(14, 58, distance).oneMinus());
}
