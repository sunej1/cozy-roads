import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Color, InstancedMesh, Matrix3, Matrix4, PerspectiveCamera, Scene, Vector3, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu';
import { context, float, mrt, vec4 } from 'three/tsl';
import { applyMeadowWind, aspenMaterial, bladeMaterial, coniferMaterial, deciduousTree, flowerMaterial, grassMaterial, grassTuft } from '../src/forest.js';
import { Meadow } from '../src/meadow.js';
import { wildflower } from '../src/wildflowers.js';

test('uniform scale preserves the normal of each planted flower on the summer turn', () => {
  const world = { seed: 83472, centerX: () => 0, turnoutWidth: () => 0, section: () => ({ x: 0 }) };
  const meadow = new Meadow(new Scene(), world, (s, x) => 30 + 0.1 * x);
  const cell = meadow.plant(4, 276, false);
  const matrix = new Matrix4(), normalMatrix = new Matrix3();
  const standard = new Vector3(), rotated = new Vector3();
  assert.equal(cell.flowers.length, 3);
  for (const group of cell.flowers) {
    for (let i = 0; i < group.count; i++) {
      group.getMatrixAt(i, matrix);
      normalMatrix.getNormalMatrix(matrix);
      for (const geometry of Object.values(group.userData.flower)) {
        const { normal } = geometry.attributes;
        // Exercise a different stem or petal normal on each tilted instance.
        rotated.fromBufferAttribute(normal, i % normal.count);
        standard.copy(rotated).applyNormalMatrix(normalMatrix);
        rotated.transformDirection(matrix);
        assert.ok(rotated.distanceTo(standard) < 1e-6);
      }
    }
  }
  meadow.remove(cell);
});

test('traced plants use one instance matrix and retain normal, wind and colour inputs', async () => {
  applyMeadowWind({ plantPressure: () => float(0.35) }, { coverAt: () => float(0.15) });
  const renderer = new WebGPURenderer({ canvas: { width: 1, height: 1 } });
  // Build WGSL on the CPU without creating a GPU device or allocating bindings.
  renderer._bindings = { getSharedBindGroup: group => group };
  async function load(file) {
    const bytes = await readFile(new URL('../assets/' + file, import.meta.url));
    const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '');
    return scene;
  }
  const fir = await load('fir-canopy.glb');
  const meadow = await load('meadow-leaves.glb');
  for (const [material, geometry] of [
    [flowerMaterial, wildflower('lupine')],
    [grassMaterial, grassTuft()],
    [bladeMaterial, meadow.getObjectByName('Meadow').geometry],
    [coniferMaterial, fir.getObjectByName('Canopy').geometry],
    [coniferMaterial, fir.getObjectByName('Silhouette').geometry],
    [aspenMaterial, deciduousTree('aspen', true)],
  ]) {
    const flower = material === flowerMaterial;
    const mesh = new InstancedMesh(geometry, material, 1);
    if (!flower) mesh.setColorAt(0, new Color());
    for (const mode of ['camera', 'moving', 'ordinary', 'mirror', 'distant']) {
      material.userData.cameraOnlyMotion = mode !== 'moving';
      renderer.setMRT(mode === 'mirror' ? null : mrt({ velocity: vec4(0) }));
      renderer.contextNode = context({ traceReflection: mode !== 'ordinary', distantTerrain: mode === 'distant' });
      const builder = new WGSLNodeBuilder(mesh, renderer);
      builder.camera = new PerspectiveCamera();
      builder.scene = new Scene();
      builder.build();
      const shader = builder.vertexShader;
      if (material !== coniferMaterial) assert.match(shader, /sin\(/, 'wind still deforms the plant');
      if (!flower) assert.match(shader, /vInstanceColor = /);
      if (material === bladeMaterial) {
        assert.equal(geometry.getAttribute('color').itemSize, 3);
        assert.match(shader, /vInstanceColor = \( varyings\.vInstanceColor \* color \)/, mode);
        assert.doesNotMatch(shader, /vec4<f32>\( color, 1\.0 \)/, mode);
        assert.match(builder.fragmentShader, /vec4<f32>\( vInstanceColor, 1\.0 \)/, mode);
      }
      if (mode === 'camera') {
        const attributes = builder.getAttributesArray();
        assert.equal(attributes.filter(a => a.type === 'vec4').length, 4, 'one matrix');
        assert.equal(builder.updateAfterNodes.length, 0, 'no per-frame instance copy');
      } else if (mode !== 'mirror') {
        assert.ok(builder.updateAfterNodes.length > 0, mode + ' retains previous transforms');
      }
      if (flower && mode === 'camera') assert.doesNotMatch(shader, /tsl_inverse_mat3/);
      else assert.match(shader, /tsl_inverse_mat3/, mode);
    }
    geometry.dispose();
    mesh.dispose();
  }
});
