import assert from 'node:assert/strict';
import test from 'node:test';
import { Scene, Texture, Vector2 } from 'three/webgpu';
import { float } from 'three/tsl';
import { Meadow } from '../src/meadow.js';
import { meadowImpostor } from '../src/meadow-impostor.js';
import { ROAD_EDGE } from '../src/route.js';
import { gravelWidth } from '../src/terrain.js';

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
