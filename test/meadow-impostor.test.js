import assert from 'node:assert/strict';
import test from 'node:test';
import { Color, InstancedMesh, Matrix4, PerspectiveCamera, PlaneGeometry, Scene, Texture, Vector2, Vector3 } from 'three/webgpu';
import { float } from 'three/tsl';
import { Meadow, MEADOW_DETAIL_LAYER, meadowDraws, visibleMeadow } from '../src/meadow.js';
import { grassMaterial, bladeMaterial, bladeRange, flowerMaterial, meadowCenter, meadowRange } from '../src/forest.js';
import { wildflower } from '../src/wildflowers.js';
import { meadowImpostor } from '../src/meadow-impostor.js';
import { ROAD_EDGE } from '../src/route.js';
import { gravelWidth } from '../src/terrain.js';

test('packed meadow levels preserve every indexed blade attribute and the original bounds', async () => {
  const { readFileSync } = await import('node:fs');
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const bytes = readFileSync(new URL('../assets/meadow-leaves.glb', import.meta.url));
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '');
  const levels = ['Meadow', 'MeadowMid', 'MeadowFar'].map(name => scene.getObjectByName(name).geometry);
  const meadow = new Meadow(new Scene(), { seed: 42 }, () => 0, levels);
  assert.equal(meadow.leafLevels[0], levels[0]);
  for (const [level, source] of levels.entries()) {
    const packed = meadow.leafLevels[level];
    assert.deepEqual(packed.boundingSphere, source.boundingSphere);
    assert.deepEqual(packed.boundingBox, source.boundingBox);
    assert.equal(packed.index.count, source.index.count);
    assert.equal(packed.attributes.position.count, new Set(source.index.array).size);
    for (const [key, attribute] of Object.entries(source.attributes)) {
      const result = packed.attributes[key];
      assert.equal(result.normalized, attribute.normalized);
      assert.equal(result.itemSize, attribute.itemSize);
      for (let i = 0; i < source.index.count; i++) {
        for (let j = 0; j < attribute.itemSize; j++) {
          assert.equal(result.getComponent(packed.index.getX(i), j), attribute.getComponent(source.index.getX(i), j));
        }
      }
    }
  }
});

test('lake warmup retains a separate distant grass batch for the mirror', () => {
  const scene = new Scene();
  const proxy = meadowImpostor(new Texture(), { plantPressure: () => float(0) }, { coverAt: () => float(0) });
  const meadow = new Meadow(scene, { seed: 42 }, () => 0, [], undefined, undefined, proxy);
  meadow.showFlowers = false;
  const behind = new Vector3(0, -12, 200);
  const clear = meadow.warmReflection(behind, 3);
  const [near, far] = scene.children;
  assert.deepEqual(scene.children.map(m => m.material), [grassMaterial, proxy.material]);
  assert.equal(far.geometry, proxy.geometry);
  assert.equal(far.layers.mask, 1 << 3);
  assert.ok(far.instanceColor && far.receiveShadow && !far.frustumCulled);
  clear();
  assert.equal(scene.children.length, 0);
  const again = meadow.warmReflection(behind.set(20, -10, 210), 3);
  assert.equal(scene.children[0], near);
  assert.equal(scene.children[1], far);
  const matrix = new Matrix4();
  far.getMatrixAt(0, matrix);
  assert.deepEqual(new Vector3().setFromMatrixPosition(matrix), behind);
  again();
  assert.equal(scene.children.length, 0);
  proxy.geometry.dispose();
  proxy.material.dispose();
});

test('meadow warmup reuses grass behind the camera and adds flowers when the season changes', () => {
  const scene = new Scene(), camera = new PerspectiveCamera();
  camera.position.set(20, 10, -697);
  camera.lookAt(44, 9, -682);
  scene.add(camera);
  const blades = new PlaneGeometry();
  const proxy = meadowImpostor(new Texture(), { plantPressure: () => float(0) }, { coverAt: () => float(0) });
  const meadow = new Meadow(scene, { seed: 42 }, () => 0, [blades], camera.position, undefined, proxy);
  meadow.showFlowers = false;
  const clear = meadow.warmGrass(camera);
  const batches = scene.children.filter(m => m.isInstancedMesh);
  assert.deepEqual(batches.map(m => m.material), [grassMaterial, bladeMaterial, proxy.material]);
  assert.equal(batches[2].geometry, proxy.geometry);
  const forward = camera.getWorldDirection(new Vector3());
  let disposed = 0;
  for (const batch of batches) {
    const matrix = new Matrix4();
    batch.getMatrixAt(0, matrix);
    const delta = new Vector3().setFromMatrixPosition(matrix).sub(camera.position);
    assert.ok(delta.dot(forward) < -60);
    assert.equal(batch.layers.mask, 1 << MEADOW_DETAIL_LAYER);
    assert.ok(batch.instanceColor && batch.receiveShadow && !batch.castShadow && !batch.frustumCulled);
    batch.addEventListener('dispose', () => disposed++);
  }
  clear();
  assert.equal(disposed, 0);
  assert.deepEqual(scene.children, [camera]);
  const versions = batches.map(batch => batch.instanceMatrix.version);
  camera.position.x += 30;
  meadow.showFlowers = true;
  const again = meadow.warmGrass(camera);
  const flowers = scene.children.find(o => o.material === flowerMaterial);
  assert.ok(flowers && !flowers.instanceColor && !flowers.frustumCulled);
  assert.equal(flowers.layers.mask, 1 << MEADOW_DETAIL_LAYER);
  const flowerMatrix = new Matrix4();
  flowers.getMatrixAt(0, flowerMatrix);
  assert.ok(new Vector3().setFromMatrixPosition(flowerMatrix).sub(camera.position).dot(forward) < -60);
  for (const [i, batch] of batches.entries()) {
    assert.equal(batch.parent, scene);
    assert.ok(batch.instanceMatrix.version > versions[i]);
  }
  again();
  assert.equal(disposed, 0);
  assert.deepEqual(scene.children, [camera]);
  const repeat = meadow.warmGrass(camera);
  assert.equal(flowers.parent, scene);
  repeat();
  assert.equal(flowers.parent, null);
  blades.dispose();
});

test('shoreline preparation leaves individual blade batches untouched for the shared draw', () => {
  let water = 0;
  const world = { seed: 17, centerX: () => 0, turnoutWidth: () => 0, section: () => ({ x: 0 }), waterLevel: () => water };
  const levels = [new PlaneGeometry(), new PlaneGeometry(), new PlaneGeometry()];
  const meadow = new Meadow(new Scene(), world, () => 40, levels, new Vector3(34, 42, 0));
  const shore = { x: 34, s: 0 };
  meadow.update(shore, false, true);
  assert.equal(meadow.warmReturn(), undefined, 'dry terrain');
  water = 40;
  const groups = [...meadow.cells.values()].flatMap(cell => cell.blades ?? []);
  const state = group => [group.geometry.id, group.count, group.visible, group.frustumCulled, group.instanceMatrix.version];
  const before = groups.map(state);
  const hidden = groups.filter(group => !group.visible);
  assert.ok(hidden.length > 0);
  for (let pass = 0; pass < 2; pass++) {
    const restore = meadow.warmReturn();
    assert.deepEqual(groups.map(state), before);
    assert.ok(meadow.scene.children.every(mesh => mesh.material !== bladeMaterial || mesh.frustumCulled));
    restore?.();
    assert.deepEqual(groups.map(state), before);
  }
  meadow.update({ x: 2.2, s: 0 }, false, true);
  assert.equal(meadow.warmReturn(), undefined, 'back on the road');
  assert.ok(hidden.some(group => group.visible && group.count > 0));
  for (const geometry of levels) geometry.dispose();
});

test('streamed grass cards reuse bindings with fresh planting, bounds and colors', () => {
  const world = { seed: 17, centerX: () => 0, turnoutWidth: () => 0, section: () => ({ x: 0 }) };
  const make = () => new Meadow(new Scene(), world, (s, x) => 40 + 0.05 * x + 0.03 * s);
  const meadow = make();
  meadow.update({ x: 0, s: 0 }, false, true);
  const old = new Map();
  for (const [key, { mesh }] of meadow.cells) {
    old.set(mesh, key);
    mesh.userData.prepared = true;
    mesh.computeBoundingBox();
  }
  const next = { x: 16, s: 16 }, fresh = make();
  meadow.update(next, false);
  while (meadow.pending.length) meadow.update(next, false);
  fresh.update(next, false, true);
  let reused = 0;
  for (const [key, { mesh, planted }] of meadow.cells) {
    const ref = fresh.cells.get(key);
    assert.equal(planted, ref.planted);
    assert.equal(mesh.visible, ref.mesh.visible);
    // Hidden cells may retain a trimmed count from their last appearance.
    if (mesh.visible || old.get(mesh) !== key) assert.equal(mesh.count, ref.mesh.count);
    assert.deepEqual(mesh.boundingSphere, ref.mesh.boundingSphere);
    if (!old.has(mesh) || key === old.get(mesh)) continue;
    reused++;
    assert.equal(mesh.parent, meadow.scene);
    assert.equal(mesh.boundingBox, null);
    assert.ok(!mesh.userData.prepared);
    if (!planted) continue;
    for (const name of ['instanceMatrix', 'instanceColor']) {
      const attr = mesh[name], end = planted * attr.itemSize;
      assert.ok(attr.version > 0);
      assert.deepEqual(attr.array.subarray(0, end), ref.mesh[name].array.subarray(0, end));
    }
  }
  assert.ok(reused > 0 && reused <= 16);
  meadow.update(next, true, true);
  for (const { mesh } of meadow.cells.values()) {
    assert.ok(!old.has(mesh));
    assert.equal(mesh.instanceMatrix.count, 100);
  }
});

test('a distant shoreline stages the return lane without displacing visible plants', () => {
  let water = 0;
  const world = { seed: 17, centerX: () => 44, turnoutWidth: () => 0,
    section: () => ({ x: 44 }), waterLevel: () => water };
  const make = () => new Meadow(new Scene(), world, () => 40);
  const shore = { x: -72, s: 4300 }, road = { x: 46.2, s: 4304 };
  const dry = make(), meadow = make();
  dry.update(shore, false, true);
  water = 40;
  const visible = field => [...field.cells].filter(([, cell]) => cell.mesh.visible).map(([key]) => key).sort();
  for (let i = 0; i < 70; i++) {
    const before = meadow.cells.size;
    meadow.update(shore, false);
    assert.ok(meadow.cells.size - before <= 2);
  }
  assert.deepEqual(visible(meadow), visible(dry));
  assert.ok(meadow.cells.size > dry.cells.size && meadow.cells.size <= dry.cells.size + 25);
  const expected = make();
  expected.update(road, false, true);
  const ready = new Map();
  for (let x = 0; x <= 4; x++) for (let s = 268; s <= 271; s++) {
    const key = x + ',' + s;
    const cell = meadow.cells.get(key);
    assert.ok(cell && !cell.mesh.visible && cell.flowers.every(f => !f.visible));
    ready.set(key, cell);
  }
  meadow.update(road, false);
  for (const [key, cell] of ready) {
    assert.equal(meadow.cells.get(key), cell);
    const target = expected.cells.get(key);
    assert.equal(cell.mesh.visible, target.mesh.visible);
    assert.deepEqual(cell.mesh.instanceMatrix.array, target.mesh.instanceMatrix.array);
    assert.deepEqual(cell.flowers.map(f => f.instanceMatrix.array), target.flowers.map(f => f.instanceMatrix.array));
  }
  meadow.update({ x: 540, s: 4304 }, false, true);
  for (const cell of ready.values()) assert.equal(cell.mesh.parent, null);
});

test('return preparation leaves plants unchanged and spreads work over multiple frames', () => {
  const world = { seed: 17, centerX: () => 0, turnoutWidth: () => 0, section: () => ({ x: 0 }), waterLevel: () => 40 };
  const levels = [new PlaneGeometry(), new PlaneGeometry(), new PlaneGeometry()];
  const make = () => new Meadow(new Scene(), world, () => 40, levels, new Vector3(50, 42, 0));
  const meadow = make(), reference = make();
  const shore = { x: 50, s: 0 }, road = { x: 2.2, s: 0 };
  for (const field of [meadow, reference]) field.update(shore, false, true);
  const cells = [...meadow.cells.values()];
  const patches = cells.flatMap(cell => [cell.mesh, ...cell.flowers]);
  const state = mesh => [mesh.visible, mesh.frustumCulled, mesh.count, mesh.geometry.id];
  const original = patches.map(state);
  const prepared = new Set();
  let created = 0;
  for (let i = 0; i < 50; i++) {
    const missing = cells.filter(cell => !cell.blades);
    const restore = meadow.warmReturn();
    const added = missing.filter(cell => cell.blades);
    assert.ok(added.length <= 1);
    created += added.length;
    const staged = meadow.scene.children.filter(mesh =>
      (mesh.material === flowerMaterial || mesh.material === grassMaterial) && !mesh.frustumCulled);
    assert.ok(staged.length <= 5);
    if (i === 0) assert.equal(staged.length, 5);
    for (const mesh of staged) {
      if (patches.includes(mesh)) assert.equal(original[patches.indexOf(mesh)][0], false);
      else assert.equal(mesh.material, flowerMaterial);
      assert.ok(!prepared.has(mesh) && mesh.visible && mesh.count === 0);
      prepared.add(mesh);
    }
    restore?.();
    assert.ok(staged.every(mesh => !mesh.visible && mesh.frustumCulled));
    assert.deepEqual(patches.map(state), original);
    assert.ok(added.every(cell => cell.blades.every(mesh => !mesh.visible)));
  }
  assert.ok(created > 0);
  assert.ok([...prepared].some(mesh => mesh.material === grassMaterial));
  assert.ok([...prepared].some(mesh => mesh.material === flowerMaterial));
  for (const field of [meadow, reference]) field.update(road, false, true);
  for (const [key, cell] of reference.cells) {
    const actual = meadow.cells.get(key);
    const visible = c => [c.mesh, ...c.flowers, ...(c.blades ?? [])].filter(group => group.visible);
    const batches = visible(actual);
    assert.deepEqual(batches.map(state), visible(cell).map(state));
    for (const [i, mesh] of visible(cell).entries()) {
      assert.deepEqual(batches[i].instanceMatrix.array, mesh.instanceMatrix.array);
    }
  }
  // On recovery, partially visible flowers must use the warmed buffer,
  // even though the mirror still needs all the original transforms.
  const flower = patches.find(mesh => mesh.material === flowerMaterial && mesh.visible &&
    mesh.count > 1 && prepared.has(mesh));
  assert.ok(flower);
  let n = 0;
  const { copy } = visibleMeadow(flower, {
    intersectsObject: () => true, intersectsSphere: () => n++ === 0,
  }, 5);
  assert.ok(prepared.has(copy) && copy.visible);
  assert.equal(copy.layers.mask, 1 << 5);
  assert.equal(copy.count, 1);
  assert.ok(flower.count > copy.count);
  meadow.remove(cells.find(cell => cell.flowers.includes(flower)));
  assert.equal(copy.parent, null);
  for (const geometry of levels) geometry.dispose();
});

test('wind and track deformation stay inside the visible flower bounds at both detail levels', () => {
  const center = meadowCenter.value.clone(), range = meadowRange.value.clone();
  meadowCenter.value.set(0, 0);
  meadowRange.value.set(8, 16);
  try {
    for (const kind of ['lupine', 'arnica', 'everlasting']) {
      for (const far of [false, true]) {
        const shape = wildflower(kind, far);
        const batch = new InstancedMesh(shape, flowerMaterial, 1);
        const scene = new Scene();
        scene.add(batch);
        const p = shape.attributes.position;
        const point = new Vector3();
        for (const scale of [0.92 * 0.86 ** 2, 1.20 * 1.12]) {
          const gust = Math.hypot(1, 0.12) * 1.005 * 0.26 * scale;
          for (const [x, fade] of [[0, 1], [12, 0.5], [16, 0]]) {
            const transform = new Matrix4().makeRotationZ(0.045).multiply(new Matrix4().makeRotationX(-0.07));
            transform.scale(new Vector3(scale, scale, scale)).setPosition(x, 0, 0);
            batch.setMatrixAt(0, transform);
            let bound;
            visibleMeadow(batch, {
              intersectsObject: () => true,
              intersectsSphere: sphere => { bound = sphere.clone(); return true; },
            }, 5);
            assert.ok(bound.radius < 1.06);
            // With uniform planting scale the local distance is invariant to
            // rotation. Bound sideways pressure and wind in any direction.
            // Intermediate pressure and canopy shade interpolate these extremes.
            assert.ok(bound.containsPoint(new Vector3(x, 0, 0)));
            for (let i = 0; i < p.count; i++) {
              for (const pressure of [0, 1]) {
                point.fromBufferAttribute(p, i);
                const tip = Math.max(0, point.y) * pressure;
                point.y -= 0.97 * tip;
                point.multiplyScalar(fade).applyMatrix4(transform);
                const offset = tip * Math.hypot(0.22, 0.24) + gust * (1 - 0.78 * pressure);
                assert.ok(point.distanceTo(bound.center) + offset * fade <= bound.radius, kind);
              }
            }
          }
        }
        batch.dispose();
        shape.dispose();
      }
    }
  } finally {
    meadowCenter.value.copy(center);
    meadowRange.value.copy(range);
  }
});

test('planting sparse and empty cells leaves earlier flower transforms intact', () => {
  const world = { seed: 17, centerX: () => 0, turnoutWidth: () => 0, section: () => ({ x: 0 }) };
  const meadow = new Meadow(new Scene(), world, () => 30);
  const dense = meadow.plant(3, 2, false);
  const snapshot = cell => cell.flowers.map(mesh => mesh.instanceMatrix.array.slice());
  const expected = snapshot(dense);
  assert.ok(dense.flowers.some(mesh => mesh.count > 100));
  const sparse = meadow.plant(4, 2, false);
  const empty = meadow.plant(1, 2, false);
  assert.ok(sparse.flowers.length > 0 && sparse.flowers.length < dense.flowers.length);
  assert.equal(empty.flowers.length, 0);
  assert.deepEqual(snapshot(dense), expected);
  const replay = meadow.plant(3, 2, false);
  assert.deepEqual(snapshot(replay), expected);
  for (const cell of [dense, sparse, empty, replay]) meadow.remove(cell);
});

test('sloped planting leaves the growth axis vertical for cards and individual blades', () => {
  const world = { seed: 17, centerX: () => 0, turnoutWidth: () => 0, section: () => ({ x: 0 }) };
  const geometry = new PlaneGeometry();
  const meadow = new Meadow(new Scene(), world, (s, x) => 30 + 0.12 * x + 0.08 * s, [geometry]);
  const cell = meadow.plant(1, 2, false);
  cell.blades = meadow.leafGroups(cell);
  assert.ok(cell.blades.length > 0);
  for (const mesh of [cell.mesh, ...cell.blades]) {
    const m = mesh.instanceMatrix.array;
    for (let i = 0; i < mesh.count * 16; i += 16) {
      assert.ok(m[i + 1] || m[i + 9]);
      assert.ok(m[i + 4] === 0 && m[i + 5] > 0 && m[i + 6] === 0);
    }
  }
  meadow.remove(cell);
  geometry.dispose();
});

test('regrouping a trimmed patch keeps each planted transform paired with its tint', () => {
  const scene = new Scene();
  const shape = new PlaneGeometry();
  const meadow = new Meadow(scene, { seed: 42 }, () => 0, [shape]);
  const mesh = new InstancedMesh(shape, grassMaterial, 5);
  const roots = [[-3, 34], [-15, 34], [-4, 35], [-15, 36]];
  roots.forEach(([x, s], i) => {
    mesh.setMatrixAt(i, new Matrix4().makeRotationY(i * 0.3).setPosition(x, 2 + i, -s));
    mesh.setColorAt(i, new Color(i / 4, 0.5, 1 - i / 4));
  });
  mesh.count = 1;
  const blades = meadow.leafGroups({ mesh, planted: roots.length, cx: -1, cs: 2 });
  const expected = [[1], [0, 2], [3]];
  assert.equal(blades.length, expected.length);
  for (const [i, group] of blades.entries()) {
    assert.equal(group.count, expected[i].length);
    for (const [target, source] of expected[i].entries()) {
      assert.deepEqual(group.getMatrixAt(target, new Matrix4()), mesh.getMatrixAt(source, new Matrix4()));
      assert.deepEqual(group.getColorAt(target, new Color()), mesh.getColorAt(source, new Color()));
    }
  }
  meadow.remove({ mesh, flowers: [], blades });
  shape.dispose();
});

test('blade culling contains full gusts and pressed tips on a slope as tufts fade', () => {
  const geometry = new PlaneGeometry();
  const batch = new InstancedMesh(geometry, bladeMaterial, 1);
  batch.setColorAt(0, new Color());
  const scene = new Scene();
  scene.add(batch);
  const center = meadowCenter.value.clone(), range = bladeRange.value.clone();
  try {
    meadowCenter.value.set(0, 0);
    bladeRange.value.set(14, 29);
    const width = 1.72, slope = 0.65;
    for (const height of [0.2, 1, 2]) {
      for (const [x, fade] of [[0, 1], [21.5, 0.5], [29, 0]]) {
        const matrix = new Matrix4().makeScale(width, height, width).setPosition(x, 0, 0);
        matrix.elements[1] = slope;
        batch.setMatrixAt(0, matrix);
        let bound;
        visibleMeadow(batch, {
          intersectsObject: () => true,
          intersectsSphere: sphere => { bound = sphere.clone(); return true; },
        }, 5);
        assert.ok(bound.containsPoint(new Vector3(x, 0, 0)));
        // The mesh test checks the local extrema. Align the blade, track
        // bend and gust to put the tip as far outside the view as possible.
        for (const pressure of [0, 0.5, 1]) {
          const gust = 0.26 * 1.005 * height * (1 - 0.78 * pressure);
          const reach = 0.71 * width + 0.65 * Math.hypot(0.22, 0.24) * pressure + gust;
          const rise = 0.65 * height * (1 - 0.97 * pressure);
          for (const tilt of [-1, 1]) {
            const y = rise + tilt * 0.71 * slope - 0.12 * gust;
            assert.ok(bound.containsPoint(new Vector3(x + reach * fade, y * fade, 0)));
          }
        }
      }
    }
  } finally {
    meadowCenter.value.copy(center);
    bladeRange.value.copy(range);
    batch.dispose();
    geometry.dispose();
  }
});

test('shared flower draws preserve species, detail, and whole patches for mirrors', () => {
  const scene = new Scene(), draws = meadowDraws(scene, 5);
  const near = wildflower('lupine'), far = wildflower('lupine', true), other = wildflower('arnica');
  const patch = (geometry, ...roots) => {
    const mesh = new InstancedMesh(geometry, flowerMaterial, roots.length);
    roots.forEach((x, i) => mesh.setMatrixAt(i, new Matrix4().makeTranslation(x, 0, 0)));
    return mesh;
  };
  const a = patch(near, -1, 1), b = patch(near, 2), c = patch(other, 3), d = patch(far, 4);
  const view = { intersectsObject: () => true, intersectsSphere: sphere => sphere.center.x > 0 };
  const roots = mesh => Array.from({ length: mesh.count }, (_, i) => mesh.instanceMatrix.array[i * 16 + 12]);
  const center = meadowCenter.value.clone();
  try {
    meadowCenter.value.set(0, 0);
    for (const batch of [a, b, c, d]) assert.ok(draws.add(batch, view));
    draws.submit();
    const [close, arnica, distant] = scene.children;
    assert.deepEqual(scene.children.map(roots), [[1, 2], [3], [4]]);
    assert.equal(arnica.geometry, other);
    assert.equal(distant.geometry, far);
    assert.equal(close.geometry, near);
    for (const draw of scene.children) {
      assert.equal(draw.material, flowerMaterial);
      assert.equal(draw.instanceColor, null);
      assert.equal(draw.layers.mask, 1 << 5);
      assert.ok(draw.visible && draw.receiveShadow && !draw.frustumCulled);
    }
    assert.deepEqual(roots(a), [-1, 1]);
    assert.equal(a.layers.mask, 1);
    draws.end();
    b.geometry = far;
    draws.add(b, view);
    draws.add(d, view);
    draws.submit();
    assert.ok(!close.visible && !arnica.visible);
    assert.deepEqual(roots(distant), [2, 4]);
    const full = new InstancedMesh(far, flowerMaterial, distant.instanceMatrix.count);
    assert.equal(draws.add(full, view), false);
    assert.deepEqual(roots(distant), [2, 4]);
    full.dispose();
    draws.end();
  } finally {
    meadowCenter.value.copy(center);
    for (const mesh of [a, b, c, d, ...scene.children]) mesh.dispose();
    for (const geometry of [near, far, other]) geometry.dispose();
  }
});

test('driving groups only visible blades at each detail level and restores the next frame', () => {
  const scene = new Scene(), draws = meadowDraws(scene, 5);
  const near = new PlaneGeometry(), far = new PlaneGeometry();
  function square(g, roots) {
    const batch = new InstancedMesh(g, bladeMaterial, roots.length);
    for (const [i, x] of roots.entries()) {
      batch.setMatrixAt(i, new Matrix4().makeTranslation(x, 0, 0));
      batch.setColorAt(i, new Color(x + 5, i, 0));
    }
    return batch;
  }
  const a = square(near, [-2, 2, 3]), b = square(near, [4, 5]), c = square(far, [7]);
  const view = { intersectsObject: () => true, intersectsSphere: s => s.center.x > 0 };
  const center = meadowCenter.value.clone();
  try {
    meadowCenter.value.set(0, 0);
    for (const batch of [a, b, c]) assert.equal(draws.add(batch, view), true);
    draws.submit();
    assert.equal(scene.children.length, 2);
    const [first, second] = scene.children;
    assert.equal(first.geometry, near);
    assert.equal(second.geometry, far);
    assert.equal(second.count, 1);
    assert.equal(first.layers.mask, 1 << 5);
    assert.ok(first.visible && first.receiveShadow && !first.frustumCulled);
    const roots = mesh => Array.from({ length: mesh.count }, (_, i) => [
      mesh.instanceMatrix.array[16 * i + 12], mesh.instanceColor.getX(i),
    ]);
    assert.deepEqual(roots(first), [[2, 7], [3, 8], [4, 9], [5, 10]]);
    assert.deepEqual(roots(a), [[-2, 3], [2, 7], [3, 8]]);
    draws.end();
    assert.ok(scene.children.every(m => !m.visible && !m.count));
    first.instanceMatrix.clearUpdateRanges();
    first.instanceColor.clearUpdateRanges();
    const versions = () => [first.instanceMatrix.version, first.instanceColor.version];
    const initial = versions();
    // Shrinking and restoring the visible prefix leaves every slot intact.
    for (const batches of [[a], [a, b]]) {
      for (const batch of batches) draws.add(batch, view);
      draws.submit();
      assert.equal(first.count, batches.length * 2);
      assert.deepEqual(versions(), initial);
      draws.end();
    }
    // Another square can have the exact same local indices.
    const d = square(near, [6, 7]);
    draws.add(a, view);
    draws.add(d, view);
    draws.submit();
    assert.deepEqual(roots(first), [[2, 7], [3, 8], [6, 11], [7, 12]]);
    assert.deepEqual(first.instanceMatrix.updateRanges, [{ start: 32, count: 32 }]);
    assert.deepEqual(first.instanceColor.updateRanges, [{ start: 6, count: 6 }]);
    draws.end();
    // The previous upload may still be pending when the prefix changes.
    draws.add(b, view);
    draws.submit();
    assert.deepEqual(first.instanceMatrix.updateRanges, [{ start: 0, count: 64 }]);
    assert.deepEqual(first.instanceColor.updateRanges, [{ start: 0, count: 12 }]);
    draws.end();
    d.dispose();
    b.geometry = far;
    draws.add(b, view);
    const overflow = new InstancedMesh(far, bladeMaterial, second.instanceMatrix.count);
    assert.equal(draws.add(overflow, view), false);
    draws.submit();
    assert.ok(!first.visible && second.visible);
    assert.deepEqual(roots(second), [[4, 9], [5, 10]]);
    draws.end();
    overflow.dispose();
  } finally {
    meadowCenter.value.copy(center);
    for (const mesh of [a, b, c, ...scene.children]) mesh.dispose();
    near.dispose();
    far.dispose();
  }
});

test('blade batches follow the screen edge with stable tints and an untouched source', () => {
  const scene = new Scene(), meadow = new Meadow(scene, { seed: 42 }, () => 0);
  const geometry = new PlaneGeometry();
  const batch = new InstancedMesh(geometry, bladeMaterial, 5);
  const roots = [-10, -1.6, 30, 6, 28.9];
  roots.forEach((x, i) => {
    const matrix = new Matrix4().makeTranslation(x, 0, 0);
    matrix.elements[1] = 1.5;
    batch.setMatrixAt(i, matrix);
    batch.setColorAt(i, new Color(i, 0, 0));
  });
  batch.computeBoundingSphere();
  scene.add(batch);
  const center = meadowCenter.value.clone(), range = bladeRange.value.clone();
  try {
    meadowCenter.value.set(0, 0);
    bladeRange.value.set(14, 29);
    const draw = edge => visibleMeadow(batch, {
      intersectsObject: () => true,
      intersectsSphere: sphere => sphere.center.x + sphere.radius >= edge,
    }, 5);
    const { copy } = draw(0);
    const colors = mesh => Array.from({ length: mesh.count }, (_, i) => mesh.instanceColor.getX(i));
    assert.deepEqual(colors(copy), [1, 3, 4]);
    const version = copy.instanceColor.version;
    draw(0);
    assert.equal(copy.instanceColor.version, version);
    copy.instanceMatrix.clearUpdateRanges();
    copy.instanceColor.clearUpdateRanges();
    // Hide only the middle tuft, then change the first slot before a
    // draw consumes the edits. The GPU needs both changes in one span.
    visibleMeadow(batch, {
      intersectsObject: () => true,
      intersectsSphere: sphere => sphere.center.x > -2 && sphere.center.x !== 6,
    }, 5);
    assert.deepEqual(colors(copy), [1, 4]);
    assert.deepEqual(copy.instanceMatrix.updateRanges, [{ start: 16, count: 16 }]);
    assert.deepEqual(copy.instanceColor.updateRanges, [{ start: 3, count: 3 }]);
    draw(5);
    assert.deepEqual(copy.instanceMatrix.updateRanges, [{ start: 0, count: 32 }]);
    assert.deepEqual(copy.instanceColor.updateRanges, [{ start: 0, count: 6 }]);
    assert.deepEqual(colors(copy), [3, 4]);
    assert.equal(copy.instanceMatrix.array[12], 6);
    draw(29.1);
    assert.equal(copy.visible, false);
    draw(-20);
    assert.deepEqual(colors(copy), [0, 1, 3, 4]);
    assert.deepEqual(colors(batch), [0, 1, 2, 3, 4]);
    meadow.remove({ mesh: new InstancedMesh(geometry, grassMaterial, 1), flowers: [], blades: [batch] });
    assert.equal(scene.children.length, 0);
  } finally {
    meadowCenter.value.copy(center);
    bladeRange.value.copy(range);
    geometry.dispose();
  }
});

test('flower culling keeps bent edge stems and leaves the full patch available for mirrors', () => {
  const scene = new Scene(), meadow = new Meadow(scene, { seed: 42 }, () => 0);
  const geometry = new PlaneGeometry();
  const batch = new InstancedMesh(geometry, flowerMaterial, 5);
  const roots = [-10, -0.65, 5, 20, 4];
  roots.forEach((x, i) => batch.setMatrixAt(i, new Matrix4().makeTranslation(x, 0, -3)));
  batch.computeBoundingSphere();
  batch.receiveShadow = true;
  scene.add(batch);
  const original = batch.instanceMatrix.array.slice();
  const center = meadowCenter.value.clone(), range = meadowRange.value.clone();
  try {
    meadowCenter.value.set(0, 0);
    meadowRange.value.set(8, 15);
    const show = edge => visibleMeadow(batch, {
      intersectsObject: () => true,
      intersectsSphere: sphere => sphere.center.x + sphere.radius >= edge,
    }, 5);
    const { copy } = show(0);
    const drawn = () => Array.from({ length: copy.count }, (_, i) => copy.instanceMatrix.array[i * 16 + 12]);
    assert.deepEqual(drawn(), [Math.fround(-0.65), 5, 4]);
    assert.equal(copy.layers.mask, 1 << 5);
    assert.ok(copy.visible && copy.receiveShadow);
    const version = copy.instanceMatrix.version;
    show(0);
    assert.equal(copy.instanceMatrix.version, version);
    copy.instanceMatrix.clearUpdateRanges();
    show(5.5);
    assert.deepEqual(copy.instanceMatrix.updateRanges, [{ start: 0, count: 16 }]);
    assert.deepEqual(drawn(), [5]);
    show(9);
    assert.ok(!copy.visible);
    meadowRange.value.y = 55;
    assert.equal(show(-40), undefined);
    assert.ok(!copy.visible);
    show(0);
    assert.deepEqual(drawn(), [Math.fround(-0.65), 5, 20, 4]);
    assert.equal(batch.count, roots.length);
    assert.deepEqual(batch.instanceMatrix.array, original);
    let released = false;
    copy.addEventListener('dispose', () => { released = true; });
    meadow.remove({ mesh: new InstancedMesh(geometry, grassMaterial, 1), flowers: [batch] });
    assert.ok(released);
    assert.equal(scene.children.length, 0);
  } finally {
    meadowCenter.value.copy(center);
    meadowRange.value.copy(range);
    geometry.dispose();
  }
});

test('high grassy woodland and road verges can flower at both meadow distances', () => {
  const world = { seed: 17, centerX: () => 0, turnoutWidth: () => 0, section: () => ({ x: 0 }), aspenWoodsCenter: () => 0 };
  const height = () => 190;
  const proxy = meadowImpostor(new Texture(), { plantPressure: () => float(0) }, { coverAt: () => float(0) });
  const meadow = new Meadow(new Scene(), world, height, [], undefined, undefined, proxy);
  let high = 0, verge = 0, far = 0;
  for (let s = -4; s < 4; s++) {
    const cell = meadow.plant(0, s, false);
    for (const group of cell.flowers) {
      // The first stem in each group of five is rooted on an accepted grass sample.
      const m = group.instanceMatrix.array;
      for (let i = 0; i < group.count; i += 5) {
        assert.ok(Math.abs(m[i*16+13] - (190-.018)) < .001);
        high++;
        const edge = m[i*16+12] - ROAD_EDGE - Math.max(0, gravelWidth(17, -m[i*16+14], 1)-.75);
        if (edge < 1.7) verge++;
      }
    }
    meadow.remove(cell);
    const distant = meadow.plant(0, s, false, true);
    assert.equal(distant.mesh.geometry.index.count, 6);
    for (let i = 0; i < distant.mesh.count; i++) far += distant.mesh.instanceColor.array[i*3] === 2;
    meadow.remove(distant);
  }
  assert.ok(high > 0 && verge > 0 && far > 0);
  meadow.setAutumn(true);
  const forestFloor = meadow.plant(0, 0, false, true);
  assert.equal(forestFloor.mesh.count, 0, 'leaf-covered forest floor stays clear of grass');
});

test('far meadow cells stream independently of the detailed grass and rebuild deterministically', () => {
  const world = { seed: 17, centerX: () => -1000, turnoutWidth: () => 0, section: () => ({ x: -1000 }) };
  const proxy = meadowImpostor(new Texture(), { plantPressure: () => float(0) }, { coverAt: () => float(0) });
  const meadow = new Meadow(new Scene(), world, () => 40, [], undefined, undefined, proxy);
  const start = {x: 0, s: 0};
  meadow.update(start, false, true);
  const cell = meadow.farCells.get('2,0');
  assert.ok(cell.mesh.visible && cell.mesh.count > 0);
  const matrices = cell.mesh.instanceMatrix.array.slice();
  meadow.update({x: 600, s: -400}, true, true);
  assert.equal(cell.mesh.parent, null);
  assert.deepEqual(proxy.range.value, new Vector2(68, 90));
  meadow.showFlowers = false;
  meadow.update(start, false, true);
  assert.equal(proxy.flowering.value, 0);
  assert.deepEqual(proxy.range.value, new Vector2(110, 145));
  assert.deepEqual(meadow.farCells.get('2,0').mesh.instanceMatrix.array, matrices);
});

test('distant pages reuse only completed jobs and refresh every planted instance', () => {
  const world = { seed: 17, centerX: () => -1000, turnoutWidth: () => 0, section: () => ({ x: -1000 }) };
  const proxy = meadowImpostor(new Texture(), { plantPressure: () => float(0) }, { coverAt: () => float(0) });
  const make = () => new Meadow(new Scene(), world, (s, x) => 40 + 0.05 * x + 0.03 * s, [], undefined, undefined, proxy);
  const meadow = make(), fresh = make();
  meadow.update({ x: 47, s: 47 }, false, true);
  const before = new Map();
  for (const [key, { mesh }] of meadow.farCells) {
    mesh.computeBoundingBox();
    before.set(mesh, key);
  }
  const next = { x: 48, s: 48 };
  meadow.update(next, false);
  const spares = [...meadow.sparePages];
  assert.ok(spares.length > 0 && spares.length <= 16);
  const cancelled = meadow.buildCell(-5, -5, false, true);
  assert.equal(cancelled.next().done, false);
  cancelled.return();
  assert.deepEqual(meadow.sparePages, spares);
  while (meadow.pending.length) meadow.update(next, false);
  fresh.update(next, false, true);
  let reused = 0;
  for (const [key, { mesh, planted }] of meadow.farCells) {
    if (!before.has(mesh) || before.get(mesh) === key) continue;
    const ref = fresh.farCells.get(key);
    assert.equal(mesh.geometry, proxy.geometry);
    assert.equal(mesh.material, proxy.material);
    assert.equal(mesh.renderOrder, 2);
    assert.equal(mesh.boundingBox, null);
    assert.deepEqual(mesh.boundingSphere, ref.mesh.boundingSphere);
    assert.equal(mesh.visible, ref.mesh.visible);
    assert.equal(mesh.count, ref.mesh.count);
    assert.equal(planted, ref.planted);
    if (!planted) continue;
    reused++;
    for (const name of ['instanceMatrix', 'instanceColor']) {
      assert.ok(mesh[name].version > 0);
      assert.deepEqual(mesh[name].array, ref.mesh[name].array);
    }
  }
  assert.ok(reused > 0);
});

test('collapsed grass and flower instances reappear without rewriting the batches', () => {
  const world = { seed: 17, centerX: () => -1000, turnoutWidth: () => 0, section: () => ({ x: -1000 }) };
  const patch = new PlaneGeometry();
  const eye = new Vector3(0, 42, 0);
  const proxy = meadowImpostor(new Texture(), { plantPressure: () => float(0) }, { coverAt: () => float(0) });
  const meadow = new Meadow(new Scene(), world, () => 40, [patch, patch, patch], eye, undefined, proxy);
  for (const low of [false, true]) {
    const start = { x: 15, s: 15 };
    meadow.update(start, low, true);
    const saved = new Map();
    function save(group, kind, range, planted = group.instanceMatrix.count) {
      if (group.visible) saved.set(group, { kind, range, planted, count: group.count, version: group.instanceMatrix.version });
    }
    for (const { mesh, planted, flowers, blades } of meadow.cells.values()) {
      // Cutouts should see the depth of solid blades and flowers, but
      // still supply their own depth to later passes and reflections.
      assert.ok(mesh.material.alphaTest > 0 && mesh.material.depthWrite && !mesh.material.transparent);
      for (const solid of [...flowers, ...(blades ?? [])]) assert.ok(solid.renderOrder < mesh.renderOrder);
      save(mesh, 'cards', low ? 35 : 55, planted);
      for (const group of flowers) save(group, 'flowers', low ? 35 : 55);
      for (const group of blades ?? []) save(group, 'blades', low ? 16 : 29);
    }
    const lastCard = Math.max(...Array.from(meadow.cells.values(), cell => cell.mesh.renderOrder));
    for (const { mesh, planted } of meadow.farCells.values()) {
      assert.ok(mesh.renderOrder > lastCard);
      assert.ok(mesh.material.depthWrite && !mesh.material.transparent);
      save(mesh, 'far', proxy.range.value.y, planted);
    }
    const away = { x: 0.25, s: 0.25 };
    meadow.update(away, low, true);
    const trimmed = new Set();
    for (const [group, { kind, range, planted, count }] of saved) {
      assert.ok(group.count <= planted);
      if (group.count >= count) continue;
      const { array } = group.instanceMatrix;
      for (let i = group.count; i < planted; i++) {
        assert.ok(Math.hypot(array[i*16+12] - away.x, array[i*16+14] + away.s) > range);
      }
      trimmed.add(kind);
    }
    assert.deepEqual(trimmed, new Set(['flowers', 'blades', 'cards', 'far']));
    meadow.update(start, low, true);
    for (const [group, { count, version }] of saved) {
      assert.ok(group.visible);
      assert.equal(group.count, count);
      assert.equal(group.instanceMatrix.version, version);
    }
  }
});

test('distant grass footprints cover an open meadow across a cell boundary', () => {
  const world = { seed: 17, centerX: () => -1000, turnoutWidth: () => 0, section: () => ({ x: -1000 }) };
  const proxy = meadowImpostor(new Texture(), { plantPressure: () => float(0) }, { coverAt: () => float(0) });
  const meadow = new Meadow(new Scene(), world, () => 40, [], undefined, undefined, proxy);
  const roots = [];
  for (let cx = 0; cx < 2; cx++) {
    const { mesh } = meadow.plant(cx, 0, false, true);
    const m = mesh.instanceMatrix.array;
    for (let i = 0; i < mesh.count * 16; i += 16) {
      // The planted portion of the atlas extends about 1.5 m from its root at unit scale.
      roots.push({ x: m[i + 12], s: -m[i + 14], radius: 1.5 * Math.hypot(m[i], m[i + 2]) });
    }
  }
  let covered = 0, sampled = 0;
  for (let x = 32.5; x < 64; x++) {
    for (let s = 4.5; s < 44; s++) {
      sampled++;
      if (roots.some(root => Math.hypot(x - root.x, s - root.s) <= root.radius)) covered++;
    }
  }
  assert.ok(covered / sampled > 0.9, 'at least 90% of the open meadow falls within a planted footprint');
});

test('each distant grass patch summarizes the detailed tufts on the same ground', () => {
  const world = { seed: 89, centerX: () => -24, turnoutWidth: () => 1, section: () => ({ x: -24 }) };
  const proxy = meadowImpostor(new Texture(), { plantPressure: () => float(0) }, { coverAt: () => float(0) });
  const meadow = new Meadow(new Scene(), world, (s, x) => 40 + 0.18 * x - 0.12 * s, [], undefined, undefined, proxy);
  for (const low of [false, true]) {
    const bins = new Map();
    const key = (x, z) => Math.floor((x + 48) * 18 / 48) + ',' + Math.floor((-z + 48) * 18 / 48);
    for (let cs = -3; cs < 0; cs++) {
      for (let cx = -3; cx < 0; cx++) {
        const cell = meadow.plant(cx, cs, low);
        const m = cell.mesh.instanceMatrix.array;
        for (let k = 0; k < cell.mesh.count * 16; k += 16) {
          const id = key(m[k + 12], m[k + 14]);
          const pile = bins.get(id) ?? [];
          pile.push([m[k + 12], m[k + 13], m[k + 14], m[k + 5], Math.atan2(m[k + 2], m[k])]);
          bins.set(id, pile);
        }
        meadow.remove(cell);
      }
    }
    const distant = meadow.plant(-1, -1, low, true);
    assert.equal(distant.mesh.count, bins.size);
    const m = distant.mesh.instanceMatrix.array;
    for (let k = 0; k < distant.mesh.count * 16; k += 16) {
      const id = key(m[k + 12], m[k + 14]);
      const tufts = bins.get(id);
      assert.ok(tufts, 'every impostor has detailed grass beneath it');
      const angle = Math.atan2(m[k + 2], m[k]);
      assert.ok(Math.cos(angle - tufts[0][4]) > 1 - 1e-12, 'patch keeps the first tuft orientation');
      const patch = [m[k + 12], m[k + 13], m[k + 14], 1.4 * m[k + 5]];
      for (let j = 0; j < patch.length; j++) {
        const mean = tufts.reduce((sum, t) => sum + t[j], 0) / tufts.length;
        assert.ok(Math.abs(patch[j] - mean) < 0.00001);
      }
      bins.delete(id);
    }
    assert.equal(bins.size, 0);
    meadow.remove(distant);
  }
});

test('meadow samples reuse road offsets only at the same station', () => {
  const centerX = s => 15 + 0.23 * s;
  const world = { seed: 17, centerX, turnoutWidth: () => 0, section: s => ({ x: centerX(s) }) };
  let reused = 0, slopes = 0;
  const height = (s, x, lateral) => {
    if (lateral !== undefined) {
      assert.equal(lateral, x - centerX(s));
      reused++;
    }
    return 40;
  };
  const footslope = (s, x, lateral) => {
    assert.equal(lateral, x - centerX(s));
    slopes++;
    return 0;
  };
  const meadow = new Meadow(new Scene(), world, height, [], undefined, footslope);
  const cell = meadow.plant(-2, -1, false);
  assert.ok(slopes > 0 && reused >= 2 * slopes);
  meadow.remove(cell);
});

test('incremental grass pages are ready on approach and match an eager rebuild', () => {
  const world = { seed: 17, centerX: () => -1000, turnoutWidth: () => 0, section: () => ({ x: -1000 }) };
  const proxy = meadowImpostor(new Texture(), { plantPressure: () => float(0) }, { coverAt: () => float(0) });
  const meadow = new Meadow(new Scene(), world, () => 40, [], undefined, undefined, proxy);
  for (const low of [true, false]) {
    for (let i = 0; i <= 180; i++) {
      const x = -50 + i * 0.4, s = -47 + i * 0.6;
      meadow.update({ x, s }, low, i === 0);
      const range = proxy.range.value.y;
      for (let cx = Math.floor((x - range) / 48); cx <= Math.floor((x + range) / 48); cx++) {
        for (let cs = Math.floor((s - range) / 48); cs <= Math.floor((s + range) / 48); cs++) {
          const dx = Math.max(cx * 48 - x, x - (cx + 1) * 48, 0);
          const ds = Math.max(cs * 48 - s, s - (cs + 1) * 48, 0);
          if (Math.hypot(dx, ds) < range) assert.ok(meadow.farCells.get(cx + ',' + cs)?.low === low);
        }
      }
    }
    const streamed = meadow.farCells.get('1,2');
    const replay = meadow.plant(1, 2, low, true);
    assert.deepEqual(streamed.mesh.instanceMatrix.array, replay.mesh.instanceMatrix.array);
    meadow.remove(replay);
  }
});
