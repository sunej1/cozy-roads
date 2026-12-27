import assert from 'node:assert/strict';
import test from 'node:test';
import { WebGPURenderer, BoxGeometry, Color, Frustum, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, Sphere, Vector3, Vector4 } from 'three/webgpu';
import { Meadow } from '../src/meadow.js';
import { grassMaterial, flowerMaterial } from '../src/forest.js';
import { distantShading, makeHiddenFirTest, leadBackdrop, makeBackdropTest, makeSceneryWarmup, steadyBackdrop, trimBackdrop, warmLake, warmRoadHorizon } from '../src/distant-shading.js';

test('tree warmup primes each layout invisibly and retries a superseded preview', () => {
  const scene = new Scene(), camera = new PerspectiveCamera();
  const impostors = { aspen: new Mesh(new BoxGeometry()), fir: new Mesh(new BoxGeometry()) };
  const warm = makeSceneryWarmup(scene, { treeImpostors: impostors, chunks: new Map() });
  const cancel = warm();
  const primers = scene.children.slice();
  assert.equal(primers.length, 2);
  for (const [i, source] of Object.values(impostors).entries()) {
    const mesh = primers[i];
    assert.equal(mesh.material, source.material);
    assert.deepEqual([...mesh.geometry.index.array], [0, 0, 0]);
    assert.deepEqual(Object.keys(mesh.geometry.attributes), Object.keys(source.geometry.attributes));
    assert.ok(mesh.instanceColor && mesh.receiveShadow && !mesh.castShadow && !mesh.frustumCulled);
    assert.ok(camera.layers.test(mesh.layers));
  }
  cancel(false);
  assert.equal(scene.children.length, 0);
  const finish = warm();
  assert.equal(scene.children[0], primers[0]);
  assert.equal(scene.children[1], primers[1]);
  finish(true);
  assert.equal(scene.children.length, 0);
  assert.equal(warm(), undefined);
});

test('scenery warmup retains one draw per roadside layout without retaining streamed geometry', () => {
  const scene = new Scene();
  const posts = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 1);
  const stones = new InstancedMesh(new BoxGeometry(), posts.material, 3);
  stones.setColorAt(0, new Color());
  const chunk = { posts, rails: [], broadleaves: [], detail: [stones], rocks: stones };
  const chunks = new Map([[0, chunk], [1, chunk]]);
  const warm = makeSceneryWarmup(scene, { treeImpostors: {}, chunks });
  const finish = warm();
  assert.equal(scene.children.length, 2);
  const [plain, tinted] = scene.children;
  assert.equal(plain.instanceColor, null);
  assert.ok(tinted.instanceColor);
  for (const mesh of [plain, tinted]) {
    assert.equal(mesh.material, posts.material);
    assert.notEqual(mesh.geometry, posts.geometry);
    assert.notEqual(mesh.geometry, stones.geometry);
    assert.deepEqual([...mesh.geometry.index.array], [0, 0, 0]);
  }
  finish(true);
  chunks.clear();
  assert.equal(scene.children.length, 0);
  assert.equal(warm(), undefined);
});

test('only lakes warm reflection materials and culling is restored after the draw', () => {
  const scene = new Scene(), camera = new PerspectiveCamera();
  const stream = new Mesh(), lake = new Mesh(), rock = new Mesh(), scanned = new Mesh();
  scanned.count = 1;
  scanned.frustumCulled = false;
  const landscape = {
    waterStrips: new Map([[0, null], [1, stream]]),
    water: { material: lake.material, anchor: { position: new Vector3(0, 5, 0) } },
    chunks: new Map([[1, { outcrops: new Map([[0, null], [1, { mesh: rock }]]), scanned: [scanned] }]]),
    treeImpostors: { fir: new Mesh() },
  };
  const vehicle = new Scene(), body = new Mesh(), glass = new Mesh(), hidden = new Mesh();
  vehicle.add(body);
  body.add(glass, hidden);
  glass.frustumCulled = false;
  hidden.visible = false;
  assert.equal(warmLake(scene, camera, landscape, vehicle), undefined);
  assert.ok(body.frustumCulled);
  landscape.waterStrips.set(2, lake);
  camera.position.set(0, 50, 0);
  camera.lookAt(0, 0, -1);
  const restore = warmLake(scene, camera, landscape, vehicle);
  assert.ok(!body.frustumCulled && !glass.frustumCulled && hidden.frustumCulled);
  const [fir] = scene.children;
  assert.equal(fir.material, landscape.treeImpostors.fir.material);
  assert.ok(!camera.layers.test(fir.layers));
  const matrix = new Matrix4();
  fir.getMatrixAt(0, matrix);
  const virtualEye = new Vector3(0, -40, 0);
  const virtualForward = camera.getWorldDirection(new Vector3());
  virtualForward.y *= -1;
  assert.ok(new Vector3().setFromMatrixPosition(matrix).sub(virtualEye).dot(virtualForward) < -190);
  assert.ok(stream.frustumCulled && !lake.frustumCulled && !rock.frustumCulled);
  restore();
  assert.equal(scene.children.length, 0);
  assert.ok(body.frustumCulled && !glass.frustumCulled && hidden.frustumCulled);
  assert.ok(lake.frustumCulled && rock.frustumCulled && !scanned.frustumCulled);
});

test('lake warmup prepares stream water without drawing a surface or retaining a chunk', () => {
  const scene = new Scene(), camera = new PerspectiveCamera(), lake = new Mesh(new BoxGeometry());
  const water = { material: lake.material, lowMaterial: new Mesh().material, anchor: { position: new Vector3() } };
  const landscape = {
    water, waterStrips: new Map([[0, lake]]), chunks: new Map(), treeImpostors: { fir: new Mesh() },
  };
  const restore = warmLake(scene, camera, landscape);
  const primer = scene.children.find(mesh => mesh.material === water.lowMaterial);
  assert.ok(camera.layers.test(primer.layers) && !primer.frustumCulled);
  assert.deepEqual([...primer.geometry.index.array], [0, 0, 0]);
  for (const [name, attribute] of Object.entries(lake.geometry.attributes)) {
    const vertex = primer.geometry.getAttribute(name);
    assert.equal(vertex.itemSize, attribute.itemSize);
    assert.equal(vertex.count, 1);
    assert.notEqual(vertex.array.buffer, attribute.array.buffer);
  }
  restore();
  assert.equal(primer.parent, null);
  const again = warmLake(scene, camera, landscape);
  assert.equal(primer.parent, scene);
  again();
  assert.equal(scene.children.length, 0);
});

test('outcrop shader remains available when its original hillside is unloaded', () => {
  const scene = new Scene(), camera = new PerspectiveCamera(), lake = new Mesh();
  const mesh = new InstancedMesh(new BoxGeometry(), undefined, 4);
  mesh.setColorAt(0, new Color());
  const water = { material: lake.material, anchor: { position: new Vector3() } };
  const landscape = {
    water, waterStrips: new Map([[0, lake]]), treeImpostors: { fir: new Mesh() },
    chunks: new Map([[0, { outcrops: new Map([[0, { mesh }]]), scanned: [] }]]),
  };
  const restore = warmLake(scene, camera, landscape);
  const primer = scene.children.find(child => child.material === mesh.material);
  assert.ok(primer.instanceColor && !primer.frustumCulled && primer.receiveShadow);
  assert.deepEqual([...primer.geometry.index.array], [0, 0, 0]);
  restore();
  landscape.chunks.clear();
  mesh.dispose();
  assert.equal(primer.parent, null);
  const again = warmLake(scene, camera, landscape);
  assert.equal(primer.parent, scene);
  again();
  assert.equal(scene.children.length, 0);
});

test('the last shrub and rock can unload without evicting their mirror draws', () => {
  const scene = new Scene(), camera = new PerspectiveCamera(), lake = new Mesh();
  const shrubs = new InstancedMesh(new BoxGeometry(), undefined, 12);
  shrubs.setColorAt(0, new Color());
  const scan = new Mesh(new BoxGeometry());
  const landscape = {
    waterStrips: new Map([[0, lake]]), rockModels: [scan],
    water: { material: lake.material, anchor: { position: new Vector3() } },
    chunks: new Map([[0, { outcrops: new Map(), shrubs }]]),
    treeImpostors: { fir: new Mesh() },
  };
  const clear = warmLake(scene, camera, landscape);
  const [, brush, stone] = scene.children;
  assert.ok(brush.instanceColor && !stone.instanceColor);
  for (const [primer, source] of [[brush, shrubs], [stone, scan]]) {
    assert.notEqual(primer, source);
    assert.equal(primer.material, source.material);
    assert.equal(primer.geometry, source.geometry);
    assert.equal(primer.count, 1);
    assert.ok(!camera.layers.test(primer.layers) && !primer.frustumCulled && primer.receiveShadow);
  }
  clear();
  landscape.chunks.clear();
  shrubs.dispose();
  camera.position.set(25, 10, 12);
  const again = warmLake(scene, camera, landscape);
  assert.equal(scene.children[1], brush);
  assert.equal(scene.children[2], stone);
  for (const mesh of [brush, stone]) {
    const matrix = new Matrix4();
    mesh.getMatrixAt(0, matrix);
    assert.deepEqual(new Vector3().setFromMatrixPosition(matrix), new Vector3(25, -10, 212));
  }
  again();
  assert.equal(scene.children.length, 0);
});

test('the lake prepares grass and seasonal flowers only behind the reflected eye', () => {
  const scene = new Scene(), camera = new PerspectiveCamera(), lake = new Mesh();
  const meadow = new Meadow(scene, { seed: 42 }, () => 0);
  const landscape = {
    waterStrips: new Map([[0, lake]]),
    water: { material: lake.material, anchor: { position: new Vector3(0, 5, 0) } },
    chunks: new Map(), treeImpostors: { fir: new Mesh() }, meadow, winter: { value: 0 },
  };
  camera.position.set(20, 80, 6);
  camera.lookAt(20, 10, -4);
  const clear = warmLake(scene, camera, landscape);
  const [fir, grass, flowers] = scene.children;
  assert.equal(scene.children.length, 3);
  assert.equal(grass.material, grassMaterial);
  assert.equal(flowers.material, flowerMaterial);
  assert.ok(grass.instanceColor && !flowers.instanceColor);
  const virtualEye = new Vector3(20, -70, 6);
  const forward = camera.getWorldDirection(new Vector3());
  forward.y *= -1;
  for (const mesh of [grass, flowers]) {
    assert.ok(!camera.layers.test(mesh.layers) && mesh.layers.test(fir.layers));
    assert.ok(!mesh.frustumCulled && mesh.receiveShadow && !mesh.castShadow);
    const matrix = new Matrix4();
    mesh.getMatrixAt(0, matrix);
    assert.ok(new Vector3().setFromMatrixPosition(matrix).sub(virtualEye).dot(forward) < -190);
  }
  clear();
  assert.equal(scene.children.length, 0);
  meadow.showFlowers = false;
  const autumn = warmLake(scene, camera, landscape);
  assert.deepEqual(scene.children, [fir, grass]);
  autumn();
  landscape.winter.value = 1;
  const winter = warmLake(scene, camera, landscape);
  assert.deepEqual(scene.children, [fir]);
  winter();
  assert.equal(scene.children.length, 0);
});

test('winter lake warmup keeps an invisible snow layout independent of live tread tiles', () => {
  const scene = new Scene(), camera = new PerspectiveCamera(), lake = new Mesh();
  const material = new MeshStandardMaterial(), tile = new Mesh(new BoxGeometry(), material.clone());
  tile.geometry.setAttribute('snowCover', tile.geometry.attributes.normal.clone());
  const landscape = {
    waterStrips: new Map([[0, lake]]), chunks: new Map(), treeImpostors: { fir: new Mesh() },
    water: { material: lake.material, anchor: { position: new Vector3() } },
    winter: { value: 1 }, snow: { meshes: new Map([[0, { mesh: tile }]]), material },
  };
  const clear = warmLake(scene, camera, landscape);
  const primer = landscape.water.snowPrimer;
  assert.equal(primer.parent, scene);
  assert.equal(primer.material, material);
  assert.equal(primer.geometry.attributes.snowCover.itemSize, 3);
  assert.deepEqual([...primer.geometry.index.array], [0, 0, 0]);
  assert.ok(!primer.frustumCulled && primer.receiveShadow && !primer.castShadow);
  assert.ok(primer.layers.isEnabled(3) && !camera.layers.test(primer.layers));
  clear();
  assert.equal(primer.parent, null);
  landscape.snow.meshes.set(0, { mesh: tile.clone() });
  const again = warmLake(scene, camera, landscape);
  assert.equal(landscape.water.snowPrimer, primer);
  again();
  landscape.winter.value = 0;
  const summer = warmLake(scene, camera, landscape);
  assert.equal(primer.parent, null);
  summer();
  assert.equal(scene.children.length, 0);
});

test('lake warmup keeps one detached fir pipeline user and moves it behind the next camera', () => {
  const scene = new Scene(), camera = new PerspectiveCamera(), lake = new Mesh();
  const landscape = {
    waterStrips: new Map([[0, lake]]),
    water: { material: lake.material, anchor: { position: new Vector3() } },
    chunks: new Map(),
    treeImpostors: { fir: new Mesh() },
  };
  const finish = warmLake(scene, camera, landscape);
  const [fir] = scene.children;
  const version = fir.instanceMatrix.version;
  let disposed = false;
  fir.addEventListener('dispose', () => { disposed = true; });
  finish();
  assert.equal(disposed, false);
  assert.equal(fir.parent, null);

  camera.position.set(15, 30, 10);
  camera.lookAt(16, 30, 10);
  const finishAgain = warmLake(scene, camera, landscape);
  assert.equal(scene.children.length, 1);
  assert.equal(scene.children[0], fir);
  assert.ok(fir.instanceMatrix.version > version);
  const matrix = new Matrix4();
  fir.getMatrixAt(0, matrix);
  const behind = new Vector3().setFromMatrixPosition(matrix);
  assert.ok(behind.distanceTo(new Vector3(-185, -30, 10)) < 1e-4);
  finishAgain();
  assert.equal(fir.parent, null);
  assert.equal(disposed, false);
});

test('fir batches retain every instance when a single tree or billboard can be seen', () => {
  const camera = new PerspectiveCamera(60, 1, 0.25, 16800);
  const view = new Frustum().setFromProjectionMatrix(camera.projectionMatrix);
  const geometry = new BoxGeometry(1, 1, 1);
  const trees = new InstancedMesh(geometry, undefined, 2);
  trees.setMatrixAt(0, new Matrix4().makeTranslation(-70, 0, -60));
  trees.setMatrixAt(1, new Matrix4().makeTranslation(40, 0, -60));
  trees.computeBoundingSphere();
  const proxy = { geometry: new BoxGeometry(), billboard: new Sphere(new Vector3(0, 4, 0), 7.08) };
  let blocked = false;
  const hidden = makeHiddenFirTest(view, { hidden: () => blocked }, proxy);
  assert.ok(hidden(trees));
  trees.geometry = proxy.geometry;
  assert.ok(!hidden(trees));
  blocked = true;
  assert.ok(hidden(trees));
  blocked = false;
  assert.ok(!hidden(trees));
  assert.equal(trees.count, 2);
  assert.equal(trees.instanceMatrix.array[28], 40);

  trees.geometry = geometry;
  assert.ok(hidden(trees));
  trees.matrixWorld.makeTranslation(-40, 0, 0);
  assert.ok(!hidden(trees));
  trees.matrixWorld.identity();
  assert.ok(hidden(trees));
  trees.setMatrixAt(0, new Matrix4().makeTranslation(0, 0, -50));
  trees.instanceMatrix.needsUpdate = true;
  assert.ok(!hidden(trees));
  trees.count = 1;
  assert.ok(!hidden(trees));
});

function rig(aspect = 2205 / 1434) {
  const camera = new PerspectiveCamera(59, aspect, 0.25, 16800);
  const source = camera.clone();
  source.zoom = 1 / 1.12;
  source.updateProjectionMatrix();
  const clip = new Matrix4().copy(source.projectionMatrix);
  const fits = makeBackdropTest();
  return { camera, covered: rect => fits(camera, source, clip, 1631, 1061, rect) };
}

test('distant reuse checks the current rotation before the renderer updates camera matrices', () => {
  const { camera, covered } = rig();
  camera.rotation.y = 0.045;
  assert.ok(covered());
  camera.rotation.y = 0.06;
  assert.ok(!covered());
  camera.rotation.y = Math.PI;
  assert.ok(!covered());
});

test('road return warms only hidden horizon pages and restores every draw after a failed capture', () => {
  const camera = new PerspectiveCamera(60, 1, 0.25, 5000);
  camera.position.set(90, 2, 0);
  camera.rotation.y = -Math.PI / 2;
  camera.updateMatrixWorld();
  function page(x, z) {
    const geometry = new BoxGeometry(20, 20, 20).translate(x, 2, z);
    geometry.computeBoundingBox();
    const mesh = new Mesh(geometry);
    mesh.layers.set(3);
    return { mesh };
  }
  const pages = Array.from({ length: 14 }, () => page(0, -1050));
  const excluded = [page(950, 0), page(0, -200), page(0, -900), page(0, -950), page(0, -980)];
  excluded[2].mesh.visible = false;
  excluded[3].mesh.frustumCulled = false;
  excluded[4].mesh.count = 2;
  const landscape = {
    horizon: { pages: [...excluded, ...pages] },
    world: { centerX: () => 0, waterLevel: () => 0, roadHeight: () => 0, routePose: () => ({ yaw: 0 }) },
    surfaceHeight: () => 6,
  };
  const prepared = new WeakSet();
  const warm = () => warmRoadHorizon(camera, landscape, prepared);
  assert.equal(warm(), undefined);
  landscape.surfaceHeight = () => 0;
  const state = () => landscape.horizon.pages.map(({ mesh }) =>
    [mesh.visible, mesh.frustumCulled, mesh.count, mesh.layers.mask]);
  const initial = state();
  const failed = warm();
  assert.deepEqual(state().slice(0, 5), initial.slice(0, 5));
  assert.equal(pages.filter(({ mesh }) => mesh.count === 0).length, 12);
  assert.deepEqual(state()[5], [true, false, 0, 1 << 4]);
  failed(false);
  assert.deepEqual(state(), initial);
  const retry = warm();
  assert.equal(pages[0].mesh.count, 0);
  retry(true);
  const last = warm();
  assert.equal(pages.filter(({ mesh }) => mesh.count === 0).length, 2);
  last(true);
  assert.equal(warm(), undefined);
  assert.deepEqual(state(), initial);
});

function backdropRig() {
  const renderer = new WebGPURenderer({ canvas: { width: 2205, height: 1434 } });
  const camera = new PerspectiveCamera(59, 2205 / 1434, 0.25, 16800);
  const reflector = { getVirtualCamera: () => camera.clone() };
  const background = distantShading(renderer, new Scene(), camera, {
    sky: new Mesh(new BoxGeometry()), skyLight: new Mesh(), sun: new Mesh(),
    clouds: { clock: { value: 1 } }, water: { reflector }, puddles: { mirror: { reflector } },
    chunks: new Map(), waterStrips: new Map(), horizon: { pages: new Map() },
    meadow: { cells: new Map() }, treeline: { cells: new Map() }, treeImpostors: {},
  });
  const captures = [];
  renderer.render = (_, source) => {
    const target = renderer.getRenderTarget();
    captures.push([target.scissorTest, source.projectionMatrix.elements[8]]);
  };
  function frame(x, yaw) {
    camera.position.x = x;
    camera.rotation.y = yaw;
    background.begin(1456, 947, 'night', null);
    background.end();
  }
  return { frame, captures };
}

test('steady travel trims at six frames while short runs and turns keep full overscan', () => {
  for (const [frames, yaw, trimmed] of [[6, 0, true], [5, 0, false], [6, 0.006, false]]) {
    const { frame, captures } = backdropRig();
    for (let i = 0; i < frames; i++) frame(i, 0);
    frame(6, yaw);
    assert.deepEqual(captures.map(([trim]) => trim), [false, trimmed]);
  }
});

test('a recovery centres the sky crop and rejects a subsequent turn past its edge', () => {
  const { frame, captures } = backdropRig();
  frame(52, 0.8);
  frame(0, 0);
  frame(0, 0.01);
  assert.deepEqual(captures, [[false, 0], [true, 0]]);
  frame(0, 0.03);
  assert.equal(captures.length, 3);
  assert.equal(captures[2][0], false);
  assert.notEqual(captures[2][1], 0);
});

test('a steady backdrop can trim on time expiry at slow frame rates', () => {
  for (let frames = 6; frames <= 8; frames++) {
    assert.ok(steadyBackdrop(frames, true, 0.002, 0.02));
    assert.ok(!steadyBackdrop(frames, false, 0.002, 0.02));
    for (const sign of [-1, 1]) {
      assert.ok(!steadyBackdrop(frames, true, sign * 0.004, 0.02));
      assert.ok(!steadyBackdrop(frames, true, sign * 0.002, 0.04));
    }
  }
  assert.ok(!steadyBackdrop(1, true, 0, 0));
  assert.ok(!steadyBackdrop(5, true, 0, 0));
  assert.ok(steadyBackdrop(9, false, 0.003, 0.03));
});

test('backdrop trimming aligns both ends on odd sizes and skips small targets', () => {
  const scissor = new Vector4();
  assert.ok(trimBackdrop({ width: 1631, height: 1061, scissor }));
  assert.deepEqual(scissor.toArray(), [64, 32, 1504, 992]);
  scissor.set(0, 0, 800, 450);
  assert.ok(!trimBackdrop({ width: 800, height: 450, scissor }));
  assert.deepEqual(scissor.toArray(), [0, 0, 800, 450]);
});

test('a cropped backdrop rejects unwritten edges for sky and near terrain', () => {
  const rect = new Vector4(64, 32, 1504, 992);
  for (const side of [-1, 1]) {
    const { camera, covered } = rig();
    camera.rotation.x = side * 0.03;
    assert.ok(covered());
    assert.ok(!covered(rect));
    camera.rotation.set(0, side * 0.03, 0);
    assert.ok(covered());
    assert.ok(!covered(rect));
    camera.rotation.y = side * 0.01;
    assert.ok(covered(rect));
    camera.position.x = -side * 5;
    assert.ok(covered());
    assert.ok(!covered(rect));
  }
});

test('the backdrop follows turns in whole texels and rejects a clipped reversal', () => {
  for (const side of [-1, 1]) {
    const camera = new PerspectiveCamera(59, 2205 / 1434, 0.25, 16800);
    const source = camera.clone(), fits = makeBackdropTest();
    source.zoom = 1 / 1.12;
    source.updateProjectionMatrix();
    const before = source.projectionMatrix.clone();
    leadBackdrop(source, 1631, side);
    const clip = source.projectionMatrix;
    const shift = (clip.elements[8] - before.elements[8]) * 1631 / 2;
    assert.ok(shift * side > 0 && Math.abs(shift - Math.round(shift)) < 1e-9);
    assert.equal(clip.elements[0], before.elements[0]);
    assert.equal(clip.elements[5], before.elements[5]);
    assert.deepEqual(source.projectionMatrixInverse, clip.clone().invert());
    assert.ok(fits(camera, source, clip, 1631, 1061));
    camera.rotation.y = -side * 0.06;
    assert.ok(fits(camera, source, clip, 1631, 1061));
    assert.ok(!fits(camera, source, before, 1631, 1061));
    camera.rotation.y = side * 0.03;
    assert.ok(!fits(camera, source, clip, 1631, 1061));
  }
});

test('a translated near ridge can leave the captured view before the sky', () => {
  const { camera, covered } = rig();
  camera.rotation.y = 0.052;
  assert.ok(covered());
  camera.position.x = -5;
  assert.ok(!covered());
  camera.position.x = 5;
  assert.ok(covered());
});

test('portrait framing and off-axis views spend a different amount of overscan', () => {
  const { camera, covered } = rig(9 / 16);
  camera.rotation.y = 0.026;
  assert.ok(covered());
  camera.position.x = -5;
  assert.ok(!covered());
  camera.position.x = 0;
  camera.rotation.y = 0;
  camera.setViewOffset(900, 1600, 80, 0, 900, 1600);
  assert.ok(!covered());
});
