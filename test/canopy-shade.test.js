import test from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4 } from 'three/webgpu';
import { canopyShade } from '../src/canopy-shade.js';

function firField(height, count = 1) {
  const shade = canopyShade();
  const transform = new Matrix4().makeScale(1, height, 1).setPosition(0.625, 0, -0.625);
  const trees = { count, instanceMatrix: { array: Array(count).fill(transform.elements).flat() } };
  const chunks = [{ id: 0, trees, broadleaves: [] }];
  const map = shadeTexture(shade);
  return (x = 0, s = 0) => {
    shade.update({ x, s }, chunks, 1);
    const { data, width } = map.image;
    return (i, j) => {
      const offset = 2 * ((width / 2 - 1 + j) * width + width / 2 + i);
      return Array.from(data.slice(offset, offset + 2));
    };
  };
}

test('a taller crown hides less diffuse sky without changing litter or grass', () => {
  const low = firField(1)(), high = firField(2)();
  const [litter, shade] = low(0, 0);
  assert.ok(litter > 150 && shade > 0 && shade < 80);
  assert.equal(high(0, 0)[0], litter);
  assert.ok(high(0, 0)[1] < shade);
  assert.equal(low(3, 0)[0], 0);
  assert.ok(low(3, 0)[1] > 0);
  const overlapping = firField(1, 2)()(0, 0)[1];
  assert.ok(overlapping > shade && overlapping < shade * 2);
});

test('clipping a tilted crown preserves every rounded sky level and the cover at its trunk', () => {
  const field = canopyShade(), map = shadeTexture(field);
  const matrix = new Matrix4().makeScale(1, 2, 1).setPosition(0.625, 0, 0.625);
  matrix.elements[4] = 1.25;
  matrix.elements[6] = -0.625;
  const trees = { count: 1, instanceMatrix: { array: matrix.elements } };
  field.update({ x: 0, s: 0 }, [{ id: 0, trees, broadleaves: [] }], 1);
  const { data, width } = map.image;
  const radius = 2.4 / 1.25;
  const area = (8 / 1.25) ** 2 + radius ** 2;
  const peak = 0.84 * radius ** 2 / area;
  // The trunk is centered on texel (0, 0). Its crown points to (4, -2).
  let faint = 0;
  for (let y = -20; y <= 20; y++) {
    for (let x = -20; x <= 20; x++) {
      const index = 2 * ((width / 2 + y) * width + width / 2 + x);
      const d2 = ((x - 4) ** 2 + (y + 2) ** 2) / area;
      const value = Math.round(255 * peak * Math.max(0, 1 / (1 + d2) ** 2 - 0.04) / 0.96);
      if (value === 1) faint++;
      assert.equal(data[index + 1], value);
      if (!x && !y) assert.equal(data[index], Math.round(255 * 0.72));
    }
  }
  assert.ok(faint > 0);
});

test('recentering preserves both masks on exactly the same world texels', () => {
  const field = firField(1);
  const patch = (read, dx, dz) => Array.from({length: 17 * 17}, (_, n) =>
    read(dx + n % 17 - 8, dz + Math.floor(n / 17) - 8));
  const initial = patch(field(), 0, 0);
  assert.deepEqual(patch(field(31, 31), -24, 24), initial);
  assert.deepEqual(patch(field(-33, -33), 24, -24), initial);
});

function shadeTexture(field) {
  let map;
  field.ambient.traverse(node => { if (node.value?.isDataTexture) map = node.value; });
  return map;
}

test('lateral streaming keeps the shade map until a crown reaches its footprint', () => {
  const field = canopyShade(), map = shadeTexture(field);
  const car = { x: 0, s: 0 };
  const fir = x => ({
    id: 0, broadleaves: [], treeCount: 1,
    // Low quality draws a subset of the planted trees. All still affect the mask.
    trees: { count: 0, instanceMatrix: { array: new Matrix4().makeTranslation(x, 0, -35).elements } },
  });
  const local = fir(10), distant = fir(970);
  field.update(car, [local], 1);
  const initial = map.version, original = map.image.data.slice();
  field.update(car, [local, distant], 2);
  field.update(car, [local], 3);
  assert.equal(map.version, initial);
  assert.deepEqual(map.image.data, original);

  // The root and litter miss the field. The tilted crown still occludes sky.
  const edge = fir(130);
  edge.trees.instanceMatrix.array[4] = -0.65;
  field.update(car, [local, edge], 4);
  assert.notDeepEqual(map.image.data, original);
  field.update(car, [local], 5);
  assert.deepEqual(map.image.data, original);
});

test('prepared roadside shade stays detached and rejects a changed strip or station', () => {
  const fir = x => ({
    id: 0, broadleaves: [],
    trees: { count: 1, instanceMatrix: { array: new Matrix4().makeTranslation(x, 0, -35).elements } },
  });
  const center = fir(0), edge = fir(-110), far = fir(900);
  for (const [before, after, car] of [
    [[center, edge, far], [center, edge], { x: 0, s: 30 }],
    [[center], [center, edge], { x: 0, s: 30 }],
    [[center, edge], [center], { x: 0, s: 30 }],
    [[center, edge], [center, edge], { x: 0, s: 60 }],
    [[center, edge], [center, edge], { x: 30, s: 30 }],
  ]) {
    const field = canopyShade(), map = shadeTexture(field);
    const shore = { x: 60, s: 30 };
    field.update(shore, before, 1);
    const old = map.image.data.slice(), version = map.version;
    field.prepareReturn(32);
    field.prepareReturn(2);
    field.update(shore, before, 1);
    assert.equal(map.version, version);
    assert.deepEqual(map.image.data, old);
    field.update(car, after, 2);
    const fresh = canopyShade();
    fresh.update(car, after, 2);
    assert.deepEqual(map.image.data, shadeTexture(fresh).image.data);
  }
});

test('newly exposed strips and streamed trees match a fresh field', () => {
  const makeChunk = (id, x, s) => ({
    id, broadleaves: [],
    trees: { count: 1, instanceMatrix: {
      array: new Matrix4().makeTranslation(x, 0, -s).elements,
    } },
  });
  const field = canopyShade();
  const trees = [makeChunk(0, 0, 10), makeChunk(1, 145, 144), makeChunk(0, 121, 5),
    makeChunk(-1, -111, -41), makeChunk(0, -42, 111), makeChunk(-1, 18, -121)];
  for (const [i, [x, s]] of [
    [0, 0], [30, 30], [30, 30], [0, 0], [-30, 30], [-30, -30], [30, -30], [0, 0], [140, 144], [500, 500],
  ].entries()) {
    if (i === 2) trees.push(makeChunk(0, 22, 100));
    if (i === 3) trees.shift();
    const fresh = canopyShade();
    fresh.update({ x, s }, trees, i);
    field.update({ x, s }, trees, i);
    assert.deepEqual(shadeTexture(field).image.data, shadeTexture(fresh).image.data);
  }
});
