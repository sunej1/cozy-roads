import * as THREE from 'three/webgpu';
import { attribute, cameraViewMatrix, cameraWorldMatrix, color, float, Fn, Loop, mix, mx_noise_float, smoothstep, uv, vec3, vec4 } from 'three/tsl';
import { clamp, randomFor, ROAD_EDGE } from './route.js';

const CELL = 8, RADIUS = 3, LEAVES = 64, PUFFS = 384;
const autumnColors = ['#c16d20', '#e0a231', '#a84322', '#b38036', '#823f2a'];
const pose = new THREE.Object3D();
const tint = new THREE.Color();

function leafGeometry() {
  const geometry = new THREE.BufferGeometry();
  // Fold the blade along its midrib; the pointed tip and stem stay visible edge-on.
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([
    0,0,-0.10, -0.048,0.007,-0.045, -0.054,0.015,0.018, -0.029,0.017,0.065,
    0,0.026,0.107, 0.033,0.009,0.059, 0.054,0.012,0.012, 0.047,0.005,-0.049,
    0,0.024,0, -0.004,0,-0.135, 0.003,0,-0.098,
  ], 3));
  geometry.setIndex([0,1,8,1,2,8,2,3,8,3,4,8,4,5,8,5,6,8,6,7,8,7,0,8,0,9,10]);
  geometry.computeVertexNormals();
  return geometry;
}

export class SeasonalGround {
  constructor(scene, world, height) {
    this.scene = scene;
    this.world = world;
    this.height = height;
    this.cells = new Map();
    this.geometry = leafGeometry();
    this.material = new THREE.MeshStandardNodeMaterial({ roughness: 0.83, side: THREE.DoubleSide });
    this.wheels = [];
    this.random = randomFor(world.seed ^ 0x5630a9);
    this.particles = [];
    this.powderCarry = 0;
    const geometry = new THREE.PlaneGeometry(1, 1);
    this.puffField = new THREE.InstancedBufferAttribute(new Float32Array(PUFFS * 2), 2);
    geometry.setAttribute('puffField', this.puffField);
    const material = new THREE.MeshStandardNodeMaterial({ roughness: 1, transparent: true, depthWrite: false });
    material.normalNode = cameraViewMatrix.mul(vec4(0, 1, 0, 0)).xyz;
    const field = attribute('puffField', 'vec2');
    // Integrate through each billow's chord. World-aligned noise holds its shape when the camera orbits.
    const column = Fn(() => {
      const p = uv().mul(2).sub(1).toVar();
      const halfChord = p.dot(p).oneMinus().max(0).sqrt().toVar();
      const thickness = float(0).toVar();
      Loop(6, ({ i }) => {
        const z = float(i).add(0.5).div(3).sub(1).mul(halfChord);
        const local = vec3(p, z).toVar();
        const sample = cameraWorldMatrix.mul(vec4(local, 0)).xyz.mul(2.2).add(field.y);
        const eddy = mx_noise_float(sample).mul(0.48).add(mx_noise_float(sample.mul(2.7)).mul(0.14));
        thickness.addAssign(smoothstep(0.04, 0.62, local.length().oneMinus().add(eddy)));
      });
      return thickness.mul(halfChord, 1 / 6);
    })();
    material.opacityNode = column.mul(field.x, -2.04).exp().oneMinus();
    material.colorNode = mix(color('#e7f1fb'), color('#b2c9df'), column.mul(0.75));
    this.puffs = new THREE.InstancedMesh(geometry, material, PUFFS);
    this.puffs.count = 0;
    this.puffs.frustumCulled = false;
    this.puffs.receiveShadow = true;
    this.puffs.renderOrder = 1;
    scene.add(this.puffs);
  }

  floor(x, z) {
    const lateral = x - this.world.centerX(-z);
    if (Math.abs(lateral) < ROAD_EDGE)
      return this.world.roadHeight(-z, lateral) + 0.07;
    return this.height(-z, x) + 0.015;
  }

  plant(cx, cz) {
    const mesh = new THREE.InstancedMesh(this.geometry, this.material, LEAVES);
    const leaves = [];
    const random = randomFor(this.world.seed ^ Math.imul(cx, 73856093) ^ Math.imul(cz, 19349663));
    const patches = Array.from({ length: 8 }, () => [(cx + random()) * CELL, (cz + random()) * CELL]);
    for (let i = 0; i < LEAVES; i++) {
      const center = patches[i % patches.length];
      const x = center[0] + (random() - 0.5) * 2.5, z = center[1] + (random() - 0.5) * 2.5;
      const row = this.world.section(-z), verge = Math.abs(x - row.x) - ROAD_EDGE;
      const density = (verge < -1.2 ? 0.36 : 0.87) * (0.35 + 0.65 * row.trees);
      if (random() > density) continue;
      const y = this.floor(x, z);
      if (y < this.world.waterLevel(-z, x) + 0.06 || y > 335) continue;
      const leaf = { x, y, z, yaw: random() * 6.28, scale: 0.78 + random() * 0.8,
        vx: 0, vy: 0, vz: 0, tilt: 0, spin: 0, airborne: false };
      this.place(mesh, leaves.length, leaf);
      mesh.setColorAt(leaves.length, tint.set(autumnColors[Math.floor(random() * autumnColors.length)]));
      leaves.push(leaf);
    }
    mesh.count = leaves.length;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    return { mesh, leaves, cx, cz };
  }

  place(mesh, index, leaf) {
    pose.position.set(leaf.x, leaf.y, leaf.z);
    pose.rotation.set(leaf.tilt, leaf.yaw, 0.28 * leaf.tilt, 'YXZ');
    pose.scale.setScalar(leaf.scale);
    pose.updateMatrix();
    mesh.setMatrixAt(index, pose.matrix);
  }

  leaves(root, tires, grounded, speed, dt) {
    const cx = Math.floor(root.position.x / CELL), cz = Math.floor(root.position.z / CELL);
    if (this.cx !== cx || this.cz !== cz) {
      for (const [key, cell] of this.cells) {
        if (Math.abs(cell.cx - cx) <= RADIUS && Math.abs(cell.cz - cz) <= RADIUS) continue;
        this.scene.remove(cell.mesh);
        cell.mesh.dispose();
        this.cells.delete(key);
      }
      for (let j = cz - RADIUS; j <= cz + RADIUS; j++) for (let i = cx - RADIUS; i <= cx + RADIUS; i++) {
        const key = i + ',' + j;
        if (!this.cells.has(key)) this.cells.set(key, this.plant(i, j));
      }
      this.cx = cx;
      this.cz = cz;
    }
    root.updateWorldMatrix(true, false);
    const sweeps = [];
    for (const [i, tire] of tires.entries()) {
      const end = tire.pivot.position.clone().applyMatrix4(root.matrixWorld), start = this.wheels[i];
      this.wheels[i] = grounded ? end : undefined;
      if (!grounded || !start || speed < 0.3) continue;
      const dx = end.x - start.x, dz = end.z - start.z, length = Math.hypot(dx, dz);
      if (length > 0.002 && length < 7) sweeps.push({ start, dx, dz, length });
    }
    for (const cell of this.cells.values()) {
      if (!cell.flying && (Math.abs(cell.cx - cx) > 1 || Math.abs(cell.cz - cz) > 1)) continue;
      cell.flying = false;
      for (const [i, leaf] of cell.leaves.entries()) {
        if (!leaf.airborne) {
          for (const { start, dx, dz, length } of sweeps) {
            const rx = leaf.x - start.x, rz = leaf.z - start.z;
            const t = clamp((rx * dx + rz * dz) / (length * length), 0, 1);
            if (Math.hypot(rx - t * dx, rz - t * dz) > 0.47) continue;
            const gain = Math.min(speed, 23);
            const side = (Math.sign(rx * dz - rz * dx) || 1) * gain * (0.10 + this.random() * 0.08);
            leaf.vx = (dx * gain * 0.14 + dz * side) / length;
            leaf.vz = (dz * gain * 0.14 - dx * side) / length;
            leaf.vy = 0.4 + gain * (0.07 + this.random() * 0.09);
            leaf.spin = (this.random() - 0.5) * 18;
            leaf.airborne = true;
            break;
          }
        }
        if (!leaf.airborne) continue;
        leaf.vy -= dt * 4.2;
        const drag = Math.exp(-1.35 * dt);
        leaf.vx *= drag; leaf.vz *= drag;
        leaf.x += (leaf.vx + 0.37 * Math.sin(leaf.tilt)) * dt;
        leaf.z += leaf.vz * dt;
        leaf.y += leaf.vy * dt;
        leaf.yaw += dt * leaf.spin;
        leaf.tilt += dt * (3.7 + 0.55 * leaf.spin);
        const floor = this.floor(leaf.x, leaf.z);
        if (leaf.vy < 0 && leaf.y <= floor) {
          leaf.airborne = false; leaf.tilt = 0; leaf.y = floor;
        }
        cell.flying ||= leaf.airborne;
        this.place(cell.mesh, i, leaf);
        cell.mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  powder(point, tx, tz, displaced, side, speed) {
    if (speed < 1) return;
    this.powderCarry += displaced * Math.min(speed, 20) / 5200;
    while (this.powderCarry >= 1) {
      this.powderCarry--;
      if (this.particles.length >= PUFFS) { this.powderCarry = 0; break; }
      const energy = Math.min(speed, 22);
      const out = (Math.sign(side) || 1) * energy * (0.045 + this.random() * 0.13);
      const back = energy * (0.05 + this.random() * 0.22);
      this.particles.push({ x: point.x, y: point.y + 0.035, z: point.z,
        vx: -tx * back - tz * out, vz: -tz * back + tx * out,
        vy: 0.55 + energy * (0.035 + this.random() * 0.12), age: 0,
        life: 0.85 + this.random() * 0.95, size: 0.24 + this.random() * 0.42,
        growth: 0.55 + energy * (0.018 + this.random() * 0.045), seed: this.random() * 53 });
    }
  }

  updatePowder(camera, dt) {
    let n = 0;
    for (const puff of this.particles) {
      puff.age += dt;
      if (puff.age >= puff.life) continue;
      this.particles[n] = puff;
      const t = puff.age / puff.life;
      puff.x += puff.vx * dt; puff.z += puff.vz * dt;
      puff.y += puff.vy * dt;
      const drag = Math.exp(-1.75 * dt);
      puff.vx *= drag; puff.vz *= drag;
      puff.vy = puff.vy * drag - 1.2 * dt;
      pose.position.set(puff.x, puff.y, puff.z);
      pose.quaternion.copy(camera.quaternion);
      pose.scale.setScalar(puff.size + puff.age * puff.growth);
      pose.updateMatrix();
      this.puffs.setMatrixAt(n, pose.matrix);
      this.puffField.setXY(n++, 0.7 * (1 - t) ** 1.6, puff.seed + puff.age * 0.25);
    }
    this.particles.length = this.puffs.count = n;
    this.puffField.needsUpdate = this.puffs.instanceMatrix.needsUpdate = n > 0;
  }

  clear() {
    for (const { mesh } of this.cells.values()) {
      this.scene.remove(mesh);
      mesh.dispose();
    }
    this.cells.clear();
    this.cx = this.cz = undefined;
    this.wheels.length = this.particles.length = this.puffs.count = this.powderCarry = 0;
  }
}
