import assert from 'node:assert/strict';
import test from 'node:test';
import { BoxGeometry, Color, DepthTexture, DirectionalLight, GreaterEqualCompare, InspectorBase, InstancedMesh, LessEqualCompare, Matrix4, Scene, Vector3, WGSLNodeBuilder } from 'three/webgpu';
import { vec3 } from 'three/tsl';
import { RELIEF_SIZE } from '../src/highlands.js';
import { solidShadowFilter } from '../src/solid-shadow.js';
import { solidShadowView } from '../src/tree-casters.js';
import { buildTerrain } from '../src/terrain.js';
import { DepthVisibility, WorldView } from '../src/world-view.js';
import { createWorld } from '../src/world.js';

test('directional maps drop only unused WebGPU color targets and keep depth comparisons', () => {
  const light = new DirectionalLight();
  const visibility = new DepthVisibility(light, light.shadow);
  for (const reversedDepthBuffer of [false, true]) {
    for (const mode of ['depth', 'transmission', 'inspector', 'webgl']) {
      const renderer = {
        backend: { isWebGPUBackend: mode !== 'webgl' },
        shadowMap: { transmitted: mode === 'transmission' },
        inspector: mode === 'inspector' ? new (class extends InspectorBase {})() : new InspectorBase(),
        reversedDepthBuffer,
      };
      const builder = new WGSLNodeBuilder(null, renderer);
      for (const size of [2048, 4096]) {
        light.shadow.mapSize.set(size, size);
        const { shadowMap, depthTexture } = visibility.setupRenderTarget(light.shadow, builder);
        assert.equal(shadowMap.textures.length, mode === 'depth' ? 0 : 1);
        assert.equal(shadowMap.depthTexture, depthTexture);
        assert.equal(depthTexture.image.width, size);
        assert.equal(depthTexture.image.height, size);
        assert.equal(depthTexture.compareFunction, reversedDepthBuffer ? GreaterEqualCompare : LessEqualCompare);
        shadowMap.dispose();
      }
    }
  }
});

test('solid shadow filter generates four depth comparisons without per-pixel rotation', () => {
  // Generate just the fragment expression on the CPU with hardware comparison support.
  const builder = new WGSLNodeBuilder(null, {
    debug: { diagnostics: {} },
    hasCompatibility: () => true,
    hasFeature: () => false,
    backend: { utils: { getTextureSampleData: () => ({ samples: 1 }) } },
  });
  builder.setShaderStage('fragment');
  const shadow = new DirectionalLight().shadow;
  const depthTexture = new DepthTexture(shadow.mapSize.x, shadow.mapSize.y);
  depthTexture.compareFunction = LessEqualCompare;
  const node = solidShadowFilter({ depthTexture, shadow, shadowCoord: vec3(0.22, 0.43, 0.5) });
  const { code, result } = builder.flowStagesNode(node, 'float');
  const shader = code + result;
  assert.equal(shader.match(/textureSampleCompare\(/g)?.length, 4);
  assert.doesNotMatch(shader, /\b(?:sin|cos)\(/);
});

test('roadside delineators, shrubs and rails cast and receive shadows on the solid layer', () => {
  const world = createWorld(275, new Uint16Array(RELIEF_SIZE ** 2));
  const view = {
    world, scene: new Scene(), chunks: new Map(), terrainRevision: 0,
    puddles: {}, rockModels: [], conifer: new BoxGeometry(),
  };
  WorldView.prototype.build.call(view, 49, 0, buildTerrain(world, 49, 0));
  const { posts, rails, shrubs } = view.chunks.get('49:0');
  assert.ok(posts.count > 0 && rails.length > 0);
  for (const mesh of [posts, shrubs, ...rails]) {
    assert.ok(mesh.layers.isEnabled(0));
    assert.equal(mesh.castShadow, true);
    assert.equal(mesh.receiveShadow, true);
  }
});

test('river boulders cast shadows onto nearby solid surfaces', () => {
  const world = createWorld(275, new Uint16Array(RELIEF_SIZE ** 2));
  const view = { world, scene: new Scene(), waterStrips: new Map(), water: {} };
  WorldView.prototype.updateWater.call(view, 2, 2, 2);
  const [stones] = view.waterStrips.get(2).children;
  assert.ok(stones.count > 0);
  assert.equal(stones.castShadow, true);
  assert.equal(stones.receiveShadow, true);

  const strip = view.waterStrips.get(2);
  const released = [];
  for (const resource of [strip, strip.geometry, stones, stones.geometry]) {
    resource.addEventListener('dispose', () => released.push(resource));
  }
  WorldView.prototype.updateWater.call(view, 102, 102, 102);
  assert.equal(strip.parent, null);
  assert.deepEqual(released, [strip.geometry, strip, stones]);
});

const right = new Vector3(1, 0, 0), up = new Vector3(0, 1, 0);

test('the solid pass alone compacts shrubs and gravel, without changing chunk or mirror draws', () => {
  const world = createWorld(275, new Uint16Array(RELIEF_SIZE ** 2));
  const light = new DirectionalLight(), shadow = light.shadow.clone();
  const solid = new DepthVisibility(light, shadow);
  solid.compact = new WeakSet();
  const view = {
    world, scene: new Scene(), chunks: new Map(), terrainRevision: 0, solidVisibility: solid,
    puddles: {}, rockModels: [], conifer: new BoxGeometry(),
  };
  WorldView.prototype.build.call(view, 49, 0, buildTerrain(world, 49, 0));
  const { chunk, shrubs, detail, posts } = view.chunks.get('49:0');
  const gravel = detail.find(m => m.name === 'Shore and verge stones');
  gravel.castShadow = true;
  const children = [...chunk.children];
  const target = new Vector3().fromArray(shrubs.instanceMatrix.array, 12);
  solid.solidView = solidShadowView(target, right, new Vector3(0, 0, 1), 56, () => true);
  let drawn;
  const renderer = { shadowMap: {}, renderObject(object) { drawn = object; } };
  function draw(source) {
    drawn = null;
    const render = solid.getShadowRenderObjectFunction(renderer, shadow);
    render(source, view.scene, shadow.camera, source.geometry, source.material);
    return drawn;
  }
  for (const mesh of [shrubs, gravel]) {
    const before = mesh.instanceMatrix.array.slice(), count = mesh.count;
    const copy = draw(mesh);
    assert.ok(copy.count > 0 && copy.count < count);
    assert.equal(copy.geometry, mesh.geometry);
    assert.equal(copy.material, mesh.material);
    assert.equal(copy.parent, null);
    assert.equal(mesh.layers.mask, 1);
    assert.equal(mesh.count, count);
    assert.deepEqual(mesh.instanceMatrix.array, before);
    mesh.frustumCulled = false;
    assert.equal(draw(mesh), mesh);
    mesh.frustumCulled = true;
    mesh.castShadow = false;
    assert.equal(draw(mesh), null);
    mesh.castShadow = true;
    let disposed = false;
    copy.addEventListener('dispose', () => { disposed = true; });
    mesh.dispose();
    assert.ok(disposed);
  }
  assert.deepEqual(chunk.children, children);
  assert.equal(draw(posts), posts);
  solid.solidView = solidShadowView(target, right, up, 56, () => false);
  assert.equal(draw(shrubs), null);
  renderer.shadowMap.transmitted = true;
  assert.equal(draw(shrubs), shrubs);
  renderer.shadowMap.transmitted = false;
  solid.solidView = null;
  assert.equal(draw(shrubs), shrubs);
});

test('solid casters keep wind at the light edge and refresh packed slots when seasonal counts change', () => {
  const target = new Vector3(0, 0, -50000);
  const view = solidShadowView(target, right, up, 56, delta => delta.z <= 20);
  const mesh = new InstancedMesh(new BoxGeometry(1, 1, 1), undefined, 4);
  for (const [i, x] of [90, 58, 1, 2].entries()) {
    mesh.setMatrixAt(i, new Matrix4().makeScale(2, 2, 2).setPosition(x, 0, target.z + (i === 2 ? 50 : 0)));
    mesh.setColorAt(i, new Color(i, 0, 0));
  }
  const copy = view.caster(mesh, true);
  assert.equal(copy.count, 2);
  assert.equal(copy.instanceMatrix.array[12], 58);
  assert.equal(copy.instanceColor.getX(0), 1);
  assert.equal(copy.instanceColor.getX(1), 3);
  const version = copy.instanceMatrix.version;
  mesh.count = 2;
  assert.equal(view.caster(mesh, true).count, 1);
  assert.equal(copy.instanceMatrix.version, version);
  mesh.count = 4;
  mesh.setMatrixAt(0, new Matrix4().makeTranslation(4, 0, target.z));
  mesh.instanceMatrix.needsUpdate = true;
  assert.equal(view.caster(mesh, true).count, 3);
  assert.equal(copy.instanceColor.getX(0), 0);
  assert.equal(copy.instanceColor.getX(1), 1);
  assert.equal(copy.instanceColor.getX(2), 3);
  mesh.matrixWorld.makeTranslation(20, 0, 0);
  assert.equal(view.caster(mesh, true), mesh);
});
