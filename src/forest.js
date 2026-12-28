import * as THREE from 'three/webgpu';
import { attribute, cameraPosition, diffuseColor, dot, float, Fn, If, instanceColor, interleavedGradientNoise, mat3, materialReference, materialColor, modelWorldMatrix, normalLocal, normalViewGeometry, positionGeometry, positionLocal, positionPrevious, positionWorld, referenceAttribute, renderGroup, screenCoordinate, smoothstep, subBuild, transformNormal, uniform, uv, varying, varyingProperty, vec2, vec3, vec4, vertexColor } from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { randomFor } from './route.js';

// Three multiplies the map opacity by colorNode.a in a shadow pass.
// Both trees already get the same alpha from their map. Avoid sampling
// it twice or evaluating the bark and frost colours in that pass.
export function treeColor(shaded) {
  return Fn((_, { material }) => material.isShadowPassMaterial ? vec4(1) : shaded, 'vec4')();
}

export const coniferMaterial = new THREE.MeshStandardNodeMaterial({
  roughness: 0.93, alphaTest: 0.23, alphaToCoverage: true, side: THREE.DoubleSide,
});
export const grassMaterial = new THREE.MeshStandardNodeMaterial({
  roughness: 0.95, alphaTest: 0.24, alphaToCoverage: true, side: THREE.DoubleSide,
});
export const bladeMaterial = new THREE.MeshStandardNodeMaterial({
  roughness: 0.96, side: THREE.DoubleSide,
});
// Both sides of a foliage card represent the same outward-facing canopy.
bladeMaterial.normalNode = grassMaterial.normalNode = coniferMaterial.normalNode = normalViewGeometry;
export const understoryMaterial = new THREE.MeshStandardNodeMaterial({
  roughness: 0.91, side: THREE.DoubleSide, vertexColors: true, emissive: '#283113', emissiveIntensity: 0.22,
});

export const aspenMaterial = new THREE.MeshStandardNodeMaterial({
  roughness: 0.93, alphaTest: 0.36, alphaToCoverage: true, side: THREE.DoubleSide,
});
export const flowerMaterial = new THREE.MeshStandardNodeMaterial({
  roughness: 0.93, side: THREE.DoubleSide, vertexColors: true,
});
flowerMaterial.normalNode = aspenMaterial.normalNode = normalViewGeometry;
// Keep vegetation in step with the world clock during static lighting samples.
export const windTime = uniform(0).setGroup(renderGroup);
export const driverEye = uniform(new THREE.Vector3()).setGroup(renderGroup);
// xy is the gust source in world XZ. zw is its downwind vector, scaled by current strength.
export const woodsWind = uniform(new THREE.Vector4(0, 0, 0, 0)).setGroup(renderGroup);
// Let partially covered samples survive the cutout so distant leaves retain their density.
export const foliageCutoff = Fn((_, { renderer }) => {
  const cutoff = materialReference('alphaTest', 'float');
  return renderer.currentSamples > 1 ? cutoff.sub(diffuseColor.a.fwidth().mul(0.70)).max(0.001) : cutoff;
}, 'float')();
// Keep the outer half of the coverage transition in the traced view.
coniferMaterial.firFeather = 0.12;
grassMaterial.alphaTestNode = foliageCutoff;
for (const material of [coniferMaterial, aspenMaterial]) {
  // Thin only the foliage between the chase camera and the vehicle.
  material.alphaTestNode = Fn((_, { context }) => {
    const threshold = float(foliageCutoff).toVar();
    if (material.firFeather && context.firWeight) threshold.subAssign(context.firWeight.mul(material.firFeather));
    const relative = positionWorld.sub(cameraPosition);
    If(dot(relative, relative).lessThan(121), () => {
      const visible = smoothstep(0.48, 1.6, relative.length()).toVar();
      const sight = driverEye.sub(cameraPosition);
      const length2 = dot(sight, sight);
      If(length2.lessThan(169), () => {
        const t = dot(relative, sight).div(length2.max(0.01)).clamp(0, 1);
        const radius = t.mul(0.6).add(0.53);
        const clearance = relative.sub(sight.mul(t)).length();
        visible.mulAssign(smoothstep(radius, radius.add(0.75), clearance));
      });
      // Fade the last few near-camera samples to zero before they
      // resolve as isolated coloured dots against a bright sky. Keep
      // the coverage pattern fixed during the traced accumulation.
      const coverage = context.traceReflection ? smoothstep(0.32, 1, visible) : visible;
      If(coverage.lessThanEqual(interleavedGradientNoise(screenCoordinate.xy)), () => { threshold.assign(1); });
    });
    return threshold;
  })();
}

// Reproject rooted foliage at its drawn shape. Its undeformed mesh can be a flat unit billboard.
export const rootedPosition = Fn(([point], builder) => {
  const drawn = point.toVar();
  if (builder.needsPreviousData()) positionPrevious.assign(drawn);
  return drawn;
});

const plantMatrix = referenceAttribute('instanceMatrix', 'mat4');
const plantRoot = plantMatrix.element(3);
const plantUp = plantMatrix.element(1).xyz;

// The traced camera reprojects each plant at its drawn position. Use the
// current matrix once and skip Three's per-draw copy of the previous one.
// Mirrors and shadow passes retain the regular path.
for (const material of [flowerMaterial, bladeMaterial, grassMaterial, coniferMaterial, aspenMaterial]) {
  const standard = material.setupPosition;
  material.setupPosition = function (builder) {
    const { object, context, renderer } = builder;
    const flower = this === flowerMaterial;
    if (!renderer.backend.isWebGPUBackend || !context.traceReflection || context.distantTerrain ||
        !this.userData.cameraOnlyMotion || !builder.needsPreviousData() || this.isShadowPassMaterial ||
        !object.isInstancedMesh || !this.positionNode || (flower ? object.instanceColor : !object.instanceColor)) {
      return standard.call(this, builder);
    }
    positionLocal.assign(plantMatrix.mul(positionLocal).xyz);
    // Flower scale is uniform and cancels in normalization. Sloped grass
    // and trees with different height and width need the inverse transpose.
    normalLocal.assign(flower ? mat3(plantMatrix).mul(normalLocal).normalize() : transformNormal(normalLocal, plantMatrix));
    if (!flower) instanceColor.assign(referenceAttribute('instanceColor', 'vec3'));
    positionLocal.assign(subBuild(this.positionNode, 'POSITION', 'vec3'));
    return positionLocal;
  };
}

export const CROWN_SWAY = 0.55;
export const prevailingWind = new THREE.Vector2(0.84, -0.54).normalize();
const windDirection = vec2(prevailingWind.x, prevailingWind.y);
const windLean = vec3(windDirection.x, -0.12, windDirection.y);

function woodsGust(lag) {
  const point = modelWorldMatrix.mul(plantRoot).xz.toVar();
  const across = dot(point, vec2(0.54, 0.84)).toVar();
  const clock = windTime.sub(lag);
  // Crest lines travel through the woods at roughly 8 m/s.
  const phase = dot(point, windDirection).mul(0.11).sub(clock.mul(0.88))
    .add(across.mul(0.08).sin().mul(0.58));
  const front = smoothstep(0.26, 0.94, phase.cos());
  const strength = across.mul(0.11).add(clock.mul(0.29)).sin().mul(0.18).add(0.78);
  return front.mul(strength).add(0.04);
}

export function meadowGust(point = modelWorldMatrix.mul(vec4(positionLocal, 1)).xz) {
  // Sample the undeformed vertex so neighbouring blades share a front even across cell and LOD boundaries.
  const along = dot(point, windDirection).toVar();
  const across = dot(point, vec2(0.54, 0.84)).toVar();
  const pocket = across.mul(0.19).add(along.mul(0.06), windTime.mul(0.61)).sin().toVar();
  const surge = along.mul(0.073).sub(windTime.mul(0.83)).sin();
  const phase = along.mul(0.29).sub(windTime.mul(2.03)).add(surge.mul(1.24), pocket.mul(0.92));
  const front = smoothstep(-0.12, 0.94, phase.cos());
  // Short ripples flex individual blades and different parts of the wider grass cards.
  const ripple = along.mul(4.8).add(across.mul(3.1), pocket).sub(windTime.mul(4.3)).sin();
  return front.mul(pocket.mul(0.16).add(0.69)).add(ripple.mul(0.095), 0.06);
}

function windBend(height, amplitude, force) {
  const size = plantUp.length().toVar();
  const gust = windLean.mul(force, amplitude, size).toVar();
  const tip = positionGeometry.y.div(height).clamp(0, 1).toVar();

  // Transform the instanced normal by the inverse transpose of the bend.
  const slope = tip.mul(tip.oneMinus(), 6 / height).div(size.mul(size));
  const gradient = plantUp.mul(slope).toVar();
  normalLocal.subAssign(gradient.mul(dot(gust, normalLocal).div(dot(gradient, gust).add(1))));
  return gust.mul(smoothstep(0, 1, tip));
}
// The fir atlas contains entire trees. Keep its photographed stems fixed.
coniferMaterial.positionNode = positionLocal;
aspenMaterial.positionNode = Fn(() => {
  const foliage = uv().x.lessThan(0.73).select(smoothstep(0, 0.8, uv().y), 0);
  const crown = smoothstep(0, 3, positionGeometry.y).mul(foliage);
  const flutter = windTime.mul(7).add(positionGeometry.y.mul(1.8)).sin().mul(0.17).add(0.83);
  const shake = woodsWind.zw.mul(crown, CROWN_SWAY, flutter);
  return rootedPosition(positionLocal.add(windBend(6.6, foliage.mul(0.51), woodsGust(0.6)), vec3(shake.x, 0, shake.y)));
})();
understoryMaterial.positionNode = Fn(() => positionLocal.add(windBend(0.78, 0.12, woodsGust(0.22))))();

export const meadowCenter = uniform(new THREE.Vector2()).setGroup(renderGroup);
export const meadowRange = uniform(new THREE.Vector2(24, 56));
export const bladeRange = uniform(new THREE.Vector2(15, 31));
// Meadow tufts rotate around Y. Their X and Z columns follow the slope,
// but the growth column stays vertical. Carry its length, track pressure,
// wind glint and blade height in a single interpolated vector.
const blade = varyingProperty('vec4', 'vBlade');
export const bladeHeight = blade.w;
const flatten = axis => vec3(0.22, 0, 0.24).sub(axis.mul(0.97));

// Apply the inverse transpose of the same local deformation as the
// vertices. Pressure varies across a track, so use each blade's own
// interpolated pressure and growth axis, including its instance scale.
export function pressedBladeNormal(normal, bend = vec4(0, blade.x, 0, blade.y)) {
  const axis = bend.xyz;
  const gradient = axis.div(axis.dot(axis).max(0.0001)).toVar();
  const offset = flatten(axis).mul(bend.w).toVar();
  const height = gradient.dot(offset).add(1).max(0.03);
  return normal.sub(gradient.mul(normal.dot(offset).div(height))).normalize();
}

const bladeColor = materialColor.rgb.mul(blade.z);
// A tuft has one tint for all three vertices of each triangle. Multiplying
// it into the RGB blade colors here saves a second interpolated color.
// Three still applies instanceColor to the diffuse material in the fragment.
const bladePosition = bladeMaterial.setupPosition;
const combineBladeTint = ({ object, geometry }) =>
  object.instanceColor && geometry.getAttribute('color')?.itemSize === 3;
bladeMaterial.setupPosition = function (builder) {
  const position = bladePosition.call(this, builder);
  if (combineBladeTint(builder)) instanceColor.mulAssign(attribute('color', 'vec3'));
  return position;
};
bladeMaterial.colorNode = Fn((_, builder) => {
  const base = vec4(bladeColor, materialColor.a);
  return combineBladeTint(builder) ? base : base.mul(vertexColor());
})();
// The grass cards have two rows. Derive their tint here to leave room for velocity attributes.
const cardShade = varying(positionGeometry.y.greaterThan(0).select(1.16, 0.88));
grassMaterial.colorNode = vec4(bladeColor.mul(cardShade), materialColor.a);
export function applyMeadowWind(tracks, canopy) {
  const root = plantRoot.xyz;
  const light = smoothstep(0.14, 0.83, canopy.coverAt(root.xz)).mul(-0.92).add(1);
  for (const [material, range] of [[grassMaterial, meadowRange], [bladeMaterial, bladeRange], [flowerMaterial, meadowRange]]) {
    material.positionNode = Fn(() => {
      const scale = smoothstep(range.x, range.y, root.xz.sub(meadowCenter).length()).oneMinus().mul(light).toVar();
      // A flower head and its stem bend around the same root.
      const sample = material === flowerMaterial
        ? root.xz : positionLocal.xz;
      const pressure = tracks.plantPressure(sample).toVar();
      const tip = positionGeometry.y.max(0).mul(pressure).toVar();
      const pressed = positionLocal.sub(root).add(flatten(plantUp).mul(tip));
      const sway = windBend(0.61, scale.mul(pressure.mul(-0.78).add(1), 0.26), meadowGust()).toVar();
      if (material !== flowerMaterial) {
        const glint = sway.x.mul(0.94).add(1).mul(pressure.mul(-0.38).add(1));
        blade.assign(vec4(plantUp.y, pressure, glint, positionGeometry.y));
      }
      return rootedPosition(root.add(pressed.mul(scale), sway));
    })();
  }
}

// Use the existing grid to bow the twig and turn its two wings through different angles.
function shapeLeafSpray(crown, phase) {
  const vertices = crown.getAttribute('position'), uv = crown.getAttribute('uv');
  const normals = crown.getAttribute('normal');
  const twist = Math.sin(phase) * 0.44;
  const fold = 0.27 + 0.12 * Math.cos(phase);
  for (let i = 0; i < vertices.count; i++) {
    const x = vertices.getX(i), y = vertices.getY(i), t = uv.getY(i);
    const z = Math.sin(t * Math.PI) * 0.39 + Math.abs(x) * fold + x * (2 * t - 1) * twist;
    vertices.setXYZ(i, x, y - Math.abs(x) * (0.13 + t * 0.08), z);
    // Round the cluster lighting while retaining the tilt of each wing.
    const nx = x * 0.40 - (2 * t - 1) * twist, ny = 0.78 + y * 0.16 - x * twist * 0.4;
    const len = Math.hypot(nx, ny, 0.56);
    normals.setXYZ(i, nx / len, ny / len, 0.56 / len);
  }
}

export function deciduousTree(species, distant = false) {
  const oak = species === 'oak', maple = species === 'maple';
  const random = randomFor(oak ? 142 : maple ? 351 : 612);
  const parts = [], crownCenters = [];
  const up = new THREE.Vector3(0, 1, 0), rotation = new THREE.Quaternion(), radial = new THREE.Vector3();
  function point(x, y, z) { return new THREE.Vector3(x, y, z); }
  function grow(start, angle, reach, rise) {
    return start.clone().add(point(reach * Math.cos(angle), rise, reach * Math.sin(angle)));
  }
  // A single ring at each bend keeps the taper continuous through crooked boughs.
  function limb(stations, radii) {
    const sides = distant || radii[0] < 0.045 ? 3 : radii[0] > 0.17 ? 8 : 5;
    const tube = new THREE.CylinderGeometry(1, 1, 1, sides, stations.length - 1, true);
    const { position, normal, uv } = tube.attributes;
    for (let ring = 0; ring < stations.length; ring++) {
      const center = stations[ring];
      const tangent = stations[Math.min(ring + 1, stations.length - 1)].clone()
        .sub(stations[Math.max(0, ring - 1)]).normalize();
      rotation.setFromUnitVectors(up, tangent);
      for (let side = 0; side <= sides; side++) {
        const i = (stations.length - ring - 1) * (sides + 1) + side;
        radial.set(position.getX(i), 0, position.getZ(i)).applyQuaternion(rotation);
        normal.setXYZ(i, radial.x, radial.y, radial.z);
        radial.multiplyScalar(radii[ring]).add(center);
        position.setXYZ(i, radial.x, radial.y, radial.z);
        uv.setXY(i, (oak ? 1.77 : maple ? 2.77 : 0.77) + 0.20 * side / sides, center.y * 0.48);
      }
    }
    parts.push(tube);
  }
  // Two sprays share a twig, splaying out from its tip; the atlas stem is at its lower edge.
  function spray(tip, angle, span, rise) {
    const width = span * (oak ? 1.36 : maple ? 1.13 : 0.84);
    const length = rise * (0.9 + 0.16 * random());
    const lean = (oak ? 0.93 : maple ? 0.66 : 0.39) + 0.25 * random();
    crownCenters.push(grow(tip, angle, length * Math.sin(lean) * 0.54, length * Math.cos(lean) * 0.54));
    for (let wing = -1; wing <= 1; wing += 2) {
      const crown = new THREE.PlaneGeometry(width, length, distant || wing < 0 ? 1 : 2, distant ? 1 : 2);
      shapeLeafSpray(crown, angle + wing);
      const uv = crown.attributes.uv;
      for (let j = 0; j < uv.count; j++) uv.setX(j, uv.getX(j) * 0.69);
      crown.translate(0, length * 0.49, 0).rotateZ(wing * 0.22)
        .rotateX(lean + wing * 0.24).rotateY(Math.PI / 2 - angle + wing * 0.61)
        .translate(tip.x, tip.y, tip.z);
      parts.push(crown);
    }
  }
  const base = point(0, -0.16, 0);
  const heel = point(oak ? -0.16 : 0.03, 0.72, 0.07);
  const crotch = point(oak ? -0.29 : 0.15, oak ? 2.1 : maple ? 1.65 : 2.85, -0.11);
  const leader = point(oak ? 0.30 : -0.16, oak ? 3.9 : maple ? 4.13 : 5.35, 0.15);
  const peak = point(oak ? 0.76 : 0.11, oak ? 4.95 : maple ? 5.89 : 6.91, 0.04);
  const stemRadius = oak ? 0.36 : maple ? 0.24 : 0.16;
  limb([base, heel, crotch, leader, peak], [stemRadius * 1.44, stemRadius, stemRadius * 0.78, stemRadius * 0.42, 0.018]);
  spray(peak, 0.85, oak ? 2.3 : 1.65, oak ? 1.55 : 1.78);
  const boughs = oak ? 6 : maple ? 7 : 9;
  for (let i = 0; i < boughs; i++) {
    const t = i / (boughs - 1);
    const angle = (maple ? Math.floor(i / 2) * 1.60 + (i % 2) * Math.PI : i * 2.399) + random() * 0.35;
    const reach = (oak ? 2.65 : maple ? 1.97 : 1.34) * (1 - 0.65 * t) * (0.85 + random() * 0.33);
    const rise = (oak ? 1.28 : maple ? 2.9 : 1.75) * (1 - 0.31 * t);
    const joint = crotch.clone().lerp(leader, t);
    const elbow = grow(joint, angle + (oak ? 0.40 : 0.13), reach * 0.59, rise * (oak ? 0.24 : 0.45));
    const tip = grow(elbow, angle - 0.17, reach * 0.41, rise * 0.64);
    const width = stemRadius * (0.56 - t * 0.29);
    if (distant) limb([joint, tip], [width, width * 0.24]);
    else limb([joint, elbow, tip], [width, width * 0.65, width * 0.24]);
    for (const side of [-1, 1]) {
      const azimuth = angle + side * (0.50 + 0.60 * random());
      const fork = side < 0 ? elbow.clone().lerp(tip, 0.35) : tip;
      const twig = grow(fork, azimuth, reach * (oak ? 0.46 : 0.34), 0.45 + 0.49 * random());
      if (!distant) limb([fork, twig], [width * 0.33, 0.006]);
      spray(twig, azimuth, (oak ? 2.1 : maple ? 2.30 : 1.80) * (1 - t * 0.22),
        (oak ? 1.77 : maple ? 2.12 : 1.94) * (1 - t * 0.17));
    }
  }
  const geometry = mergeGeometries(parts);
  geometry.userData.crownCenters = crownCenters;
  const points = geometry.getAttribute('position');
  let radius = 0;
  for (let i = 0; i < points.count; i++) radius = Math.max(radius, Math.hypot(points.getX(i), points.getZ(i)));
  geometry.userData.crownRadius = radius;
  return geometry;
}

// The winter mask rejects every leaf card. Keep the original vertices
// and bounds for wind, culling and LOD, and submit just the branches.
const bareTrees = new WeakMap();
export function bareTree(tree) {
  if (bareTrees.has(tree)) return bareTrees.get(tree);
  const { index, attributes: { uv } } = tree;
  const bark = [];
  for (let i = 0; i < index.count; i += 3) {
    const a = index.getX(i), b = index.getX(i + 1), c = index.getX(i + 2);
    if (uv.getX(a) > 0.73 || uv.getX(b) > 0.73 || uv.getX(c) > 0.73) bark.push(a, b, c);
  }
  const bare = tree.clone().setIndex(bark);
  bareTrees.set(tree, bare);
  return bare;
}

export function grassTuft() {
  const positions = [], normals = [], uvs = [], indices = [];
  // Each curved ribbon carries a photographed stand of grass. Stagger the roots
  // and bow the middle so the stand also has volume when seen along a ribbon.
  for (let strip = 0; strip < 4; strip++) {
    const angle = strip * 2.40;
    const dx = Math.cos(angle), dz = Math.sin(angle);
    const width = [0.84, 0.96, 0.83, 0.88][strip], height = [0.62, 0.66, 0.56, 0.61][strip];
    const first = positions.length / 3;
    for (let col = 0; col < 3; col++) {
      const across = (col - 1) * width / 2;
      const bow = col === 1 ? 0.08 : -0.03;
      for (let row = 0; row < 2; row++) {
        const drift = bow + (strip - 1.5) * 0.15 + row * 0.025;
        positions.push(across * dx - drift * dz, row * height - 0.035, across * dz + drift * dx);
        normals.push(dx * (col - 1) * 0.23 - dz * 0.35, 0.92, dz * (col - 1) * 0.23 + dx * 0.35);
        uvs.push(((strip % 2) + 0.009 + col * 0.491) / 2, (1 - Math.floor(strip / 2) + 0.018 + row * 0.964) / 2);
      }
      if (col) {
        const k = first + col * 2;
        indices.push(k - 2, k - 1, k, k, k - 1, k + 1);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

export function understory() {
  const random = randomFor(41881);
  const positions = [];
  const colors = [];
  const indices = [];
  const base = new THREE.Color('#546937');
  const tip = new THREE.Color('#b8bd5b');
  const shade = new THREE.Color();
  for (let frond = 0; frond < 8; frond++) {
    const angle = frond * 2.399 + random() * 0.33;
    const x = Math.cos(angle);
    const z = Math.sin(angle);
    const reach = 0.40 + random() * 0.50;
    const height = 0.39 + random() * 0.34;
    for (let row = 0; row < 5; row++) {
      const t = (row + 1) / 6;
      const stem = t * t * reach;
      const y = height * Math.sin(t * 2.1);
      const span = (0.97 - t) * reach * 0.49;
      for (const side of [-1, 1]) {
        const width = span * (0.80 + random() * 0.38);
        const across = side * width;
        const k = positions.length / 3;
        positions.push(x * stem, y, z * stem,
          x * (stem + width * 0.34) - z * across * 0.60, y + 0.05, z * (stem + width * 0.34) + x * across * 0.60,
          x * (stem + width * 0.95) - z * across, y + 0.025, z * (stem + width * 0.95) + x * across,
          x * (stem + width * 0.66) - z * across * 0.47, y + 0.008, z * (stem + width * 0.66) + x * across * 0.47);
        indices.push(k, k + 1, k + 3, k + 1, k + 2, k + 3);
        for (const position of [0, 0.27, 0.66, 0.16]) {
          shade.copy(base).lerp(tip, position + t * 0.28);
          colors.push(shade.r, shade.g, shade.b);
        }
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}
