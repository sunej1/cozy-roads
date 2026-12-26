import * as THREE from 'three/webgpu';
import { Fn, Loop, attribute, cameraFar, cameraNear, cameraPosition, diffuseColor, dot, float, normalLocal, perspectiveDepthToViewZ, positionGeometry, positionLocal, positionView, positionWorld, reference, referenceAttribute, smoothstep, texture3D, uniform, uv, vec2, vec3 } from 'three/tsl';
import { CHUNK_LENGTH, clamp, LANE_CENTER, randomFor, ROAD_EDGE, smooth } from './route.js';
import { woodsDensity, woodsFloor, WOODS_OUTER_WIDTH } from './aspen-woods.js';
import { CROWN_SWAY, prevailingWind, woodsWind } from './forest.js';

// Powder uses MaterialX 3D Perlin noise at two frequencies. The seed
// translates all three axes together, so only a thin diagonal band of
// the gradient lattice is reachable. Cache gradients, not filtered noise.
// |p| <= 1 inside a plume. The high octave scales p by 2.2 * 2.7
// and the seed (0..53 + age/4) by 2.7. Including both lattice corners,
// z fits [-8,155] and x-z, y-z fit [-12,11] since |p.x-p.z| <= sqrt(2).
// Store eight cells per slab. Duplicate the ninth plane so trilinear
// filtering never mixes the different local origins of adjacent slabs.
export function powderGradients() {
  const data = new Uint16Array(32 * 32 * 21 * 9 * 4);
  const rot = (x, n) => (x << n) | (x >>> (32 - n));
  // MaterialX mx_hash_int(x,y,z) and mx_gradient_float.
  const base = 0xdeadbeef + 3 * 4 + 13;
  const plus = THREE.DataUtils.toHalfFloat(1), minus = THREE.DataUtils.toHalfFloat(-1);
  let i = 0;
  for (let layer = 0; layer < 21 * 9; layer++) {
    const center = Math.floor(layer / 9) * 8 - 4;
    const z = center - 4 + layer % 9;
    for (let y = center - 16; y < center + 16; y++) {
      for (let x = center - 16; x < center + 16; x++) {
        let a = base + x, b = base + y, c = base + z;
        c = (c ^ b) - rot(b, 14);
        a = (a ^ c) - rot(c, 11);
        b = (b ^ a) - rot(a, 25);
        c = (c ^ b) - rot(b, 16);
        a = (a ^ c) - rot(c, 4);
        b = (b ^ a) - rot(a, 14);
        const h = ((c ^ b) - rot(b, 24)) & 15;
        data[i + (h < 8 ? 0 : 1)] = h & 1 ? minus : plus;
        data[i + (h < 4 ? 1 : h === 12 || h === 14 ? 0 : 2)] = h & 2 ? minus : plus;
        // Each corner contributes dot(g, p - corner). Store its affine
        // coefficients so one trilinear lookup can interpolate all eight
        // before the dot product. Use a local origin for half precision.
        const u = h < 8 ? x : y;
        const v = h < 4 ? y : h === 12 || h === 14 ? x : z;
        const bias = (u - center) * (h & 1 ? 1 : -1) + (v - center) * (h & 2 ? 1 : -1);
        data[i + 3] = THREE.DataUtils.toHalfFloat(bias);
        i += 4;
      }
    }
  }
  const map = new THREE.Data3DTexture(data, 32, 32, 21 * 9);
  map.type = THREE.HalfFloatType;
  map.minFilter = map.magFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  return map;
}

export function powderNoise(gradients, point) {
  const cell = point.floor().toVar();
  const f = point.sub(cell).toVar();
  const w = f.mul(f, f, f.mul(f.mul(6).sub(15)).add(10)).toVar();
  const slab = cell.z.add(8).div(8).floor().toVar();
  const center = slab.mul(8).sub(4).toVar();
  const offset = float(16).sub(center);
  const coord = cell.add(w, vec3(offset, offset, slab.add(8)), 0.5).div(vec3(32, 32, 21 * 9));
  const plane = texture3D(gradients, coord).level(0).toVar();
  return dot(plane.xyz, point.sub(center)).add(plane.w).mul(0.982);
}

const PUFFS = 384;
const LITTER_RANGE = 38;
const BED_SIZE = 8;
const BED_RANGE = 22;
const DRIFTS_PER_SIDE = 16;
const BLADES_PER_DRIFT = 10;
const CROWN_SLOTS = 32;
const LITTER_BATCH = 568; // 172 road leaves, 60 five-leaf piles and 96 edge leaves.
const litterSlots = cell => cell.mesh.instanceMatrix.count - CROWN_SLOTS > LITTER_BATCH ? 2 : 1;
const wildLeafCount = breadth => Math.round(420 * breadth * breadth);
const GUST_WAVES = 4;
const AIR_SPEED = 8; // Matches the moving fronts in forest.js, in meters per second.
const CROWN_RANGE = 115;

// Curl changes how much of a blade the passing air catches. Keep it stable throughout a pass.
function leafFold(scale) {
  return Math.sin(scale * 29);
}

function scud(travel, slip) {
  return slip * (travel + 1.1 * Math.sin(travel * 0.78 + slip * 125));
}

const { x: windX, y: windZ } = prevailingWind;
const windAngle = Math.atan2(windZ, windX);
const pose = new THREE.Object3D();
const tint = new THREE.Color();
const up = new THREE.Vector3(0, 1, 0);
const normal = new THREE.Vector3();
const tiltAxis = new THREE.Vector3(1, 0, 0);
const leafRotation = new THREE.Quaternion(), leafTurn = new THREE.Quaternion();

function leafGeometry() {
  // Three rows in texture space follow the midrib. Their third coordinate lifts the rims in meters.
  const points = [
    [6, 6, 0.002],
    [4, 13, 0.010], [9, 9, 0.002], [11, 4, 0.006],
    [8, 19, 0.022], [14, 14, 0],     [20, 7, 0.012],
    [13, 22, 0.011], [18, 19, 0.004], [27, 16, 0.018],
    [17, 30, 0.024], [2, 2, 0], [7, 6, 0.002],
  ];
  const positions = [], uvs = [];
  const metersPerUnit = 0.0048 / Math.hypot(11, 24);
  for (const [x, y, curl] of points) {
    const dx = x - 2, dy = y - 2;
    positions.push((24 * dx - 11 * dy) * metersPerUnit, curl, (11 * dx + 24 * dy) * metersPerUnit - 0.075);
    uvs.push((x + 0.5) / 32, 1 - (y + 0.5) / 32);
  }
  const indices = [0, 1, 2, 0, 2, 3, 1, 4, 5, 1, 5, 2, 2, 5, 6, 2, 6, 3,
    4, 7, 8, 4, 8, 5, 5, 8, 9, 5, 9, 6, 7, 10, 8, 8, 10, 9, 11, 0, 12];
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

export class SeasonalGround {
  constructor(scene, world, height, leafMap = null) {
    this.scene = scene;
    this.world = world;
    this.height = height;
    this.cells = new Map();
    this.preparedLitter = new Map();
    this.geometry = leafGeometry();
    this.beds = new Map();
    this.returnBeds = new Map();
    this.bedEye = new THREE.Vector3();
    this.bedGeometry = this.geometry.clone();
    // At mid-distance the stem, raised rims and midrib preserve the blade silhouette.
    this.bedGeometry.setIndex([11, 1, 5, 11, 5, 3, 1, 4, 5, 3, 5, 6, 4, 10, 5, 5, 10, 9, 5, 9, 6]);
    this.bedGeometry.computeVertexNormals();
    this.distantCrowns = [];
    this.distantDrops = [];
    this.material = new THREE.MeshSSSNodeMaterial({ map: leafMap, alphaTest: 0.35, roughness: 0.91, side: THREE.DoubleSide });
    // A small warm component passes through backlit blades, using the same lights and shadows as the face.
    this.material.thicknessColorNode = diffuseColor.rgb.mul(vec3(0.14, 0.10, 0.055));
    this.flightMaterial = new THREE.MeshSSSNodeMaterial({ map: leafMap, alphaTest: 0.35, roughness: 0.91, side: THREE.DoubleSide });
    this.flightMaterial.thicknessColorNode = this.material.thicknessColorNode;
    this.leafTime = uniform(0);
    this.windTravel = uniform(0);
    this.material.positionNode = Fn(() => {
      const leafUp = referenceAttribute('userData.leafUp', 'vec3');
      const forward = referenceAttribute('userData.leafForward', 'vec3');
      const axis = leafUp.cross(forward).normalize().toVar();
      const grade = attribute('leafGrade', 'vec2');
      // Rotation about the local X axis only displaces the two perpendicular components.
      const offset = leafUp.mul(positionGeometry.y).add(forward.mul(positionGeometry.z.add(0.075)));
      const strength = dot(woodsWind.zw, vec2(windX, windZ));
      const slip = attribute('leafMobility', 'float');
      const phase = slip.mul(125);
      const beat = phase.add(this.windTravel.mul(0.78)).sin().mul(0.5).add(0.5).toVar();
      // A rigid turn about the stem keeps the blade and its curled edges the same size.
      const sine = strength.mul(slip, beat.mul(2.2)).negate().toVar();
      const cosine = sine.mul(sine).oneMinus().max(0).sqrt().toVar();
      const turn = v => v.mul(cosine).add(axis.cross(v).mul(sine), axis.mul(dot(axis, v), cosine.oneMinus()));
      // The wind integral holds its value between gusts. Each batch tracks how much
      // of that travel is already in its physical positions.
      const scudAt = t => t.add(t.mul(0.78).add(phase).sin().mul(1.1));
      const pending = scudAt(this.windTravel).sub(scudAt(reference('userData.windOrigin', 'float')));

      const drift = vec3(windX, grade.x, windZ).mul(pending, slip);
      // Ease from the old tangent onto the sampled terrain when a batch changes slope.
      const carry = this.leafTime.sub(reference('userData.windTime', 'float')).mul(-5).add(1).saturate().mul(grade.y);
      normalLocal.assign(turn(normalLocal));
      const hop = strength.mul(slip, beat.pow(4), 0.40);
      return positionLocal.add(turn(offset).sub(offset), drift, vec3(0, hop.add(carry), 0));
    })();
    this.wheels = [];
    this.random = randomFor(world.seed ^ 0x5630a9);
    this.particles = [];
    this.powderCarry = 0;
    // Back faces cover every ray through the density field, including a camera inside a billow.
    const geometry = new THREE.IcosahedronGeometry(0.55, 1);
    this.puffField = new THREE.InstancedBufferAttribute(new Float32Array(PUFFS * 3), 3);
    geometry.setAttribute('puffField', this.puffField);
    const material = new THREE.MeshBasicNodeMaterial({ side: THREE.BackSide, transparent: true,
      blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, fog: false });
    const field = attribute('puffField', 'vec3');
    let gradients;
    material.colorNode = Fn((_, builder) => {
      gradients ??= powderGradients();
      const ray = positionWorld.sub(cameraPosition).normalize().toVar();
      const local = positionGeometry.mul(2);
      const along = dot(local, ray);
      const closest = local.sub(ray.mul(along)).toVar();
      const halfChord = closest.dot(closest).oneMinus().max(0).sqrt();
      // Work in puff radii. Clip both ends of the ray against the camera and the first scene surface.
      const zPerRadius = positionView.z.negate().div(positionView.length()).mul(field.z).toVar();
      const centerZ = positionView.z.negate().sub(along.mul(zPerRadius));
      const surfaceZ = perspectiveDepthToViewZ(builder.context.powderDepth(), cameraNear, cameraFar).negate();
      const start = halfChord.negate().max(cameraNear.sub(centerZ).div(zPerRadius)).toVar();
      const end = halfChord.min(surfaceZ.sub(centerZ).div(zPerRadius));
      const step = end.sub(start).max(0).div(6).toVar();
      step.lessThanEqual(0).discard();
      const density = float(0).toVar();
      Loop(6, ({ i }) => {
        const p = closest.add(ray.mul(start.add(float(i).add(0.5).mul(step)))).toVar();
        const noiseAt = p.mul(2.2).add(field.y);
        const eddy = powderNoise(gradients, noiseAt).mul(0.48).add(powderNoise(gradients, noiseAt.mul(2.7)).mul(0.14));
        const envelope = p.dot(p).oneMinus().max(0);
        density.addAssign(smoothstep(0.04, 0.62, p.length().oneMinus().add(eddy)).mul(envelope));
      });
      return density.mul(step, field.x, 1.2);
    })();
    this.puffs = new THREE.InstancedMesh(geometry, material, PUFFS);
    this.puffs.count = 0;
    this.puffs.frustumCulled = false;
  }

  floor(x, z, center = this.world.centerX(-z)) {
    const lateral = x - center;
    if (Math.abs(lateral) < ROAD_EDGE)
      return this.world.roadHeight(-z, lateral) + 0.07;
    return this.height(-z, x, lateral) + 0.015;
  }

  groundSlip(i, x, z, center = this.world.centerX(-z)) {
    const verge = Math.abs(x - center) - ROAD_EDGE;
    const exposure = smooth(1, 11, verge);
    const rank = (i * 47 + 53) % 101;
    return rank < 66 - 43 * exposure ? 0 : (0.11 + rank * 0.003) * (0.43 + 0.57 * exposure);
  }

  litterMesh(count) {
    const geometry = this.geometry.clone();
    // Resting leaves move in the vertex shader. Upload these attributes
    // only on takeoff, landing or a wind adjustment via needsUpdate.
    const slip = new Float32Array(count);
    geometry.setAttribute('leafMobility', new THREE.InstancedBufferAttribute(slip, 1));
    const mesh = new THREE.InstancedMesh(geometry, this.material, count);
    mesh.matrixAutoUpdate = false; // Each leaf moves through its own instance matrix.
    // Let terrain and both grass layers write depth before the overlapping
    // leaf cutouts sample their atlas and filter the canopy shadows.
    mesh.renderOrder = 3;
    // Views of the existing matrix buffer leave room for previous-frame transforms in the velocity pass.
    mesh.userData.leafUp = new THREE.InterleavedBufferAttribute(mesh.instanceMatrix, 3, 4);
    mesh.userData.leafForward = new THREE.InterleavedBufferAttribute(mesh.instanceMatrix, 3, 8);
    geometry.setAttribute('leafGrade', new THREE.InstancedBufferAttribute(new Float32Array(count * 2), 2));
    mesh.userData.windOrigin = this.windTravel.value;
    mesh.userData.windTime = this.leafTime.value;
    return mesh;
  }

  // Initialize the motion fields on both kinds of litter so a gust or
  // passing tire can lift a whole drift without changing object shapes.
  plant(x, z, breadth, crownTint, seed, detached = false) {
    const random = randomFor(seed);
    const count = wildLeafCount(breadth);
    const mesh = this.litterMesh(count + CROWN_SLOTS);
    const leaves = [];
    const drift = windAngle + (random() - 0.5) * 0.8;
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
      const center = this.world.centerX(-pz);
      const y = this.floor(px, pz, center);
      if (this.world.belowWaterMargin(-pz, px, y, 0.03)) continue;
      const leaf = { x: px, y, z: pz, yaw: random() * 2 * Math.PI, scale: 0.65 + random() * 0.65,
        phase: random() * 2 * Math.PI, vx: 0, vy: 0, vz: 0, tilt: 0, spin: 0, airborne: false,
        sliding: false, wake: 0, wakeX: 0, wakeZ: 0, wakeCurl: 0 };
      this.settle(leaf, y, center);
      this.plantBlade(mesh, leaves.length, leaf, center);
      mesh.setColorAt(leaves.length, tint.copy(crownTint).multiplyScalar(0.67 + random() * 0.32));
      leaves.push(leaf);
    }
    mesh.count = leaves.length;
    mesh.receiveShadow = true;
    if (!detached) this.scene.add(mesh);
    return { mesh, leaves, x, z };
  }

  updateAspens(car, chunks, revision) {
    const cx = Math.floor(car.x / 8), cz = Math.floor(-car.s / 8);
    if (cx === this.cx && cz === this.cz && revision === this.revision) return;
    this.cx = cx; this.cz = cz; this.revision = revision;
    const keep = new Set();
    this.distantCrowns.length = 0;
    for (const [key, { broadleaves, id, band }] of chunks) {
      if (car.s < id * CHUNK_LENGTH - CROWN_RANGE || car.s > (id + 1) * CHUNK_LENGTH + CROWN_RANGE) continue;
      for (const [species, aspens] of broadleaves.entries()) {
        const m = aspens.instanceMatrix.array;
        for (let i = 0; i < aspens.count; i++) {
          const offset = i * 16, x = m[offset + 12], z = m[offset + 14];
          const range = Math.hypot(x - car.x, z + car.s);
          if (range > CROWN_RANGE) continue;
          if (range > LITTER_RANGE) {
            if (aspens.geometry.userData.crownCenters?.length)
              this.distantCrowns.push({ aspens, i, x, z, key, id, band, species });
            continue;
          }
          const tree = key + '/' + species + '/' + i;
          keep.add(tree);
          if (this.cells.has(tree)) continue;
          const ready = this.preparedLitter.get(tree);
          if (ready) this.preparedLitter.delete(tree);
          let cell;
          if (ready?.aspens === aspens) {
            cell = ready.cell;
            cell.mesh.userData.windOrigin = this.windTravel.value;
            cell.mesh.userData.windTime = this.leafTime.value;
            this.scene.add(cell.mesh);
          } else {
            if (ready) this.removeLitter(ready.cell);
            cell = this.plantTreeLitter({ aspens, i, x, z, id, band, species });
          }
          this.cells.set(tree, cell);
        }
      }
    }
    for (const [key, cell] of this.cells) {
      if (keep.has(key)) continue;
      this.removeLitter(cell);
      this.cells.delete(key);
    }
  }

  removeLitter({ mesh }) {
    mesh.removeFromParent();
    mesh.geometry.dispose();
    mesh.dispose();
  }

  plantTreeLitter({ aspens, i, x, z, id, band, species }, capacity) {
    const detached = capacity !== undefined;
    const m = aspens.instanceMatrix.array, offset = i * 16;
    const inWoods = woodsDensity(-z, this.world.aspenWoodsCenter?.(-z)) > 0.08;
    const lateral = x - this.world.centerX(-z);
    const woods = inWoods && Math.abs(lateral) < WOODS_OUTER_WIDTH;
    const breadth = Math.hypot(m[offset], m[offset + 1], m[offset + 2]) * (aspens.geometry.userData.crownRadius ?? 3.5) / 3.5;
    if (detached && !woods && wildLeafCount(breadth) > capacity) return;
    const crownTint = new THREE.Color();
    aspens.getColorAt(i, crownTint);
    const seed = this.world.seed ^ Math.imul(id + 17, 73856093) ^ Math.imul(band, 19349663) ^ Math.imul(i, 15731) ^ Math.imul(species, 73571);
    const cell = woods
      ? this.plantWoodsLitter(x, z, lateral, breadth, m[offset + 13], m[offset + 5], crownTint, seed, detached)
      : this.plant(x, z, breadth, crownTint, seed, detached);
    cell.active = new Set();
    cell.nextDrop = 0;
    if (cell.leaves.length && aspens.geometry.userData.crownCenters?.length) {
      cell.settledCount = cell.leaves.length;
      cell.breadth = breadth;
      cell.height = m[offset + 5];
      cell.crownTint ??= crownTint;
      const matrix = new THREE.Matrix4().fromArray(m, offset);
      cell.crowns = aspens.geometry.userData.crownCenters.map(p => p.clone().applyMatrix4(matrix));
    }
    return cell;
  }

  clearPreparedLitter() {
    for (const { cell } of this.preparedLitter.values()) this.removeLitter(cell);
    this.preparedLitter.clear();
  }

  // Generate roadside litter during shallow-water crossings without
  // joining the gust or tire simulation until the camera returns.
  // Activation still follows the original eight-metre grid and tree order.
  prepareLitter(x, s, carX) {
    let reserved = 0;
    for (const [key, { cell }] of this.preparedLitter) {
      if (Math.hypot(cell.x - x, cell.z + s) < LITTER_RANGE + BED_SIZE) {
        reserved += litterSlots(cell);
        continue;
      }
      this.removeLitter(cell);
      this.preparedLitter.delete(key);
    }
    // Reserve at most 48 woodland batches, preparing up to two per frame.
    // A large wild aspen uses two slots and scatters up to 32 m from
    // its trunk. Stay within the nearest loaded outcrop columns.
    let budget = Math.min(2, 48 - reserved);
    for (const crown of this.distantCrowns) {
      if (!budget) break;
      if ((crown.x - x) ** 2 + (crown.z + s) ** 2 > LITTER_RANGE ** 2) continue;
      const tree = crown.key + '/' + crown.species + '/' + crown.i;
      if (this.preparedLitter.has(tree)) continue;
      const slots = Math.abs(crown.x - carX) > CHUNK_LENGTH - 32 ? 1 : budget;
      const cell = this.plantTreeLitter(crown, slots * LITTER_BATCH);
      if (cell) {
        this.preparedLitter.set(tree, { aspens: crown.aspens, cell });
        budget -= litterSlots(cell);
      }
    }
  }

  plantWoodsLitter(x, z, lateral, breadth, base, height, crownTint, seed, detached = false) {
    const random = randomFor(seed), roadside = Math.abs(lateral) < 12;
    const roadCount = roadside ? 172 : 0;
    const pileCount = roadside ? 60 : 48;
    const edgeCount = roadside ? 96 : 0;
    const count = roadCount + pileCount * 5 + edgeCount;
    const mesh = this.litterMesh(count + CROWN_SLOTS);
    mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(x, base, z), 0);
    const leaves = [];
    for (let i = 0; i < roadCount + pileCount + edgeCount; i++) {
      // Append the verge drift so every original road and pile placement keeps its seed sequence.
      const verge = i >= roadCount + pileCount;
      const road = i < roadCount || verge;
      const z0 = z + (random() - random()) * 13;
      const edge = this.world.centerX(-z0);
      const offset = verge ? ROAD_EDGE + 0.14 - random() ** 1.7 * 1.14
        : road ? ROAD_EDGE * (1 - random() ** 1.65 * 1.26)
        : ROAD_EDGE + 0.45 + Math.abs(Math.abs(lateral) - ROAD_EDGE + (random() - random()) * 7 * breadth);
      const x0 = edge + Math.sign(lateral) * offset;
      const y0 = this.floor(x0, z0, edge);
      if (this.world.belowWaterMargin(-z0, x0, y0, 0.06)) continue;
      const slopeX = (y0 - this.floor(x0 + 0.12, z0, edge)) / 0.12;
      const slopeZ = (y0 - this.floor(x0, z0 + 0.12)) / 0.12;
      // Leaves in a small drift share a tangent plane and rest partly on top of one another.
      for (let layer = 0; layer < (road ? 1 : 5); layer++) {
        const dx = layer ? (random() - 0.5) * 0.30 : 0;
        const dz = layer ? (random() - 0.5) * 0.30 : 0;
        const leaf = { x: x0 + dx, y: y0 - dx * slopeX - dz * slopeZ + layer * 0.009,
          z: z0 + dz, slopeX, slopeZ, yaw: random() * 6.28, scale: 1.05 + random() * 0.79,
          tilt: layer * 0.085 * (random() - 0.4), phase: random() * 6.28,
          vx: 0, vy: 0, vz: 0, spin: 0, airborne: false,
          sliding: false, wake: 0, wakeX: 0, wakeZ: 0, wakeCurl: 0 };
        if (verge) leaf.scale *= 1.2;
        this.plantBlade(mesh, leaves.length, leaf, layer ? undefined : edge);
        mesh.setColorAt(leaves.length, tint.copy(crownTint).multiplyScalar(0.59 + random() * 0.37));
        leaves.push(leaf);
      }
    }
    mesh.count = leaves.length;
    mesh.receiveShadow = true;
    if (!detached) this.scene.add(mesh);
    return { x, z, mesh, leaves, base, height, breadth, crownTint: crownTint.clone(), settledCount: leaves.length };
  }

  plantBed(cx, cs, detached = false) {
    const random = randomFor(this.world.seed ^ Math.imul(cx + 1, 73856093) ^ Math.imul(cs + 1, 19349663));
    const center = this.world.aspenWoodsCenter((cs + 0.5) * BED_SIZE);
    const spacing = BED_SIZE / DRIFTS_PER_SIDE, drifts = DRIFTS_PER_SIDE ** 2;
    const rows = Array.from({ length: DRIFTS_PER_SIDE }, (_, i) => this.world.section(cs * BED_SIZE + (i + 0.5) * spacing));
    const blade = {}, color = new THREE.Color();
    let mesh = null, count = 0;
    for (let i = 0; i < drifts; i++) {
      // Visit a shuffled half-meter grid so a shorter instance prefix still covers the whole tile.
      const square = (i * 101) % drifts, row = rows[Math.floor(square / DRIFTS_PER_SIDE)];
      const x = cx * BED_SIZE + ((square % DRIFTS_PER_SIDE) + random()) * spacing;
      const s = row.s + (random() - 0.5) * spacing, road = this.world.centerX(s), offset = x - road;
      const shoulder = Math.abs(offset) - ROAD_EDGE;
      if (random() >= woodsFloor(s, center, offset) * smooth(0.02, 0.8, shoulder)
          || this.world.shoreDistance(row, offset) > -1) continue;
      const y = this.height(s, x, offset);
      if (this.world.belowWaterMargin(s, x, y, 0.07)) continue;
      blade.slopeX = (y - this.height(s, x + 0.15, x + 0.15 - road)) / 0.15;
      blade.slopeZ = (y - this.height(s - 0.15, x)) / 0.15;
      if (Math.hypot(blade.slopeX, blade.slopeZ) > 1.25) continue;
      if (!mesh) {
        mesh = this.litterMesh(drifts * BLADES_PER_DRIFT);
        mesh.userData.near = mesh.geometry;
        mesh.userData.far = this.bedGeometry.clone();
        mesh.userData.far.setAttribute('leafGrade', mesh.geometry.attributes.leafGrade);
        mesh.userData.far.setAttribute('leafMobility', mesh.geometry.attributes.leafMobility);
        mesh.receiveShadow = true;
        mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3((cx + 0.5) * BED_SIZE, y, -(cs + 0.5) * BED_SIZE), 0);
      }
      const warmth = random();
      color.setRGB(1.3 + warmth * 0.55, 0.22 + warmth * 0.78, 0.11 + warmth * 0.16);
      for (let layer = 0; layer < BLADES_PER_DRIFT; layer++) {
        const dx = (random() - 0.5) * 0.53, dz = (random() - 0.5) * 0.53;
        const center = this.world.centerX(s - dz);
        const lateral = x + dx - center;
        if (shoulder < 0.5 && Math.abs(lateral) < ROAD_EDGE) continue;
        blade.x = x + dx; blade.z = -s + dz;
        blade.y = this.height(-blade.z, blade.x, lateral) + 0.008 + layer * 0.003;
        blade.yaw = random() * 2 * Math.PI;
        blade.tilt = (random() - 0.45) * 0.32;
        blade.scale = 1.22 + random() * 0.85;
        this.plantBlade(mesh, count, blade, center);
        mesh.setColorAt(count++, tint.copy(color).multiplyScalar(0.49 + random() * 0.43));
      }
    }
    if (mesh) {
      mesh.boundingSphere.radius += 0.4; // The material can move a curled tip downwind beyond its resting bound.
      mesh.count = mesh.userData.fullCount = count;
      if (!detached) this.scene.add(mesh);
    }
    return mesh;
  }

  // A recovery moves the camera across the woods in a single frame.
  // Prepare one detached roadside tile per call in shallow water.
  // Stay inside the loaded terrain and rock patches even at
  // the lowest detail, where outcrops extend only one chunk away.
  prepareReturn(car, chunks) {
    const lane = this.world.centerX(car.s) + LANE_CENTER;
    const distance = Math.abs(car.x - lane);
    if (distance < BED_SIZE || distance > CHUNK_LENGTH / 2 ||
        this.height(car.s, car.x) > this.world.waterLevel(car.s, car.x) + 1.5) {
      if (this.preparedLitter.size) this.clearPreparedLitter();
      this.clearReturnBeds();
      return;
    }
    this.prepareLitter(lane, car.s, car.x);
    this.prepareReturnBed(car, chunks, lane);
  }

  continueReturn(car, chunks) {
    if (!this.returnBeds.size) return;
    this.prepareReturnBed(car, chunks, this.world.centerX(car.s) + LANE_CENTER);
  }

  prepareReturnBed(car, chunks, lane) {
    const reach = BED_RANGE + BED_SIZE;
    let next, nearest = reach;
    for (const [key, bed] of this.returnBeds) {
      if (Math.hypot(bed.x - lane, bed.s - car.s) < reach) continue;
      this.removeBed(bed.mesh);
      this.returnBeds.delete(key);
    }
    for (let cs = Math.floor((car.s - reach) / BED_SIZE); cs <= Math.floor((car.s + reach) / BED_SIZE); cs++) {
      const s = (cs + 0.5) * BED_SIZE;
      const chunk = chunks.get(Math.floor(s / CHUNK_LENGTH) + ':0');
      if (!chunk || !woodsDensity(s, this.world.aspenWoodsCenter(s))) continue;
      for (let cx = Math.floor((lane - reach) / BED_SIZE); cx <= Math.floor((lane + reach) / BED_SIZE); cx++) {
        const x = (cx + 0.5) * BED_SIZE, d = Math.hypot(x - lane, s - car.s);
        if (d >= nearest) continue;
        const key = cx + ':' + cs;
        if (this.beds.has(key) || this.returnBeds.has(key)) continue;
        nearest = d;
        next = { key, x, s, cx, cs, chunk };
      }
    }
    if (next) {
      const { key, cx, cs, x, s, chunk } = next;
      this.returnBeds.set(key, { x, s, chunk, mesh: this.plantBed(cx, cs, true) });
    }
  }

  // A return to the road may expose dozens of new litter meshes on one
  // frame. Let Three allocate their instance buffers and bindings a few
  // at a time, without drawing any leaves or activating their simulation.
  warmReturn() {
    if (!this.preparedLitter.size && !this.returnBeds.size) return;
    const staged = [];
    const stage = mesh => {
      if (!mesh || mesh.parent || !mesh.frustumCulled || mesh.userData.uploaded) return false;
      staged.push([mesh, mesh.count, mesh.geometry]);
      mesh.count = 0;
      mesh.frustumCulled = false;
      if (mesh.userData.far) mesh.geometry = mesh.userData.far;
      this.scene.add(mesh);
      return true;
    };
    for (const { mesh } of this.returnBeds.values()) {
      if (stage(mesh)) break;
    }
    let remaining = 2;
    for (const { cell } of this.preparedLitter.values()) {
      if (stage(cell.mesh) && !--remaining) break;
    }
    if (!staged.length) return;
    return rendered => {
      for (const [mesh, count, geometry] of staged) {
        mesh.removeFromParent();
        mesh.geometry = geometry;
        mesh.count = count;
        mesh.frustumCulled = true;
        if (rendered) mesh.userData.uploaded = true;
      }
    };
  }

  clearReturnBeds() {
    for (const { mesh } of this.returnBeds.values()) this.removeBed(mesh);
    this.returnBeds.clear();
  }

  removeBed(mesh) {
    if (!mesh) return;
    this.scene.remove(mesh);
    mesh.userData.near.dispose();
    mesh.userData.far.dispose();
    mesh.dispose();
  }

  updateBeds(eye, chunks, revision) {
    if (this.bedRevision === revision && this.bedEye.distanceTo(eye) < 0.7) return;
    this.bedEye.copy(eye);
    this.bedRevision = revision;
    const keep = new Set();
    for (let cs = Math.floor((-eye.z - BED_RANGE) / BED_SIZE); cs <= Math.floor((-eye.z + BED_RANGE) / BED_SIZE); cs++) {
      const s = (cs + 0.5) * BED_SIZE;
      if (!woodsDensity(s, this.world.aspenWoodsCenter(s)) || !chunks.has(Math.floor(s / CHUNK_LENGTH) + ':0')) continue;
      const road = this.world.centerX(s);
      for (let cx = Math.floor((eye.x - BED_RANGE) / BED_SIZE); cx <= Math.floor((eye.x + BED_RANGE) / BED_SIZE); cx++) {
        const x = (cx + 0.5) * BED_SIZE;
        if (Math.abs(x - road) > WOODS_OUTER_WIDTH + BED_SIZE || Math.hypot(x - eye.x, s + eye.z) >= BED_RANGE
            || Math.abs(eye.y - this.height(s, x)) > BED_RANGE + BED_SIZE) continue;
        const key = cx + ':' + cs;
        keep.add(key);
        if (!this.beds.has(key)) {
          const bed = this.returnBeds.get(key);
          if (bed && chunks.get(Math.floor(s / CHUNK_LENGTH) + ':0') === bed.chunk) {
            this.returnBeds.delete(key);
            if (bed.mesh) {
              bed.mesh.userData.windOrigin = this.windTravel.value;
              bed.mesh.userData.windTime = this.leafTime.value;
              this.scene.add(bed.mesh);
            }
            this.beds.set(key, bed.mesh);
          } else {
            this.beds.set(key, this.plantBed(cx, cs));
          }
        }
        const mesh = this.beds.get(key);
        if (mesh) {
          const distance = mesh.boundingSphere.center.distanceTo(eye);
          const fade = 1 - smooth(8, BED_RANGE, distance);
          mesh.geometry = distance < 10 ? mesh.userData.near : mesh.userData.far;
          mesh.count = Math.round(mesh.userData.fullCount * fade);
          mesh.visible = mesh.count > 0;
        }
      }
    }
    for (const [key, mesh] of this.beds) {
      if (keep.has(key)) continue;
      this.removeBed(mesh);
      this.beds.delete(key);
    }
  }

  woodsGust(car, dt) {
    const random = this.gustRandom ??= randomFor(this.world.seed ^ 0x9d17);
    if (!this.gust) {
      this.gustWait ??= 0.45 + random();
      this.gustWait -= dt;
      if (this.gustWait > 0 || dt <= 0) return 0;
      this.gust = { age: 0, duration: 6 + random() * 2, x: car.x, z: -car.s };
    }
    const g = this.gust;
    g.age += dt;
    const phase = g.age / g.duration;
    const strength = smooth(0, 0.28, phase) * (1 - smooth(0.62, 1, phase));
    this.windTravel.value += strength * dt * AIR_SPEED;
    // Each crown has its own release time within each wave of the same gust.
    const wave = (phase - 0.12) / 0.19;
    if (wave >= 0 && wave < GUST_WAVES) {
      const release = (x, z) => {
        const delay = (Math.sin(x * 2.43 + z * 0.91) * 971.3 % 1 + 1) % 1 * 0.72;
        return Math.floor(wave - delay) > Math.floor(wave - delay - dt / (g.duration * 0.19));
      };
      for (const cell of this.cells.values()) {
        if (!release(cell.x, cell.z)) continue;
        if (cell.crowns) this.shed(cell, strength, random);
        for (let j = 0; j < 2 && cell.leaves.length; j++) {
          const i = Math.floor(random() * (cell.settledCount ?? cell.leaves.length)), leaf = cell.leaves[i];
          if (leaf.airborne || !cell.mesh.geometry.attributes.leafMobility.getX(i)) continue;
          this.takeFlight(cell, i);
          leaf.vx = windX * strength * 2; leaf.vz = windZ * strength * 2;
          leaf.vy = (1.4 + random() * 2.2) * strength;
          leaf.spin = (random() - 0.5) * 12;
        }
      }
      for (const { aspens, i, x, z } of this.distantCrowns) {
        if (!release(x, z)) continue;
        aspens.getMatrixAt(i, pose.matrix);
        const crowns = aspens.geometry.userData.crownCenters;
        const at = crowns[Math.floor(random() * crowns.length)].clone().applyMatrix4(pose.matrix);
        const color = new THREE.Color();
        aspens.getColorAt(i, color);
        this.distantDrops.push({ x: at.x, y: at.y, z: at.z, vx: 0, vy: -0.4, vz: 0, color,
          phase: random() * 6.28, tilt: 0, yaw: random() * 6.28, spin: random() * 8 - 4,
          slopeX: 0, slopeZ: 0, scale: 1.25 + random() * 0.5 });
      }
    }
    woodsWind.value.set(g.x, g.z, windX * strength, windZ * strength);
    if (phase >= 1) {
      this.gust = null;
      this.gustWait = 2.5 + random() * 3;
    }
    return strength;
  }

  shed(cell, strength, random) {
    for (let j = 0; j < 2; j++) {
      const slot = cell.settledCount + cell.nextDrop;
      cell.nextDrop = (cell.nextDrop + 1) % CROWN_SLOTS;
      const leaf = { ...cell.leaves[Math.floor(random() * cell.settledCount)] };
      const spray = cell.crowns[Math.floor(random() * cell.crowns.length)];
      leaf.x = spray.x + windX * strength * CROWN_SWAY + (random() - 0.5) * cell.breadth;
      leaf.z = spray.z + windZ * strength * CROWN_SWAY + (random() - 0.5) * cell.breadth;
      leaf.y = spray.y + (random() - 0.5) * cell.height;
      const speed = (2.6 + random() * 1.6) * strength;
      leaf.vx = windX * speed; leaf.vz = windZ * speed;
      leaf.vy = -0.4 - random(); leaf.spin = 5 + random() * 6;
      cell.leaves[slot] = leaf;
      leaf.wake = leaf.wakeCurl = 0;
      this.takeFlight(cell, slot, true);
      this.place(cell.mesh, slot, leaf);
      cell.mesh.setColorAt(slot, cell.crownTint);
    }
    cell.mesh.instanceColor.needsUpdate = true;
    cell.mesh.count = cell.leaves.length;
  }

  takeFlight(cell, i, fromCrown = false) {
    const leaf = cell.leaves[i], field = cell.mesh.geometry.attributes.leafMobility;
    if (!fromCrown) {
      const slip = field.getX(i);
      const travel = scud(this.windTravel.value, slip) - scud(cell.mesh.userData.windOrigin, slip);
      const grade = cell.mesh.geometry.attributes.leafGrade;
      const fade = Math.max(0, 1 - (this.leafTime.value - cell.mesh.userData.windTime) * 5);
      const strength = woodsWind.value.z * windX + woodsWind.value.w * windZ;
      const beat = 0.5 + 0.5 * Math.sin(this.windTravel.value * 0.78 + slip * 125);
      leaf.x += travel * windX; leaf.z += travel * windZ;
      leaf.y = Math.max(this.floor(leaf.x, leaf.z), leaf.y + travel * grade.getX(i)
        + fade * grade.getY(i) + strength * slip * beat ** 4 * 0.40);
      leaf.tilt += Math.asin(-strength * slip * beat * 2.2);
    }
    cell.mesh.geometry.attributes.leafGrade.needsUpdate = true;
    field.setX(i, 0);
    field.needsUpdate = true;
    leaf.airborne = true;
    leaf.sliding = false;
    cell.active.add(i);
  }

  settle(leaf, y, center) {
    leaf.wakeCurl = 0;
    leaf.airborne = false;
    leaf.sliding = false;
    leaf.y = y;
    leaf.tilt = 0;
    leaf.slopeX = (y - this.floor(leaf.x + 0.12, leaf.z, center)) / 0.12;
    leaf.slopeZ = (y - this.floor(leaf.x, leaf.z + 0.12)) / 0.12;
  }

  plantBlade(mesh, i, leaf, center) {
    mesh.geometry.attributes.leafMobility.setX(i, this.groundSlip(i, leaf.x, leaf.z, center));
    this.place(mesh, i, leaf);
  }

  place(mesh, index, leaf) {
    pose.position.set(leaf.x, leaf.y, leaf.z);
    // Compose in local order without synchronizing Object3D's Euler
    // angles three times per leaf. Only the instance matrix is consumed.
    leafRotation.setFromUnitVectors(up, normal.set(leaf.slopeX, 1, leaf.slopeZ).normalize());
    leafRotation.multiply(leafTurn.setFromAxisAngle(up, leaf.yaw));
    leafRotation.multiply(leafTurn.setFromAxisAngle(tiltAxis, leaf.tilt));
    // Reuse the seed-derived scale so the fold stays consistent as each leaf tumbles and lands.
    const fold = leafFold(leaf.scale);
    pose.scale.set(leaf.scale * (0.93 - 0.11 * fold), leaf.scale * (1 + 0.42 * fold), leaf.scale);
    pose.matrix.compose(pose.position, leafRotation, pose.scale);
    mesh.setMatrixAt(index, pose.matrix);
    const grade = mesh.geometry.attributes.leafGrade;
    if (grade) grade.setXY(index, leaf.airborne ? 0 : clamp(-leaf.slopeX * windX - leaf.slopeZ * windZ, -1, 1), 0);
    // Include the curled tip and keep the bound valid after tires scatter leaves.
    const bounds = mesh.boundingSphere;
    bounds.radius = Math.max(bounds.radius, bounds.center.distanceTo(pose.position) + 0.85);
  }

  settleWind(mesh, leaves) {
    const distance = this.windTravel.value - mesh.userData.windOrigin;
    if (!(distance > 0)) return;
    const m = mesh.instanceMatrix.array;
    const count = leaves ? leaves.length : mesh.userData.fullCount;
    const grade = mesh.geometry.attributes.leafGrade;
    const fade = Math.max(0, 1 - (this.leafTime.value - mesh.userData.windTime) * 5);
    for (let i = 0; i < count; i++) {
      const k = i * 16, leaf = leaves?.[i];
      const slip = mesh.geometry.attributes.leafMobility.getX(i);
      if (!slip || leaf?.airborne) continue;
      const step = scud(this.windTravel.value, slip) - scud(mesh.userData.windOrigin, slip);
      const x = m[k + 12], z = m[k + 14];
      const px = x + windX * step, pz = z + windZ * step;
      const rise = this.floor(px, pz) - this.floor(x, z);
      const correction = grade.getX(i) * step + grade.getY(i) * fade - rise;
      grade.setXY(i, step > 0.001 ? clamp(rise / step, -1, 1) : grade.getX(i), correction);
      m[k + 12] = px; m[k + 13] += rise; m[k + 14] = pz;
      if (leaf) { leaf.x = px; leaf.z = pz; leaf.y += rise; }
    }
    grade.needsUpdate = true;
    mesh.userData.windTime = this.leafTime.value;
    mesh.boundingSphere.radius += distance * 0.58;
    mesh.userData.windOrigin = this.windTravel.value;
    mesh.instanceMatrix.needsUpdate = true;
  }

  leaves(root, tires, grounded, speed, dt) {
    this.leafTime.value += dt;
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
    // The trailing axle leaves a widening updraft behind the whole body, including the centerline.
    let wake;
    const direction = sweeps[0];
    if (direction && sweeps.length >= 2 && direction.gain > 4) {
      const { tx, tz, gain } = direction;
      const center = root.position;
      let rear = 0, halfWidth = 0;
      for (const end of this.wheels) {
        if (!end) continue;
        const x = end.x - center.x, z = end.z - center.z;
        rear = Math.min(rear, x * tx + z * tz);
        halfWidth = Math.max(halfWidth, Math.abs(x * tz - z * tx));
      }
      const length = direction.length + 0.7 + Math.min(3.1, gain * 0.14);
      const start = new THREE.Vector3(center.x + tx * (rear - length), direction.start.y, center.z + tz * (rear - length));
      wake = { start, tx, tz, length, width: halfWidth * 0.75, reach: halfWidth + 0.55, gain, side: 1 };
      sweeps.push(wake);
    }
    // Enclose the tire paths and wake, including the rounded ends of each sweep.
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const { start, tx, tz, length, reach } of sweeps) {
      const x = start.x + tx * length, z = start.z + tz * length;
      minX = Math.min(minX, Math.min(start.x, x) - reach);
      minZ = Math.min(minZ, Math.min(start.z, z) - reach);
      maxX = Math.max(maxX, Math.max(start.x, x) + reach);
      maxZ = Math.max(maxZ, Math.max(start.z, z) + reach);
    }
    // Spread terrain resampling across frames while the shader fills the interval.
    const threshold = this.gust ? 2 : 0;
    let oldestCell, oldestBed;
    for (const cell of this.cells.values()) {
      if (!oldestCell || cell.mesh.userData.windOrigin < oldestCell.mesh.userData.windOrigin) oldestCell = cell;
    }
    for (const mesh of this.beds.values()) {
      if (mesh && (!oldestBed || mesh.userData.windOrigin < oldestBed.userData.windOrigin)) oldestBed = mesh;
    }
    if (oldestBed && this.windTravel.value - oldestBed.userData.windOrigin > threshold) this.settleWind(oldestBed);
    if (oldestCell && this.windTravel.value - oldestCell.mesh.userData.windOrigin > threshold)
      this.settleWind(oldestCell.mesh, oldestCell.leaves);
    for (const cell of this.cells.values()) {
      const swept = sweeps.some(({ start, length, reach }) =>
        Math.hypot(cell.x - start.x, cell.z - start.z) <= cell.mesh.boundingSphere.radius + length + reach);
      if (!swept && !cell.active.size) continue;
      // Test contact at the shader-displaced positions without resampling the floor of the entire batch.
      const origin = cell.mesh.userData.windOrigin, travel = this.windTravel.value;
      const pending = travel - origin;
      // scud changes by at most slip * (1 + 1.1 * 0.78) per unit of travel.
      // groundSlip is at most 0.41, so even a full unit leaves a margin.
      const padding = Math.abs(pending) + 0.001;
      let changed = false;
      for (const i of swept ? cell.leaves.keys() : cell.active) {
        const leaf = cell.leaves[i];
        if (!leaf.airborne) {
          if (leaf.x < minX - padding || leaf.x > maxX + padding ||
              leaf.z < minZ - padding || leaf.z > maxZ + padding) continue;
          const slip = cell.mesh.geometry.attributes.leafMobility.getX(i);
          const drift = pending && slip ? scud(travel, slip) - scud(origin, slip) : 0;
          const x = leaf.x + drift * windX, z = leaf.z + drift * windZ;
          if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
          let best = 0, push, outward;
          for (const sweep of sweeps) {
            const { start, tx, tz, length, width, reach } = sweep;
            const rx = x - start.x, rz = z - start.z;
            if (Math.abs(rz) > length + reach || Math.abs(rx) > length + reach) continue;
            const projection = rx * tx + rz * tz;
            if (sweep === wake && (projection < 0 || projection > length)) continue;
            const along = clamp(projection, 0, length);
            const distance = Math.hypot(rx - along * tx, rz - along * tz);
            if (distance >= reach) continue;
            let impulse = distance < width ? 1 : 0.55 * (1 - (distance - width) / (reach - width));
            if (sweep === wake) {
              const catchWind = 0.5 + 0.5 * leafFold(leaf.scale);
              impulse *= (0.22 + 0.65 * catchWind) * Math.sin(Math.PI * projection / length);
            }
            if (impulse <= best) continue;
            if (Math.abs(start.y - (drift ? this.floor(x, z) : leaf.y)) > 0.9) continue;
            best = impulse; push = sweep;
            outward = Math.sign(rx * tz - rz * tx) || sweep.side;
          }
          if (!push) continue;
          const force = best * Math.max(2.5, push.gain);
          const catchWind = 0.5 + 0.5 * leafFold(leaf.scale);
          const side = outward * force * (0.19 + 0.10 * Math.sin(leaf.phase));
          leaf.vx = push.tx * force * 0.19 + push.tz * side;
          leaf.vz = push.tz * force * 0.19 - push.tx * side;
          leaf.vy = Math.min(3.1, force * (0.055 + 0.16 * catchWind));
          leaf.wake = Math.min(0.48, force * 0.024);
          leaf.wakeX = push.tx * force * 0.28; leaf.wakeZ = push.tz * force * 0.28;
          leaf.wakeCurl = outward * (0.4 + catchWind);
          leaf.spin = outward * Math.min(16, force * (0.55 + 0.44 * catchWind));
          this.takeFlight(cell, i);
        }
        if (wake) {
          const dx = leaf.x - wake.start.x, dz = leaf.z - wake.start.z;
          const along = dx * wake.tx + dz * wake.tz, across = dx * wake.tz - dz * wake.tx;
          if (along >= 0 && along <= wake.length && Math.abs(across) < wake.reach
              && Math.abs(leaf.y - wake.start.y) < 1.5) {
            const catchWind = 0.5 + 0.5 * leafFold(leaf.scale);
            // Strong pickup is concentrated in the two shear layers behind the rear wheels.
            const shear = Math.max(0, 1 - Math.abs(Math.abs(across) - wake.width) / wake.reach);
            const pulse = Math.sin(Math.PI * along / wake.length);
            const lift = Math.min(0.60, wake.gain * 0.042) * pulse * (0.22 + 0.78 * catchWind * shear);
            leaf.wake = Math.max(leaf.wake || 0, lift);
            leaf.sliding = false;
            leaf.wakeX = wake.tx * wake.gain * 0.28;
            leaf.wakeZ = wake.tz * wake.gain * 0.28;
            leaf.wakeCurl = (Math.sign(across) || Math.sign(Math.sin(leaf.phase))) * (0.4 + catchWind);
          }
        }
        // A thin tumbling blade presents more area to the air broadside than edge-on.
        const steps = Math.max(1, Math.ceil(dt * 60)), h = dt / steps;
        for (let j = 0; j < steps && leaf.airborne; j++) {
          this.advect(leaf, h);
          if (leaf.vy > 0) continue;
          const floor = this.floor(leaf.x, leaf.z);
          if (leaf.y <= floor) {
            if (!leaf.sliding && leaf.wakeCurl && leaf.vy < -1.25
                && Math.abs(Math.sin(leaf.tilt)) > 0.55 && Math.hypot(leaf.vx, leaf.vz) > 1.8) {
              leaf.y = floor;
              leaf.vy *= -0.22;
              leaf.spin *= 0.65;
              leaf.wakeCurl = 0;
              continue;
            }
            leaf.sliding = true;
            const slide = Math.exp(-4.5 * h);
            leaf.y = floor; leaf.vy = 0;
            leaf.vx *= slide; leaf.vz *= slide; leaf.spin *= slide;
            leaf.tilt = Math.atan2(Math.sin(leaf.tilt), Math.cos(leaf.tilt)) * slide;
            if (Math.hypot(leaf.vx, leaf.vz) < 0.22) {
              this.settle(leaf, floor);
              const field = cell.mesh.geometry.attributes.leafMobility, slip = this.groundSlip(i, leaf.x, leaf.z);
              const pending = scud(this.windTravel.value, slip) - scud(cell.mesh.userData.windOrigin, slip);
              leaf.x -= pending * windX; leaf.z -= pending * windZ;
              if (pending) leaf.y = this.floor(leaf.x, leaf.z);
              cell.mesh.geometry.attributes.leafGrade.needsUpdate = true;
              field.setX(i, slip); field.needsUpdate = true;
            }
          }
        }
        if (!leaf.airborne) cell.active.delete(i);
        this.place(cell.mesh, i, leaf);
        changed = true;
      }
      if (changed) cell.mesh.instanceMatrix.needsUpdate = true;
    }
    this.updateDistantDrops(dt);
  }

  advect(leaf, h) {
    const flutter = Math.sin(leaf.phase);
    const broadside = Math.abs(Math.cos(leaf.tilt));
    const drag = (2 + 2.6 * broadside) / leaf.scale;
    const follow = 1 - Math.exp(-drag * h);
    const wake = (leaf.wake || 0) / 0.6;
    const air = woodsWind.value;
    const cross = leaf.sliding ? 0 : 0.65 * flutter;
    // The outward flick rolls back as the wake decays, with mirrored paths on opposite sides.
    const curl = (leaf.wakeCurl || 0) * wake * (2 * wake - 0.60);
    const vx = leaf.sliding ? 0 : air.z * AIR_SPEED - windZ * cross + (leaf.wakeX || 0) * wake + (leaf.wakeZ || 0) * curl;
    const vz = leaf.sliding ? 0 : air.w * AIR_SPEED + windX * cross + (leaf.wakeZ || 0) * wake - (leaf.wakeX || 0) * curl;
    leaf.vx += (vx - leaf.vx) * follow;
    leaf.vz += (vz - leaf.vz) * follow;
    // A passing car sustains lift after the tire has left. Broadside leaves sink more slowly.
    const sink = 1.05 + (1 - broadside) * 1.5;
    leaf.vy += ((wake * 5.1 - sink) - leaf.vy) * follow;
    leaf.wake = Math.max(0, (leaf.wake || 0) - h);
    leaf.x += leaf.vx * h; leaf.z += leaf.vz * h; leaf.y += leaf.vy * h;
    leaf.phase += h * (4.1 + leaf.scale);
    if (leaf.wakeCurl) leaf.spin *= Math.exp(-h * (1.5 - wake));
    leaf.yaw += h * leaf.spin * 0.52;
    leaf.tilt += h * (leaf.spin * 0.46 + 3.3 * flutter);
  }

  // Sparse groves can leave no visible litter for hundreds of metres.
  // Keep one detached user of the pipeline until the season changes.
  warmLitter() {
    if (!this.litterPrimer) {
      const mesh = this.litterPrimer = this.litterMesh(1);
      mesh.setColorAt(0, new THREE.Color());
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      // A degenerate triangle exercises the real layout without shading
      // any pixels, even if a reflection camera sees the origin.
      mesh.geometry.setIndex([0, 0, 0]);
      mesh.onAfterRender = () => { mesh.userData.ready = true; };
    }
    if (this.litterPrimer.userData.ready) return null;
    this.scene.add(this.litterPrimer);
    return this.litterPrimer;
  }

  ensureFlightBatch(count) {
    if (!this.distantMesh || count > this.distantMesh.instanceMatrix.count) {
      if (this.distantMesh) {
        this.scene.remove(this.distantMesh);
        // Disposing the last user also evicts both the main and mirror
        // pipelines. Keep only the bounded batch used during preview.
        if (this.distantMesh !== this.flightPrimer) this.distantMesh.dispose();
      }
      this.distantMesh = new THREE.InstancedMesh(this.geometry, this.flightMaterial,
        2 ** Math.ceil(Math.log2(Math.max(64, count))));
      this.distantMesh.boundingSphere = new THREE.Sphere();
      this.distantMesh.frustumCulled = false;
      this.distantMesh.count = 0;
      this.scene.add(this.distantMesh);
    }
    return this.distantMesh;
  }

  // Submit the same instancing and colour attributes as the first falling
  // leaf, entirely behind the camera. The caller resets count after drawing.
  warmFlight(camera) {
    if (this.distantMesh || this.distantDrops.length) return null;
    // Each distant crown releases one leaf per wave. Reserve the first
    // gust up front so growth doesn't rebuild the warmed shader mid-drive.
    // Limit the reservation to 64 KiB of matrices. Live drops can still grow it.
    const batch = this.ensureFlightBatch(Math.min(1024, GUST_WAVES * this.distantCrowns.length));
    this.flightPrimer = batch;
    const behind = camera.getWorldDirection(new THREE.Vector3()).multiplyScalar(-20).add(camera.position);
    batch.setMatrixAt(0, new THREE.Matrix4().makeTranslation(behind.x, behind.y, behind.z));
    batch.setColorAt(0, new THREE.Color());
    batch.count = 1;
    return batch;
  }

  updateDistantDrops(dt) {
    const drops = this.distantDrops;
    if (!drops.length && !this.distantMesh) return;
    this.ensureFlightBatch(drops.length);
    let n = 0;
    for (const leaf of drops) {
      this.advect(leaf, dt);
      if (leaf.y <= this.floor(leaf.x, leaf.z)) continue;
      drops[n] = leaf;
      this.distantMesh.setColorAt(n, leaf.color);
      this.place(this.distantMesh, n++, leaf);
    }
    drops.length = this.distantMesh.count = n;
    if (n) this.distantMesh.instanceColor.needsUpdate = this.distantMesh.instanceMatrix.needsUpdate = true;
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

  updatePowder(dt) {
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
      pose.quaternion.identity();
      pose.scale.setScalar(puff.size + puff.age * puff.growth);
      pose.updateMatrix();
      this.puffs.setMatrixAt(n, pose.matrix);
      this.puffField.setXYZ(n++, 0.7 * (1 - t) ** 1.6, puff.seed + puff.age * 0.25, pose.scale.x * 0.5);
    }
    this.particles.length = this.puffs.count = n;
    this.puffField.needsUpdate = this.puffs.instanceMatrix.needsUpdate = n > 0;
  }

  clear() {
    this.gust = this.gustWait = this.gustRandom = null;
    woodsWind.value.setScalar(0);
    this.leafTime.value = 0;
    this.windTravel.value = 0;
    for (const cell of this.cells.values()) this.removeLitter(cell);
    this.cells.clear();
    this.clearPreparedLitter();
    if (this.litterPrimer) {
      this.litterPrimer.removeFromParent();
      this.litterPrimer.geometry.dispose();
      this.litterPrimer.dispose();
      this.litterPrimer = null;
    }
    if (this.flightPrimer && this.flightPrimer !== this.distantMesh) this.flightPrimer.dispose();
    this.flightPrimer = null;
    if (this.distantMesh) {
      this.scene.remove(this.distantMesh);
      this.distantMesh.dispose();
      this.distantMesh = null;
    }
    this.distantDrops.length = this.distantCrowns.length = 0;
    for (const mesh of this.beds.values()) this.removeBed(mesh);
    this.beds.clear();
    this.clearReturnBeds();
    this.bedRevision = undefined;
    this.cx = this.cz = undefined;
    this.wheels.length = this.particles.length = this.puffs.count = this.powderCarry = 0;
  }
}
