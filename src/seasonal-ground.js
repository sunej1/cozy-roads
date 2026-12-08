import * as THREE from 'three/webgpu';
import { attribute, cameraViewMatrix, cameraWorldMatrix, color, dot, float, Fn, Loop, mix, mx_noise_float, normalLocal, positionGeometry, positionLocal, referenceAttribute, smoothstep, uniform, uv, vec2, vec3, vec4 } from 'three/tsl';
import { CHUNK_LENGTH, clamp, randomFor, ROAD_EDGE } from './route.js';

const PUFFS = 384;
const LITTER_RANGE = 38;
const pose = new THREE.Object3D();
const tint = new THREE.Color();
const up = new THREE.Vector3(0, 1, 0);
const normal = new THREE.Vector3();

function leafGeometry() {
  // Trace one blade in the same 768 × 512 aspen spray atlas used by the crown.
  const outline = [[186, 98], [190, 96], [195, 96], [199, 98], [203, 102], [207, 108],
    [205, 112], [200, 114], [197, 122], [193, 114], [188, 111], [184, 105]];
  const points = [...outline, [195, 105], [182, 94], [187, 98]];
  const positions = [], uvs = [], indices = [];
  for (const [i, [x, y]] of points.entries()) {
    positions.push((x - 195) * 0.0048, i === outline.length ? 0.008 : 0, (y - 105) * 0.0048);
    uvs.push((x + 0.5) / 768, 1 - (y + 0.5) / 512);
  }
  for (let i = 0; i < outline.length; i++) indices.push(i, outline.length, (i + 1) % outline.length);
  indices.push(0, 13, 14);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

export class SeasonalGround {
  constructor(scene, world, height, aspenMap = null) {
    this.scene = scene;
    this.world = world;
    this.height = height;
    this.cells = new Map();
    this.geometry = leafGeometry();
    this.material = new THREE.MeshStandardNodeMaterial({ map: aspenMap, roughness: 0.91, side: THREE.DoubleSide });
    this.leafTime = uniform(0);
    this.leafGust = uniform(0);
    this.material.positionNode = Fn(() => {
      const matrix = referenceAttribute('instanceMatrix', 'mat4');
      const root = matrix.element(3).xz;
      const blade = matrix.element(2).xyz;
      const lift = matrix.element(1).xyz;
      const front = dot(root, vec2(0.092, -0.059)).sub(this.leafTime.mul(0.88)).cos();
      const beat = dot(root, vec2(2.3, 1.7)).add(this.leafTime.mul(6)).sin().mul(0.5).add(0.5);
      const bend = smoothstep(0.15, 0.95, front).mul(0.32).add(this.leafGust.mul(0.72)).mul(beat).toVar();
      // A passing breeze lifts the free end while the stem rests on the ground.
      normalLocal.subAssign(blade.normalize().mul(bend, dot(lift.normalize(), normalLocal)));
      return positionLocal.add(lift.mul(positionGeometry.z.add(0.053), bend));
    })();
    this.wheels = [];
    this.random = randomFor(world.seed ^ 0x5630a9);
    this.particles = [];
    this.powderCarry = 0;
    const geometry = new THREE.PlaneGeometry(1, 1);
    this.puffField = new THREE.InstancedBufferAttribute(new Float32Array(PUFFS * 2), 2);
    geometry.setAttribute('puffField', this.puffField);
    // Discard invisible fragments before the cinematic pass writes normals and motion for the quad.
    const material = new THREE.MeshStandardNodeMaterial({ roughness: 1, transparent: true, depthWrite: false, alphaTest: 1 / 255 });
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

  plant(x, z, breadth, crownTint, seed) {
    const random = randomFor(seed);
    const count = Math.round(420 * breadth * breadth);
    const mesh = new THREE.InstancedMesh(this.geometry, this.material, count);
    const leaves = [];
    const drift = Math.atan2(-0.54, 0.84) + (random() - 0.5) * 0.8;
    const windX = Math.cos(drift), windZ = Math.sin(drift);
    const curl = (random() - 0.5) * 0.7;
    mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(x, this.floor(x, z), z), 0);
    for (let i = 0; i < count; i++) {
      // Overlapping crown scatter feathers into a narrow, curving downwind tail.
      const carry = random() ** 5 * (6 + 10 * breadth);
      const along = (random() - random()) * 4.3 * breadth + carry;
      const across = (random() - random()) * (2.8 * breadth + 0.22 * carry)
        + curl * Math.sin(along / (3 * breadth)) * breadth;
      const px = x + windX * along - windZ * across;
      const pz = z + windZ * along + windX * across;
      const y = this.floor(px, pz);
      if (y < this.world.waterLevel(-pz, px) + 0.03) continue;
      const leaf = { x: px, y, z: pz, yaw: random() * 2 * Math.PI, scale: 0.65 + random() * 0.65,
        phase: random() * 2 * Math.PI, vx: 0, vy: 0, vz: 0, tilt: 0, spin: 0, airborne: false };
      this.settle(leaf, y);
      this.place(mesh, leaves.length, leaf);
      mesh.setColorAt(leaves.length, tint.copy(crownTint).multiplyScalar(0.67 + random() * 0.32));
      leaves.push(leaf);
    }
    mesh.count = leaves.length;
    mesh.receiveShadow = true;
    this.scene.add(mesh);
    return { mesh, leaves, x, z };
  }

  updateAspens(car, chunks, revision) {
    const cx = Math.floor(car.x / 8), cz = Math.floor(-car.s / 8);
    if (cx === this.cx && cz === this.cz && revision === this.revision) return;
    this.cx = cx; this.cz = cz; this.revision = revision;
    const keep = new Set();
    const crownTint = new THREE.Color();
    for (const [key, { aspens, id, band }] of chunks) {
      if (car.s < id * CHUNK_LENGTH - LITTER_RANGE || car.s > (id + 1) * CHUNK_LENGTH + LITTER_RANGE) continue;
      const m = aspens.instanceMatrix.array;
      for (let i = 0; i < aspens.count; i++) {
        const offset = i * 16, x = m[offset + 12], z = m[offset + 14];
        if (Math.hypot(x - car.x, z + car.s) > LITTER_RANGE) continue;
        const tree = key + '/' + i;
        keep.add(tree);
        if (this.cells.has(tree)) continue;
        const breadth = Math.hypot(m[offset], m[offset + 1], m[offset + 2]);
        aspens.getColorAt(i, crownTint);
        const seed = this.world.seed ^ Math.imul(id + 17, 73856093) ^ Math.imul(band, 19349663) ^ Math.imul(i, 15731);
        this.cells.set(tree, this.plant(x, z, breadth, crownTint, seed));
      }
    }
    for (const [key, cell] of this.cells) {
      if (keep.has(key)) continue;
      this.scene.remove(cell.mesh);
      cell.mesh.dispose();
      this.cells.delete(key);
    }
  }

  settle(leaf, y) {
    leaf.airborne = false;
    leaf.y = y;
    leaf.tilt = 0;
    leaf.slopeX = (y - this.floor(leaf.x + 0.12, leaf.z)) / 0.12;
    leaf.slopeZ = (y - this.floor(leaf.x, leaf.z + 0.12)) / 0.12;
  }

  place(mesh, index, leaf) {
    pose.position.set(leaf.x, leaf.y, leaf.z);
    pose.quaternion.setFromUnitVectors(up, normal.set(leaf.slopeX, 1, leaf.slopeZ).normalize());
    pose.rotateY(leaf.yaw);
    pose.rotateX(leaf.tilt);
    pose.scale.setScalar(leaf.scale);
    pose.updateMatrix();
    mesh.setMatrixAt(index, pose.matrix);
    // Include the curled tip and keep the bound valid after tires scatter leaves.
    const bounds = mesh.boundingSphere;
    bounds.radius = Math.max(bounds.radius, bounds.center.distanceTo(pose.position) + 0.25);
  }

  leaves(root, tires, grounded, speed, dt, gust = 0) {
    this.leafTime.value += dt;
    this.leafGust.value = clamp(gust, 0, 1);
    root.updateWorldMatrix(true, false);
    const sweeps = [];
    for (const [i, tire] of tires.entries()) {
      const end = tire.pivot.position.clone().applyMatrix4(root.matrixWorld), start = this.wheels[i];
      this.wheels[i] = grounded ? end : undefined;
      if (!grounded || !start || speed < 0.2 || dt <= 0) continue;
      const dx = end.x - start.x, dz = end.z - start.z, length = Math.hypot(dx, dz);
      if (length < 0.002 || length > 7) continue;
      const gain = Math.min(speed, length / dt, 32);
      const width = tire.halfWidth;
      sweeps.push({ start, tx: dx / length, tz: dz / length, length, width, gain,
        reach: width + Math.min(1.35, gain ** 2 * 0.0024), side: Math.sign(tire.pivot.position.x) || 1 });
    }
    for (const cell of this.cells.values()) {
      if (!cell.flying && !sweeps.some(({ start, length, reach }) =>
        Math.hypot(cell.x - start.x, cell.z - start.z) <= cell.mesh.boundingSphere.radius + length + reach)) continue;
      cell.flying = false;
      let changed = false;
      for (const [i, leaf] of cell.leaves.entries()) {
        if (!leaf.airborne) {
          let best = 0, push, outward;
          for (const sweep of sweeps) {
            const { start, tx, tz, length, width, reach } = sweep;
            const rx = leaf.x - start.x, rz = leaf.z - start.z;
            const along = clamp(rx * tx + rz * tz, 0, length);
            const distance = Math.hypot(rx - along * tx, rz - along * tz);
            if (distance >= reach || Math.abs(start.y - leaf.y) > 0.9) continue;
            const impulse = distance < width ? 1 : 0.55 * (1 - (distance - width) / (reach - width));
            if (impulse <= best) continue;
            best = impulse; push = sweep;
            outward = Math.sign(rx * tz - rz * tx) || sweep.side;
          }
          if (!push) continue;
          const force = best * push.gain;
          const side = outward * force * (0.18 + 0.1 * Math.sin(leaf.phase));
          leaf.vx = push.tx * force * 0.21 + push.tz * side;
          leaf.vz = push.tz * force * 0.21 - push.tx * side;
          leaf.vy = Math.min(3.6, force * (0.13 + 0.07 * Math.cos(leaf.phase)));
          leaf.spin = outward * force * (0.7 + 0.25 * Math.sin(leaf.phase));
          leaf.airborne = true;
        }
        // A thin tumbling blade presents more area to the air broadside than edge-on.
        const steps = Math.max(1, Math.ceil(dt * 60)), h = dt / steps;
        for (let j = 0; j < steps && leaf.airborne; j++) {
          const drag = (0.9 + 2.1 * Math.abs(Math.cos(leaf.tilt))) / leaf.scale;
          const damp = Math.exp(-drag * h);
          leaf.vx = damp * (leaf.vx + Math.sin(leaf.phase) * 0.9 * h);
          leaf.vz = damp * (leaf.vz + Math.cos(leaf.phase) * 0.65 * h);
          leaf.vy -= (9.81 + drag * leaf.vy * Math.abs(leaf.vy)) * h;
          leaf.x += leaf.vx * h; leaf.z += leaf.vz * h; leaf.y += leaf.vy * h;
          leaf.phase += 8 * h; leaf.yaw += h * leaf.spin;
          leaf.tilt += h * (leaf.spin * 0.48 + 4.2 * Math.sin(leaf.phase));
          const floor = this.floor(leaf.x, leaf.z);
          if (leaf.y <= floor && leaf.vy <= 0) {
            const slide = Math.exp(-7 * h);
            leaf.y = floor; leaf.vy = 0;
            leaf.vx *= slide; leaf.vz *= slide; leaf.spin *= slide;
            leaf.tilt *= slide;
            if (Math.hypot(leaf.vx, leaf.vz) < 0.22) this.settle(leaf, floor);
          }
        }
        cell.flying ||= leaf.airborne;
        this.place(cell.mesh, i, leaf);
        changed = true;
      }
      if (changed) cell.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  powder(point, tx, tz, displaced, side, speed) {
    if (speed < 1) return;
    // Fast tires sweep more snow per second. Group it into larger billows to stay within the pool.
    this.powderCarry += displaced * speed / (5200 * (1 + speed / 8));
    while (this.powderCarry >= 1) {
      this.powderCarry--;
      if (this.particles.length >= PUFFS) { this.powderCarry = 0; break; }
      const out = (Math.sign(side) || 1) * speed * (0.045 + this.random() * 0.13);
      const back = speed * (0.05 + this.random() * 0.22);
      this.particles.push({ x: point.x, y: point.y + 0.035, z: point.z,
        vx: -tx * back - tz * out, vz: -tz * back + tx * out,
        vy: 0.55 + speed * (0.035 + this.random() * 0.12), age: 0,
        life: 0.85 + this.random() * 0.95, size: 0.24 + this.random() * 0.42 + speed * 0.04,
        growth: 0.55 + speed * (0.018 + this.random() * 0.045), seed: this.random() * 53 });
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
