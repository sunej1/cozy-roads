import test from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4 } from 'three/webgpu';
import { canopyShade } from '../src/canopy-shade.js';

function firField(height, count = 1) {
  const shade = canopyShade();
  const transform = new Matrix4().makeScale(1, height, 1).setPosition(0.625, 0, -0.625);
  const trees = { count, instanceMatrix: { array: Array(count).fill(transform.elements).flat() } };
  const chunks = [{ id: 0, trees, broadleaves: [] }];
  let map;
  shade.ambient.traverse(node => { if (node.value?.isDataTexture) map = node.value; });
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

test('recentering preserves both masks on exactly the same world texels', () => {
  const field = firField(1);
  const patch = (read, dx, dz) => Array.from({length: 17 * 17}, (_, n) =>
    read(dx + n % 17 - 8, dz + Math.floor(n / 17) - 8));
  const initial = patch(field(), 0, 0);
  assert.deepEqual(patch(field(31, 31), -24, 24), initial);
  assert.deepEqual(patch(field(-33, -33), 24, -24), initial);
});

test('newly exposed strips and streamed trees match a fresh field', () => {
  const makeChunk = (id, x, s) => ({
    id, broadleaves: [],
    trees: { count: 1, instanceMatrix: {
      array: new Matrix4().makeTranslation(x, 0, -s).elements,
    } },
  });
  const image = shade => {
    let data;
    shade.ambient.traverse(node => { if (node.value?.isDataTexture) data = node.value.image.data; });
    return data;
  };
  const field = canopyShade();
  const trees = [makeChunk(0, 0, 10), makeChunk(1, 145, 144)];
  for (const [i, [x, s]] of [[0, 0], [30, 30], [30, 30], [0, 0], [140, 144], [500, 500]].entries()) {
    if (i === 2) trees.push(makeChunk(0, 22, 100));
    if (i === 3) trees.shift();
    const fresh = canopyShade();
    fresh.update({ x, s }, trees, i);
    field.update({ x, s }, trees, i);
    assert.deepEqual(image(field), image(fresh));
  }
});
