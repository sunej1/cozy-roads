import assert from 'node:assert/strict';
import test from 'node:test';
import { BoxGeometry, DepthTexture, DirectionalLight, GreaterEqualCompare, InspectorBase, LessEqualCompare, Scene, WGSLNodeBuilder } from 'three/webgpu';
import { vec3 } from 'three/tsl';
import { RELIEF_SIZE } from '../src/highlands.js';
import { solidShadowFilter } from '../src/solid-shadow.js';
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
});
