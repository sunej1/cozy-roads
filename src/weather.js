import { rainPhase } from './rain-phase.js';
import * as THREE from 'three/webgpu';
import { Break, cameraPosition, color, dot, float, Fn, getViewPosition, If, instanceIndex, int, Loop, mix, positionWorld,
  renderGroup, smoothstep, storage, texture, texture3D, uniform, varying, vec2, vec3, vec4, vertexIndex } from 'three/tsl';
import { randomFor } from './route.js';

// Skip the blocker query and BRDF outside the dipped beam. Three still
// applies its usual cone and distance attenuation inside these bounds.
// Register only this pair of lights. Other spot lights keep Three's shader.
class Headlight extends THREE.SpotLight {}
Headlight.registerNode(class extends THREE.SpotLightNode {
  // Our beam is evaluated from the world-space offset, without a map.
  // Three otherwise tests projected depth and substitutes an unmasked
  // spotlight on a miss. Far from the origin, rounding can put entire
  // tree crowns beyond the far plane on alternate frames.
  getLightCoord() { return vec3(0.5); }

  setupDirect(builder) {
    const { lightingModel, reflectedLight, traceReflection } = builder.context;
    const m = builder.material;
    if (!traceReflection || !m.isMeshStandardNodeMaterial || m.userData.vehicle ||
        m.userData.snow || lightingModel.clearcoat) return super.setupDirect(builder);
    const inside = this.light.beamBounds();
    // The sun redirects the direct accumulators later in shader setup.
    // Capture the lamp targets before building the conditional body.
    const terms = { ...reflectedLight };
    // Anchor both accumulators in the enclosing shader scope. Otherwise
    // TSL can emit their zero initializers again after the conditional.
    terms.directDiffuse.addAssign(vec3(0));
    terms.directSpecular.addAssign(vec3(0));
    If(inside, () => {
      const data = super.setupDirect(builder);
      lightingModel.direct({ ...data, lightNode: this, reflectedLight: terms }, builder);
    });
  }
});

const SIZE = 32;
const CELL = 32;
const SPAN = SIZE * CELL;
// Keep the entire march inside the linearly filtered, snapped terrain grid.
const FOG_RANGE = SPAN / 2 - CELL * 2;
const MOTION_FOG_STEPS = 14;

// Both the road and illuminated fog parcels use the same finite segment to the lamp.
// Only a tracing pass provides a scene query. The ordinary renderer keeps its beam profile.
const visibleBeam = Fn(([beam, origin, offset], { context }) =>
  context.traceBeam?.(beam, origin, offset) ?? beam, 'float');

// Share complete fog intervals across nearby camera rays. Leave the last
// interval at the actual surface depth so thin foreground objects cannot
// pull fog or light across their silhouettes.
export function mistColumns(weather, volume, viewToWorld, inverseProjection, projection) {
  const width = 224, height = 144, area = width * height, steps = MOTION_FOG_STEPS;
  const field = new THREE.StorageBufferAttribute(area * steps, 2);
  const write = storage(field, 'vec2', area * steps);
  const read = storage(field, 'vec2', area * steps).toReadOnly();
  const origin = viewToWorld.mul(vec4(0, 0, 0, 1)).xyz;
  // Cover the overscan in the distant terrain pass, including jitter.
  const spread = 1.16;
  const build = Fn(() => {
    const index = int(instanceIndex);
    const uv = vec2(index.mod(width), index.div(width)).add(0.5).div(vec2(width, height))
      .sub(0.5).mul(spread).add(0.5);
    const dir = viewToWorld.mul(vec4(getViewPosition(uv, float(0.5), inverseProjection), 0)).xyz.normalize().toVar();
    const t = float(1).toVar(), sum = float(0).toVar(), near = float(0).toVar();
    Loop(steps, ({ i }) => {
      const far = float(i).add(1).div(steps).pow2().mul(FOG_RANGE).toVar();
      const p = origin.add(dir.mul(near.add(far).mul(0.5))).toVar();
      const { spill, density } = weather.mistAt(p, volume);
      const passed = far.sub(near).mul(density).negate().exp().toVar();
      sum.addAssign(spill.mul(0.64).add(0.83).mul(t, passed.oneMinus()));
      t.mulAssign(passed);
      write.element(index.add(i.mul(area))).assign(vec2(t, sum));
      near.assign(far);
    });
  })().compute(area);

  // Reproject a direction, not a pixel coordinate. The terrain and main
  // cameras have the same eye but different fields of view. A mirror
  // with a different eye must march its own ray from the beginning.
  function start(dir, length, ambient, transmission, inscatter, near) {
    const first = int(0).toVar();
    const cam = viewToWorld.transpose().mul(vec4(dir, 0)).xyz;
    const q = projection.mul(vec4(cam, 0)).toVar();
    const p = q.xy.div(q.w.max(0.001)).mul(vec2(0.5, -0.5)).div(spread).add(0.5)
      .mul(vec2(width, height)).sub(0.5).toVar();
    const k = int(length.div(FOG_RANGE).sqrt().mul(steps)).min(int(steps)).toVar();
    If(cameraPosition.distance(origin).lessThan(0.001).and(k.greaterThan(0)).and(q.w.greaterThan(0))
        .and(p.greaterThanEqual(vec2(0)).all()).and(p.lessThan(vec2(width - 1, height - 1)).all()), () => {
      const index = k.sub(1).mul(area).add(int(p.y).mul(width), int(p.x)).toVar();
      const f = p.fract();
      const row = i => mix(read.element(index.add(i)), read.element(index.add(i + 1)), f.x);
      const value = mix(row(0), row(width), f.y).toVar();
      first.assign(k);
      near.assign(float(k).div(steps).pow2().mul(FOG_RANGE).min(length));
      transmission.assign(value.x);
      inscatter.assign(ambient.mul(value.y));
    });
    return first;
  }
  return { build, start };
}

export class Weather {
  constructor(scene) {
    this.fog = uniform(0);
    this.transmission = float(1).toVar('fogTransmission');
    this.rain = uniform(0);
    this.beam = uniform(0);
    this.clock = uniform(0).setGroup(renderGroup);
    this.right = uniform(new THREE.Vector3(1, 0, 0)).setGroup(renderGroup);
    this.up = uniform(new THREE.Vector3(0, 1, 0)).setGroup(renderGroup);
    this.aim = uniform(new THREE.Vector3(0, 0, -1)).setGroup(renderGroup);
    this.headlights = [-1, 1].map(side => {
      const light = new Headlight(0xffe6bd, 680, 70, 0.51, 0.5, 1.85);
      light.visible = false;
      scene.add(light, light.target);
      const origin = uniform(light.position).setGroup(renderGroup);
      light.beamBounds = () => {
        const offset = positionWorld.sub(origin).toVar();
        return offset.dot(offset).lessThan(light.distance * light.distance).and(this.lowBeam(offset, true));
      };
      light.colorNode = Fn((_, builder) => {
        // The point approximation sits behind parts of the grille. The
        // lens itself is shaded from its map, not by the lamp inside it.
        // Road materials integrate the projected lens areas explicitly.
        const { vehicle, pavement } = builder.material.userData;
        if (builder.context.traceBeam && (vehicle || pavement)) return float(0);
        const offset = positionWorld.sub(origin).toVar();
        // SpotLight attenuation is exactly zero outside its range.
        // Skip both the projected beam and the fog integral there.
        const projected = float(0).toVar();
        If(offset.dot(offset).lessThan(light.distance * light.distance), () => {
          projected.assign(visibleBeam(this.lowBeam(offset), origin, offset));
        });
        return projected;
      });
      return { light, origin, side };
    });
    this.origin = uniform(new THREE.Vector2());
    this.ground = new THREE.DataTexture(new Uint16Array(SIZE * SIZE * 2), SIZE, SIZE, THREE.RGFormat, THREE.HalfFloatType);
    this.ground.minFilter = this.ground.magFilter = THREE.LinearFilter;
    this.ground.needsUpdate = true;

    const random = randomFor(48102);
    this.seeds = Array.from({ length: 3200 }, () => [random() * 60, random() * 24, random() * 60, 0.42 + random() * 0.40]);
    const geometry = new THREE.BufferGeometry();
    this.drops = new THREE.BufferAttribute(new Float32Array(this.seeds.length * 6), 3).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', this.drops);
    const material = new THREE.LineBasicNodeMaterial({ color: '#c5d5e0', transparent: true, opacity: 0.45, depthWrite: false, fog: false });
    material.userData.rainStreak = true;
    // A shutter integrates each drop across a short path. Taper the exposure
    // at both ends and fade out subpixel streaks instead of drawing bright bars.
    const progress = varying(float(vertexIndex.bitAnd(1)));
    material.opacityNode = Fn((_, { context }) => {
      if (!context.traceRain) return float(0.45);
      const distance = positionWorld.distance(cameraPosition);
      const envelope = progress.mul(progress.oneMinus()).mul(4);
      return envelope.mul(0.46, smoothstep(0.45, 2.5, distance), smoothstep(9, 42, distance).oneMinus());
    })();
    material.colorNode = Fn((_, { context }) => {
      if (!context.traceRain) return color('#c5d5e0');
      const p = positionWorld.toVar();
      const toEye = cameraPosition.sub(p).normalize().toVar();
      const radiance = context.traceRain(p, toEye).toVar();
      If(this.beam.greaterThan(0), () => {
        for (const { origin } of this.headlights) {
          const offset = p.sub(origin).toVar();
          const lit = visibleBeam(this.lowBeam(offset), origin, offset);
          const forward = dot(offset.normalize(), toEye).clamp(-1, 1);
          const phase = rainPhase(forward);
          const glint = lit.mul(phase, 26).div(offset.dot(offset).add(1));
          radiance.addAssign(color('#ffe6bd').mul(glint));
        }
      });
      return radiance;
    })();
    this.shower = new THREE.LineSegments(geometry, material);
    this.shower.renderOrder = 1;
    this.shower.frustumCulled = false;
    this.shower.visible = false;
    scene.add(this.shower);
  }

  lowBeam(offset, boundsOnly = false) {
    // A dipped beam is wide on the road with a soft cutoff just above the lamp axis.
    const ahead = dot(offset, this.aim).toVar();
    const lateral = dot(offset, this.right).abs(), height = dot(offset, this.up);
    const depth = ahead.max(0.3);
    const spread = 0.49, radius = 0.11, bottom = -0.38, top = 0.025;
    if (boundsOnly) {
      // Compare before division, with a small margin at the soft edges.
      const pad = 0.001;
      return ahead.greaterThan(0).and(height.lessThan(depth.mul(top + pad)))
        .and(height.greaterThan(depth.mul(bottom - pad)))
        .and(lateral.lessThan(ahead.mul(spread + pad).add(radius + pad)));
    }
    const across = lateral.div(ahead.max(0).mul(spread).add(radius));
    const elevation = height.div(depth);
    return smoothstep(0, 0.25, ahead).mul(smoothstep(0.28, 1, across).oneMinus(),
      smoothstep(bottom, -0.13, elevation), smoothstep(-0.038, top, elevation).oneMinus());
  }

  fogSnapshot(volume) {
    if (!this.fog.value || !this.groundReady) return null;
    const { data, width, height, depth } = volume.image;
    return {
      x: this.origin.value.x, z: this.origin.value.y, cell: CELL, size: SIZE,
      ground: Float32Array.from(this.ground.image.data, THREE.DataUtils.fromHalfFloat),
      volume: { data, width, height, depth }, time: this.clock.value,
    };
  }

  mistAt(p, volume) {
    const terrain = texture(this.ground, p.xz.sub(this.origin).div(SPAN)).level(0).rg.toVar();
    const ground = terrain.r;
    const h = p.y.sub(ground.max(16)).max(0).toVar();
    // Advancing the elevation coordinate carries the billows down through successive contours.
    const parcel = vec3(p.x.mul(0.0024).add(p.z.mul(0.0011), this.clock.mul(0.0018)),
      h.mul(0.003).add(0.32), ground.add(this.clock.mul(2.1)).mul(0.007).add(p.z.mul(0.0009)));
    const bank = texture3D(volume, parcel).level(0).rg.toVar();
    const billow = bank.r.mul(0.6).add(bank.g.oneMinus().mul(0.65)).clamp(0, 1).toVar();
    const contour = ground.add(this.clock.mul(1.6), h.mul(0.28)).mul(0.28)
      .add(p.z.mul(0.055).sin().mul(1.4), billow.mul(2.7));
    const spill = smoothstep(-0.45, 0.9, contour.sin()).mul(smoothstep(0.12, 0.62, terrain.g),
      billow.mul(0.65).add(0.35)).toVar();
    const ceiling = billow.mul(36).add(32);
    const layer = smoothstep(ceiling, ceiling.add(20), h).oneMinus();
    const density = layer.mul(spill.mul(0.065).add(0.028));
    return { density, spill };
  }

  mist(base, airTint, volume) {
    return Fn((_, { context }) => {
      const result = vec4(base).toVar();
      const transmission = this.transmission;
      transmission.assign(1);
      if (context.clearAir) return result;
      If(this.fog.greaterThan(0), () => {
        const ray = positionWorld.sub(cameraPosition).toVar();
        const length = ray.length().min(FOG_RANGE).toVar();
        const dir = ray.normalize().toVar();
        const inscatter = vec3(0).toVar();
        const near = float(0).toVar();
        // Keep a broad multiple-scattering floor in the traced volume.
        // The first encounter with sky or scenery is resolved in traceAir.
        const fill = context.filmMist ? context.filmMist.mul(-0.73).add(1) : 1;
        const ambient = color('#c3d1df').mul(airTint).add(color('#303541')).mul(fill);
        // Keep intervals fixed along a sightline, clipping only the last one at the visible surface.
        const steps = context.traceMotion ? context.traceMotion.greaterThan(0).select(int(MOTION_FOG_STEPS), int(32)) : int(32);
        const first = int(0).toVar();
        // Only film mode integrates both headlight paths separately.
        // The remaining ambient term factors out of the column sum.
        if (context.mistColumns) {
          If(context.traceMotion.greaterThan(0).and(context.filmMist.greaterThan(0)), () => {
            first.assign(context.mistColumns.start(dir, length, ambient, transmission, inscatter, near));
          });
        }
        Loop({ start: first, end: steps, type: 'int' }, ({ i }) => {
          const far = float(i).add(1).div(float(steps)).pow(2).mul(FOG_RANGE).min(length).toVar();
          const p = cameraPosition.add(dir.mul(near.add(far).mul(0.5))).toVar();
          const { spill, density } = this.mistAt(p, volume);
          const passed = far.sub(near).mul(density).negate().exp().toVar();
          const lighting = ambient.mul(spill.mul(0.64).add(0.83)).toVar();
          // The traced Cinematic pass integrates both legs of the
          // headlight path separately after the depth buffer is complete.
          If(this.beam.greaterThan(context.filmMist ?? 0), () => {
            for (const { origin } of this.headlights) {
              const offset = p.sub(origin).toVar();
              const range2 = dot(offset, offset);
              const beam = this.lowBeam(offset).div(range2.mul(0.014).add(1));
              lighting.addAssign(color('#ffe6bd').mul(visibleBeam(beam, origin, offset), 0.97));
            }
          });
          inscatter.addAssign(lighting.mul(transmission, passed.oneMinus()));
          transmission.mulAssign(passed);
          near.assign(far);
          If(far.greaterThanEqual(length).or(transmission.lessThan(context.filmMist ? 0.000001 : 0.012)), () => { Break(); });
        });
        result.rgb.assign(result.rgb.mul(transmission).add(inscatter));
      });
      return result;
    })();
  }

  setHeadlights(on) {
    this.beam.value = Number(on);
    for (const { light } of this.headlights) light.visible = on;
  }

  set(fog, rain) {
    this.fog.value = Number(fog);
    this.rain.value = Number(rain);
    this.shower.visible = rain;
  }

  update(time, camera, model, height, traced = false) {
    this.clock.value = time;
    if (this.beam.value) {
      const { root, lampMount } = model;
      root.updateWorldMatrix(true, false);
      this.aim.value.set(0, 0, -1).transformDirection(root.matrixWorld);
      this.up.value.set(0, 1, 0).transformDirection(root.matrixWorld);
      this.right.value.set(1, 0, 0).transformDirection(root.matrixWorld);
      for (const { light, side } of this.headlights) {
        light.position.copy(traced ? model.lensCenter : lampMount);
        light.position.x *= side;
        light.position.applyMatrix4(root.matrixWorld);
        light.target.position.copy(light.position).addScaledVector(this.aim.value, 20).addScaledVector(this.up.value, -0.7);
      }
    }
    const eye = camera.position;
    if (this.fog.value) {
      const x = Math.floor(eye.x / CELL) * CELL - SPAN / 2;
      const z = Math.floor(eye.z / CELL) * CELL - SPAN / 2;
      if (x !== this.origin.value.x || z !== this.origin.value.y || !this.groundReady) {
        this.origin.value.set(x, z);
        const data = this.ground.image.data;
        for (let row = 0; row < SIZE; row++) {
          for (let col = 0; col < SIZE; col++) {
            const floor = height(-(z + (row + 0.5) * CELL), x + (col + 0.5) * CELL);
            const index = 2 * (row * SIZE + col);
            data[index] = THREE.DataUtils.toHalfFloat(floor);
            const dx = col ? floor - THREE.DataUtils.fromHalfFloat(data[index - 2]) : 0;
            const dz = row ? floor - THREE.DataUtils.fromHalfFloat(data[index - 2 * SIZE]) : 0;
            data[index + 1] = THREE.DataUtils.toHalfFloat(Math.hypot(dx, dz) / CELL);
          }
        }
        this.ground.needsUpdate = true;
        this.groundReady = true;
      }
    }
    if (!this.shower.visible) return;
    // Wrap in world space so the drops stay put when the driver moves or orbits.
    const wrap = THREE.MathUtils.euclideanModulo;
    const values = this.drops.array;
    this.shower.position.copy(eye);
    for (let i = 0; i < this.seeds.length; i++) {
      const [sx, sy, sz, streak] = this.seeds[i];
      const x = wrap(sx + time * 1.4 - eye.x, 60) - 30;
      const y = wrap(sy - time * 16 - eye.y, 24) - 9;
      const z = wrap(sz - time * 0.5 - eye.z, 60) - 30;
      const offset = i * 6;
      values[offset] = x;
      values[offset + 1] = y;
      values[offset + 2] = z;
      values[offset + 3] = x - streak * (1.4 / 16);
      values[offset + 4] = y + streak;
      values[offset + 5] = z + streak * (0.5 / 16);
    }
    this.drops.needsUpdate = true;
  }
}
