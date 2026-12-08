import * as THREE from 'three/webgpu';
import { Break, cameraPosition, color, dot, float, Fn, If, Loop, positionWorld, smoothstep, texture, texture3D, uniform, vec3, vec4 } from 'three/tsl';
import { randomFor } from './route.js';

const SIZE = 32;
const CELL = 16;
const SPAN = SIZE * CELL;

export class Weather {
  constructor(scene) {
    this.fog = uniform(0);
    this.rain = uniform(0);
    this.beam = uniform(0);
    this.clock = uniform(0);
    this.right = uniform(new THREE.Vector3(1, 0, 0));
    this.up = uniform(new THREE.Vector3(0, 1, 0));
    this.aim = uniform(new THREE.Vector3(0, 0, -1));
    this.headlights = [-1, 1].map(side => {
      const light = new THREE.SpotLight(0xffe6bd, 680, 70, 0.51, 0.5, 1.85);
      light.visible = false;
      scene.add(light, light.target);
      const origin = uniform(light.position);
      light.colorNode = Fn(() => this.lowBeam(positionWorld.sub(origin)));
      return { light, origin, side };
    });
    this.origin = uniform(new THREE.Vector2());
    this.ground = new THREE.DataTexture(new Uint16Array(SIZE * SIZE), SIZE, SIZE, THREE.RedFormat, THREE.HalfFloatType);
    this.ground.minFilter = this.ground.magFilter = THREE.LinearFilter;
    this.ground.needsUpdate = true;

    const random = randomFor(48102);
    this.seeds = Array.from({ length: 1150 }, () => [random() * 60, random() * 24, random() * 60, 0.27 + random() * 0.28]);
    const geometry = new THREE.BufferGeometry();
    this.drops = new THREE.BufferAttribute(new Float32Array(this.seeds.length * 6), 3).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', this.drops);
    const material = new THREE.LineBasicNodeMaterial({ color: '#bcced9', transparent: true, opacity: 0.34, depthWrite: false, fog: false });
    this.shower = new THREE.LineSegments(geometry, material);
    this.shower.frustumCulled = false;
    this.shower.visible = false;
    scene.add(this.shower);
  }

  lowBeam(offset) {
    // A dipped beam is wide on the road with a soft cutoff just above the lamp axis.
    const ahead = dot(offset, this.aim).toVar();
    const width = ahead.max(0).mul(0.49).add(0.11);
    const across = dot(offset, this.right).abs().div(width);
    const elevation = dot(offset, this.up).div(ahead.max(0.3));
    return smoothstep(0, 0.25, ahead).mul(smoothstep(0.28, 1, across).oneMinus(),
      smoothstep(-0.38, -0.13, elevation), smoothstep(-0.038, 0.025, elevation).oneMinus());
  }

  mist(base, airTint, volume) {
    return Fn(() => {
      const result = vec4(base).toVar();
      If(this.fog.greaterThan(0), () => {
        const ray = positionWorld.sub(cameraPosition).toVar();
        const length = ray.length().min(220).toVar();
        const dir = ray.normalize().toVar();
        const transmission = float(1).toVar();
        const inscatter = vec3(0).toVar();
        const near = float(0).toVar();
        const ambient = color('#c3d1df').mul(airTint).add(color('#303541'));
        // Keep intervals fixed along a sightline, clipping only the last one at the visible surface.
        Loop(32, ({ i }) => {
          const far = float(i).add(1).div(32).pow(2).mul(220).min(length).toVar();
          const p = cameraPosition.add(dir.mul(near.add(far).mul(0.5))).toVar();
          const ground = texture(this.ground, p.xz.sub(this.origin).div(SPAN)).level(0).r;
          const h = p.y.sub(ground).max(0).toVar();
          const parcel = vec3(p.x.add(this.clock.mul(0.52)).mul(0.0027).add(0.36),
            h.mul(0.042).add(0.22), p.z.add(this.clock.mul(0.23)).mul(0.0036).add(0.21));
          const bank = texture3D(volume, parcel).level(0).rg.toVar();
          const wisps = texture3D(volume, parcel.mul(vec3(2.8, 0.81, 2.8)).add(vec3(0.67, 0.1, 0.41))).level(0).r;
          const density = bank.r.mul(wisps.mul(0.8).add(0.36), 0.085)
            .add(h.mul(-0.28).exp().mul(0.003));
          const passed = far.sub(near).mul(density).negate().exp().toVar();
          const lighting = ambient.mul(bank.g.mul(0.64).add(0.53)).toVar();
          If(this.beam.greaterThan(0), () => {
            for (const { origin } of this.headlights) {
              const offset = p.sub(origin).toVar();
              const range2 = dot(offset, offset);
              const beam = this.lowBeam(offset).div(range2.mul(0.014).add(1));
              lighting.addAssign(color('#ffe6bd').mul(beam, 0.97));
            }
          });
          inscatter.addAssign(lighting.mul(transmission, passed.oneMinus()));
          transmission.mulAssign(passed);
          near.assign(far);
          If(far.greaterThanEqual(length).or(transmission.lessThan(0.012)), () => { Break(); });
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

  update(time, camera, model, height) {
    this.clock.value = time;
    if (this.beam.value) {
      const { root, lampMount } = model;
      root.updateWorldMatrix(true, false);
      this.aim.value.set(0, 0, -1).transformDirection(root.matrixWorld);
      this.up.value.set(0, 1, 0).transformDirection(root.matrixWorld);
      this.right.value.set(1, 0, 0).transformDirection(root.matrixWorld);
      for (const { light, side } of this.headlights) {
        light.position.copy(lampMount);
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
        for (let row = 0; row < SIZE; row++) {
          for (let col = 0; col < SIZE; col++) {
            const floor = height(-(z + (row + 0.5) * CELL), x + (col + 0.5) * CELL);
            this.ground.image.data[row * SIZE + col] = THREE.DataUtils.toHalfFloat(floor);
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
