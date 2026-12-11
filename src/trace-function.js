import { Fn } from 'three/tsl';

// Three r187 caches named functions per backend. A trace captures texture bindings whose
// generated names belong to one shader, so share its definition only within that shader.
export function traceFunction(body, layout) {
  const definitions = new WeakMap();
  return Fn((args, builder) => {
    let definition = definitions.get(builder);
    if (!definition) {
      definition = Fn(body, layout);
      definitions.set(builder, definition);
    }
    return definition(...args);
  }, layout.return);
}
