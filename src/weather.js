import * as THREE from 'three/webgpu';
import { cameraPosition, color, dot, float, Fn, If, Loop, mix, positionWorld, smoothstep, texture, uniform, vec2, vec4 } from 'three/tsl';
import { randomFor } from './route.js';

const SIZE = 32;
const CELL = 16;
const SPAN = SIZE * CELL;

export class Weather {
  constructor(scene) {
    this.fog = uniform(0);
    this.rain = uniform(0);
    this.beam = uniform(0);
    this.lamp = uniform(new THREE.Vector3());
    this.aim = uniform(new THREE.Vector3(0, 0, -1));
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

  mist(base, airTint) {
    return Fn(() => {
      const result = vec4(base).toVar();
      If(this.fog.greaterThan(0), () => {
        const ray = positionWorld.sub(cameraPosition).toVar();
        const length = ray.length().min(185).toVar();
        const dir = ray.normalize().toVar();
        const transmission = float(1).toVar();
        const beamLight = float(0).toVar();
        // Concentrate samples near the camera to resolve headlight beams and stop at the visible surface.
        Loop(8, ({ i }) => {
          const near = float(i).div(8).pow(2).mul(length);
          const far = float(i).add(1).div(8).pow(2).mul(length);
          const p = cameraPosition.add(dir.mul(near.add(far).mul(0.5))).toVar();
          const ground = texture(this.ground, p.xz.sub(this.origin).div(SPAN)).level(0).r;
          const bank = p.x.mul(0.029).add(p.z.mul(0.017)).sin().mul(0.26).add(0.74);
          const density = p.y.sub(ground).max(0).mul(-0.13).exp().mul(bank, 0.021).add(0.00065);
          const passed = far.sub(near).mul(density).negate().exp().toVar();
          const fromLamp = p.sub(this.lamp);
          const range = fromLamp.length().max(0.01);
          const cone = smoothstep(0.909, 0.985, dot(fromLamp.div(range), this.aim));
          beamLight.addAssign(transmission.mul(passed.oneMinus(), cone, smoothstep(0, 66, range).oneMinus(), this.beam));
          transmission.mulAssign(passed);
        });
        const mistColor = color('#b7c6ce').mul(airTint);
        result.rgb.assign(mix(mistColor, result.rgb, transmission).add(color('#ffdda8').mul(beamLight, 2.3)));
      });
      return result;
    })();
  }

  set(fog, rain) {
    this.fog.value = Number(fog);
    this.rain.value = Number(rain);
    this.shower.visible = rain;
  }

  update(time, camera, headlight, height) {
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
      this.lamp.value.copy(headlight.position);
      this.aim.value.subVectors(headlight.target.position, headlight.position).normalize();
      this.beam.value = Number(headlight.visible);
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
